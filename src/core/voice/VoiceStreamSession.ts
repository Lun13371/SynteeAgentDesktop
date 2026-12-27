/**
 * Живая сессия распознавания (потоковый режим).
 *
 * Renderer шлёт PCM-чанки 16 кГц mono, сессия:
 *  1. гоняет Silero VAD по кадрам 32 мс (последовательно, с сохранением
 *     состояния воркера);
 *  2. по паузам режет речь на сегменты (VoiceActivitySegmenter);
 *  3. законченный сегмент отправляет в движок и отдаёт `final`;
 *  4. пока речь продолжается — раз в ~0.9 с распознаёт только НЕЗАКРЫТЫЙ
 *     ХВОСТ сегмента (окно ≤ 6 с) и отдаёт `partial`.
 *
 * Почему хвост, а не весь сегмент: раньше каждый предпросмотр пересчитывал
 * до 12 с аудио целиком, и (а) на длинной речи начало фразы выпадало,
 * (б) тяжёлый инференс занимал воркер и задерживал финалы, (в) текст в поле
 * каждый раз переписывался с нуля. Теперь длинный сегмент делится на
 * зафиксированные куски: как только хвост перерастает окно, его начало
 * распознаётся один раз и больше не пересчитывается (commit), а
 * предпросмотр = зафиксированный текст + свежий хвост. Текст только растёт.
 *
 * Предварительный текст никогда не попадает в итог: итог собирается только
 * из `final`-сегментов (whole-segment распознавание на паузе). Если VAD
 * выключен, сессия копит всё аудио и распознаёт его одним куском на stop().
 *
 * Честная граница возможностей: это сегментно-потоковый режим на GigaAM v4
 * CTC. Настоящий потоковый RNN-T (160/320/640 мс) требует отдельного
 * рантайма (sherpa-onnx/кастомные графы) и здесь не реализован.
 */
import type { VoiceStreamEvent, VoiceTextMode } from '../../shared/voice'
import { VAD_FRAME_SAMPLES } from '../../shared/voice'
import { SampleBuffer, rms } from './audio'
import { joinSegments, normalizeTranscript } from '../../shared/voiceText'
import { VoiceActivitySegmenter, type VadSegment } from './vad'

export interface VadLike {
  process(frame: Float32Array): Promise<number>
}

export interface StreamSessionDeps {
  /** Распознать фрагмент: 'partial' — предпросмотр, 'final' — в итог. */
  transcribe: (pcm: Float32Array, kind: 'partial' | 'final') => Promise<string>
  /** VAD-клиент или null, если определение речи выключено. */
  vad: VadLike | null
  emit: (event: VoiceStreamEvent) => void
  live: boolean
  /** Показывать ли предварительный текст (живой режим включён). */
  allowPartial: boolean
  textMode?: VoiceTextMode
  minSilenceMs?: number
  partialIntervalMs?: number
  /** Окно хвоста (сек), которое перераспознаётся на один предпросмотр. */
  maxPartialSec?: number
  /** Минимум аудио (мс) на предпросмотр: обрубки на 0.2 с не показываем. */
  minPartialMs?: number
  /** Сколько тишины по краям добавить к финальному сегменту. */
  edgePadMs?: number
}

const LEVEL_THROTTLE_MS = 80
/** Порог «это уже речь, а не обрывок слова» для первого partial. */
const DEFAULT_MIN_PARTIAL_MS = 600
/** Окно перераспознаваемого хвоста: короткое — воркер не занят надолго. */
const DEFAULT_MAX_PARTIAL_SEC = 6
/** Поиск тихого места для разреза сегмента (commit), сек. */
const CUT_SEARCH_SEC = 0.7
/** Длина окна поиска тихого места, сек. */
const CUT_WINDOW_SEC = 0.04
/** Сколько секунд аудио минимум нужно, чтобы отдавать финал сегмента. */
const MIN_SEGMENT_SAMPLES = 1600

export class VoiceStreamSession {
  private readonly audio = new SampleBuffer()
  private readonly segmenter: VoiceActivitySegmenter | null
  private readonly partialIntervalMs: number
  private readonly minPartialSamples: number
  private readonly maxPartialSamples: number
  private readonly padSamples: number
  private vadChain: Promise<void> = Promise.resolve()
  private finalChain: Promise<void> = Promise.resolve()
  private consumedSamples = 0
  private partialInFlight = false
  private lastPartialAt = 0
  private lastLevelAt = 0
  private activeSegmentId = 0
  private closed = false
  private cancelled = false
  private vadFailed = false
  private finals: string[] = []
  private finalCount = 0
  /** Сколько финальных задач поставлено в очередь (в т.ч. пустых). */
  private finalJobs = 0
  /** Финалы в очереди/в работе: пока они есть, предпросмотр не запускаем. */
  private finalBusy = 0
  private partialText = ''
  /** Сегмент, к которому относится накопленный текст предпросмотра. */
  private segPartialId = -1
  /** Зафиксированная (больше не пересчитываемая) часть предпросмотра. */
  private segCommittedText = ''
  /** До какого сэмпла зафиксирована часть предпросмотра. */
  private segCommittedUntil = 0
  private lastError: string | null = null

  constructor(private readonly deps: StreamSessionDeps) {
    this.segmenter = deps.vad
      ? new VoiceActivitySegmenter({ minSilenceMs: deps.minSilenceMs ?? 450 })
      : null
    this.partialIntervalMs = deps.partialIntervalMs ?? 900
    this.minPartialSamples = Math.round(((deps.minPartialMs ?? DEFAULT_MIN_PARTIAL_MS) / 1000) * 16000)
    this.maxPartialSamples = Math.round((deps.maxPartialSec ?? DEFAULT_MAX_PARTIAL_SEC) * 16000)
    this.padSamples = Math.round(((deps.edgePadMs ?? 120) / 1000) * 16000)
  }

  /** Текущий предварительный текст (для UI). */
  get previewText(): string {
    return this.partialText
  }

  /** Принять очередной чанк PCM (16 кГц mono). */
  push(pcm: Float32Array): void {
    if (this.closed || pcm.length === 0) return
    this.audio.push(pcm)
    const now = Date.now()
    if (now - this.lastLevelAt >= LEVEL_THROTTLE_MS) {
      this.lastLevelAt = now
      this.deps.emit({ type: 'level', value: Math.min(1, rms(pcm) * 4) })
    }
    if (!this.deps.vad || this.vadFailed) return
    this.vadChain = this.vadChain.then(() => this.drainVad()).catch(e => {
      this.failVad(e)
    })
  }

  /** Прогоняет все доступные полные кадры через VAD. */
  private async drainVad(): Promise<void> {
    const vad = this.deps.vad
    const segmenter = this.segmenter
    if (!vad || !segmenter || this.cancelled) return
    for (;;) {
      if (this.audio.length - this.consumedSamples < VAD_FRAME_SAMPLES) return
      const frameStart = this.consumedSamples
      const frame = this.audio.slice(frameStart, frameStart + VAD_FRAME_SAMPLES)
      this.consumedSamples += VAD_FRAME_SAMPLES
      const prob = await vad.process(frame)
      if (this.cancelled) return
      const events = segmenter.push([prob], frameStart)
      this.handleVadEvents(events)
      this.maybeSchedulePartial()
    }
  }

  private handleVadEvents(events: ReturnType<VoiceActivitySegmenter['push']>): void {
    for (const ev of events) {
      if (ev.type === 'speech-start') {
        this.activeSegmentId++
        this.deps.emit({ type: 'speech', active: true })
      } else if (ev.type === 'speech-end') {
        const segId = this.activeSegmentId
        // Сегмент закрыт: поздние partial для него уже неактуальны.
        this.activeSegmentId++
        this.resetPreviewForNewSegment()
        this.deps.emit({ type: 'speech', active: false })
        this.enqueueFinal(ev.segment, segId)
      } else if (ev.type === 'segment-max') {
        // Принудительный разрез длинного сегмента: речь продолжается,
        // поэтому speech:false не шлём — только закрываем кусок и начинаем
        // накапливать предпросмотр следующего.
        const segId = this.activeSegmentId
        this.activeSegmentId++
        this.resetPreviewForNewSegment()
        this.enqueueFinal(ev.segment, segId)
      }
    }
  }

  /** Закрывает предпросмотр сегмента: дальше текст придёт финалом. */
  private resetPreviewForNewSegment(): void {
    this.segPartialId = -1
    this.segCommittedText = ''
    this.segCommittedUntil = 0
    if (this.partialText) {
      this.partialText = ''
      this.deps.emit({ type: 'partial', text: '' })
    }
  }

  private maybeSchedulePartial(): void {
    const segmenter = this.segmenter
    if (!segmenter || !this.deps.live || !this.deps.allowPartial) return
    if (this.partialInFlight) return
    // Финал важнее предпросмотра: пока он в очереди, воркер не занимаем.
    if (this.finalBusy > 0) return
    if (!segmenter.isSpeaking) return
    const now = Date.now()
    if (now - this.lastPartialAt < this.partialIntervalMs) return
    const start = segmenter.activeSegmentStart
    const end = segmenter.activeSegmentEnd
    if (start === null || end === null) return
    // Обрывок короче 0.6 с — это половина слова, показывать нечего.
    if (end - start < this.minPartialSamples) return

    const segId = this.activeSegmentId
    if (this.segPartialId !== segId) {
      this.segPartialId = segId
      this.segCommittedText = ''
      this.segCommittedUntil = start
    }
    this.lastPartialAt = now
    this.partialInFlight = true
    const mode = this.deps.textMode ?? 'clean'
    void (async () => {
      try {
        let committed = this.segCommittedText
        let pendingFrom = Math.max(start, this.segCommittedUntil, 0)
        // Хвост перерос окно — фиксируем его начало один раз и больше не
        // пересчитываем: длинная речь не теряет начало и не грузит воркер.
        if (end - pendingFrom > this.maxPartialSamples) {
          const cut = this.commitCut(pendingFrom, end)
          if (cut - pendingFrom >= MIN_SEGMENT_SAMPLES) {
            // Пока фиксируем начало хвоста, пользователь может закрыть запись —
            // ждать этот инференс при остановке не нужно.
            if (this.closed) return
            const headRaw = await this.deps.transcribe(this.audio.slice(pendingFrom, cut), 'partial')
            if (this.cancelled || this.closed || segId !== this.activeSegmentId) return
            const headText = normalizeTranscript(headRaw, mode)
            if (headText) committed = joinSegments([committed, headText])
            this.segCommittedText = committed
            this.segCommittedUntil = cut
          }
          pendingFrom = this.segCommittedUntil
        }
        let tailText = ''
        const tailLen = end - pendingFrom
        if (tailLen >= this.minPartialSamples) {
          const raw = await this.deps.transcribe(this.audio.slice(pendingFrom, end), 'partial')
          if (this.cancelled || this.closed || segId !== this.activeSegmentId) return
          tailText = normalizeTranscript(raw, mode)
        }
        const combined = joinSegments([committed, tailText])
        if (!combined) return
        if (combined === this.partialText) return
        this.partialText = combined
        this.deps.emit({ type: 'partial', text: combined })
      } catch {
        /* предпросмотр не критичен: итог всё равно придёт финалом */
      } finally {
        this.partialInFlight = false
      }
    })()
  }

  /**
   * Точка фиксации начала хвоста.
   *
   * Режем не «где получится», а фиксированными блоками по окну хвоста:
   * граница всегда кратна maxPartialSamples от начала сегмента, поэтому
   * длина перераспознаваемого хвоста монотонно растёт, а не скачет.
   * Внутри блока ищем тихое место (резать посреди слова нельзя — модель
   * теряет слог), но двигаемся только вперёд и не больше чем на половину
   * блока, чтобы окно не расползлось.
   */
  private commitCut(pendingFrom: number, end: number): number {
    const target = end - this.maxPartialSamples
    const maxAdvance = Math.max(MIN_SEGMENT_SAMPLES, Math.round(this.maxPartialSamples / 2))
    const limit = Math.max(pendingFrom, Math.min(target, pendingFrom + maxAdvance))
    if (limit - pendingFrom < MIN_SEGMENT_SAMPLES) return pendingFrom
    return this.quietCut(pendingFrom, limit, end)
  }

  /**
   * Ищет тихое место рядом с желаемой точкой разреза: резать речь посреди
   * слова нельзя — модель теряет слог на границе.
   */
  private quietCut(from: number, target: number, end: number): number {
    const win = Math.round(CUT_WINDOW_SEC * 16000)
    const span = Math.round(CUT_SEARCH_SEC * 16000)
    const limit = Math.max(from + win, Math.min(target, end))
    const lo = Math.max(from, limit - span)
    let bestPos = limit
    let bestEnergy = Infinity
    for (let pos = lo; pos + win <= limit; pos += win) {
      const energy = rms(this.audio.slice(pos, pos + win))
      if (energy < bestEnergy) {
        bestEnergy = energy
        bestPos = pos + win
      }
    }
    return bestPos
  }

  /** Ставит финальное распознавание сегмента в последовательную очередь. */
  private enqueueFinal(segment: VadSegment, segId: number): void {
    const from = Math.max(0, segment.start - this.padSamples)
    const to = Math.min(this.audio.length, segment.end + this.padSamples)
    if (to - from < MIN_SEGMENT_SAMPLES) return // < 0.1 c — не речь
    const pcm = this.audio.slice(from, to)
    this.finalJobs++
    this.finalBusy++
    this.finalChain = this.finalChain
      .then(async () => {
        if (this.cancelled) return
        try {
          const raw = await this.deps.transcribe(pcm, 'final')
          if (this.cancelled) return
          const text = normalizeTranscript(raw, this.deps.textMode ?? 'clean')
          if (!text) return
          this.finals.push(text)
          const index = this.finalCount++
          // Предпросмотр этого сегмента уже закрыт при speech-end/segment-max;
          // предпросмотр НОВОГО сегмента (если речь уже продолжается) не трогаем.
          if (segId === this.activeSegmentId && this.partialText) {
            this.partialText = ''
            this.deps.emit({ type: 'partial', text: '' })
          }
          this.deps.emit({ type: 'final', text, index })
        } catch (e) {
          this.lastError = e instanceof Error ? e.message : String(e)
          this.deps.emit({ type: 'error', message: this.lastError })
        }
      })
      .finally(() => {
        this.finalBusy--
      })
  }

  /** VAD упал (нет модели, ошибка ONNX) — деградируем до «одним куском». */
  private failVad(e: unknown): void {
    if (this.vadFailed) return
    this.vadFailed = true
    const message = e instanceof Error ? e.message : String(e)
    console.warn('[voice-stream] VAD недоступен, распознаем одним куском:', message)
  }

  /** Остановка записи: финализирует хвост и возвращает весь итоговый текст. */
  async stop(): Promise<string> {
    if (this.closed) {
      await this.finalChain
      return joinSegments(this.finals)
    }
    this.closed = true
    try {
      await this.vadChain
      const segmenter = this.segmenter
      if (segmenter && !this.vadFailed) {
        const events = segmenter.flush(this.audio.length)
        this.handleVadEvents(events)
      }
      // VAD выключен/упал и финалов нет — распознаём всю запись одним куском.
      if (this.finalJobs === 0 && this.audio.length > 0) {
        const pcm = this.audio.slice(0, this.audio.length)
        if (pcm.length >= MIN_SEGMENT_SAMPLES) {
          this.finalJobs++
          this.finalBusy++
          this.finalChain = this.finalChain
            .then(async () => {
              if (this.cancelled) return
              try {
                const raw = await this.deps.transcribe(pcm, 'final')
                if (this.cancelled) return
                const text = normalizeTranscript(raw, this.deps.textMode ?? 'clean')
                if (text) {
                  this.finals.push(text)
                  this.deps.emit({ type: 'final', text, index: this.finalCount++ })
                }
              } catch (e) {
                this.lastError = e instanceof Error ? e.message : String(e)
                this.deps.emit({ type: 'error', message: this.lastError })
              }
            })
            .finally(() => {
              this.finalBusy--
            })
        }
      }
      await this.finalChain
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
    }
    this.partialText = ''
    return joinSegments(this.finals)
  }

  /** Последняя ошибка распознавания сегмента (null — ошибок не было). */
  get error(): string | null {
    return this.lastError
  }

  /** Отмена: ничего не распознаём, события не шлём. */
  cancel(): void {
    this.cancelled = true
    this.closed = true
    this.finals = []
    this.partialText = ''
  }
}

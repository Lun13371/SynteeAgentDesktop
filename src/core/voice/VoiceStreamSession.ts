/**
 * Живая сессия распознавания (потоковый режим).
 *
 * Renderer шлёт PCM-чанки 16 кГц mono, сессия:
 *  1. гоняет Silero VAD по кадрам 32 мс (последовательно, с сохранением
 *     состояния воркера);
 *  2. по паузам режет речь на сегменты (VoiceActivitySegmenter);
 *  3. законченный сегмент отправляет в движок и отдаёт `final`;
 *  4. пока речь продолжается — раз в ~0.9 с перераспознаёт текущий
 *     незакрытый сегмент и отдаёт `partial` (предварительный текст).
 *
 * Предварительный текст никогда не попадает в итог: итог собирается только
 * из `final`-сегментов. Если VAD выключен, сессия копит всё аудио и
 * распознаёт его одним куском на stop().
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
  /** Поддерживает ли провайдер дешёвые частичные распознавания. */
  allowPartial: boolean
  textMode?: VoiceTextMode
  minSilenceMs?: number
  partialIntervalMs?: number
  /** Максимум секунд текущего сегмента для partial (хвост сегмента). */
  maxPartialSec?: number
  /** Сколько тишины по краям добавить к финальному сегменту. */
  edgePadMs?: number
}

const LEVEL_THROTTLE_MS = 80

export class VoiceStreamSession {
  private readonly audio = new SampleBuffer()
  private readonly segmenter: VoiceActivitySegmenter | null
  private readonly partialIntervalMs: number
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
  private partialText = ''
  private lastError: string | null = null

  constructor(private readonly deps: StreamSessionDeps) {
    this.segmenter = deps.vad
      ? new VoiceActivitySegmenter({ minSilenceMs: deps.minSilenceMs ?? 450 })
      : null
    this.partialIntervalMs = deps.partialIntervalMs ?? 900
    this.maxPartialSamples = Math.round((deps.maxPartialSec ?? 12) * 16000)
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
        this.deps.emit({ type: 'speech', active: false })
        this.enqueueFinal(ev.segment)
      } else if (ev.type === 'segment-max') {
        // Принудительный разрез длинного сегмента: речь продолжается,
        // поэтому speech:false не шлём — только закрываем кусок.
        this.enqueueFinal(ev.segment)
        this.activeSegmentId++
      }
    }
  }

  private maybeSchedulePartial(): void {
    const segmenter = this.segmenter
    if (!segmenter || !this.deps.live || !this.deps.allowPartial) return
    if (this.partialInFlight) return
    if (!segmenter.isSpeaking) return
    const now = Date.now()
    if (now - this.lastPartialAt < this.partialIntervalMs) return
    const start = segmenter.activeSegmentStart
    const end = segmenter.activeSegmentEnd
    if (start === null || end === null || end - start < 3200) return
    const from = Math.max(start, end - this.maxPartialSamples)
    const pcm = this.audio.slice(from, end)
    if (pcm.length < 3200) return
    this.lastPartialAt = now
    this.partialInFlight = true
    const segmentId = this.activeSegmentId
    void this.deps
      .transcribe(pcm, 'partial')
      .then(text => {
        if (this.cancelled || this.closed) return
        // Сегмент уже закрылся/сменился — предпросмотр устарел.
        if (segmentId !== this.activeSegmentId) return
        const norm = normalizeTranscript(text, this.deps.textMode ?? 'clean')
        if (!norm) return
        this.partialText = norm
        this.deps.emit({ type: 'partial', text: norm })
      })
      .catch(() => { /* предпросмотр не критичен */ })
      .finally(() => {
        this.partialInFlight = false
      })
  }

  /** Ставит финальное распознавание сегмента в последовательную очередь. */
  private enqueueFinal(segment: VadSegment): void {
    const from = Math.max(0, segment.start - this.padSamples)
    const to = Math.min(this.audio.length, segment.end + this.padSamples)
    if (to - from < 1600) return // < 0.1 c — не речь
    const pcm = this.audio.slice(from, to)
    this.finalJobs++
    this.finalChain = this.finalChain.then(async () => {
      if (this.cancelled) return
      try {
        const raw = await this.deps.transcribe(pcm, 'final')
        if (this.cancelled) return
        const text = normalizeTranscript(raw, this.deps.textMode ?? 'clean')
        if (!text) return
        this.finals.push(text)
        const index = this.finalCount++
        this.partialText = ''
        this.deps.emit({ type: 'partial', text: '' })
        this.deps.emit({ type: 'final', text, index })
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e)
        this.deps.emit({ type: 'error', message: this.lastError })
      }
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
        if (pcm.length >= 1600) {
          this.finalChain = this.finalChain.then(async () => {
            if (this.cancelled) return
            try {
              const raw = await this.deps.transcribe(pcm, 'final')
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
        }
      }
      await this.finalChain
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
    }
    this.partialText = ''
    return joinSegments(this.finals)
  }

  /** Отмена: ничего не распознаём, события не шлём. */
  cancel(): void {
    this.cancelled = true
    this.closed = true
    this.finals = []
  }
}

/**
 * Детектор речи (state machine поверх вероятностей Silero VAD).
 *
 * Чистая логика без ONNX/Electron — поэтому её можно гонять в юнит-тестах:
 * на вход идут вероятности кадров, на выход — события начала/конца сегментов
 * речи в отсчётах 16 кГц.
 *
 * Зачем: длинную диктовку нельзя отдавать в модель одним куском (GigaAM
 * принимает до 30 с, Whisper галлюцинирует на паузах), а по паузам её можно
 * распознавать по частям — пока пользователь говорит следующую фразу.
 */
import { VAD_FRAME_SAMPLES, VAD_THRESHOLD, VOICE_SAMPLE_RATE } from '../../shared/voice'

export interface VadSegment {
  /** Первый сэмпл сегмента (включая pre-roll), 16 кГц. */
  start: number
  /** Сэмпл сразу после последнего речевого кадра. */
  end: number
}

export type VadEvent =
  | { type: 'speech-start'; sample: number }
  | { type: 'speech-end'; segment: VadSegment }
  | { type: 'segment-max'; segment: VadSegment }

export interface VadSegmenterOptions {
  /** Порог вероятности речи. */
  threshold?: number
  /** Минимальная длительность речи, чтобы сегмент считался речью. */
  minSpeechMs?: number
  /** Длительность тишины, после которой сегмент закрывается. */
  minSilenceMs?: number
  /** Сколько аудио ДО начала речи добавить в сегмент (защита от срезанных слогов). */
  preRollMs?: number
  /** Принудительный разрез длинного сегмента (лимит модели). */
  maxSegmentMs?: number
  frameMs?: number
}

const DEFAULTS: Required<VadSegmenterOptions> = {
  threshold: VAD_THRESHOLD,
  minSpeechMs: 160,
  minSilenceMs: 450,
  preRollMs: 250,
  maxSegmentMs: 20_000,
  frameMs: 32,
}

export class VoiceActivitySegmenter {
  private readonly o: Required<VadSegmenterOptions>
  private readonly frameSamples: number
  private speaking = false
  private segmentStart = 0
  private lastSpeechEnd = 0
  private speechSamples = 0
  private silenceFrames = 0

  constructor(opts: VadSegmenterOptions = {}) {
    this.o = { ...DEFAULTS, ...opts }
    this.frameSamples = Math.round((this.o.frameMs / 1000) * VOICE_SAMPLE_RATE) || VAD_FRAME_SAMPLES
  }

  /** Идёт ли сейчас речевой сегмент. */
  get isSpeaking(): boolean {
    return this.speaking
  }

  /** Начало текущего сегмента речи (для предварительного распознавания). */
  get activeSegmentStart(): number | null {
    return this.speaking ? this.segmentStart : null
  }

  /** Последний речевой кадр текущего сегмента (без хвостовой тишины). */
  get activeSegmentEnd(): number | null {
    return this.speaking ? this.lastSpeechEnd : null
  }

  /**
   * Скармливает вероятности очередных кадров.
   * @param probs вероятности речи по кадрам (≥ threshold — речь)
   * @param firstFrameSample абсолютный номер первого сэмпла первого кадра
   */
  push(probs: Float32Array | number[], firstFrameSample: number): VadEvent[] {
    const events: VadEvent[] = []
    const frameMs = this.o.frameMs
    const minSpeechSamples = (this.o.minSpeechMs / 1000) * VOICE_SAMPLE_RATE
    const minSilenceFrames = Math.max(1, Math.ceil(this.o.minSilenceMs / frameMs))
    const preRollSamples = Math.round((this.o.preRollMs / 1000) * VOICE_SAMPLE_RATE)
    const maxSegmentSamples = (this.o.maxSegmentMs / 1000) * VOICE_SAMPLE_RATE

    for (let i = 0; i < probs.length; i++) {
      const p = probs[i]
      const frameStart = firstFrameSample + i * this.frameSamples
      const frameEnd = frameStart + this.frameSamples

      if (p >= this.o.threshold) {
        if (!this.speaking) {
          this.speaking = true
          this.segmentStart = Math.max(0, frameStart - preRollSamples)
          this.speechSamples = 0
          this.silenceFrames = 0
          events.push({ type: 'speech-start', sample: this.segmentStart })
        }
        this.lastSpeechEnd = frameEnd
        this.speechSamples += this.frameSamples
        this.silenceFrames = 0
      } else if (this.speaking) {
        this.silenceFrames++
        if (this.silenceFrames >= minSilenceFrames) {
          const end = this.lastSpeechEnd
          const isRealSpeech = this.speechSamples >= minSpeechSamples
          this.speaking = false
          this.silenceFrames = 0
          this.speechSamples = 0
          if (isRealSpeech && end > this.segmentStart) {
            events.push({ type: 'speech-end', segment: { start: this.segmentStart, end } })
          }
        }
      }

      if (this.speaking && frameEnd - this.segmentStart >= maxSegmentSamples) {
        // Слишком длинная непрерывная речь — режем, чтобы не превысить лимит
        // модели (GigaAM: 30 с), и продолжаем сегмент с текущей позиции.
        events.push({ type: 'segment-max', segment: { start: this.segmentStart, end: frameEnd } })
        this.segmentStart = frameEnd
        this.speechSamples = 0
        this.silenceFrames = 0
        this.lastSpeechEnd = frameEnd
      }
    }
    return events
  }

  /** Завершает запись: закрывает незакрытый сегмент речи. */
  flush(endSample: number): VadEvent[] {
    if (!this.speaking) return []
    const end = Math.max(this.segmentStart, Math.min(this.lastSpeechEnd || endSample, endSample))
    const isRealSpeech = this.speechSamples >= (this.o.minSpeechMs / 1000) * VOICE_SAMPLE_RATE
    this.speaking = false
    this.silenceFrames = 0
    this.speechSamples = 0
    if (isRealSpeech && end > this.segmentStart) {
      return [{ type: 'speech-end', segment: { start: this.segmentStart, end } }]
    }
    return []
  }
}

/**
 * Голосовой ввод: общие типы и константы для main / preload / renderer.
 *
 * Здесь нет ни Electron, ни React — только доменные формы данных, чтобы
 * один и тот же контракт использовали ядро движка (src/core/voice), IPC-слой
 * и интерфейс. Меняется модель или провайдер — интерфейс не трогаем.
 */

/** Провайдер распознавания. 'local' — ONNX-модели на устройстве. */
export type SttProviderId = 'local' | 'groq' | 'api'

/** Идентификаторы моделей, которые умеет ставить менеджер моделей. */
export type VoiceModelId = 'gigaam-v4-ctc-int8' | 'whisper-tiny' | 'whisper-base' | 'silero-vad'

/** Тип модели: локальный ASR, Whisper через transformers.js, VAD. */
export type VoiceModelKind = 'gigaam-ctc' | 'whisper' | 'vad'

/** Язык распознавания. 'auto' — определить по аудио (только Whisper/API). */
export type VoiceLanguage = 'ru' | 'en' | 'auto'

/**
 * Режим обработки текста:
 *  - 'verbatim' — как распознано;
 *  - 'clean' — нормализация пробелов/пунктуации и защита от галлюцинаций.
 */
export type VoiceTextMode = 'verbatim' | 'clean'

export interface VoiceSettingsShape {
  sttProvider: SttProviderId
  /** Модель локального движка (игнорируется для облачных провайдеров). */
  sttLocalModel: VoiceModelId
  sttLanguage: VoiceLanguage
  /** Живое распознавание: предварительный текст во время речи. */
  sttLive: boolean
  /** Определение речи (Silero VAD): сегментация по паузам. */
  sttVad: boolean
  /** Авто-стоп после паузы, мс. 0 — выключено. */
  sttAutoStopMs: number
  sttTextMode: VoiceTextMode
  /** OpenAI-совместимый STT: базовый URL, ключ, имя модели. */
  sttApiBaseUrl: string
  sttApiKey: string
  sttApiModel: string
  /** Groq API key (легаси-ключ провайдера 'groq'). */
  groqApiKey: string
}

export interface VoiceModelInfo {
  id: VoiceModelId
  label: string
  description: string
  kind: VoiceModelKind
  languages: string[]
  /** Человекочитаемый размер, напр. "~242 МБ". */
  sizeLabel: string
  /** Точный размер на диске в байтах (если известен). */
  sizeBytes: number
  installed: boolean
}

export type VoiceProgressStage =
  | 'download'
  | 'verify'
  | 'load'
  | 'transcribe'
  | 'done'
  | 'error'
  | 'remove'

export interface VoiceProgressEvent {
  stage: VoiceProgressStage
  modelId?: VoiceModelId
  /** 0…100 для стадий download/verify. */
  progress?: number
  message?: string
}

/** События живой сессии распознавания (main → renderer). */
export type VoiceStreamEvent =
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string; index: number }
  | { type: 'speech'; active: boolean }
  | { type: 'level'; value: number }
  | { type: 'error'; message: string }

export interface TranscribeResult {
  text: string
  provider: SttProviderId
  /** id модели или имя модели API. */
  model: string
  /** Время инференса, мс. */
  ms: number
}

/** Значения по умолчанию для новых настроек голосового ввода. */
export const VOICE_SETTINGS_DEFAULTS: VoiceSettingsShape = {
  sttProvider: 'local',
  sttLocalModel: 'gigaam-v4-ctc-int8',
  sttLanguage: 'ru',
  sttLive: true,
  sttVad: true,
  sttAutoStopMs: 0,
  sttTextMode: 'clean',
  sttApiBaseUrl: '',
  sttApiKey: '',
  sttApiModel: '',
  groqApiKey: '',
}

/** Порог вероятности речи у VAD. */
export const VAD_THRESHOLD = 0.5
/** Длина кадра VAD: 512 сэмплов = 32 мс при 16 кГц (контракт Silero v5/v6). */
export const VAD_FRAME_SAMPLES = 512
/** Контекст Silero v5/v6 — 64 сэмпла перед кадром (итого 576 на входе). */
export const VAD_CONTEXT_SAMPLES = 64
export const VOICE_SAMPLE_RATE = 16000

/**
 * Разбор события прогресса для индикаторов в интерфейсе.
 *
 * Вынесено из хука в чистую функцию, потому что здесь уже был баг: событие
 * `load` со 100 % («модель готова») включало индикатор загрузки, а живая
 * сессия распознаёт молча (без `done`) — бейдж «GigaAM готова» висел вечно.
 * Правило: 100 % любой стадии всегда выключает индикатор загрузки, а
 * сообщение прогресса гаснет само через clearAfterMs.
 */
export interface VoiceProgressEffect {
  /** true/false — переключить индикатор загрузки модели; null — не трогать. */
  modelLoading: boolean | null
  /** Через сколько мс скрыть сообщение прогресса; null — общий страховочный таймаут. */
  clearAfterMs: number | null
}

export function describeVoiceProgress(p: { stage: string; progress?: number }): VoiceProgressEffect {
  const percent = typeof p.progress === 'number' ? p.progress : null
  const complete = percent === 100
  switch (p.stage) {
    case 'download':
    case 'verify':
      return { modelLoading: !complete, clearAfterMs: 600 }
    case 'load':
      return { modelLoading: !complete, clearAfterMs: complete ? 600 : null }
    case 'transcribe':
      return { modelLoading: false, clearAfterMs: null }
    case 'done':
      return { modelLoading: false, clearAfterMs: 600 }
    case 'error':
      return { modelLoading: false, clearAfterMs: 2500 }
    case 'remove':
      return { modelLoading: false, clearAfterMs: 1500 }
    default:
      return { modelLoading: null, clearAfterMs: null }
  }
}

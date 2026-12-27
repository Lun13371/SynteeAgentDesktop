/**
 * Каталог моделей голосового ввода.
 *
 * Каждая модель описана декларативно: файлы, URL (с закреплённой ревизией),
 * ожидаемый размер и sha256. Менеджер моделей (modelManager.ts) по этому
 * описанию проверяет установку, качает и удаляет. Новая модель — это запись
 * здесь + провайдер, интерфейс и IPC не меняются.
 */
import type { VoiceModelId, VoiceModelKind } from '../../shared/voice'

export interface VoiceModelFile {
  /** Имя файла внутри каталога модели. */
  name: string
  url: string
  size: number
  sha256: string
}

export interface VoiceModelSpec {
  id: VoiceModelId
  label: string
  description: string
  kind: VoiceModelKind
  languages: string[]
  sizeLabel: string
  /** Для локальных ONNX-моделей: файлы для скачивания. */
  files?: VoiceModelFile[]
  /** Для Whisper (transformers.js): репозиторий HF. */
  hfRepo?: string
}

// GigaAM-v4 CTC E2E INT8 (Sber, MIT). Ревизия закреплена: файлы неизменны,
// sha256 совпадают с опубликованными в sherpa-onnx / самой карточкой модели.
const GIGAAM_REV = 'd39e2a200f596315acef7003d246b65a73e9a327'
const GIGAAM_BASE = `https://huggingface.co/ai-babai/gigaam-v4-onnx/resolve/${GIGAAM_REV}/ctc-e2e`

// Silero VAD v6.3 (MIT). Тег закреплён; 576-сэмпловый вход (64 контекста + 512).
const SILERO_URL =
  'https://raw.githubusercontent.com/snakers4/silero-vad/v6.3/src/silero_vad/data/silero_vad.onnx'

export const VOICE_MODELS: Record<VoiceModelId, VoiceModelSpec> = {
  'gigaam-v4-ctc-int8': {
    id: 'gigaam-v4-ctc-int8',
    label: 'GigaAM v4 CTC E2E (INT8)',
    description:
      'Русский и английский, пунктуация и заглавные буквы, числа. Работает на CPU, офлайн.',
    kind: 'gigaam-ctc',
    languages: ['ru', 'en'],
    sizeLabel: '~242 МБ',
    files: [
      {
        name: 'model.int8.onnx',
        url: `${GIGAAM_BASE}/model.int8.onnx`,
        size: 242080937,
        sha256: '0f61ec8ca69517cb68e24531c5000053b80ab84cf7071cc294571edfae493462',
      },
      {
        name: 'preprocessor.onnx',
        url: `${GIGAAM_BASE}/preprocessor.onnx`,
        size: 456066,
        sha256: '16766f24ee0b35f680854a1798e65dfc011fe818094b3e29c9fc3a86871d3a7b',
      },
      {
        name: 'tokens.txt',
        url: `${GIGAAM_BASE}/tokens.txt`,
        size: 843,
        sha256: 'c6a37fab667d53c37e66835c90083808daa116c3993c5e93ce518b5a3896de6e',
      },
    ],
  },
  'whisper-tiny': {
    id: 'whisper-tiny',
    label: 'Whisper Tiny (локальный)',
    description: 'Мультиязычный, самый лёгкий и быстрый. Точность на русском ниже GigaAM.',
    kind: 'whisper',
    languages: ['multi'],
    sizeLabel: '~150 МБ',
    hfRepo: 'Xenova/whisper-tiny',
  },
  'whisper-base': {
    id: 'whisper-base',
    label: 'Whisper Base (локальный)',
    description: 'Мультиязычный, точнее Tiny, заметно тяжелее и медленнее.',
    kind: 'whisper',
    languages: ['multi'],
    sizeLabel: '~290 МБ',
    hfRepo: 'Xenova/whisper-base',
  },
  'silero-vad': {
    id: 'silero-vad',
    label: 'Silero VAD v6.3',
    description: 'Определение речи: отделяет голос от тишины и шума, режет диктовку по паузам.',
    kind: 'vad',
    languages: ['any'],
    sizeLabel: '~2 МБ',
    files: [
      {
        name: 'silero_vad.onnx',
        url: SILERO_URL,
        size: 2204103,
        sha256: 'f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31',
      },
    ],
  },
}

/** Модели, которые пользователь выбирает как движок распознавания. */
export const SELECTABLE_MODEL_IDS: VoiceModelId[] = [
  'gigaam-v4-ctc-int8',
  'whisper-tiny',
  'whisper-base',
]

/** Все модели, которые показывает менеджер моделей. */
export const ALL_MODEL_IDS: VoiceModelId[] = [...SELECTABLE_MODEL_IDS, 'silero-vad']

export const VAD_MODEL_ID: VoiceModelId = 'silero-vad'
export const DEFAULT_MODEL_ID: VoiceModelId = 'gigaam-v4-ctc-int8'

export function isVoiceModelId(value: unknown): value is VoiceModelId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(VOICE_MODELS, value)
}

export function getModelSpec(id: VoiceModelId): VoiceModelSpec {
  return VOICE_MODELS[id]
}

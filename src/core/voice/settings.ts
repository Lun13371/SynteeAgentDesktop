/**
 * Разбор настроек голосового ввода из хранилища (electron-store).
 *
 * Здесь же — миграция старых ключей: раньше были только `sttProvider`
 * ('local' | 'groq') и `sttModelSize` ('tiny' | 'base'). Пользовательские
 * конфиги с этими полями продолжают работать без ручной правки.
 */
import type {
  SttProviderId,
  VoiceLanguage,
  VoiceModelId,
  VoiceTextMode,
} from '../../shared/voice'
import { VOICE_SETTINGS_DEFAULTS } from '../../shared/voice'
import { DEFAULT_MODEL_ID, isVoiceModelId, VOICE_MODELS } from './modelCatalog'
import { customApiConfig, groqConfig, type ApiSttConfig } from './providers/apiProvider'

export interface ResolvedVoiceSettings {
  provider: SttProviderId
  modelId: VoiceModelId
  language: VoiceLanguage
  live: boolean
  vadEnabled: boolean
  autoStopMs: number
  textMode: VoiceTextMode
  /** Конфиг облачного провайдера или null, если выбран локальный. */
  api: ApiSttConfig | null
}

const PROVIDERS: SttProviderId[] = ['local', 'groq', 'api']
const LANGUAGES: VoiceLanguage[] = ['ru', 'en', 'auto']

function asString(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

export function resolveVoiceSettings(raw: Record<string, unknown>): ResolvedVoiceSettings {
  const provider = PROVIDERS.includes(raw.sttProvider as SttProviderId)
    ? (raw.sttProvider as SttProviderId)
    : VOICE_SETTINGS_DEFAULTS.sttProvider

  // Модель: новый ключ sttLocalModel → легаси sttModelSize → дефолт.
  // ВАЖНО: `sttModel` занят ролью ИИ (назначение модели для speech-to-text в
  // AIClient), поэтому ключ голосового ввода называется sttLocalModel.
  let modelId: VoiceModelId = DEFAULT_MODEL_ID
  if (isVoiceModelId(raw.sttLocalModel) && VOICE_MODELS[raw.sttLocalModel].kind !== 'vad') {
    modelId = raw.sttLocalModel
  } else if (raw.sttModelSize === 'base') {
    modelId = 'whisper-base'
  } else if (raw.sttModelSize === 'tiny') {
    modelId = 'whisper-tiny'
  }

  const language = LANGUAGES.includes(raw.sttLanguage as VoiceLanguage)
    ? (raw.sttLanguage as VoiceLanguage)
    : VOICE_SETTINGS_DEFAULTS.sttLanguage

  const textMode: VoiceTextMode = raw.sttTextMode === 'verbatim' ? 'verbatim' : 'clean'
  const autoStopRaw = Number(raw.sttAutoStopMs)
  const autoStopMs = Number.isFinite(autoStopRaw) && autoStopRaw > 0 ? Math.round(autoStopRaw) : 0

  let api: ApiSttConfig | null = null
  if (provider === 'groq') {
    api = groqConfig(asString(raw.groqApiKey), asString(raw.sttApiModel), language === 'auto' ? undefined : language)
  } else if (provider === 'api') {
    api = customApiConfig(
      asString(raw.sttApiBaseUrl),
      asString(raw.sttApiKey),
      asString(raw.sttApiModel),
      language === 'auto' ? undefined : language,
    )
  }

  return {
    provider,
    modelId,
    language,
    live: raw.sttLive !== false,
    vadEnabled: raw.sttVad !== false,
    autoStopMs,
    textMode,
    api,
  }
}

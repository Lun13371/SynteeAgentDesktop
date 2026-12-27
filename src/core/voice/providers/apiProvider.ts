/**
 * Облачные STT-провайдеры с OpenAI-совместимым API.
 *
 * Один код на Groq и на любой собственный/сторонний сервер: различия только
 * в endpoint, ключе и имени модели — они приходят из настроек. Аудио
 * отправляется как WAV 16 кГц mono (Groq и большинство серверов сами
 * даунсэмплят при необходимости; WAV не требует кодировщика в приложении).
 */
import { encodeWav } from '../audio'

export interface ApiSttConfig {
  /** Полный URL транскрипции. */
  endpoint: string
  apiKey: string
  model: string
  language?: string
  /** Подсказка модели со словарём/контекстом (если сервер поддерживает). */
  prompt?: string
}

export const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions'
export const GROQ_DEFAULT_MODEL = 'whisper-large-v3'
export const CUSTOM_API_DEFAULT_MODEL = 'whisper-1'

/**
 * Приводит базовый URL из настроек к полному адресу транскрипции.
 * Понимает: `https://host/v1`, `https://host/openai/v1`, полный `/audio/transcriptions`.
 */
export function resolveApiEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  if (/\/audio\/transcriptions$/i.test(trimmed)) return trimmed
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/audio/transcriptions`
  return `${trimmed}/v1/audio/transcriptions`
}

export function groqConfig(apiKey: string, model?: string, language?: string): ApiSttConfig {
  return {
    endpoint: GROQ_ENDPOINT,
    apiKey,
    model: model?.trim() || GROQ_DEFAULT_MODEL,
    language,
  }
}

export function customApiConfig(
  baseUrl: string,
  apiKey: string,
  model: string,
  language?: string,
): ApiSttConfig | null {
  const endpoint = resolveApiEndpoint(baseUrl)
  if (!endpoint) return null
  return {
    endpoint,
    apiKey,
    model: model.trim() || CUSTOM_API_DEFAULT_MODEL,
    language,
  }
}

function friendlyHttpError(status: number, body: string, endpoint: string): string {
  const host = (() => {
    try { return new URL(endpoint).host } catch { return endpoint }
  })()
  const tail = body.trim().slice(0, 200)
  if (status === 401 || status === 403) return `Сервер ${host} отклонил ключ (${status}). Проверьте API-ключ в настройках.`
  if (status === 429) return `Лимит запросов ${host} исчерпан (429). Повторите позже или переключитесь на локальную модель.`
  if (status === 413) return `Аудио слишком большое для ${host} (413). Говорите короче или включите разбиение по паузам.`
  if (status >= 500) return `Ошибка сервера ${host} (${status}). Попробуйте позже.`
  return `Ошибка STT-сервера ${host} (${status}): ${tail}`
}

/** Транскрипция через OpenAI-совместимый endpoint. */
export async function transcribeViaApi(
  pcm: Float32Array,
  cfg: ApiSttConfig,
  opts: { timeoutMs?: number } = {},
): Promise<string> {
  if (!cfg.apiKey) throw new Error('Не указан API-ключ распознавания речи в настройках')
  if (!cfg.endpoint) throw new Error('Не указан адрес STT-сервера в настройках')
  const wav = encodeWav(pcm)
  const form = new FormData()
  form.append('file', new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' }), 'recording.wav')
  form.append('model', cfg.model)
  if (cfg.language && cfg.language !== 'auto') form.append('language', cfg.language)
  if (cfg.prompt) form.append('prompt', cfg.prompt)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 120_000)
  try {
    const resp = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body: form,
      signal: controller.signal,
    })
    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      throw new Error(friendlyHttpError(resp.status, text, cfg.endpoint))
    }
    const data = (await resp.json()) as { text?: string }
    return String(data.text ?? '').trim()
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new Error('STT-сервер не ответил вовремя (таймаут 120 с)')
    }
    throw e
  } finally {
    clearTimeout(timer)
  }
}

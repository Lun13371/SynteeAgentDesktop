import type { Provider } from '../../shared/types'

export type MediaKind = 'video' | 'audio'

/**
 * - `google` — native generateContent (inline_data)
 * - `openai` — api.openai.com chat completions с input_audio (+ modalities:['text'])
 * - `openai-compat` — OpenAI-совместимый /chat/completions, принимающий part'ы
 *   `video_url` и `input_audio` (так работает Syntee-Gateway).
 */
export type MediaTransport =
  | { type: 'google'; endpoint: string; maxBytes: number }
  | { type: 'openai'; endpoint: string; maxBytes: number }
  | { type: 'openai-compat'; endpoint: string; maxBytes: number }

/** Объявленные моделью input_modalities (админка Gateway / кэш моделей / каталог).
 * undefined = метаданных нет (неизвестно), [] = явно ничего не принимает. */
export interface MediaModelMetadata {
  inputs?: string[] | null
}

const GOOGLE_MAX_BYTES = 14 * 1024 * 1024 // base64 + JSON remains below Gemini's 20MB inline request limit
const COMPAT_AUDIO_MAX_BYTES = 25 * 1024 * 1024
// Gateway принимает inline-видео до 500 MiB, но клиент держит base64 и JSON в RAM,
// поэтому практический предел ниже; поднимите константу, если нужны файлы крупнее.
const COMPAT_VIDEO_MAX_BYTES = 100 * 1024 * 1024
const GATEWAY_TYPES = new Set(['syntee-gateway'])
/** Native-протоколы, которые не говорят на OpenAI chat completions. */
const OPENAI_COMPAT_EXCLUDED = new Set(['anthropic', 'openai-codex'])

function isGatewayProvider(provider: Provider): boolean {
  return GATEWAY_TYPES.has(provider.type) || provider.id === 'syntee-gateway'
}

/**
 * Fail closed: имя модели или «красивые» модальности сами по себе не доказывают
 * транспорт. Исключения — известные официальные API и OpenAI-совместимый прокси,
 * для которого модальность ЯВНО объявлена в метаданных модели (админка Gateway).
 */
export function resolveMediaTransport(provider: Provider, model: string, kind: MediaKind, meta: MediaModelMetadata = {}): MediaTransport {
  let url: URL
  try { url = new URL(provider.baseUrl) } catch { throw new Error('Unsupported media transport: provider needs an explicit official HTTPS API endpoint.') }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash || (url.port && url.port !== '443')) {
    throw new Error('Unsupported media transport: use an official HTTPS API endpoint without credentials, query or fragment.')
  }
  const path = url.pathname.replace(/\/+$/, '')
  const googleModel = model.replace(/^models\//, '')
  if (url.hostname === 'generativelanguage.googleapis.com' && ['', '/v1', '/v1beta', '/v1beta/openai', '/v1/openai'].includes(path) && /^gemini-(?:1\.5|2\.|3[.-])[a-zA-Z0-9.-]*$/.test(googleModel)) {
    return { type: 'google', endpoint: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(googleModel)}:generateContent`, maxBytes: GOOGLE_MAX_BYTES }
  }
  if (kind === 'audio' && url.hostname === 'api.openai.com' && ['', '/v1'].includes(path) && /^(?:gpt-4o(?:-mini)?-audio-preview(?:-\d{4}-\d{2}-\d{2})?|gpt-audio(?:-mini)?(?:-\d{4}-\d{2}-\d{2})?)$/.test(model)) {
    return { type: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', maxBytes: GOOGLE_MAX_BYTES }
  }

  // OpenAI-совместимый chat media. Syntee-Gateway документирует video_url/input_audio
  // на /v1/chat/completions (см. CHAT_MEDIA_SUPPORT.md) и сам фильтрует кандидатов по
  // input_modalities; сторонние прокси допускаются только по явной модальности модели.
  const gateway = isGatewayProvider(provider)
  if (gateway || !OPENAI_COMPAT_EXCLUDED.has(provider.type)) {
    const declared = meta.inputs?.map(v => v.toLowerCase())
    const has = (m: string): boolean => declared?.includes(m) ?? false
    // Видео — только по явной модальности (как и на стороне Gateway).
    // Аудио: у Gateway без метаданных разрешено (как в candidate_media_compatible), у прочих — только явно.
    const allowed = kind === 'video' ? has('video') : gateway ? declared === undefined || has('audio') : has('audio')
    if (allowed) {
      return {
        type: 'openai-compat',
        endpoint: `${url.origin}${path}/chat/completions`,
        maxBytes: kind === 'video' ? COMPAT_VIDEO_MAX_BYTES : COMPAT_AUDIO_MAX_BYTES,
      }
    }
    if (gateway) {
      throw new Error(declared === undefined
        ? `Model ${model} has no modality metadata from Syntee-Gateway yet. Refresh the model list and retry. No file was uploaded.`
        : `Model ${model} does not accept ${kind} input per Syntee-Gateway. Enable ${kind} input for this model or group in the gateway admin, refresh the model list, then retry. No file was uploaded.`)
    }
  }
  throw new Error(`Unsupported ${kind} transport for ${model} at ${url.hostname}. Use an assigned Gemini model at generativelanguage.googleapis.com${kind === 'audio' ? ' or a known OpenAI audio-chat model at api.openai.com (WAV/MP3 only)' : ''}. Proxy media formats are not assumed; no file was uploaded.`)
}

export interface AuxiliaryMediaInput {
  kind: MediaKind
  mime: string
  base64: string
  question?: string
  task?: 'analyze' | 'transcribe'
  signal?: AbortSignal
  timeoutMs?: number
}

/** Gateway отдаёт payload-free MediaValidationError — показываем только известные формулировки. */
async function gatewayErrorReason(response: { json: () => Promise<unknown> }): Promise<string> {
  try {
    const data = await response.json() as { detail?: { error?: { message?: string } }; error?: { message?: string } }
    const raw = data.detail?.error?.message ?? data.error?.message ?? ''
    if (typeof raw !== 'string' || raw.length > 200) return ''
    if (!/^(?:No provider in the model route supports|OpenAI chat input_audio supports only|Google |Unsupported |Invalid |Unknown |Media |Model )/.test(raw)) return ''
    return ` (${raw.replace(/[\r\n]+/g, ' ')})`
  } catch { return '' }
}

export async function requestMediaAnalysis(transport: MediaTransport, model: string, apiKey: string, input: AuxiliaryMediaInput): Promise<string> {
  if (transport.type !== 'google' && input.kind === 'audio' && !['audio/wav', 'audio/mpeg'].includes(input.mime)) {
    throw new Error(`${transport.type === 'openai' ? 'OpenAI audio chat' : 'Chat audio through an OpenAI-compatible endpoint'} accepts WAV/MP3 only. Convert this file first.`)
  }
  const prompt = input.task === 'transcribe'
    ? `Transcribe the speech in this audio faithfully in its original language. Mark unclear speech as [inaudible]; do not invent words.${input.question ? `\nAdditional instructions: ${input.question}` : ''}`
    : input.question?.trim() || (input.kind === 'video' ? 'Describe the events, visible details and audible content of this video. Do not invent details.' : 'Describe the speech, sounds and other audible content of this recording. Do not invent details.')
  const mediaPart = input.kind === 'video'
    ? { type: 'video_url', video_url: { url: `data:${input.mime};base64,${input.base64}` } }
    : { type: 'input_audio', input_audio: { data: input.base64, format: input.mime === 'audio/wav' ? 'wav' : 'mp3' } }
  const body = transport.type === 'google'
    ? { contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: input.mime, data: input.base64 } }] }] }
    : transport.type === 'openai'
      ? { model, modalities: ['text'], messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, mediaPart] }] }
      // Gateway: без `modalities` — native-конвертация Google отклоняет неизвестные параметры.
      : { model, stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, mediaPart] }] }
  const controller = new AbortController()
  const abort = (): void => controller.abort(input.signal?.reason)
  input.signal?.addEventListener('abort', abort, { once: true })
  if (input.signal?.aborted) abort()
  const slowVideo = transport.type === 'openai-compat' && input.kind === 'video'
  const defaultTimeoutMs = slowVideo ? 600_000 : 120_000
  const maxTimeoutMs = slowVideo ? 900_000 : 300_000
  const timeout = setTimeout(() => controller.abort(new Error('Media analysis timed out')), Math.min(Math.max(input.timeoutMs ?? defaultTimeoutMs, 1000), maxTimeoutMs))
  try {
    const response = await fetch(transport.endpoint, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...(transport.type === 'google' ? { 'x-goog-api-key': apiKey } : { Authorization: `Bearer ${apiKey}` }) },
      body: JSON.stringify(body),
    })
    if (!response.ok) {
      // Never echo arbitrary response bodies: a proxy/server can reflect credentials or the base64 payload.
      // Исключение — известные payload-free сообщения валидации Syntee-Gateway.
      const reason = transport.type === 'openai-compat' ? await gatewayErrorReason(response) : ''
      throw new Error(`Media provider returned HTTP ${response.status}${reason}. Check API access, assigned model and media limits.`)
    }
    const data = await response.json() as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> }; finishReason?: string }>
      promptFeedback?: { blockReason?: string }
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> | null } }>
    }
    const openAIContent = (): string | undefined => {
      const content = data.choices?.[0]?.message?.content
      if (typeof content === 'string') return content
      if (Array.isArray(content)) return content.map(part => part?.text ?? '').join('\n')
      return undefined
    }
    const text = transport.type === 'google'
      ? data.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text ?? '').join('\n')
      : openAIContent()
    if (!text?.trim()) throw new Error(`Media provider returned no text${data.promptFeedback?.blockReason ? ' (prompt blocked)' : ''}. The file may be unsupported or blocked.`)
    return text.trim()
  } catch (error) {
    if (controller.signal.aborted) throw new Error(input.signal?.aborted ? 'Media analysis cancelled.' : 'Media analysis timed out.')
    throw error
  } finally {
    clearTimeout(timeout)
    input.signal?.removeEventListener('abort', abort)
  }
}

import type { CodeToolResult } from './index'

export interface HttpFetchRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  maxBytes?: number
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024
const MAX_BYTES_CAP = 16 * 1024 * 1024

/**
 * HTTP for the QuickJS guest. Executed on the host so the sandbox still has
 * no Node/socket access of its own, while scripts get real fetch(url, init).
 * Local addresses (localhost, LAN dev servers) are intentionally allowed.
 */
export async function fetchHttp(request: HttpFetchRequest, signal?: AbortSignal): Promise<CodeToolResult> {
  const rawUrl = typeof request?.url === 'string' ? request.url.trim() : ''
  let parsed: URL
  try { parsed = new URL(rawUrl) } catch {
    return { success: false, output: '', error: `Invalid URL for fetch: "${rawUrl}"`, errorCode: 'INVALID_URL', executed: false }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { success: false, output: '', error: `Unsupported protocol "${parsed.protocol}". Only http: and https: are supported.`, errorCode: 'INVALID_URL', executed: false }
  }
  if (signal?.aborted) return { success: false, output: '', error: 'fetch aborted', errorCode: 'ABORTED' }

  const method = String(request.method || 'GET').toUpperCase()
  const headers: Record<string, string> = {}
  if (request.headers && typeof request.headers === 'object' && !Array.isArray(request.headers)) {
    for (const [key, value] of Object.entries(request.headers)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') headers[key] = String(value)
    }
  }
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, Number(request.timeoutMs) || DEFAULT_TIMEOUT_MS))
  const maxBytes = Math.min(MAX_BYTES_CAP, Math.max(1_024, Number(request.maxBytes) || DEFAULT_MAX_BYTES))
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  const body = method === 'GET' || method === 'HEAD' || request.body === undefined || request.body === null
    ? undefined
    : typeof request.body === 'string' ? request.body : String(request.body)

  try {
    const response = await fetch(parsed.toString(), { method, headers, body, redirect: 'follow', signal: combined })
    const responseHeaders: Record<string, string> = {}
    response.headers.forEach((value, key) => { responseHeaders[key] = value })
    const reader = response.body?.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    let truncated = false
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          if (total + value.byteLength > maxBytes) {
            chunks.push(value.subarray(0, Math.max(0, maxBytes - total)))
            total = maxBytes
            truncated = true
            await reader.cancel().catch(() => {})
            break
          }
          chunks.push(value)
          total += value.byteLength
        }
      } finally { reader.releaseLock() }
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    const text = new TextDecoder('utf-8').decode(bytes)
    const payload = {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      url: response.url || parsed.toString(),
      headers: responseHeaders,
      body: text,
      bytes: total,
      truncated,
    }
    return {
      success: true,
      output: JSON.stringify(payload),
      // HTTP 4xx/5xx is a completed HTTP response (fetch resolves; response.ok=false).
      // Only transport-level failures return success:false below.
      ...(response.ok ? {} : { httpStatus: response.status }),
    }
  } catch (error) {
    const err = error as Error
    const abortedByUser = !!signal?.aborted
    const reason = abortedByUser
      ? 'fetch aborted (execution stopped)'
      : timeoutSignal.aborted
        ? `fetch timed out after ${timeoutMs} ms`
        : `fetch network error: ${err?.message || String(error)}`
    return { success: false, output: '', error: reason, errorCode: abortedByUser ? 'ABORTED' : 'FETCH_FAILED' }
  }
}

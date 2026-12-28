/**
 * Cooldown временно недоступных моделей Gateway (404/удалена, 5xx).
 * Чистый модуль — работает в main и в worker-потоках.
 *
 * Не ставим cooldown на 401/402/403: протухший JWT, исчерпанный баланс или
 * запрет доступа не лечатся перебором моделей (для 401 есть refresh-токен ретрай).
 */

const modelCooldownUntil = new Map<string, number>()
const DEFAULT_COOLDOWN_MS = 5 * 60_000

export function markGatewayModelFailure(
  modelId: string,
  statusOrError?: number | { status?: number; statusCode?: number; message?: string },
  durationMs = DEFAULT_COOLDOWN_MS,
): void {
  const stObj = typeof statusOrError === 'object' && statusOrError ? statusOrError : undefined
  let status = typeof statusOrError === 'number' ? statusOrError : (stObj?.status ?? stObj?.statusCode ?? 0)
  if (!status && stObj?.message) {
    const m = stObj.message.match(/\b(404|410|502|503|504|529)\b/)
    if (m) status = Number(m[1])
  }
  // 400 не ставим в cooldown: это может быть ошибка формата конкретного запроса
  // (например, картинки в истории), которая повторится на любой модели.
  if (status === 401 || status === 402 || status === 403 || status === 400 || status === 422 || status === 429) return
  if (status && status !== 404 && status !== 410 && status < 500) return
  modelCooldownUntil.set(modelId.toLowerCase(), Date.now() + durationMs)
}

export function markGatewayModelSuccess(modelId: string): void {
  modelCooldownUntil.delete(modelId.toLowerCase())
}

export function isGatewayModelCoolingDown(modelId: string): boolean {
  const key = modelId.toLowerCase()
  const until = modelCooldownUntil.get(key)
  if (!until) return false
  if (until <= Date.now()) {
    modelCooldownUntil.delete(key)
    return false
  }
  return true
}

export function clearGatewayModelCooldowns(): void {
  modelCooldownUntil.clear()
}

/** Можно ли переключаться на резервную модель после этой ошибки. */
export function isModelFailoverEligible(error: unknown): boolean {
  const e = (error ?? {}) as { status?: number; statusCode?: number; name?: string; message?: string }
  if (e.name === 'AbortError') return false
  const status = e.status ?? e.statusCode ?? 0
  if (status === 401 || status === 402 || status === 403 || status === 400 || status === 422) return false
  if (status === 429) return true // лимит конкретной модели — пробуем резерв
  if (status >= 500 || status === 404 || status === 410 || status === 0) {
    const msg = (e.message ?? '').toLowerCase()
    // Не переключаем при явном превышении размера контекста.
    if (msg.includes('context length') || msg.includes('context window') || msg.includes('maximum context')) return false
    return true
  }
  return false
}

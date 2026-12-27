/**
 * Последний замер контекста по чату — in-memory кэш main-процесса.
 *
 * Зачем: `context:calculate` намеренно молчит, пока в чате идёт активный ран
 * (`activeRuns`/`activeRunMeta`), а renderer при смене чата сбрасывает снапшот
 * и ждёт новый push `context:usage`. Если пользователь вернулся в чат, где
 * агент уже работает, пуша не будет до следующего раунда — и кольцо в
 * инпут-баре показывало «…» (нет данных), иногда минутами, до следующей
 * отправки сообщения.
 *
 * Кэш хранит последний РЕАЛЬНО отправленный в renderer payload (real или
 * estimate) и отдаётся через `context:getLast`, чтобы кольцо сразу показало
 * честный прошлый замер, пока свежий недоступен.
 *
 * Инвалидация — `forgetContextUsage`: контекст изменился (настройки контекста,
 * скрытие/закрепление сообщения, сжатие), прошлый замер больше не описывает
 * следующий запрос.
 */
import type { ContextUsagePayload } from '../../shared/contextUsage'

/** Сколько чатов помним. Кольцо нужно только для открытых — 60 с запасом. */
const MAX_CHATS = 60

const cache = new Map<string, ContextUsagePayload>()

/** Запомнить отправленный замер (LRU: самый свежий — последний). */
export function rememberContextUsage(payload: ContextUsagePayload | null | undefined): void {
  const chatId = payload?.chatId
  if (typeof chatId !== 'string' || !chatId) return
  if (!payload) return
  // A token-only refresh (e.g. opening the ring) does not invalidate the
  // last completed recovery measurement for the same chat.
  const previous = cache.get(chatId)?.continuity
  const entry = previous && !payload.continuity ? { ...payload, continuity: previous } : payload
  cache.delete(chatId)
  cache.set(chatId, entry)
  while (cache.size > MAX_CHATS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** Последний замер чата или null, если по нему ещё ничего не считали. */
export function getLastContextUsage(chatId: string): ContextUsagePayload | null {
  if (typeof chatId !== 'string' || !chatId) return null
  return cache.get(chatId) ?? null
}

/** Контекст изменился — прошлый замер неактуален, отдавать его нельзя. */
export function forgetContextUsage(chatId: string): void {
  if (typeof chatId !== 'string' || !chatId) return
  cache.delete(chatId)
}

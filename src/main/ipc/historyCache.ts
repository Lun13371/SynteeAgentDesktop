// ── Кэш распарсенной истории чатов в main-процессе ──────────────────────
//
// Проблема: getMessages(chatId) на каждый chat:send/context:calculate/compact
// читает ВСЮ историю из SQLite + JSON.parse всех полей (toolSteps, iterations,
// attachments, todo, ...) — на чате с 1000+ сообщений это десятки мс синхронно
// на event loop main.
//
// Решение: кэшируем распарсенный Message[] по chatId. Инвалидация — по версии:
// saveMessage инкрементит версию чата → кэш протухает → следующий getMessagesCached
// перечитает. Для чатов без изменений (частый случай при быстрых send подряд)
// — берём из кэша, пропуская SQL + JSON.parse.

import { getMessages, getMessagesAfterLatestCompact, saveMessage, setMessageSavedCallback } from '../../core/db/messages'
import { getStreamingBuffersForChat, deleteStreamingBuffer } from '../../core/db/streamingBuffers'
import { getDB } from '../../core/db/handle'
import { blockRunningOrchestrationPhase } from '../../shared/orchestrationProgress'
import type { Message } from '../../shared/types'

interface CacheEntry {
  messages: Message[]
  version: number
  /** Оценка объёма записи в символах строк — для бюджета кеша. */
  chars: number
}

const _historyCache = new Map<string, CacheEntry>()
const _liveHistoryCache = new Map<string, CacheEntry>()
const _chatVersions = new Map<string, number>()
/** Подписчики на изменение истории (кэши производных расчётов, например
 *  предпросмотра очистки инструментов). */
const _invalidationListeners = new Set<(chatId: string) => void>()

/** Регистрирует слушателя инвалидации истории; возвращает отписку. */
export function onHistoryInvalidated(listener: (chatId: string) => void): () => void {
  _invalidationListeners.add(listener)
  return () => { _invalidationListeners.delete(listener) }
}
const HISTORY_CACHE_CAP = 20
// Бюджет по ОБЪЁМУ: одна запись — это распарсенная история чата, где
// toolSteps содержат выводы инструментов (до сотен КБ на шаг). Кап «20 чатов»
// сам по себе память не ограничивает, поэтому дополнительно режем самые давние
// записи, пока суммарный объём не влезет в бюджет.
const HISTORY_CACHE_CHAR_BUDGET = 48_000_000 // ~96 МБ строк (UTF-16) на кеш
// _chatVersions тоже ограничен — иначе каждый чат оставляет запись навсегда.
// При эвикции из _historyCache чистим и версию тоже.
const VERSIONS_CAP = 40

/** Грубая оценка объёма значения в символах строк (для бюджета кеша). */
function estimateValueChars(value: unknown, depth = 0): number {
  if (typeof value === 'string') return value.length
  if (value == null || typeof value !== 'object' || depth > 5) return 0
  if (Array.isArray(value)) {
    let sum = 0
    for (const item of value) sum += estimateValueChars(item, depth + 1)
    return sum
  }
  let sum = 0
  for (const item of Object.values(value as Record<string, unknown>)) sum += estimateValueChars(item, depth + 1)
  return sum
}

function makeCacheEntry(messages: Message[], version: number): CacheEntry {
  return { messages, version, chars: estimateValueChars(messages) }
}

/**
 * Приводит кеш к лимитам: сначала по числу записей (HISTORY_CACHE_CAP),
 * затем по суммарному объёму (HISTORY_CACHE_CHAR_BUDGET). Map хранит
 * insertion-order, а хиты переставляют запись в конец (LRU) → в начале самые
 * давние.
 */
function evictCacheOverflow(cache: Map<string, CacheEntry>): void {
  while (cache.size > HISTORY_CACHE_CAP) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  let total = 0
  for (const entry of cache.values()) total += entry.chars
  while (total > HISTORY_CACHE_CHAR_BUDGET && cache.size > 1) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    const entry = cache.get(oldest)
    cache.delete(oldest)
    if (entry) total -= entry.chars
  }
}

/** Инвалидирует кэш истории чата (вызывается из saveMessage, deleteMessage и т.д.). */
export function invalidateHistoryCache(chatId: string): void {
  const v = (_chatVersions.get(chatId) ?? 0) + 1
  _chatVersions.set(chatId, v)
  _historyCache.delete(chatId)
  _liveHistoryCache.delete(chatId)
  for (const listener of _invalidationListeners) {
    try { listener(chatId) } catch { /* подписчик не должен ломать инвалидацию */ }
  }
  // Cap _chatVersions: при превышении удаляем старейшие. Map сохраняет
  // insertion-order, keys().next() — самый старый. Без cap — медленная
  // утечка в долгоживущей сессии с множеством чатов.
  if (_chatVersions.size > VERSIONS_CAP) {
    const oldest = _chatVersions.keys().next().value
    if (oldest) _chatVersions.delete(oldest)
  }
}

/** Возвращает распарсенную историю чата из кэша или из БД (с сохранением в кэш). */
export function getMessagesCached(chatId: string): Message[] {
  // Краш-рекавери: чекпоинт стриминга из streaming_buffers → messages.
  // Выполняем ДО чтения version — saveMessage внутри recovery инвалидирует
  // кэш, и мы кэшируем уже с актуальной версией. Одноразово: буфер после
  // обработки удаляется, повторные вызовы — пустой SELECT по индексу.
  recoverStreamingBuffersForChat(chatId)
  const version = _chatVersions.get(chatId) ?? 0
  const cached = _historyCache.get(chatId)
  if (cached && cached.version === version) {
    // Real LRU: a hit becomes most recently used.
    _historyCache.delete(chatId)
    _historyCache.set(chatId, cached)
    return cached.messages
  }
  // Cache miss → читаем из БД, кэшируем
  const messages = getMessages(chatId)
  // LRU eviction (по числу записей и по объёму)
  _historyCache.delete(chatId)
  _historyCache.set(chatId, makeCacheEntry(messages, version))
  evictCacheOverflow(_historyCache)
  return messages
}

/** Read scoped AI history; recovery runs before querying, as for full history. */
export function getMessagesAfterLatestCompactCached(chatId: string, excludeMessageId?: string): Message[] {
  recoverStreamingBuffersForChat(chatId)
  const version = _chatVersions.get(chatId) ?? 0
  let cached = _liveHistoryCache.get(chatId)
  if (!cached || cached.version !== version) {
    cached = makeCacheEntry(getMessagesAfterLatestCompact(chatId), version)
  }
  _liveHistoryCache.delete(chatId)
  _liveHistoryCache.set(chatId, cached)
  evictCacheOverflow(_liveHistoryCache)
  return excludeMessageId ? cached.messages.filter(m => m.id !== excludeMessageId) : cached.messages
}

/**
 * Краш-рекавери частичных assistant-сообщений (streaming_buffers → messages).
 *
 * Чекпоинт-таймер стриминга пишет промежуточные версии ответа в
 * streaming_buffers (БЕЗ FTS-триггеров), а не в messages. Если процесс упал
 * до финального sendDone — буфер остаётся единственной копией накопленного
 * ответа. Здесь переносим его в messages, сохраняя прежнее поведение «после
 * краша частичный ответ виден в чате».
 *
 * Буфер удаляется в любом случае: либо финальный sendDone уже успел записать
 * полную версию в messages (тогда это no-op — INSERT не делаем), либо
 * частичная версия восстановлена из буфера ниже.
 */
export function recoverStreamingBuffersForChat(chatId: string): void {
  const buffers = getStreamingBuffersForChat(chatId)
  if (buffers.length === 0) return
  for (const b of buffers) {
    try {
      // Финальная версия уже в messages (sendDone успел до краша) —
      // ничего восстанавливать не нужно.
      const exists = getDB().prepare('SELECT 1 FROM messages WHERE id = ?').get(b.messageId)
      if (!exists) {
        const msg = JSON.parse(b.payload) as Message
        // §orchestration — карточка прогресса живёт в буфере вместе с текстом.
        // Чекпоинт пишется на ходу, поэтому фаза могла остаться в 'running':
        // ран, чей буфер мы восстанавливаем, уже не жив (иначе финальный
        // sendDone перезапишет строку), и без закрытия фазы карточка в
        // истории навсегда показывала бы «выполняется» с живым таймером.
        if (msg.orchestration && msg.orchestration.length > 0) {
          msg.orchestration = blockRunningOrchestrationPhase(
            msg.orchestration,
            'interrupted — app restarted',
          )
        }
        saveMessage(msg)
      }
    } catch (e) {
      console.warn('[historyCache] streaming buffer recover failed chatId=%s msgId=%s: %s',
        chatId, b.messageId, (e as Error).message)
    } finally {
      deleteStreamingBuffer(b.messageId)
    }
  }
}

/** Полная очистка кэша (при выходе / для тестов). */
export function clearHistoryCache(): void {
  _historyCache.clear()
  _liveHistoryCache.clear()
  _chatVersions.clear()
}

// ── Регистрация callback для инвалидации при saveMessage/deleteMessage ──
// messages.ts вызывает _onMessageSaved(chatId) при записи в БД → кэш чата
// протухает. Регистрируем при загрузке модуля (один раз).
setMessageSavedCallback(invalidateHistoryCache)

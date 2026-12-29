/**
 * Хранилище детальной разбивки контекста для инспектора (правой панели).
 *
 *  - `rememberDetailFromUsage` получает снимки, присланные воркером вместе с
 *    `context_usage` (разбивка по РЕАЛЬНО отправленному массиву сообщений).
 *  - `buildForecastDetail` строит прогноз «следующего запроса» через единый
 *    `measureChatContext` (та же формула, что у кольца и порогов сжатия).
 *  - История точек запросов хранится в SQLite (`context_history_points`,
 *    максимум 240 точек на чат, чтобы БД не раздувалась). Для инкогнито-чатов
 *    ничего не пишется на диск — только в памяти процесса.
 */

import type Store from 'electron-store'
import type {
  ContextCategoryKey, ContextDetailSnapshot, ContextHistoryPoint,
  ContextCompactionMark, ContextDetailGroup,
} from '../../shared/types/contextDetail'
import { getDB } from '../../core/db/handle'
import { getMessagesCached } from '../ipc/historyCache'
import { measureChatContext } from '../ipc/chatContextMeasure'
import { buildContextToolSchemas } from '../ipc/contextToolSchemas'
import { buildContextDetailSnapshot, rescaleContextDetail } from '../../core/tokens/contextDetail'

import { getCompactCleanupPreview } from '../ipc/chatCompactPreview'
import type { Message } from '../../shared/types'

const MAX_HISTORY_POINTS = 240
const MEMORY_HISTORY_CAP = 120

interface LiveEntry {
  real?: ContextDetailSnapshot
  estimate?: ContextDetailSnapshot
  /** Хэш состояния сообщений, к которому относится real-снимок — если сообщения добавились/скрылись, показываем прогноз. */
  messageStamp: string
}

const liveByChat = new Map<string, LiveEntry>()
const memoryHistory = new Map<string, ContextHistoryPoint[]>()

function messageStamp(chatId: string): string {
  try {
    const msgs = getMessagesCached(chatId)
    const last = msgs[msgs.length - 1]
    return `${msgs.length}:${last?.id ?? ''}:${last?.createdAt ?? ''}:${msgs.reduce((acc, m) => acc + (m.hiddenFromContext ? 1 : 0) + (m.isPinned ? 1 : 0), 0)}`
  } catch {
    return ''
  }
}

function isIncognito(chatId: string): boolean {
  try {
    const row = getDB().prepare('SELECT is_incognito AS inc FROM chats WHERE id = ?').get(chatId) as { inc?: number } | undefined
    return Boolean(row?.inc)
  } catch {
    return false
  }
}

function categoriesPayload(snapshot: ContextDetailSnapshot): string {
  return JSON.stringify(snapshot.categories.map(c => [c.key, c.tokens]))
}

function parseCategories(json: string): Map<ContextCategoryKey, number> {
  const map = new Map<ContextCategoryKey, number>()
  try {
    const arr = JSON.parse(json) as Array<[ContextCategoryKey, number]>
    for (const [k, v] of arr) map.set(k, v)
  } catch { /* ignore */ }
  return map
}

/** Топ-3 категории по приросту относительно предыдущей точки. */
function topGrowth(current: ContextDetailSnapshot, prevCats?: Map<ContextCategoryKey, number>) {
  if (!prevCats) return undefined
  const deltas: Array<{ label: string; key: ContextCategoryKey; delta: number }> = []
  for (const cat of current.categories) {
    const delta = cat.tokens - (prevCats.get(cat.key) ?? 0)
    if (delta >= 300) deltas.push({ label: cat.key, key: cat.key, delta })
  }
  return deltas.sort((a, b) => b.delta - a.delta).slice(0, 3).map(d => ({ label: d.key, tokens: d.delta, kind: d.key }))
}

function appendHistoryPoint(
  chatId: string,
  snapshot: ContextDetailSnapshot,
): void {
  const at = snapshot.updatedAt || Date.now()
  const source = snapshot.source === 'real' ? 'real' : 'estimate'
  const cacheRead = snapshot.cacheReadTokens
  const cacheWrite = snapshot.cacheWriteTokens
  const cost = snapshot.lastRequestCostCents ?? null

  const prevPoints = readHistoryPoints(chatId, 2)
  const prev = prevPoints[0]
  const prevTotal = prev?.total ?? 0
  const prevCats = prev ? prevCategories(chatId) : undefined
  const cats = topGrowth(snapshot, prevCats)

  // Повторный одинаковый оценочный emit (например дедупликация кольца) не плодит точки.
  if (prev && source === 'estimate' && prev.total === snapshot.total && at - prev.at < 3000) return

  const point: ContextHistoryPoint = {
    index: 0,
    at,
    total: snapshot.total,
    added: snapshot.total - prevTotal,
    cacheRead,
    cacheWrite,
    costCents: cost,
    source,
    modelId: snapshot.modelId,
    topGrowth: cats,
  }

  if (isIncognito(chatId)) {
    const arr = memoryHistory.get(chatId) ?? []
    arr.push(Object.assign(point, { _catsJson: categoriesPayload(snapshot) }))
    while (arr.length > MEMORY_HISTORY_CAP) arr.shift()
    memoryHistory.set(chatId, arr)
    return
  }

  try {
    const db = getDB()
    db.prepare(`INSERT INTO context_history_points (chat_id, ts, total, source, model_id, cache_read, cache_write, cost_cents, categories_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(chatId, point.at, point.total, source, point.modelId ?? null, cacheRead ?? null, cacheWrite ?? null, cost, categoriesPayload(snapshot))
    db.prepare(`DELETE FROM context_history_points WHERE chat_id = ? AND id NOT IN (
      SELECT id FROM context_history_points WHERE chat_id = ? ORDER BY ts DESC, id DESC LIMIT ?
    )`).run(chatId, chatId, MAX_HISTORY_POINTS)
  } catch { /* ignore */ }
}

function prevCategories(chatId: string): Map<ContextCategoryKey, number> | undefined {
  try {
    if (isIncognito(chatId)) {
      const arr = memoryHistory.get(chatId) ?? []
      return arr.length ? parseCategories(arr[arr.length - 1] ? (arr[arr.length - 1] as ContextHistoryPoint & { _catsJson?: string })._catsJson ?? '[]' : '[]') : undefined
    }
    const row = getDB().prepare('SELECT categories_json AS json FROM context_history_points WHERE chat_id = ? ORDER BY ts DESC, id DESC LIMIT 1').get(chatId) as { json?: string } | undefined
    return row?.json ? parseCategories(row.json) : undefined
  } catch {
    return undefined
  }
}

interface RawHistoryRow {
  id: number
  ts: number
  total: number
  source: string
  model_id: string | null
  cache_read: number | null
  cache_write: number | null
  cost_cents: number | null
  categories_json: string
}

function readHistoryPoints(chatId: string, limit = MAX_HISTORY_POINTS): ContextHistoryPoint[] {
  if (isIncognito(chatId)) {
    const arr = memoryHistory.get(chatId) ?? []
    return arr.slice(-limit).reverse().map((p, i) => ({ ...p, index: arr.length - i }))
  }
  try {
    const rows = getDB().prepare('SELECT ts, total, source FROM context_history_points WHERE chat_id = ? ORDER BY ts DESC, id DESC LIMIT ?').all(chatId, limit) as Array<{ ts: number; total: number; source: string }>
    return rows.map((row, i) => ({
      index: rows.length - i, at: row.ts, total: row.total, added: 0, source: row.source === 'real' ? 'real' : 'estimate',
    }))
  } catch {
    return []
  }
}

function loadEnrichedHistory(chatId: string): ContextHistoryPoint[] {
  const rawMem = memoryHistory.get(chatId) ?? []
  const rows: RawHistoryRow[] = isIncognito(chatId)
    ? rawMem.map((p, i) => ({
        id: i, ts: p.at, total: p.total, source: p.source, model_id: p.modelId ?? null,
        cache_read: p.cacheRead ?? null, cache_write: p.cacheWrite ?? null, cost_cents: p.costCents ?? null,
        categories_json: (p as ContextHistoryPoint & { _catsJson?: string })._catsJson ?? '[]',
      }))
    : readHistoryRowsRaw(chatId)

  const points: ContextHistoryPoint[] = []
  let prevTotal = 0
  let prevCats: Map<ContextCategoryKey, number> | undefined
  rows.forEach((row, idx) => {
    points.push({
      index: idx + 1,
      at: row.ts,
      total: row.total,
      added: idx === 0 ? row.total : row.total - prevTotal,
      cacheRead: row.cache_read ?? undefined,
      cacheWrite: row.cache_write ?? undefined,
      costCents: row.cost_cents,
      source: row.source === 'real' ? 'real' : 'estimate',
      modelId: row.model_id ?? undefined,
      topGrowth: growthFromMaps(catsFromJson(row.categories_json), prevCats),
    })
    prevTotal = row.total
    prevCats = catsFromJson(row.categories_json)
  })

  // Отмечаем запросы сразу после сжатия (перепад total > 35% вниз — вероятно сжатие/лёгкая очистка)
  const compactions = readCompactions(chatId)
  for (const c of compactions) {
    let nearest: ContextHistoryPoint | undefined
    for (const p of points) {
      if (p.at >= c.at && (!nearest || p.at < nearest.at)) nearest = p
    }
    if (nearest) nearest.compacted = true
  }
  return points
}

function readHistoryRowsRaw(chatId: string): RawHistoryRow[] {
  try {
    return getDB().prepare('SELECT * FROM context_history_points WHERE chat_id = ? ORDER BY ts ASC, id ASC LIMIT ?').all(chatId, MAX_HISTORY_POINTS) as unknown as RawHistoryRow[]
  } catch {
    return []
  }
}

function catsFromJson(json: string | undefined): Map<ContextCategoryKey, number> {
  return json ? parseCategories(json) : new Map()
}

function growthFromMaps(cats: Map<ContextCategoryKey, number>, prev?: Map<ContextCategoryKey, number>) {
  if (!prev) return undefined
  const out: Array<{ label: string; tokens: number; kind: ContextCategoryKey }> = []
  for (const [key, value] of cats) {
    const delta = value - (prev.get(key) ?? 0)
    if (delta >= 250) out.push({ label: key, tokens: delta, kind: key })
  }
  return out.sort((a, b) => b.tokens - a.tokens).slice(0, 3)
}

function readCompactions(chatId: string): ContextCompactionMark[] {
  try {
    const rows = getDB().prepare(`SELECT created_at AS at, compact_stats AS stats, compact_summary AS summary
      FROM messages WHERE chat_id = ? AND role = 'system' AND compact_stats IS NOT NULL ORDER BY created_at ASC`).all(chatId) as Array<{ at: number; stats: string; summary?: string | null }>
    return rows.map(row => {
      let stats: { tokensBefore?: number; tokensAfter?: number } = {}
      try { stats = JSON.parse(row.stats) } catch { /* ignore */ }
      return {
        at: row.at,
        tokensBefore: stats.tokensBefore,
        tokensAfter: stats.tokensAfter,
        kind: 'compact' as const,
        summaryTokens: row.summary ? Math.round(row.summary.length / 3.5) : undefined,
      }
    })
  } catch {
    return []
  }
}

function compactionTotals(chatId: string): { count: number; saved: number } {
  try {
    const rows = getDB().prepare(`SELECT compact_stats AS stats FROM messages WHERE chat_id = ? AND role = 'system' AND compact_stats IS NOT NULL`).all(chatId) as Array<{ stats: string }>
    let count = 0
    let saved = 0
    for (const row of rows) {
      try {
        const s = JSON.parse(row.stats) as { tokensSaved?: number; tokensBefore?: number; tokensAfter?: number }
        count++
        saved += s.tokensSaved ?? Math.max(0, (s.tokensBefore ?? 0) - (s.tokensAfter ?? 0))
      } catch { /* ignore */ }
    }
    return { count, saved }
  } catch {
    return { count: 0, saved: 0 }
  }
}

/** Вызывается из main при получении `context_usage` от воркера. */
export function rememberDetailFromUsage(payload: { chatId?: string; detail?: ContextDetailSnapshot | unknown }): void {
  if (!payload.chatId || !payload.detail || typeof payload.detail !== 'object') return
  const snapshot = { ...(payload.detail as ContextDetailSnapshot), chatId: payload.chatId }
  if (!Array.isArray(snapshot.categories) || !snapshot.total) return
  const entry = liveByChat.get(payload.chatId) ?? { messageStamp: '' }
  if (snapshot.source === 'real') {
    entry.real = snapshot
  } else {
    entry.estimate = snapshot
  }
  entry.messageStamp = messageStamp(payload.chatId)
  liveByChat.set(payload.chatId, entry)

  appendHistoryPoint(payload.chatId, snapshot)
}

/** Сброс кэшей чата (удаление / очистка). */
export function clearContextDetailCache(chatId: string, opts?: { keepHistory?: boolean }): void {
  liveByChat.delete(chatId)
  if (opts?.keepHistory) return
  memoryHistory.delete(chatId)
  try {
    getDB().prepare('DELETE FROM context_history_points WHERE chat_id = ?').run(chatId)
  } catch { /* ignore */ }
}

function buildMessageMeta(messages: Message[]): Map<string, { isPinned?: boolean; isHidden?: boolean; included?: boolean; timestamp?: number }> {
  const map = new Map<string, { isPinned?: boolean; isHidden?: boolean; included?: boolean; timestamp?: number }>()
  for (const m of messages) {
    map.set(m.id, { isPinned: !!m.isPinned, isHidden: !!m.hiddenFromContext, included: !m.hiddenFromContext, timestamp: m.createdAt })
  }
  return map
}

async function enrichSnapshot(store: Store, chatId: string, snapshot: ContextDetailSnapshot): Promise<ContextDetailSnapshot> {
  const all = getMessagesCached(chatId)
  const compactions = readCompactions(chatId)
  // Считаем повторные чтения одних и тех же файлов по текущему запросу.
  const filePaths = new Map<string, { label: string; tokens: number; count: number }>()
  for (const group of snapshot.groups) {
    if (group.key !== 'files') continue
    for (const item of group.items) {
      const p = item.path || item.sublabel
      if (!p || item.label.startsWith('Ещё')) continue
      const entry = filePaths.get(p) ?? { label: item.label, tokens: 0, count: 0 }
      entry.tokens += item.tokens
      entry.count++
      filePaths.set(p, entry)
    }
  }
  const repeatedFiles = Array.from(filePaths.entries())
    .filter(([, v]) => v.count > 1)
    .map(([path, v]) => ({ path, reads: v.count, tokens: v.tokens }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 8)

  let cleanup: ContextDetailSnapshot['insights']['cleanup']
  try {
    const preview = await getCompactCleanupPreview(store, chatId)
    if (preview && preview.available) {
      cleanup = {
        available: true,
        estimatedSavings: preview.estimatedSavings,
        actions: preview.actions,
        dedup: preview.byKind?.dedup ?? 0,
        reread: preview.byKind?.reread ?? 0,
        stale: preview.byKind?.stale ?? 0,
      }
    }
  } catch { /* превью опционально */ }

  const compactionStats = compactionTotals(chatId)
  const history = loadEnrichedHistory(chatId)
  void all
  void compactions

  return {
    ...snapshot,
    // buildContextDetailSnapshot() не знает про чат и отдаёт chatId: ''. Без этой
    // подстановки UI отбрасывал снимок (chatId !== текущий чат) и панель писала
    // «Не удалось получить разбивку», пока в чате не появится реальный запрос
    // (там chatId подставлял rememberDetailFromUsage).
    chatId,
    history,
    insights: { compactions, repeatedFiles, cleanup },
    compactCount: compactionStats.count,
    compactTokensSaved: compactionStats.saved,
  }
}

/**
 * Отдаёт снимок для панели: «что именно уйдёт в модель сейчас».
 *
 * mode='next' — принудительный прогноз следующего запроса по текущему состоянию
 * БД/настроек. mode='last' (по умолчанию) — сначала факт последнего запроса
 * (real от API, если он был в этой сессии), иначе расчёт по текущему состоянию.
 *
 * Важно: прогноз возвращается с scope='next_request', факт — со scope='request'.
 * Раньше UI отбрасывал снимок, если scope не совпадал с выбранным переключателем,
 * и панель оставалась пустой до первого запроса. Теперь переключателя нет —
 * показываем любой полученный снимок, помечая его источник в шапке.
 */
export async function getContextDetail(store: Store, chatId: string, mode: 'last' | 'next' = 'last'): Promise<ContextDetailSnapshot> {
  const entry = liveByChat.get(chatId)

  if (mode === 'next') {
    return enrichSnapshot(store, chatId, await buildForecastDetailFresh(store, chatId))
  }

  if (entry?.real) {
    return enrichSnapshot(store, chatId, { ...entry.real, groups: cloneGroups(entry.real.groups), categories: [...entry.real.categories] })
  }
  if (entry?.estimate) {
    return enrichSnapshot(store, chatId, { ...entry.estimate, groups: cloneGroups(entry.estimate.groups), categories: [...entry.estimate.categories] })
  }

  // Снимка в этой сессии ещё нет (чат открыли после перезапуска или запросов
  // ещё не было) — считаем по текущему состоянию, чтобы панель была не пустой.
  const snap = await buildForecastDetailFresh(store, chatId)
  const enriched = await enrichSnapshot(store, chatId, snap)
  // Запоминаем как estimate, чтобы вкладка сразу жила по тому же источнику.
  liveByChat.set(chatId, { estimate: enriched, messageStamp: messageStamp(chatId) })
  if (enriched.history.length === 0 && enriched.total > 0) {
    appendHistoryPoint(chatId, enriched)
    enriched.history = loadEnrichedHistory(chatId)
  }
  return enriched
}

function cloneGroups(groups: ContextDetailGroup[]): ContextDetailGroup[] {
  return groups.map(g => ({ ...g, items: g.items.map(i => ({ ...i })) }))
}

async function buildForecastDetailFresh(store: Store, chatId: string): Promise<ContextDetailSnapshot> {
  const measured = await measureChatContext(store, chatId)
  const meta = buildMessageMeta(measured.liveMessages)
  const toolSchemas = buildContextToolSchemas(store, chatId, measured.requestHistory)

  // measured.requestHistory не содержит system[0] (systemPrompt — отдельно),
  // поэтому добавляем system[0] ровно так же, как computeRequestContextSnapshot в measureChatContext.
  const messages = [
    { role: 'system', content: measured.systemPrompt },
    ...measured.requestHistory,
  ]
  const snapshot = buildContextDetailSnapshot(messages as unknown as Parameters<typeof buildContextDetailSnapshot>[0], {
    limit: measured.contextWindow,
    toolSchemas,
    calibrationKey: measured.calibration,
    messageMeta: meta,
    scope: 'next_request',
    modelId: measured.modelId,
    providerId: measured.providerId,
  })
  const aligned = rescaleContextDetail(snapshot, {
    promptTokens: measured.snapshot.estimated,
    limit: measured.contextWindow,
  })
  return { ...aligned, modelId: measured.modelId, providerId: measured.providerId }
}

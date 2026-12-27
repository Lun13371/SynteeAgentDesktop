/**
 * items.ts — CRUD для memory_items.
 *
 * Содержит: saveMemoryItem (с dedup), getMemoryItem, listMemoryItems,
 * deleteMemoryItem, pinMemoryItem, updateMemoryItemImportance.
 */

import { v4 as uuid } from 'uuid'
import { getDB } from '../../db/handle'
import { getGlobalMemoryEnabled, getMemorySettings } from '../globalMemorySettings'
import {
  embeddingToBuffer,
  bufferToEmbedding,
  cosineSimilarity,
} from '../../context/embeddings'
import {
  embedText,
  rowToItem,
  invalidateIdfCache,
  SEMANTIC_MERGE_THRESHOLD,
  type MemoryItem,
  type SaveMemoryInput,
  type ListMemoryFilter,
  type MemoryScope,
  type MemorySource,
  type MemoryStatus,
} from './_shared'

// ─── SAVE (с dedup) ──────────────────────────────────────────────────────────

/**
 * Сохраняет запись в память с дедупликацией:
 *   1. Если есть key и найдена запись с тем же (scope, key) → update
 *   2. Иначе если cosine(новое, существующее same-scope+kind) > 0.92 → merge
 *   3. Иначе insert новой записи
 *
 * Embedding считается всегда (TF-IDF мгновенно). При update/merge embedding
 * пересчитывается от нового content.
 */
const AUTO_SOURCES = new Set(['auto_extract', 'agent_log', 'compaction'])
const MANUAL_SOURCES = new Set(['user_explicit', 'user_manual'])

/** Автоматика не имеет права перезаписывать ручную/закреплённую запись. */
function isProtectedFromAuto(existing: Record<string, unknown>): boolean {
  return existing.pinned === 1 || existing.pinned === true
    || MANUAL_SOURCES.has(String(existing.source ?? ''))
}

export async function saveMemoryItem(input: SaveMemoryInput): Promise<MemoryItem> {
  const now = Date.now()
  const scope: MemoryScope = input.scope ?? (input.projectId ? 'project' : 'global')
  const source: MemorySource = input.source ?? 'agent_tool'
  const settings = getMemorySettings()
  if (!settings.enabled && source !== 'user_manual') {
    throw new Error('Память Syntee выключена: сохранение запрещено')
  }
  if (scope === 'global' && !settings.global && source !== 'user_manual') {
    throw new Error('Глобальная память выключена: сохранение запрещено')
  }
  if (scope === 'project' && !settings.project && source !== 'user_manual') {
    throw new Error('Память проектов выключена: сохранение запрещено')
  }
  if (scope === 'chat' && !settings.chat && source !== 'user_manual') {
    throw new Error('Память чатов выключена: сохранение запрещено')
  }
  const db = getDB()
  if (scope === 'global' && source !== 'user_manual' && !getGlobalMemoryEnabled()) {
    throw new Error('Глобальная память выключена: сохранение агентом запрещено')
  }
  const pinnedInt = (input.pinned ?? source === 'user_explicit') ? 1 : 0
  const importance = input.importance ?? 0.5
  const confidence = input.confidence ?? 1.0
  const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null
  const status: MemoryStatus = input.status ?? 'active'
  // Ключ области памяти: project/chat привязаны к владельцу. Раньше ключ
  // искался по (scope, key) без project_id → запись проекта A могла
  // перезаписать запись проекта B. Теперь область входит в ключ дедупа.
  const ownerKey = scope === 'project' ? (input.projectId ?? '') : scope === 'chat' ? (input.chatId ?? '') : ''
  const ownerCondition = scope === 'project'
    ? `AND COALESCE(project_id, '') = COALESCE(?, '')`
    : scope === 'chat'
      ? `AND COALESCE(chat_id, '') = COALESCE(?, '')`
      : ''
  const ownerArgs: unknown[] = scope === 'project' || scope === 'chat' ? [ownerKey] : []
  const incomingIsAuto = AUTO_SOURCES.has(source)
  const incomingIsManual = MANUAL_SOURCES.has(source)

  // ── 1. Dedup по key (в пределах scope + владельца) ──
  if (input.key) {
    const existing = db.prepare(
      `SELECT * FROM memory_items
       WHERE scope = ? AND key = ? ${ownerCondition}
       ORDER BY updated_at DESC LIMIT 1`
    ).get(scope, input.key, ...ownerArgs) as Record<string, unknown> | undefined

    if (existing) {
      // Защита ручных и закреплённых записей от автоматической перезаписи.
      if (incomingIsAuto && isProtectedFromAuto(existing)) {
        return rowToItem(existing)
      }
      const emb = await embedText(input.content)
      const existingImportance = (existing.importance as number) ?? 0.5
      // Ручное сохранение не понижает важность; авто — плавный рост (как было).
      const newImportance = incomingIsManual
        ? Math.max(existingImportance, importance)
        : Math.min(1, existingImportance + 0.1)
      // Закрепление сохраняется: раньше pinned сбрасывался в 0 при любом update.
      const newPinned = Math.max((existing.pinned as number) ?? 0, pinnedInt)
      // Metadata сливается, а не затирается целиком.
      let mergedMeta: string | null = metadataJson
      if (existing.metadata || input.metadata) {
        try {
          const prev = existing.metadata ? JSON.parse(String(existing.metadata)) as Record<string, unknown> : {}
          mergedMeta = JSON.stringify({ ...prev, ...(input.metadata ?? {}) })
        } catch { /* оставляем входящую metadata */ }
      }
      // История замены решения: при смене формулировки project_decision /
      // convention прежняя версия остаётся в metadata.previous (до 5) —
      // видно, что было раньше и почему отказались, при этом актуальная
      // запись остаётся одна (без дублей в поиске).
      if ((existing.kind === 'project_decision' || existing.kind === 'convention')
        && String(existing.content ?? '') !== input.content) {
        try {
          const prevMeta = mergedMeta ? JSON.parse(mergedMeta) as Record<string, unknown> : {}
          const history = Array.isArray(prevMeta.previous) ? prevMeta.previous as Array<Record<string, unknown>> : []
          history.push({
            title: (existing.title as string) ?? '',
            content: String(existing.content ?? '').slice(0, 2000),
            updatedAt: existing.updated_at as number,
          })
          prevMeta.previous = history.slice(-5)
          mergedMeta = JSON.stringify(prevMeta)
        } catch { /* история не критична */ }
      }
      // Источник не понижается: ручной/explicit остаётся приоритетным.
      const newSource = MANUAL_SOURCES.has(String(existing.source ?? '')) ? existing.source as string : source
      db.prepare(
        `UPDATE memory_items
         SET title = ?, content = ?, category = ?, importance = ?, confidence = ?, embedding = ?,
             metadata = ?, pinned = ?, source = ?, status = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        input.title,
        input.content,
        input.category ?? (existing.category as string | null),
        newImportance,
        confidence,
        embeddingToBuffer(emb),
        mergedMeta,
        newPinned,
        newSource,
        status,
        now,
        existing.id as string,
      )
      invalidateIdfCache()
      const updated = db.prepare(`SELECT * FROM memory_items WHERE id = ?`).get(existing.id) as Record<string, unknown>
      return rowToItem(updated)
    }
  }

  // ── 2. Semantic dedup (cosine > 0.92) — тоже в пределах области/владельца ──
  const emb = await embedText(input.content)
  // Ручную запись не растворяем в авто-записи: пусть живёт отдельно.
  if (!incomingIsManual) {
    const candidates = db.prepare(
      `SELECT * FROM memory_items
       WHERE scope = ? AND kind = ? AND embedding IS NOT NULL
         ${ownerCondition}
         AND pinned = 0`
    ).all(scope, input.kind, ...ownerArgs) as Record<string, unknown>[]

    let bestMatch: { id: string; cosine: number; row: Record<string, unknown> } | null = null
    for (const c of candidates) {
      try {
        const cEmb = bufferToEmbedding(c.embedding as Buffer)
        const cos = cosineSimilarity(emb, cEmb)
        if (cos > SEMANTIC_MERGE_THRESHOLD && (!bestMatch || cos > bestMatch.cosine)) {
          bestMatch = { id: c.id as string, cosine: cos, row: c }
        }
      } catch { /* skip corrupted embedding */ }
    }

    if (bestMatch) {
      const existing = bestMatch.row
      // Merge: оставляем более длинный content, boost importance
      const existingContent = existing.content as string
      const mergedContent = input.content.length > existingContent.length ? input.content : existingContent
      const newImportance = Math.min(1, (existing.importance as number) + 0.1)
      // Embedding ДОЛЖЕН соответствовать итоговому content (раньше всегда
      // брался от нового input.content, даже если оставлен старый текст).
      const mergedEmb = mergedContent === input.content ? emb : await embedText(mergedContent)
      db.prepare(
        `UPDATE memory_items
         SET title = ?, content = ?, importance = ?, embedding = ?, updated_at = ?
         WHERE id = ?`
      ).run(input.title, mergedContent, newImportance, embeddingToBuffer(mergedEmb), now, bestMatch.id)
      invalidateIdfCache()
      const updated = db.prepare(`SELECT * FROM memory_items WHERE id = ?`).get(bestMatch.id) as Record<string, unknown>
      return rowToItem(updated)
    }
  }

  // ── 3. Insert новой записи ──
  const id = uuid()
  db.prepare(
    `INSERT INTO memory_items
     (id, title, scope, project_id, chat_id, kind, category, key, content, source, confidence, importance, access_count, last_accessed_at, pinned, embedding, metadata, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.title,
    scope,
    input.projectId ?? null,
    input.chatId ?? null,
    input.kind,
    input.category ?? null,
    input.key ?? null,
    input.content,
    source,
    confidence,
    importance,
    pinnedInt,
    embeddingToBuffer(emb),
    metadataJson,
    status,
    now,
    now,
  )
  invalidateIdfCache()
  const row = db.prepare(`SELECT * FROM memory_items WHERE id = ?`).get(id) as Record<string, unknown>
  return rowToItem(row)
}

// ─── LIST / GET / DELETE / PIN ───────────────────────────────────────────────

export function getMemoryItem(id: string): MemoryItem | null {
  const row = getDB().prepare(`SELECT * FROM memory_items WHERE id = ?`).get(id) as Record<string, unknown> | undefined
  return row ? rowToItem(row) : null
}

export function listMemoryItems(filter: ListMemoryFilter = {}): MemoryItem[] {
  const db = getDB()
  const where: string[] = []
  const args: unknown[] = []

  if (filter.scope) { where.push(`scope = ?`); args.push(filter.scope) }
  if (filter.kind) { where.push(`kind = ?`); args.push(filter.kind) }
  if (filter.projectId) { where.push(`project_id = ?`); args.push(filter.projectId) }
  if (filter.category) { where.push(`category = ?`); args.push(filter.category) }
  if (filter.status) { where.push(`status = ?`); args.push(filter.status) }
  if (filter.search) {
    where.push(`(content LIKE ? OR key LIKE ?)`)
    const q = `%${filter.search}%`
    args.push(q, q)
  }

  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const limit = filter.limit ?? 200
  const offset = filter.offset ?? 0

  const rows = db.prepare(
    `SELECT * FROM memory_items ${whereClause} ORDER BY updated_at DESC LIMIT ? OFFSET ?`
  ).all(...args, limit, offset) as Record<string, unknown>[]

  return rows.map(rowToItem)
}

export function deleteMemoryItem(id: string): boolean {
  const result = getDB().prepare(`DELETE FROM memory_items WHERE id = ?`).run(id)
  if (result.changes > 0) invalidateIdfCache()
  return result.changes > 0
}

export function pinMemoryItem(id: string, pinned: boolean): boolean {
  const result = getDB().prepare(`UPDATE memory_items SET pinned = ? WHERE id = ?`).run(pinned ? 1 : 0, id)
  return result.changes > 0
}

export function updateMemoryItemImportance(id: string, importance: number): boolean {
  const clamped = Math.max(0, Math.min(1, importance))
  const result = getDB().prepare(`UPDATE memory_items SET importance = ? WHERE id = ?`).run(clamped, id)
  return result.changes > 0
}

/**
 * Статус записи памяти (актуальность). archived/superseded/rejected не
 * выдаются поиском и curated-сводкой как актуальные знания, но остаются в БД.
 */
export function setMemoryItemStatus(id: string, status: MemoryStatus): boolean {
  const result = getDB().prepare(`UPDATE memory_items SET status = ?, updated_at = ? WHERE id = ?`).run(status, Date.now(), id)
  if (result.changes > 0) invalidateIdfCache()
  return result.changes > 0
}

/**
 * Decay авто-записей: не использовались 14 дней → importance −0.1.
 *
 * Раньше пол был 0.2, а decayPrune удаляет только `importance < 0.2` —
 * условие никогда не выполнялось и мусор не вычищался. Теперь пол 0.05,
 * поэтому авто-запись, которая реально не нужна, доходит до порога prune.
 * Покрываются все автогенерированные источники (auto_extract / agent_log /
 * compaction); ручные и закреплённые записи не трогаются.
 */
export function decayAutoFacts(maxAgeMs = 14 * 24 * 3600 * 1000): number {
  const cutoff = Date.now() - maxAgeMs
  const result = getDB().prepare(
    `UPDATE memory_items SET importance = MAX(0.05, importance - 0.1)
     WHERE source IN ('auto_extract', 'agent_log', 'compaction')
       AND pinned = 0
       AND importance > 0.05
       AND (last_accessed_at IS NULL OR last_accessed_at < ?)
       AND created_at < ?`
  ).run(cutoff, cutoff)
  if (result.changes > 0) invalidateIdfCache()
  return result.changes
}

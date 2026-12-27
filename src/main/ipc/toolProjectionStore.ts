/**
 * Хранилище AI-проекций tool-результатов.
 *
 * Таблица создаётся лениво (CREATE TABLE IF NOT EXISTS), поэтому старые БД
 * продолжают работать без миграции: до первой очистки в них просто нет
 * проекций, а AI получает оригинальные tool_steps. Ошибки чтения (нет
 * таблицы/битый JSON) всегда откатывают к оригиналу, а не к мусору.
 */

import { getDB } from '../../core/db/handle'
import type { Message, ToolStep } from '../../shared/types'
import {
  applyToolProjection,
  isProjectionRollbackSnapshot,
  parseProjectionOverrides,
  toolStepsSourceHash,
  type StoredToolProjection,
  type ToolProjectionRollbackSnapshot,
} from '../../shared/toolProjection'
import { setToolProjectionResolver } from './toolProjectionRegistry'

const TABLE = 'message_tool_projections'
const schemaReady = new WeakSet<object>()

function ensureSchema(db = getDB()): void {
  if (schemaReady.has(db as object)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      message_id   TEXT PRIMARY KEY,
      chat_id      TEXT NOT NULL,
      source_hash  TEXT NOT NULL,
      overrides    TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mtp_chat ON ${TABLE}(chat_id);
  `)
  schemaReady.add(db as object)
}

function parseRow(row: Record<string, unknown>): StoredToolProjection | null {
  const messageId = row.message_id
  const chatId = row.chat_id
  const sourceHash = row.source_hash
  const operationId = row.operation_id
  const updatedAt = row.updated_at
  if (typeof messageId !== 'string' || typeof chatId !== 'string'
    || typeof sourceHash !== 'string' || typeof operationId !== 'string'
    || typeof updatedAt !== 'number') return null
  let raw: unknown
  try { raw = JSON.parse(String(row.overrides ?? '')) } catch { return null }
  const overrides = parseProjectionOverrides(raw)
  if (!overrides || overrides.length === 0) return null
  return { messageId, chatId, sourceHash, overrides, operationId, updatedAt }
}

/** Все проекции для переданных сообщений (только если chatId совпадает). */
export function loadToolProjectionsForMessages(messages: Message[]): Map<string, StoredToolProjection> {
  const out = new Map<string, StoredToolProjection>()
  if (!messages.length) return out
  let db: ReturnType<typeof getDB>
  try { db = getDB() } catch { return out }
  const wanted = new Map(messages.map(m => [m.id, m.chatId]))
  const ids = [...wanted.keys()]
  try {
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400)
      const rows = db.prepare(`
        SELECT message_id, chat_id, source_hash, overrides, operation_id, updated_at
        FROM ${TABLE} WHERE message_id IN (${chunk.map(() => '?').join(',')})
      `).all(...chunk) as Array<Record<string, unknown>>
      for (const row of rows) {
        const parsed = parseRow(row)
        if (!parsed) continue
        if (wanted.get(parsed.messageId) !== parsed.chatId) continue
        out.set(parsed.messageId, parsed)
      }
    }
  } catch {
    // Старая БД без таблицы или недоступная БД: проекций нет.
    return new Map()
  }
  return out
}

export function readToolProjection(messageId: string): StoredToolProjection | null {
  try {
    const row = getDB().prepare(`
      SELECT message_id, chat_id, source_hash, overrides, operation_id, updated_at
      FROM ${TABLE} WHERE message_id = ?
    `).get(messageId) as Record<string, unknown> | undefined
    return row ? parseRow(row) : null
  } catch {
    return null
  }
}

export function saveToolProjection(projection: StoredToolProjection): void {
  const db = getDB()
  ensureSchema(db)
  const overrides = parseProjectionOverrides(projection.overrides)
  if (!overrides || overrides.length === 0) throw new Error('Пустая или повреждённая tool-проекция')
  db.prepare(`
    INSERT INTO ${TABLE} (message_id, chat_id, source_hash, overrides, operation_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET
      chat_id = excluded.chat_id,
      source_hash = excluded.source_hash,
      overrides = excluded.overrides,
      operation_id = excluded.operation_id,
      updated_at = excluded.updated_at
  `).run(
    projection.messageId,
    projection.chatId,
    projection.sourceHash,
    JSON.stringify(overrides),
    projection.operationId,
    projection.updatedAt,
  )
}

export function deleteToolProjection(messageId: string, chatId: string): boolean {
  try {
    const res = getDB().prepare(`DELETE FROM ${TABLE} WHERE message_id = ? AND chat_id = ?`)
      .run(messageId, chatId)
    return res.changes > 0
  } catch {
    return false
  }
}

function parseSteps(raw: unknown): ToolStep[] | null {
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed as ToolStep[] : null
  } catch {
    return null
  }
}

/**
 * Откат одной AI-проекции. Оригиналы не трогаются: удаляем/возвращаем
 * предыдущую проекцию, но только если:
 *   • сообщение всё ещё принадлежит этому чату;
 *   • оригинал не изменился с момента снимка (sourceHash);
 *   • текущая проекция создана именно откатываемой операцией;
 *   • предыдущая проекция валидна для текущего оригинала (иначе не
 *     восстанавливаем устаревший/битый мусор).
 */
export function rollbackToolProjectionSnapshot(chatId: string, rawSnapshot: unknown): boolean {
  if (!isProjectionRollbackSnapshot(rawSnapshot)) return false
  const snap: ToolProjectionRollbackSnapshot = rawSnapshot
  if (snap.chatId !== chatId) return false
  let db: ReturnType<typeof getDB>
  try { db = getDB() } catch { return false }

  let msgRow: { chat_id?: string; tool_steps?: string | null } | undefined
  try {
    msgRow = db.prepare('SELECT chat_id, tool_steps FROM messages WHERE id = ?')
      .get(snap.id) as { chat_id?: string; tool_steps?: string | null } | undefined
  } catch { return false }
  if (!msgRow || msgRow.chat_id !== chatId) return false
  const original = parseSteps(msgRow.tool_steps)
  if (!original || original.length === 0) return false

  const current = readToolProjection(snap.id)
  if (current && (current.chatId !== chatId || current.operationId !== snap.appliedOperationId)) {
    // Уже другая (более новая или чужая) проекция — не затираем её.
    return false
  }
  if (!current) {
    // Если операции нечего было менять или строку уже убрали — безопасный no-op
    // только когда возвращать предыдущую проекцию не нужно.
    return snap.previous === null
  }

  const currentHash = toolStepsSourceHash(chatId, snap.id, original)
  if (currentHash !== snap.sourceHash || current.sourceHash !== currentHash) {
    // Оригинал изменился после сжатия: текущая проекция уже не применяется.
    // Удаляем её (если она принадлежит откатываемой операции) и не
    // восстанавливаем устаревшую предыдущую.
    if (current.operationId === snap.appliedOperationId) deleteToolProjection(snap.id, chatId)
    return true
  }

  if (snap.previous === null) {
    deleteToolProjection(snap.id, chatId)
    return true
  }

  const prev = snap.previous
  const prevValid = prev.chatId === chatId
    && prev.messageId === snap.id
    && !!parseProjectionOverrides(prev.overrides)
    && applyToolProjection({ id: snap.id, chatId, toolSteps: original }, prev) !== null
  if (!prevValid) {
    // Устаревшая/повреждённая предыдущая проекция не должна возвращаться.
    deleteToolProjection(snap.id, chatId)
    return true
  }
  saveToolProjection(prev)
  return true
}

// Регистрируем загрузчик для buildContextHistory/messageToContextMessages.
// Модуль импортируется из chatCompaction, поэтому в main он загружается до
// первого запроса к AI-контексту; при отсутствии БД/таблицы — fallback.
setToolProjectionResolver(loadToolProjectionsForMessages)

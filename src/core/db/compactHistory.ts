/**
 * История сжатий контекста — для отката «вернуть контекст до сжатия».
 *
 * Сообщения при сжатии НЕ удаляются из БД (в модель идёт только live-хвост
 * после divider'а), поэтому откат сводится к трём действиям:
 *   1. вернуть прежнее значение chat_summaries (или удалить его, если резюме
 *      не было);
 *   2. удалить compact-divider;
 *   3. вернуть tool_steps, переписанные `persistTailToolTrim`.
 *
 * Раньше (1) и (3) были необратимы: chat_summaries перетирался, а ужатые
 * tool-результаты затирали оригинал в messages. Теперь перед коммитом
 * сохраняется снимок прежнего состояния, и откат возможен ровно на одно
 * сжатие назад (запись помечается restored_at и больше не предлагается).
 */

import { getDB } from './handle'

export interface CompactHistoryRecord {
  id: string
  chatId: string
  dividerMessageId: string
  createdAt: number
  trigger: string
  /** Значение chat_summaries ДО сжатия ('' — резюме не было). */
  prevSummary: string
  newSummary: string
  tokensBefore: number
  tokensAfter: number
  /**
   * JSON: [{ id, toolSteps, iterations }] — строки messages, переписанные
   * персистентным тримом tail'а. NULL, если трима не было.
   */
  trimmedToolSteps: string | null
  /**
   * JSON: string[] — id записей recall-архива, добавленных ЭТИМ сжатием.
   * Откат убирает их из assistants-state, иначе restoreSummaries снова
   * свернёт восстановленные результаты. NULL у старых записей.
   */
  archiveIds: string[] | null
  restoredAt: number | null
}

export interface TrimmedMessageSnapshot {
  id: string
  toolSteps: unknown
  iterations: unknown
}

function parseArchiveIds(raw: string | null): string[] | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : null
  } catch { return null }
}

function rowToRecord(row: Record<string, unknown>): CompactHistoryRecord {
  return {
    id: row.id as string,
    chatId: row.chat_id as string,
    dividerMessageId: row.divider_message_id as string,
    createdAt: row.created_at as number,
    trigger: row.trigger as string,
    prevSummary: (row.prev_summary as string) ?? '',
    newSummary: (row.new_summary as string) ?? '',
    tokensBefore: (row.tokens_before as number) ?? 0,
    tokensAfter: (row.tokens_after as number) ?? 0,
    trimmedToolSteps: (row.trimmed_tool_steps as string | null) ?? null,
    archiveIds: parseArchiveIds(row.archive_ids as string | null),
    restoredAt: (row.restored_at as number | null) ?? null,
  }
}

export function recordCompactHistory(
  entry: Omit<CompactHistoryRecord, 'restoredAt' | 'archiveIds'> & { archiveIds?: string[] | null },
): void {
  getDB().prepare(`
    INSERT INTO chat_compact_history (
      id, chat_id, divider_message_id, created_at, "trigger",
      prev_summary, new_summary, tokens_before, tokens_after, trimmed_tool_steps, archive_ids, restored_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(
    entry.id,
    entry.chatId,
    entry.dividerMessageId,
    entry.createdAt,
    entry.trigger,
    entry.prevSummary ?? '',
    entry.newSummary ?? '',
    entry.tokensBefore,
    entry.tokensAfter,
    entry.trimmedToolSteps ?? null,
    entry.archiveIds?.length ? JSON.stringify(entry.archiveIds) : null,
  )
}

/**
 * Последнее не откатанное сжатие чата (опционально — конкретного divider'а).
 *
 * Откатить можно ТОЛЬКО самое свежее неоткатанное сжатие: плашек в ленте
 * несколько (полные компакции + лёгкие очистки инструментов), и откат старой
 * поверх новой вернул бы резюме/tool_steps не того поколения, оставив при
 * этом новый divider. Если запрошен divider не последнего сжатия — отказ
 * (renderer тогда не показывает кнопку «Вернуть контекст»).
 */
export function getRestorableCompact(chatId: string, dividerMessageId?: string): CompactHistoryRecord | null {
  const db = getDB()
  const row = db.prepare(`
    SELECT * FROM chat_compact_history
    WHERE chat_id = ? AND restored_at IS NULL
    ORDER BY created_at DESC LIMIT 1
  `).get(chatId)
  if (!row) return null
  const record = rowToRecord(row as Record<string, unknown>)
  if (dividerMessageId && record.dividerMessageId !== dividerMessageId) return null
  return record
}

/**
 * Можно ли откатить это сжатие: запись есть, ещё не откатана и divider всё
 * ещё существует (после /rewind, удалившего divider, откатывать нечего).
 */
export function canRestoreCompact(chatId: string, dividerMessageId: string): boolean {
  const record = getRestorableCompact(chatId, dividerMessageId)
  if (!record) return false
  const divider = getDB().prepare('SELECT 1 AS ok FROM messages WHERE id = ?').get(dividerMessageId)
  return !!divider
}

export function markCompactRestored(id: string): void {
  getDB().prepare('UPDATE chat_compact_history SET restored_at = ? WHERE id = ?').run(Date.now(), id)
}

export function listCompactHistory(chatId: string, limit = 20): CompactHistoryRecord[] {
  const rows = getDB().prepare(`
    SELECT * FROM chat_compact_history WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?
  `).all(chatId, limit) as Array<Record<string, unknown>>
  return rows.map(rowToRecord)
}

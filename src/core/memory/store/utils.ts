/**
 * utils.ts — утилиты политики забывания и feedback loop.
 *
 * Содержит: decayPrune (забывание), bumpMemoryHit (usage-based importance).
 */

import { getDB } from '../../db/handle'
import { invalidateIdfCache } from './_shared'

// ─── FORGET POLICY ───────────────────────────────────────────────────────────

/**
 * Decay prune — удаляет низко-important неиспользуемые записи.
 * Защищены: pinned=1, source='user_explicit'.
 *
 * Критерии удаления:
 *   - pinned = 0
 *   - source != 'user_explicit'
 *   - importance < minImportance
 *   - access_count = 0 (никогда не искалась)
 *   - last_accessed_at < cutoff ИЛИ NULL
 *   - created_at < cutoff (не свежая)
 *
 * Возвращает кол-во удалённых записей. Вызывать раз в сутки при старте app.
 */
export function decayPrune(maxAgeDays = 30, minImportance = 0.2): number {
  const db = getDB()
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000
  // Раньше здесь было `access_count = 0` — но access_count растёт при любом
  // показе записи в выдаче recall (bumpMemoryHit), поэтому случайно
  // показанный мусор становился «неприкосновенным» навсегда. Теперь критерий
  // — важность (её больше не поднимает простой показ) и время последнего
  // обращения: запись, которую давно не запрашивали и которая просела по
  // importance, удаляется. Ручные и закреплённые записи защищены.
  const result = db.prepare(
    `DELETE FROM memory_items
     WHERE pinned = 0
       AND source NOT IN ('user_explicit', 'user_manual')
       AND importance < ?
       AND (last_accessed_at IS NULL OR last_accessed_at < ?)
       AND created_at < ?`
  ).run(minImportance, cutoff, cutoff)
  if (result.changes > 0) invalidateIdfCache()
  return result.changes
}

// ─── FEEDBACK LOOP: usage-based importance ───────────────────────────────────

/**
 * Feedback loop: отмечает записи, попавшие в выдачу recall_memory.
 *
 * Только access_count + last_accessed_at. Важность здесь НЕ повышается:
 * раньше `importance += 0.05` за сам факт показа в выдачу закреплял
 * нерелевантные записи (случайно попал в поиск → стал важнее → чаще
 * показывается → снова важнее). Реальный сигнал полезности — последующий
 * save_memory/использование, а не факт попадания в список кандидатов.
 */
export function bumpMemoryHit(ids: string[]): number {
  if (!ids.length) return 0
  const db = getDB()
  const now = Date.now()
  const stmt = db.prepare(
    `UPDATE memory_items
     SET access_count = access_count + 1,
         last_accessed_at = ?
     WHERE id = ?`
  )
  let bumped = 0
  const tx = db.transaction(() => {
    for (const id of ids) {
      const r = stmt.run(now, id)
      if (r.changes > 0) bumped++
    }
  })
  tx()
  return bumped
}

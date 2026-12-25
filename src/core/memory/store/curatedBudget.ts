/**
 * Бюджет автоматической сводки памяти — чистая логика без БД.
 *
 * §prompt-budget: у сводки памяти в системном промпте два лимита — символы на
 * весь блок и символы на одну строку. Раньше ограничение было только по числу
 * записей (36 штук), а длина title у user_fact и project_decision не
 * обрезалась вовсе: в стартовый контекст попадали целые отчёты о прошлых
 * задачах. Полный текст записи остаётся в базе и достаётся recall_memory.
 *
 * Модуль намеренно не знает о SQLite: выборка и скоринг живут в search.ts,
 * здесь — только формат и укладка в бюджет, поэтому их можно тестировать.
 */

export const CURATED_MEMORY_MAX_CHARS = 2600
export const CURATED_LINE_MAX_CHARS = 120

export interface CuratedGroup {
  header: string
  rows: Record<string, unknown>[]
}

/** Заголовок записи в одну строку и в пределах лимита. */
export function formatCuratedMemoryLine(row: Record<string, unknown>, max = CURATED_LINE_MAX_CHARS): string {
  const raw = (String(row.title ?? '').trim() || String(row.content ?? '').trim())
  const line = raw.replace(/\s+/g, ' ')
  if (!line) return ''
  return line.length > max ? line.slice(0, max - 1).trimEnd() + '…' : line
}

/**
 * Укладывает группы записей в бюджет: строка = одна запись, заголовок группы
 * платится только если в неё реально попадает хотя бы одна запись. Дубликаты
 * заголовков выкидываются — одна и та же запись часто всплывает и в проектной,
 * и в глобальной выборке.
 */
export function composeCuratedSummary(groups: CuratedGroup[], budget = CURATED_MEMORY_MAX_CHARS): string {
  const lines: string[] = []
  const seen = new Set<string>()
  let used = 0
  for (const group of groups) {
    const items: string[] = []
    for (const row of group.rows) {
      const line = formatCuratedMemoryLine(row)
      if (!line || seen.has(line)) continue
      const cost = line.length + 3 + (items.length === 0 ? group.header.length + 1 : 0)
      if (used + cost > budget) break
      seen.add(line)
      items.push(line)
      used += cost
    }
    if (items.length === 0) continue
    if (lines.length > 0) { lines.push(''); used += 1 }
    lines.push(group.header, ...items.map(item => `- ${item}`))
  }
  return lines.join('\n')
}

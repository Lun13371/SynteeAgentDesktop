/**
 * Dynamic extension hints for the current request.
 *
 * §extensions-budget: даже при тысячах установленных расширений в промпт едут
 * только несколько релевантных задаче записей (3 скилла / 2 MCP / 1 плагин,
 * бюджет ~320 символов). Каталог целиком доступен через list_extensions, но
 * никогда не занимает контекст сам по себе.
 *
 * §prompt-cache: блок зависит от запроса и живёт только в динамическом
 * хвосте. Поведенческие правила (get_skill / request_access для ask) остаются
 * в статичной секции Extensions — в tail едут лишь данные каталога с политикой
 * записи, чтобы фоновое сообщение не превращалось в источник инструкций.
 */

import { formatCatalogEntry, rankRelevant, type CatalogEntry } from '../../extensions/catalog'

export function buildRelevantExtensionsBlock(entries?: CatalogEntry[], query?: string): string {
  if (!entries?.length || !query?.trim()) return ''
  const picked = rankRelevant(entries, query)
  if (!picked.length) return ''
  return `## Relevant extensions for this request
${picked.map(formatCatalogEntry).join('\n')}`
}

/**
 * Dynamic extension hints for the current request.
 *
 * §extensions-budget: даже при тысячах установленных расширений в промпт едут
 * только несколько релевантных задаче записей (3 скилла / 2 MCP / 1 плагин,
 * бюджет ~320 символов). Каталог целиком доступен через list_extensions, но
 * никогда не занимает контекст сам по себе.
 */

import { formatCatalogEntry, rankRelevant, type CatalogEntry } from '../../extensions/catalog'

export function buildRelevantExtensionsBlock(entries?: CatalogEntry[], query?: string): string {
  if (!entries?.length || !query?.trim()) return ''
  const picked = rankRelevant(entries, query)
  if (!picked.length) return ''
  return `## Relevant extensions for this request
${picked.map(formatCatalogEntry).join('\n')}
Read a skill with get_skill before following it. Entries marked "ask" need request_access (capability "skill"/"mcp", id from the entry) first. list_extensions({ query }) searches the rest of the catalogue.`
}

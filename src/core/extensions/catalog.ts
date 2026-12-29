/**
 * §extensions-catalog — единый локальный каталог расширений (skills, MCP,
 * плагины) с поиском по задаче.
 *
 * Зачем: раньше list_extensions отдавал агенту ПОЛНЫЙ список установленных
 * скиллов с описаниями (при 85 скиллах ответ обрезался на ~19k символов).
 * Теперь модель получает компактную сводку и ищет по запросу; в системный
 * промпт попадают только 1–5 релевантных текущей задаче расширений в пределах
 * бюджета символов. Расход контекста зависит от задачи, а не от размера
 * каталога.
 *
 * Модуль чистый (без Electron/main), поэтому проверяется в node:test.
 */

import { needsApproval, policyRank, type ExtensionKind, type ExtensionPolicy } from './policy'

export interface CatalogEntry {
  kind: ExtensionKind
  id: string
  name: string
  /** Короткое описание для поиска и показа (без инструкций и путей). */
  summary: string
  policy: ExtensionPolicy
  source?: string
  /** Runtime-статус MCP/плагина (connected, disconnected, stopped, error). */
  status?: string
  /** Короткие имена тулов MCP-сервера/плагина — тоже участвуют в поиске. */
  tools?: string[]
  /** Дополнительные ключевые слова (категория, теги, transport). */
  keywords?: string[]
}

export interface CatalogSearchOptions {
  kind?: ExtensionKind
  offset?: number
  limit?: number
}

export interface CatalogSearchResult {
  /** Сколько всего записей подходит под запрос (без учёта страницы). */
  total: number
  offset: number
  page: CatalogEntry[]
  nextOffset?: number
}

const DEFAULT_LIMIT = 8
const MAX_LIMIT = 20
const SUMMARY_CHARS = 120
const NAME_CHARS = 80
const MAX_TOOL_NAMES = 6
const TOOL_NAME_CHARS = 24

/** Ключевые слова запроса: unicode-слова длиной от 3 символов, без повторов. */
export function catalogTerms(query = ''): string[] {
  const words = (query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []).filter(word => word.length >= 3)
  return [...new Set(words)].slice(0, 12)
}

/** Чем точнее совпадение, тем выше вес; описание весит меньше имени. */
export function scoreEntry(entry: CatalogEntry, terms: string[], phrase = ''): number {
  if (!terms.length) return 0
  const name = entry.name.toLowerCase()
  const id = entry.id.toLowerCase()
  const summary = entry.summary.toLowerCase()
  const extra = `${(entry.keywords ?? []).join(' ')} ${(entry.tools ?? []).join(' ')}`.toLowerCase()
  let score = phrase.length >= 3 && (name.includes(phrase) || id.includes(phrase) || summary.includes(phrase)) ? 8 : 0
  for (const term of terms) {
    if (name.includes(term)) score += 6
    else if (id.includes(term)) score += 5
    else if (extra.includes(term)) score += 3
    else if (summary.includes(term)) score += 1
  }
  return score
}

/**
 * Совпадение по имени, id, ключевым словам или именам тулов (без описания).
 * Нужно, чтобы расширение с политикой ask попадало в рекомендации только при
 * явной привязке к задаче, а не из-за общего слова в описании.
 */
export function hasIdentityMatch(entry: CatalogEntry, query = ''): boolean {
  const phrase = query.trim().toLowerCase()
  const text = `${entry.name} ${entry.id} ${(entry.keywords ?? []).join(' ')} ${(entry.tools ?? []).join(' ')}`.toLowerCase()
  if (phrase.length >= 3 && text.includes(phrase)) return true
  return catalogTerms(query).some(term => text.includes(term))
}

/**
 * Поиск по каталогу. Выключенные расширения ищутся наравне с включёнными, но
 * помечены как ask: агент видит, что оно есть, и может попросить доступ.
 */
export function searchCatalog(entries: CatalogEntry[], query = '', options: CatalogSearchOptions = {}): CatalogSearchResult {
  const terms = catalogTerms(query)
  const phrase = query.trim().toLowerCase()
  const scoped = options.kind ? entries.filter(entry => entry.kind === options.kind) : entries

  const scored = scoped.map((entry, index) => ({
    entry,
    index,
    score: terms.length ? scoreEntry(entry, terms, phrase) : 1,
  }))
  const matches = terms.length
    ? scored.filter(row => row.score >= 3)
    : scored

  matches.sort((a, b) => b.score - a.score
    || policyRank(a.entry.policy) - policyRank(b.entry.policy)
    || a.index - b.index)

  const start = Number.isSafeInteger(options.offset) ? Math.max(0, options.offset as number) : 0
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
  const page = matches.slice(start, start + limit).map(row => row.entry)
  return {
    total: matches.length,
    offset: start,
    page,
    nextOffset: start + page.length < matches.length ? start + page.length : undefined,
  }
}

/** Одна строка каталога: компактно, без путей и без инструкций. */
export function formatCatalogEntry(entry: CatalogEntry): string {
  const status = entry.status && entry.status !== 'connected' && entry.status !== 'running' ? ` (${entry.status})` : ''
  const parts = [`- [${entry.kind}:${entry.policy}] ${entry.name.slice(0, NAME_CHARS)}${status}`]
  const summary = entry.summary.replace(/\s+/g, ' ').trim()
  if (summary) parts.push(`: ${summary.slice(0, SUMMARY_CHARS)}`)
  if (entry.tools?.length) {
    const names = entry.tools.slice(0, MAX_TOOL_NAMES).map(tool => tool.slice(0, TOOL_NAME_CHARS)).join(', ')
    parts.push(` [tools: ${names}${entry.tools.length > MAX_TOOL_NAMES ? ', …' : ''}]`)
  }
  parts.push(` (id: ${entry.id.slice(0, 120)})`)
  return parts.join('')
}

/** Текстовый ответ list_extensions на запрос/страницу. */
export function formatCatalogSearch(entries: CatalogEntry[], query = '', options: CatalogSearchOptions = {}): string {
  const kindLabel = options.kind ? `${options.kind}s` : 'extensions'
  const result = searchCatalog(entries, query, options)
  const lines: string[] = []
  if (!result.page.length) {
    lines.push(query
      ? `No ${kindLabel} match "${query.slice(0, 120)}". Try other words, or list_extensions with an empty query for the catalogue summary.`
      : `No ${kindLabel} are installed for this chat.`)
    return lines.join('\n')
  }
  const range = `${result.offset + 1}–${result.offset + result.page.length}`
  lines.push(query
    ? `${kindLabel} ${range} of ${result.total} for "${query.slice(0, 120)}":`
    : `${kindLabel} ${range} of ${result.total}:`)
  for (const entry of result.page) lines.push(formatCatalogEntry(entry))
  if (result.nextOffset !== undefined) lines.push(`Next offset: ${result.nextOffset}`)
  if (result.page.some(entry => needsApproval(entry.policy))) {
    lines.push('Entries marked "ask" are switched off in settings: use request_access with matching capability ("skill" for [skill:ask], "mcp" for [mcp:ask], "plugin" for [plugin:ask]) and the entry id to ask for one when the task needs it.')
  }
  return lines.join('\n')
}

/**
 * Компактная сводка каталога для list_extensions без запроса: только
 * количества, без имён и описаний. Заменяет простыню на ~19k символов.
 */
export function summarizeCatalog(entries: CatalogEntry[]): string {
  const group = (kind: ExtensionKind) => entries.filter(entry => entry.kind === kind)
  const line = (label: string, list: CatalogEntry[]) => {
    const ready = list.filter(entry => !needsApproval(entry.policy)).length
    const ask = list.length - ready
    return `${label}: ${ready} ready${ask ? `, ${ask} need request_access` : ''}`
  }
  const kinds: ExtensionKind[] = ['skill', 'mcp', 'plugin']
  const available = kinds.flatMap(group).filter(entry => !needsApproval(entry.policy))
  const failing = available.filter(entry => entry.status === 'error')
  const lines = [
    '## Extension catalog',
    [line('Skills', group('skill')), line('MCP servers', group('mcp')), line('Plugins', group('plugin'))].join(' · '),
    'Ready extensions are usable directly. Those that need request_access are switched off in settings; the agent may still ask for one for the current task (request_access with capability "skill"/"mcp"/"plugin" matching the entry kind and the entry id).',
    'Search by task with list_extensions({ query: "…" }), then load a skill with get_skill before using it. scope="installation" returns install paths and record formats.',
  ]
  if (failing.length) {
    lines.push(`Failing: ${failing.slice(0, 3).map(entry => `${entry.name} (${entry.summary.slice(0, 80)})`).join('; ')}`)
  }
  return lines.join('\n')
}

export interface RankOptions {
  maxSkills?: number
  maxMcp?: number
  maxPlugins?: number
  /** Жёсткий бюджет символов на весь блок рекомендаций в промпте. */
  charBudget?: number
}

/**
 * Топ релевантных задаче расширений для динамической подсказки в промпте.
 * Ограничения по видам и по символам: даже при 1000 скиллов блок остаётся
 * коротким, а при отсутствии совпадений не появляется вовсе. Расширения,
 * требующие request_access, попадают сюда только при сильном совпадении —
 * иначе агент без нужды дёргал бы пользователя диалогами.
 */
export function rankRelevant(entries: CatalogEntry[], query = '', options: RankOptions = {}): CatalogEntry[] {
  const terms = catalogTerms(query)
  if (!terms.length) return []
  const phrase = query.trim().toLowerCase()
  const caps: Record<ExtensionKind, number> = {
    skill: options.maxSkills ?? 3,
    mcp: options.maxMcp ?? 2,
    plugin: options.maxPlugins ?? 1,
  }
  const budget = options.charBudget ?? 320
  const scored = entries
    .map(entry => ({ entry, score: scoreEntry(entry, terms, phrase) }))
    .filter(row => caps[row.entry.kind] > 0
      && row.score >= 3
      // Расширение с политикой ask рекомендуем только при явной привязке к
      // задаче (имя/id/ключевые слова/тулы) — иначе это лишний диалог.
      && (!needsApproval(row.entry.policy) || hasIdentityMatch(row.entry, query)))
    .sort((a, b) => b.score - a.score
      || policyRank(a.entry.policy) - policyRank(b.entry.policy)
      || a.entry.name.localeCompare(b.entry.name))

  const picked: CatalogEntry[] = []
  const used: Record<ExtensionKind, number> = { skill: 0, mcp: 0, plugin: 0 }
  let chars = 0
  for (const { entry } of scored) {
    if (used[entry.kind] >= caps[entry.kind]) continue
    const cost = formatCatalogEntry(entry).length + 1
    if (picked.length && chars + cost > budget) continue
    picked.push(entry)
    used[entry.kind] += 1
    chars += cost
  }
  return picked
}

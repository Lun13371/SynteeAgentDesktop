/**
 * project_map — навигация по графу кода проекта для агента.
 *
 * Даёт «кто вызывает X / от чего зависит Y / как связано A и B / что заденет
 * правка» без чтения файлов целиком — экономия контекста. Источник: code_map_*
 * (tree-sitter + резолвинг). Рёбра помечены точностью
 * (resolved/heuristic/ambiguous) — агент видит, где карта уверена, а где предполагает.
 *
 * action=semantic — поиск по СМЫСЛУ (локальная E5-модель в sidecar + lexical
 * fallback): вопрос естественным языком → релевантные символы/файлы с их
 * связями из графа. Работает даже когда ни одно имя не совпадает с запросом.
 *
 * Ответы ограничены бюджетом токенов (параметр budget, default 900) — чтобы
 * один вызов карты не съедал контекст непредсказуемо.
 */
import type { ToolResult } from './_shared'
import * as store from '../projectMap/mapStore'
import { searchSemantic } from '../projectMap/mapSemantic'
import {
  godNodes, computeCommunities, findPath, affectedNodes, getSnapshot,
} from '../projectMap/mapAnalytics'
import { log } from '../logger'
import type { CodeMapNode, CodeMapEdge, CodeMapSemanticHit, CodeMapSemanticResult, CodeEdgeType } from '../../shared/projectMap'

export interface ProjectMapArgs {
  action: 'search' | 'semantic' | 'callers' | 'callees' | 'file' | 'overview'
    | 'god' | 'communities' | 'path' | 'explain' | 'affected' | 'subsystem'
    /** Внутреннее действие для get_diagnostics — не публикуется в схеме тула. */
    | 'affected_files'
  query?: string
  /** Второй узел для action=path. */
  to?: string
  path?: string
  nodeId?: string
  /** Входные файлы для внутреннего action=affected_files. */
  paths?: string[]
  limit?: number
  /** Глубина обхода для path/affected. */
  depth?: number
  /** Ограничить типы рёбер (calls|references|imports). */
  relations?: CodeEdgeType[]
  /** Approximate response budget in tokens. */
  budget?: number
}

const DEFAULT_BUDGET_TOKENS = 900
const MAX_BUDGET_TOKENS = 4000
const ANALYTICS_ACTIONS = new Set<ProjectMapArgs['action']>(['overview', 'god', 'communities', 'path', 'explain', 'affected', 'subsystem'])
const CHARS_PER_TOKEN = 3

/** Транзитивное замыкание зависимых файлов (BFS по импортам/вызовам/ссылкам). */
function affectedFileClosure(projectId: string, seeds: string[], maxDepth: number): string[] {
  const seen = new Set<string>(seeds)
  const result = new Set<string>()
  let frontier = [...seeds]
  const depthLimit = Math.max(1, Math.min(4, maxDepth))
  for (let depth = 0; depth < depthLimit && frontier.length; depth++) {
    const next: string[] = []
    for (const file of frontier) {
      let dependents: string[] = []
      try { dependents = store.getDependentFilePaths(projectId, file) } catch { dependents = [] }
      for (const dep of dependents) {
        if (seen.has(dep)) continue
        seen.add(dep)
        result.add(dep)
        next.push(dep)
        if (result.size >= 400) return [...result]
      }
    }
    frontier = next
  }
  return [...result]
}

/**
 * Диапазон строк узла как координаты для чтения: `:520-701` (обе границы
 * включительно). Файловые/пакетные узлы своей строки не имеют; у узлов без
 * записанного конца (`lineEnd <= lineStart`) печатаем только начало — врать
 * «вот весь символ» из одной строки хуже, чем сказать «конца не знаем».
 */
function fmtLines(n: CodeMapNode): string {
  if (n.kind === 'file' || n.kind === 'package' || !n.lineStart) return ''
  return n.lineEnd > n.lineStart ? `:${n.lineStart}-${n.lineEnd}` : `:${n.lineStart}`
}

function fmtNode(n: CodeMapNode): string {
  const parent = n.parentName ? ` (${n.parentName})` : ''
  return `${n.name} [${n.kind}]${parent} — ${n.filePath}${fmtLines(n)}`
}

function fmtEdge(e: CodeMapEdge, other: CodeMapNode | null, dir: 'from' | 'to'): string {
  const mark = e.precision === 'resolved' ? '' : e.precision === 'ambiguous' ? ' ?' : e.precision === 'external' ? ' (ext)' : ' ~'
  // Узел уже несёт диапазон через `:a-b` — строку ребра отделяем `@`, иначе
  // получается `path:520-701:84`: две координаты подряд без различителя.
  const line = e.line ? (other && fmtLines(other) ? `@${e.line}` : `:${e.line}`) : ''
  if (!other) return `${e.type}${mark} → ${dir === 'to' ? e.toNode : e.fromNode}${line}`
  return `${e.type}${mark} ${fmtNode(other)}${line}`
}

/** Краткие связи хита: до N имён callers/callees — «как оно вписано в проект». */
function fmtRelations(projectId: string, node: CodeMapNode, max = 3): string[] {
  const lines: string[] = []
  if (node.kind === 'file' || node.kind === 'package') return lines
  const callers = store.getCallers(projectId, node.id, max)
  const callees = store.getCallees(projectId, node.id, max)
  if (callers.length) {
    const names = callers
      .map(e => store.getNode(projectId, e.fromNode)?.name ?? e.fromNode)
      .join(', ')
    lines.push(`  called by (${callers.length}${callers.length >= max ? '+' : ''}): ${names}`)
  }
  if (callees.length) {
    const names = callees
      .map(e => store.getNode(projectId, e.toNode)?.name ?? e.toNode)
      .join(', ')
    lines.push(`  calls (${callees.length}${callees.length >= max ? '+' : ''}): ${names}`)
  }
  return lines
}

/**
 * Хит — из документации, а не из кода: markdown-секция или файл .md/.mdx.
 * Такие попадания полезны как ориентир («где это описано»), но не отвечают на
 * «где это менять», поэтому в выдаче они идут отдельной группой и не занимают
 * все слоты.
 */
function isDocHit(node: CodeMapNode): boolean {
  return node.kind === 'section' || /\.(md|mdx)$/i.test(node.filePath)
}

/** Доля документации в выдаче semantic: остальное — реализация. */
const DOC_HIT_SHARE = 0.5

/**
 * Ограничить долю документации, сохранив исходный порядок по score.
 * Без этого на вопрос «где решается X» выдача могла целиком состоять из
 * changelog-секций и docs/*.md, а сам файл реализации не попадал в топ.
 */
function rebalanceHits(hits: CodeMapSemanticHit[], limit: number): CodeMapSemanticHit[] {
  if (hits.length <= limit) return hits
  const docCap = Math.max(1, Math.floor(limit * DOC_HIT_SHARE))
  const picked: CodeMapSemanticHit[] = []
  const skippedDocs: CodeMapSemanticHit[] = []
  let docs = 0
  for (const hit of hits) {
    if (picked.length >= limit) break
    if (isDocHit(hit.node)) {
      if (docs >= docCap) { skippedDocs.push(hit); continue }
      docs++
    }
    picked.push(hit)
  }
  // Документация добирает свободные слоты, если реализации не хватило.
  for (const hit of skippedDocs) {
    if (picked.length >= limit) break
    picked.push(hit)
  }
  return picked
}

/** Честная причина, по которой ответ пришёл из lexical-канала. */
function lexicalNote(reason: CodeMapSemanticResult['lexicalReason']): string {
  switch (reason) {
    case 'exact-name':
      return '(mode lexical: the whole query is a symbol name — the vector channel was skipped on purpose, ranking is by name)'
    case 'no-vectors':
      return '(mode lexical: no document vectors yet — ranking is word-based; retry later for meaning-based ranking)'
    case 'embed-deadline':
      return '(mode lexical: the semantic model was busy (query embed deadline) — ranking is word-based)'
    case 'embed-failed':
      return '(mode lexical: the semantic model is unavailable — ranking is word-based)'
    default:
      return '(mode lexical: semantic model is not ready — ranking is word-based, not meaning-based)'
  }
}

/**
 * Файлы, которые никто не импортирует, но которые импортируют других:
 * стартовые точки процессов/роутов. L0-уровень карты — «с чего начинается
 * выполнение», без чтения манифестов и без догадок.
 */
function entryPointFiles(projectId: string, limit: number): Array<{ path: string; out: number }> {
  const snap = getSnapshot(projectId)
  const out: Array<{ path: string; out: number }> = []
  for (const [id, node] of snap.nodes) {
    if (node.kind !== 'file') continue
    if ((snap.incoming.get(id) ?? []).some(e => e.type === 'imports')) continue
    const outs = (snap.outgoing.get(id) ?? []).filter(e => e.type === 'imports').length
    if (outs === 0) continue
    out.push({ path: id, out: outs })
  }
  return out.sort((a, b) => b.out - a.out || a.path.localeCompare(b.path)).slice(0, limit)
}

/** Крупная часть проекта: `src/core/agent/x.ts` → `src/core`. */
function topArea(filePath: string): string {
  const parts = filePath.split('/')
  if (parts.length > 2) return parts.slice(0, 2).join('/')
  return parts.length > 1 ? parts[0] : '.'
}

function fmtAreas(areas: Map<string, number>, max = 6): string {
  const top = [...areas.entries()].sort((a, b) => b[1] - a[1]).slice(0, max)
  return top.map(([area, n]) => `${area} (${n})`).join(', ')
}

/** Совместный вывод хитов семантики: ранг, локация, канал совпадения, связи. */
function fmtSemanticHits(projectId: string, hits: CodeMapSemanticHit[], withRelations = true): string[] {
  const lines: string[] = []
  hits.forEach((h, i) => {
    const by = h.matchedBy === 'both' ? ' (name+meaning)' : h.matchedBy === 'semantic' ? ' (meaning)' : ' (name)'
    lines.push(`${i + 1}. ${fmtNode(h.node)}${by}`)
    if (withRelations && i < 3) lines.push(...fmtRelations(projectId, h.node))
  })
  return lines
}

// ─── Разрешение одной цели: без молчаливого выбора однофамильца ──────────────
//
// Раньше цель бралась как findNodes(...)[0]: при двух одноимённых символах
// агент молча получал случайный узел и строил на нём callers/affected.
// Теперь порядок строгий: точный nodeId → точный путь файла → уникальное
// точное имя → уникальный partial. Неоднозначность возвращается списком
// кандидатов (path:line + nodeId), выбор остаётся за агентом.

type TargetResolution =
  | { status: 'ok'; node: CodeMapNode }
  | { status: 'none' }
  | { status: 'ambiguous'; input: string; candidates: CodeMapNode[] }

const AMBIGUOUS_CANDIDATES_SHOWN = 12
/** Сколько совпадений тянуть из БД, чтобы увидеть дубли имён за пределами limit. */
const TARGET_MATCH_FETCH = 60

const FILE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|py|go|rs|java|kt|kts|cs|cpp|cc|cxx|c|h|hpp|rb|php|swift|scala|sh|bash|ps1|sql|md|mdx|json|jsonc|ya?ml|toml|css|scss|sass|less|html|vue|svelte|astro|dart|lua|ex|exs|erl|clj|hs|zig|nim|proto|graphql)$/i

/** Пути в графе относительные с '/', а ввод агента может быть с '\' или './'. */
function normalizePathInput(raw: string): string {
  let p = raw.trim().replace(/\\/g, '/')
  while (p.startsWith('./')) p = p.slice(2)
  return p.replace(/\/{2,}/g, '/')
}

/** Похоже на путь (а не на имя символа) — тогда файл важнее одноимённых символов. */
function looksLikeFilePath(input: string): boolean {
  return input.includes('/') || FILE_EXT_RE.test(input)
}

/** Файловые узлы, чей путь совпадает с вводом точно или по basename/суффиксу. */
function matchFileNodes(projectId: string, rawPath: string): CodeMapNode[] {
  const p = normalizePathInput(rawPath)
  if (!p) return []
  const suffix = `/${p}`
  const out: CodeMapNode[] = []
  for (const f of store.listFiles(projectId)) {
    if (f.path !== p && !f.path.endsWith(suffix) && f.path.split('/').pop() !== p) continue
    const node = store.getNode(projectId, f.path)
    if (node) out.push(node)
  }
  return out
}

function ambiguousTarget(input: string, candidates: CodeMapNode[]): TargetResolution {
  return { status: 'ambiguous', input, candidates }
}

/** Кандидат для выбора агентом: name/kind — path:line и точный nodeId. */
function fmtCandidate(n: CodeMapNode): string {
  return `${fmtNode(n)}  [nodeId: ${n.id}]`
}

/** `lines 12-40` — границы, которые агент может сразу скормить read_file. */
function fmtLineLabel(n: CodeMapNode): string {
  if (!n.lineStart) return ''
  return n.lineEnd > n.lineStart ? `lines ${n.lineStart}-${n.lineEnd}` : `line ${n.lineStart}`
}

/** Узел больше этого — контейнер: читать его целиком дороже, чем найти член. */
const LARGE_SYMBOL_LINES = 300

/**
 * Готовая команда чтения узла — карта уже знает обе границы, поэтому агенту
 * не нужно угадывать `limit` (без него read_file отдаёт 400 строк).
 * null — узел без тела (файл, пакет) или без строки вовсе.
 */
function fmtReadHint(n: CodeMapNode): string | null {
  if (n.kind === 'file' || n.kind === 'package' || !n.lineStart) return null
  if (!n.lineEnd || n.lineEnd <= n.lineStart) {
    return `  read: from line ${n.lineStart} — end line not recorded for this node, take the length from the file`
  }
  const span = n.lineEnd - n.lineStart + 1
  if (span > LARGE_SYMBOL_LINES) {
    return `  read: ${span} lines (${n.lineStart}-${n.lineEnd}) — too large to read whole: action=search the inner symbol instead`
  }
  return `  read: read_file offset=${n.lineStart} limit=${span}`
}

function fmtSearchResult(n: CodeMapNode, truncated?: ReadonlySet<string>): string {
  // Хит из файла, чей разбор оборван на капе, — неполное свидетельство: имя
  // найдено, но соседние символы могли не попасть в индекс.
  const mark = truncated?.has(n.filePath) ? '  (file parse truncated — list is incomplete)' : ''
  // Canonical ids already include the entire relative path. Keep it once.
  if (n.id === n.filePath && n.kind === 'file') return `[file] [nodeId: ${n.id}]`
  if (n.filePath && n.id.startsWith(`${n.filePath}#`)) {
    const at = fmtLineLabel(n)
    return `${n.name} [${n.kind}]${at ? ` ${at}` : ''} [nodeId: ${n.id}]${mark}`
  }
  return `${fmtCandidate(n)}${mark}`
}

/**
 * Честность покрытия файла. Карта НЕ индексирует всё и НЕ разбирает крупные
 * файлы целиком: Rust-парсер обрывает обход на MAX_NODES/MAX_DEFINITIONS, а
 * CSS/JSON/конфиги грамматики не имеют вовсе. Без этой пометки «символа нет в
 * списке» читается агентом как «символа нет в проекте» — самый дорогой вид
 * ложного нуля, потому что он ведёт к правке не того места.
 */
function fmtFileCoverage(projectId: string, filePath: string): string[] {
  const file = store.getFile(projectId, filePath)
  if (!file) {
    return [
      '  coverage: NOT INDEXED — this file is absent from the map (no grammar for its type, an ignore rule, or a size cap).',
      '            Nothing above is evidence of absence: read it with read_file, or find text with search_code.',
    ]
  }
  if (!file.truncated) return []
  return [
    '  coverage: PARSE TRUNCATED at the definition cap — this file holds more symbols than the map kept.',
    '            A symbol missing from the list above may still exist here: read the file or search_code before concluding it is absent.',
  ]
}

/** Файлы, чей разбор оборван на капе: их список символов неполон по определению. */
function truncatedFiles(projectId: string): Array<{ path: string }> {
  return store.listFiles(projectId).filter(f => f.truncated).map(f => ({ path: f.path }))
}

function ambiguousResult(label: string, resolution: { input: string; candidates: CodeMapNode[] }): ToolResult {
  const total = resolution.candidates.length
  const shown = resolution.candidates.slice(0, AMBIGUOUS_CANDIDATES_SHOWN)
  const lines = [
    `Ambiguous ${label} "${resolution.input}" — ${total} node${total === 1 ? '' : 's'} match, refusing to pick one silently:`,
    ...shown.map(n => '  ' + fmtCandidate(n)),
  ]
  if (total > shown.length) {
    lines.push(`  … and ${total - shown.length} more — narrow the query (file path, parent name or exact nodeId).`)
  }
  lines.push(label === 'path start' || label === 'path end'
    ? `Re-run with the exact ID above in "${label === 'path start' ? 'query' : 'to'}".`
    : 'Re-run with "nodeId" (exact id above), or use a file-qualified query like "path/to/file.ts#name".')
  return { success: false, output: '', error: lines.join('\n') }
}

/** Цель по строке: точный id → точный путь → "файл#имя" → уникальное имя → уникальный partial. */
function resolveTarget(projectId: string, rawInput: string): TargetResolution {
  const input = rawInput.trim()
  if (!input) return { status: 'none' }

  // 1. Точный nodeId (у файлового узла id === путь — покрывает и точный путь).
  const byId = store.getNode(projectId, input)
  if (byId) return { status: 'ok', node: byId }

  // 2. Тот же путь, но с '\' или './': нормализуем, не превращая путь в имя.
  const asPath = normalizePathInput(input)
  if (asPath !== input) {
    const byPath = store.getNode(projectId, asPath)
    if (byPath) return { status: 'ok', node: byPath }
  }
  if (looksLikeFilePath(asPath)) {
    const files = matchFileNodes(projectId, asPath)
    if (files.length === 1) return { status: 'ok', node: files[0] }
    if (files.length > 1) return ambiguousTarget(input, files)
  }

  // 3. Уточнение "path/to/file.ts#name" — файл снимает неоднозначность имени.
  const hashIdx = input.lastIndexOf('#')
  if (hashIdx > 0 && hashIdx < input.length - 1) {
    const scoped = resolveFileScoped(projectId, input.slice(0, hashIdx), input.slice(hashIdx + 1))
    if (scoped) return scoped
  }

  // findNodes ищет LIKE по имени, поэтому в выдачу попадают и файловые узлы
  // ("auth" → "auth.ts"): для действий над символами они — второй сорт.
  const matches = store.findNodes(projectId, input, TARGET_MATCH_FETCH)
  const symbols = matches.filter(m => m.kind !== 'file')
  const fileHits = matches.filter(m => m.kind === 'file')

  // 4. Уникальное точное имя важнее любых частичных совпадений.
  const exactNames = symbols.filter(m => m.name === input)
  if (exactNames.length === 1) return { status: 'ok', node: exactNames[0] }
  if (exactNames.length > 1) return ambiguousTarget(input, exactNames)

  // 4b. Регистр не совпал, но точное имя единственное.
  const lower = input.toLowerCase()
  const ciExact = symbols.filter(m => m.name.toLowerCase() === lower)
  if (ciExact.length === 1) return { status: 'ok', node: ciExact[0] }
  if (ciExact.length > 1) return ambiguousTarget(input, ciExact)

  // 5. Частичное совпадение годится только если оно единственное.
  if (symbols.length === 1) return { status: 'ok', node: symbols[0] }
  if (symbols.length > 1) return ambiguousTarget(input, symbols)

  // 6. Символов нет — файл по имени (запрос вида "auth" без расширения).
  if (fileHits.length === 1) return { status: 'ok', node: fileHits[0] }
  if (fileHits.length > 1) return ambiguousTarget(input, fileHits)

  return { status: 'none' }
}

/** "path/to/file.ts#name" → узел с таким именем внутри этого файла. */
function resolveFileScoped(projectId: string, rawPath: string, rawName: string): TargetResolution | null {
  const name = rawName.trim()
  if (!name) return null
  const files = matchFileNodes(projectId, rawPath)
  if (files.length === 0) return null
  const filePaths = new Set(files.map(f => f.filePath))
  const inFiles = store.findNodes(projectId, name, TARGET_MATCH_FETCH)
    .filter(n => n.kind !== 'file' && filePaths.has(n.filePath))
  if (inFiles.length === 0) return null
  const exact = inFiles.filter(n => n.name === name)
  const pool = exact.length ? exact : inFiles
  if (pool.length === 1) return { status: 'ok', node: pool[0] }
  return ambiguousTarget(`${rawPath}#${name}`, pool)
}

/**
 * Цель из args. nodeId — строго exact: устаревший id не должен «попасть»
 * в однофамильца (иначе ошибка агенту, а не другой символ).
 */
function resolveArgsTarget(projectId: string, args: ProjectMapArgs): TargetResolution {
  if (args.nodeId) {
    const node = store.getNode(projectId, args.nodeId)
    return node ? { status: 'ok', node } : { status: 'none' }
  }
  if (args.query) return resolveTarget(projectId, args.query)
  return { status: 'none' }
}

function targetError(input: string, viaNodeId: boolean): ToolResult {
  return viaNodeId
    ? { success: false, output: '', error: `No map node with id "${input}" (stale id? re-run action=search to get fresh nodeIds).` }
    : { success: false, output: '', error: `No map node matches "${input}".` }
}

/** Единая цель для callers/callees/explain: узел либо готовый ответ с причиной. */
function pickSingleTarget(projectId: string, args: ProjectMapArgs): { node: CodeMapNode } | { result: ToolResult } {
  if (!args.nodeId && !args.query) {
    return { result: { success: false, output: '', error: 'Provide "nodeId" or "query" to identify the symbol.' } }
  }
  const resolution = resolveArgsTarget(projectId, args)
  if (resolution.status === 'ok') return { node: resolution.node }
  if (resolution.status === 'ambiguous') return { result: ambiguousResult('target', resolution) }
  return { result: targetError((args.nodeId ?? args.query)!, Boolean(args.nodeId)) }
}

/** Файловая цель для affected: точный путь → уникальный basename/суффикс. */
function resolveFileTarget(projectId: string, rawPath: string): TargetResolution {
  const p = normalizePathInput(rawPath)
  const exact = store.getNode(projectId, p)
  if (exact?.kind === 'file') return { status: 'ok', node: exact }
  const files = matchFileNodes(projectId, p)
  if (files.length === 1) return { status: 'ok', node: files[0] }
  if (files.length > 1) return ambiguousTarget(rawPath, files)
  return { status: 'none' }
}

/** Keep complete rows, including exact paths/ids, and reserve room for the truncation notice. */
export function trimToBudget(lines: string[], budgetTokens: number): string {
  const budget = Number.isFinite(budgetTokens) ? Math.max(80, Math.min(MAX_BUDGET_TOKENS, budgetTokens)) : DEFAULT_BUDGET_TOKENS
  const limitChars = Math.floor(budget * CHARS_PER_TOKEN)
  let used = 0
  let kept = 0
  while (kept < lines.length && used + lines[kept].length + (kept > 0 ? 1 : 0) <= limitChars) {
    used += lines[kept].length + (kept > 0 ? 1 : 0)
    kept++
  }
  if (kept === lines.length) return lines.join('\n')
  const notice = (count: number) => `… trimmed ${count} line${count === 1 ? '' : 's'} by budget (narrow the query or raise "budget")`
  while (kept && used + 1 + notice(lines.length - kept).length > limitChars) {
    kept--
    used -= lines[kept].length + (kept > 0 ? 1 : 0)
  }
  return [...lines.slice(0, kept), notice(lines.length - kept)].join('\n')
}

export async function projectMapQuery(args: ProjectMapArgs, projectId?: string): Promise<ToolResult> {
  if (!projectId) {
    return { success: false, output: '', error: 'No active project for project_map. Open a project first.' }
  }
  const status = store.getStatus(projectId)
  if (status.state === 'idle' && status.totalNodes === 0) {
    return { success: false, output: '', error: 'Project map is not built yet. It builds in the background — try again shortly, or use search_code/read_file meanwhile.' }
  }
  // partial — карта рабочая, но инвентарь файлов неполон: предупреждаем честно,
  // иначе агент примет «нет в графе» за «нет в проекте».
  const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(Math.floor(args.limit!), 100)) : 12
  const budget = args.budget ?? DEFAULT_BUDGET_TOKENS
  const started = Date.now()

  try {
    const result = await runAction(args, projectId, limit, status)
    const notices: string[] = []
    if (result.success && ANALYTICS_ACTIONS.has(args.action)) {
      const snap = getSnapshot(projectId)
      const capped = [
        snap.coverage.nodesTruncated ? `${snap.nodes.size.toLocaleString('en-US')} nodes` : '',
        snap.coverage.edgesTruncated ? `${snap.edges.toLocaleString('en-US')} edges` : '',
      ].filter(Boolean)
      if (capped.length) notices.push(`NOTE: analytics snapshot truncated (cap: ${capped.join(', ')}). Missing paths or dependencies are not proof of absence. Verify with search_code/read_file.`)
    }
    if (result.success && status.state === 'partial') notices.push('NOTE: file inventory is incomplete; some files may be missing.')
    if (result.success) result.output = trimToBudget([...notices, ...result.output.split('\n')], budget)
    else if (result.error) result.error = trimToBudget(result.error.split('\n'), budget)
    log('[project_map] action=%s project=%s → %d chars in %dms',
      args.action, projectId.slice(0, 8), result.output.length, Date.now() - started)
    return result
  } catch (e) {
    log('[project_map] action=%s FAILED in %dms: %s',
      args.action, Date.now() - started, e instanceof Error ? e.message : String(e))
    return { success: false, output: '', error: trimToBudget((e instanceof Error ? e.message : String(e)).split('\n'), budget) }
  }
}

async function runAction(
  args: ProjectMapArgs,
  projectId: string,
  limit: number,
  status: import('../../shared/projectMap').CodeMapStatus,
): Promise<ToolResult> {
  switch (args.action) {
      case 'overview': {
        const hubs = store.getImportHubs(projectId).map(({ label, count }) => `  ${label} — imported by ${count}`)
        // Ядро архитектуры — сразу в обзоре: чаще всего именно оно нужно вместо чтения файлов.
        const gods = godNodes(projectId, 5)
        const godLines = gods.length
          ? ['Architecture hubs (god nodes):', ...gods.map(g => `  ${g.node.name} [${g.node.kind}] — ${g.node.filePath}:${g.node.lineStart} (fan-in ${g.fanIn}, fan-out ${g.fanOut})`)]
          : []
        // L0: с чего начинается выполнение. Файл без импортёров, который сам
        // импортирует других, — это точка входа процесса/роута, а не «модуль».
        const entries = entryPointFiles(projectId, 8)
        const entryLines = entries.length
          ? ['Entry points (no file imports them — process/route starts):',
            ...entries.map(e => `  ${e.path} — imports ${e.out} file(s)`)]
          : []
        // Усечённые разборы — часть картины проекта, а не мелочь: в этих файлах
        // список символов неполон, и вывод «такого символа нет» по ним неверен.
        const truncList = truncatedFiles(projectId)
        const truncLine = truncList.length
          ? `Parse coverage: ${truncList.length} of ${status.indexedFiles} indexed files hit the parser cap — their symbol lists are incomplete (e.g. ${truncList.slice(0, 3).map(f => f.path).join(', ')}).`
          : ''
        const out = [
          `Project map: ${status.state}, ${status.totalNodes} nodes, ${status.totalEdges} edges, ${status.indexedFiles} indexed files.`,
          truncLine,
          entryLines.join('\n'),
          hubs.length ? `Most imported:\n${hubs.join('\n')}` : '',
          godLines.join('\n'),
          entries.length ? 'For what a part of the project is responsible: action=subsystem with a directory (e.g. "src/core/agent").' : '',
        ].filter(Boolean).join('\n')
        return { success: true, output: out }
      }

      case 'god': {
        const gods = godNodes(projectId, limit)
        if (gods.length === 0) return { success: true, output: 'No call/import edges in the map yet.' }
        const lines = [`Architecture hubs — top ${gods.length} by degree (fan-in + fan-out):`]
        gods.forEach((g, i) => {
          lines.push(`${i + 1}. ${fmtNode(g.node)} — degree ${g.degree} (in ${g.fanIn} / out ${g.fanOut})`)
        })
        return { success: true, output: lines.join('\n') }
      }

      case 'communities': {
        const { communities } = computeCommunities(projectId)
        if (communities.length === 0) return { success: true, output: 'No edges to cluster — map has calls/imports yet to resolve.' }
        // Одиночные узлы (переменные/поля без calls/imports) — не подсистемы:
        // без этого фильтра список начинается с «N clusters», где N ≈ число узлов.
        const linked = communities.filter(c => c.size >= 2)
        const isolated = communities.reduce((sum, c) => sum + (c.size === 1 ? 1 : 0), 0)
        if (linked.length === 0) {
          return { success: true, output: `No subsystems yet — ${isolated} symbols have no call/import edges.` }
        }
        const shown = linked.slice(0, limit)
        const lines = [
          `Subsystems (Louvain): ${linked.length} cluster${linked.length === 1 ? '' : 's'} with 2+ linked symbols` +
            (isolated > 0 ? ` | ${isolated} isolated symbols (no calls/imports)` : ''),
          `Showing ${shown.length} largest.`,
        ]
        for (const c of shown) {
          const dir = c.topDir ? ` — ${c.topDir}` : ''
          lines.push(`\n[${c.id}] ${c.label} (${c.size} nodes)${dir}`)
          for (const n of c.topNodes) lines.push(`   ${n.name} — ${n.filePath} (in ${n.fanIn})`)
        }
        return { success: true, output: lines.join('\n') }
      }

      case 'path': {
        if (!args.query || !args.to) {
          return { success: false, output: '', error: 'path requires "query" (from) and "to" — names, ids or file paths.', }
        }
        const from = resolveTarget(projectId, args.query)
        if (from.status === 'ambiguous') return ambiguousResult('path start', from)
        if (from.status === 'none') return { success: false, output: '', error: `No map node matches "${args.query}".` }
        const to = resolveTarget(projectId, args.to)
        if (to.status === 'ambiguous') return ambiguousResult('path end', to)
        if (to.status === 'none') return { success: false, output: '', error: `No map node matches "${args.to}".` }
        const res = findPath(projectId, from.node.id, to.node.id, { maxDepth: args.depth, relations: args.relations })
        if (!res.found) {
          return { success: true, output: `No path found from ${from.node.name} to ${to.node.name} within depth ${args.depth ?? 6} (calls/references/imports).` }
        }
        const reversed = res.hops.filter(h => h.direction === 'reverse').length
        const lines = [
          `Path ${from.node.name} → ${to.node.name}: ${res.hops.length - 1} hop(s)` +
            `${res.weakest ? `, weakest edge ${res.weakest}` : ''}` +
            ` — confidence ${(res.confidence * 100).toFixed(0)}% is the edge-precision weight, not a probability.`,
        ]
        if (!res.directed) {
          lines.push(`  Not a call chain: ${reversed} hop(s) go against the edge direction (drawn as <--). ` +
            'Those mean the next node calls the previous one — this is reachability, not "A calls B".')
        }
        res.hops.forEach((hop, i) => {
          if (i === 0) { lines.push(`  1. ${fmtNode(hop.node!)}`); return }
          const mark = hop.precision === 'resolved' ? '' : hop.precision === 'ambiguous' ? ' ?' : hop.precision === 'external' ? ' (ext)' : ' ~'
          const arrow = hop.direction === 'reverse' ? `<--${hop.type}${mark}--` : `--${hop.type}${mark}-->`
          lines.push(`  ${i + 1}. ${arrow} ${fmtNode(hop.node!)}`)
        })
        return { success: true, output: lines.join('\n') }
      }

      case 'explain': {
        const picked = pickSingleTarget(projectId, args)
        if ('result' in picked) return picked.result
        const node = picked.node
        const { communities, assignment } = computeCommunities(projectId)
        const cid = assignment.get(node.id)
        const community = cid != null ? communities.find(c => c.id === cid) : undefined
        const callers = store.getCallers(projectId, node.id)
        const callees = store.getCallees(projectId, node.id)
        const lines = [`${fmtNode(node)}`]
        // Покрытие — до связей: неполный список вызывающих читается как
        // «этот символ нигде не используется», а это неверно для усечённых файлов.
        lines.push(...fmtFileCoverage(projectId, node.filePath))
        const hint = fmtReadHint(node)
        if (hint) lines.push(hint)
        if (node.signature) lines.push(`  signature: ${node.signature}`)
        if (node.doc) lines.push(`  doc: ${node.doc.slice(0, 400).replace(/\s+/g, ' ')}`)
        lines.push(`  exported: ${node.exported ? 'yes' : 'no'}`)
        if (community) lines.push(`  subsystem: [${community.id}] ${community.label} (${community.size} nodes)`)
        if (callers.length) {
          lines.push(`\nCalled by (${callers.length}):`)
          for (const e of callers.slice(0, limit)) lines.push('  ' + fmtEdge(e, store.getNode(projectId, e.fromNode), 'from'))
        }
        if (callees.length) {
          lines.push(`\nCalls (${callees.length}):`)
          for (const e of callees.slice(0, limit)) lines.push('  ' + fmtEdge(e, store.getNode(projectId, e.toNode), 'to'))
        }
        const fileImports = store.getFileEdges(projectId, node.filePath, 'out').slice(0, 10)
        const fileDependents = store.getFileEdges(projectId, node.filePath, 'in').slice(0, 10)
        if (fileImports.length) {
          lines.push(`\nFile ${node.filePath} imports:`)
          for (const e of fileImports) lines.push('  ' + fmtEdge(e, store.getNode(projectId, e.toNode), 'to'))
        }
        if (fileDependents.length) {
          lines.push(`Imported by:`)
          for (const e of fileDependents) lines.push('  ' + fmtEdge(e, store.getNode(projectId, e.fromNode), 'from'))
        }
        return { success: true, output: lines.join('\n') }
      }

      case 'affected_files': {
        // Внутренний запрос get_diagnostics: транзитивное замыкание по
        // зависимым файлам в виде JSON, без форматирования для человека.
        const seeds = (args.paths ?? []).map(p => p.replace(/\\/g, '/').replace(/^\.\//, ''))
        if (!seeds.length) return { success: false, output: '', error: 'affected_files requires "paths".' }
        const files = affectedFileClosure(projectId, seeds, args.depth ?? 2)
        return { success: true, output: JSON.stringify({ files }) }
      }

      case 'affected': {
        let target: CodeMapNode
        if (args.nodeId) {
          const byId = store.getNode(projectId, args.nodeId)
          if (!byId) {
            return { success: false, output: '', error: `No map node with id "${args.nodeId}" (stale id? re-run action=search to get fresh nodeIds).` }
          }
          target = byId
        } else if (args.path) {
          const file = resolveFileTarget(projectId, args.path)
          if (file.status === 'ambiguous') return ambiguousResult('file path', file)
          if (file.status === 'none') return { success: false, output: '', error: `No file in the map matches "${args.path}".` }
          target = file.node
        } else if (args.query) {
          const resolved = resolveTarget(projectId, args.query)
          if (resolved.status === 'ambiguous') return ambiguousResult('target', resolved)
          if (resolved.status === 'none') return { success: false, output: '', error: `No map node matches "${args.query}".` }
          target = resolved.node
        } else {
          return { success: false, output: '', error: 'affected requires "nodeId", "path" or "query".' }
        }
        const res = affectedNodes(projectId, target.id, { depth: args.depth ?? 3, relations: args.relations, limit: limit * 8 })
        // Цель из файла с оборванным разбором: её собственные вызовы могли не
        // попасть в индекс, значит «нет зависимых» — не доказательство.
        const coverage = fmtFileCoverage(projectId, target.filePath)
        if (res.results.length === 0) {
          return { success: true, output: [`No dependents found for ${target.name} within the requested depth and relations.`, ...coverage].join('\n') }
        }
        const lines = [
          `Impact of changing ${fmtNode(target)}: ${res.results.length} dependent node(s) within depth ${args.depth ?? 3}`,
          ...coverage,
          'Files affected:',
          ...res.byFile.slice(0, limit).map(f => `  ${f.filePath} — ${f.count} node(s)`),
          '\nDependents:',
          ...res.results.slice(0, limit).map(r => `  ${'  '.repeat(Math.min(r.depth - 1, 3))}${fmtNode(r.node)} — via ${r.via} (depth ${r.depth})`),
        ]
        return { success: true, output: lines.join('\n') }
      }

      case 'search': {
        if (!args.query) return { success: false, output: '', error: 'search requires "query" (symbol name).' }
        // Тянем больше строк, чем покажем: иначе дубли имён за пределами limit
        // выглядят как «единственное совпадение» и выбираются молча.
        const fetchLimit = Math.max(limit, TARGET_MATCH_FETCH)
        const fetched = store.findNodes(projectId, args.query, fetchLimit)
        // Разбор, оборванный на капе, делает «нет матчей» недоказанным: символ
        // мог не попасть в индекс. Это самый дешёвый способ соврать агенту.
        const truncatedPaths = new Set(truncatedFiles(projectId).map(f => f.path))
        if (fetched.length === 0) {
          const lines0 = [`No symbols matching "${args.query}".`]
          if (truncatedPaths.size) {
            lines0.push(
              `NOTE: ${truncatedPaths.size} indexed file(s) have a truncated parse, so a symbol there may exist without being listed.`,
              `Check the biggest ones with action=file, or find the text with search_code: ${[...truncatedPaths].slice(0, 4).join(', ')}${truncatedPaths.size > 4 ? ' …' : ''}`,
            )
          }
          return { success: true, output: lines0.join('\n') }
        }
        const shown = fetched.slice(0, limit)
        // nodeId в каждой строке — иначе одноимённые символы не различить
        // в callers/callees/explain/affected (у них на входе exact nodeId).
        const lines = shown.map(n => fmtSearchResult(n, truncatedPaths))
        const exact = fetched.filter(n => n.name === args.query)
        const truncated = fetched.length >= fetchLimit
        const single = !truncated && exact.length === 1
          ? exact[0]
          : !truncated && exact.length === 0 && fetched.length === 1
            ? fetched[0]
            : null
        if (single) {
          // Связи показываем, только когда цель однозначна: у однофамильцев
          // это были бы связи случайного узла.
          const hint = fmtReadHint(single)
          if (hint) lines.push(hint)
          const callers = store.getCallers(projectId, single.id, 8)
          const callees = store.getCallees(projectId, single.id, 8)
          if (callers.length) {
            lines.push(`\nCallers of ${single.name}:`)
            for (const e of callers) lines.push('  ' + fmtEdge(e, store.getNode(projectId, e.fromNode), 'from'))
          }
          if (callees.length) {
            lines.push(`\nCalls from ${single.name}:`)
            for (const e of callees) lines.push('  ' + fmtEdge(e, store.getNode(projectId, e.toNode), 'to'))
          }
        } else if (exact.length > 1) {
          lines.push(`\n${exact.length}${truncated ? '+' : ''} symbols named "${args.query}" — pass "nodeId" to pick one for callers/callees/explain/affected.`)
        } else {
          lines.push(`\n${truncated ? `${shown.length}+` : fetched.length} match(es) — pass "nodeId" to inspect one.`)
        }
        // Единственное точное имя не значит «единственное совпадение»: partial-хиты
        // перечислены выше, но агент должен понимать, чьи это связи.
        if (single && fetched.length > shown.length) {
          lines.push(`… ${fetched.length - shown.length} more match(es) not shown (raise "limit").`)
        } else if (single && fetched.length > 1) {
          lines.push(`(relations above are for the exact match ${single.id}; ${fetched.length - 1} partial match(es) listed above.)`)
        }
        return { success: true, output: lines.join('\n') }
      }

      case 'semantic': {
        if (!args.query) return { success: false, output: '', error: 'semantic requires "query" — a natural-language description of WHAT to find, e.g. "password validation logic" or "сжатие истории". For exact symbol names prefer action=search.' }
        // Берём с запасом: группировка «реализация / документация» должна иметь
        // из чего выбирать — иначе markdown-секции занимают все слоты выдачи.
        const res = await searchSemantic(projectId, args.query, Math.min(limit * 2, 40))
        const head = `Semantic search "${args.query}" — mode: ${res.mode}, ${res.indexedDocs}/${res.totalDocs} docs indexed:`
        if (res.hits.length === 0) {
          const note = res.mode === 'none'
            ? ' (project map has no indexed documents yet)'
            : ` ${lexicalNote(res.lexicalReason)}`
          return { success: true, output: `${head}\n  (no matches)${note}` }
        }
        const hits = rebalanceHits(res.hits, limit)
        const impl = hits.filter(h => !isDocHit(h.node))
        const docs = hits.filter(h => isDocHit(h.node))
        const lines = [head]
        // Верхний implementation-хит — единственное место, где цена промаха
        // высока: подсказываем точный диапазон, остальные читаются по ссылке.
        const firstImpl = impl[0] ?? hits[0]
        const hint = firstImpl ? fmtReadHint(firstImpl.node) : null
        if (hint) lines.push(hint)
        if (impl.length) lines.push(`Implementation (${impl.length}):`, ...fmtSemanticHits(projectId, impl))
        if (docs.length) {
          lines.push(`Documentation / related sections (${docs.length}) — read as orientation, not as the place to change code:`,
            ...fmtSemanticHits(projectId, docs, false))
        }
        if (res.mode === 'lexical') lines.push(lexicalNote(res.lexicalReason))
        return { success: true, output: lines.join('\n') }
      }

      case 'callers':
      case 'callees': {
        const picked = pickSingleTarget(projectId, args)
        if ('result' in picked) return picked.result
        const node = picked.node
        const direction = args.action === 'callers' ? 'in' : 'out'
        const shown = direction === 'in' ? store.getCallers(projectId, node.id, limit) : store.getCallees(projectId, node.id, limit)
        const total = shown.length < limit ? shown.length : store.countNodeEdges(projectId, node.id, direction)
        const header = `${direction === 'in' ? 'Callers of' : 'Calls from'} ${fmtNode(node)} (${total} total):`
        if (shown.length === 0) return { success: true, output: header + '\n  (none)' }
        const lines = shown.map(e => '  ' + fmtEdge(e, store.getNode(projectId, args.action === 'callers' ? e.fromNode : e.toNode), args.action === 'callers' ? 'from' : 'to'))
        return { success: true, output: [header, ...lines].join('\n') }
      }

      case 'file': {
        if (!args.path) return { success: false, output: '', error: 'file requires "path" (relative file path).' }
        const filePath = normalizePathInput(args.path)
        const symbols = store.getFileSymbols(projectId, filePath, limit)
        const coverage = fmtFileCoverage(projectId, filePath)
        if (!symbols.total && store.getNode(projectId, filePath)?.kind !== 'file') {
          return { success: true, output: [`No map data for "${args.path}".`, ...coverage].join('\n') }
        }
        const deps = store.getFileEdges(projectId, filePath, 'out', limit)
        const dependents = store.getFileEdges(projectId, filePath, 'in', limit)
        const lines = [`File: ${filePath} (${symbols.total} symbols)`, ...coverage]
        if (symbols.total) {
          lines.push('Symbols:')
          // Диапазоны вместо голого начала: список символов файла — это ровно
          // то место, откуда агент идёт читать, и здесь limit угадывать не надо.
          for (const n of symbols.nodes) {
            const at = fmtLineLabel(n)
            lines.push(`  ${n.name} [${n.kind}]${n.parentName ? ` (${n.parentName})` : ''}${at ? ` ${at}` : ''}`)
          }
          if (symbols.total > symbols.nodes.length) {
            lines.push(`  … ${symbols.total - symbols.nodes.length} more symbol(s) not shown (raise "limit").`)
          }
        }
        if (deps.length) {
          lines.push('Imports:')
          for (const e of deps) lines.push('  ' + fmtEdge(e, store.getNode(projectId, e.toNode), 'to'))
        }
        if (dependents.length) {
          lines.push('Imported by:')
          for (const e of dependents) lines.push('  ' + fmtEdge(e, store.getNode(projectId, e.fromNode), 'from'))
        }
        return { success: true, output: lines.join('\n') }
      }

      case 'subsystem': {
        if (!args.query) {
          return { success: false, output: '', error: 'subsystem requires "query" — a directory or path prefix, e.g. "src/core/agent".' }
        }
        const prefix = normalizePathInput(args.query).replace(/\/+$/, '')
        const allFiles = store.listFiles(projectId)
        const files = allFiles.filter(f => f.path === prefix || f.path.startsWith(prefix + '/'))
        if (files.length === 0) {
          // Подсказка вместо «ничего не найдено»: ближайшие каталоги под префиксом.
          const dirs = new Map<string, number>()
          for (const f of allFiles) {
            if (!f.path.startsWith(prefix)) continue
            const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '.'
            dirs.set(dir, (dirs.get(dir) ?? 0) + 1)
          }
          const hint = [...dirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
            .map(([dir, n]) => `  ${dir} — ${n} file(s)`).join('\n')
          return {
            success: true,
            output: `No indexed files under "${prefix}".` + (hint ? `\nClosest directories:\n${hint}` : ''),
          }
        }
        const snap = getSnapshot(projectId)
        const areaFiles = new Set(files.map(f => f.path))
        const inArea = (p: string): boolean => areaFiles.has(p)

        // Ключевые символы — по входящим calls/references: это и есть «лицо»
        // подсистемы, а не самый длинный файл.
        const keySymbols = [...snap.nodes.values()]
          .filter(n => n.kind !== 'file' && n.kind !== 'package' && inArea(n.filePath))
          .map(n => ({ n, fanIn: (snap.incoming.get(n.id) ?? []).length }))
          .filter(x => x.fanIn > 0)
          .sort((a, b) => b.fanIn - a.fanIn || a.n.name.localeCompare(b.n.name))
          .slice(0, 6)

        // Точки входа подсистемы: файл, который никто ВНУТРИ неё не импортирует.
        const entries = files
          .map(f => {
            const ins = (snap.incoming.get(f.path) ?? [])
              .filter(e => e.type === 'imports' && inArea(snap.nodes.get(e.id)?.filePath ?? '')).length
            const outs = (snap.outgoing.get(f.path) ?? []).filter(e => e.type === 'imports').length
            return { path: f.path, ins, outs }
          })
          .filter(x => x.ins === 0 && x.outs > 0)
          .sort((a, b) => b.outs - a.outs || a.path.localeCompare(b.path))
          .slice(0, 6)

        // Связи с остальным проектом — по крупным частям, а не по файлам.
        const outAreas = new Map<string, number>()
        const inAreas = new Map<string, number>()
        for (const f of files) {
          for (const e of snap.outgoing.get(f.path) ?? []) {
            if (e.type !== 'imports') continue
            const target = snap.nodes.get(e.id)?.filePath
            if (!target || inArea(target)) continue
            const area = topArea(target)
            outAreas.set(area, (outAreas.get(area) ?? 0) + 1)
          }
          for (const e of snap.incoming.get(f.path) ?? []) {
            if (e.type !== 'imports') continue
            const src = snap.nodes.get(e.id)?.filePath
            if (!src || inArea(src)) continue
            const area = topArea(src)
            inAreas.set(area, (inAreas.get(area) ?? 0) + 1)
          }
        }

        const symbolCount = [...snap.nodes.values()]
          .filter(n => n.kind !== 'file' && n.kind !== 'package' && inArea(n.filePath)).length
        const lines = [`Subsystem ${prefix} — ${files.length} file(s), ${symbolCount} symbol(s).`]
        if (entries.length) {
          lines.push('Entry files (nothing inside the area imports them — start reading here):')
          for (const e of entries) lines.push(`  ${e.path} — imports ${e.outs} file(s)`)
        }
        if (keySymbols.length) {
          lines.push('Key symbols (by incoming calls/references):')
          for (const s of keySymbols) lines.push(`  ${fmtNode(s.n)} (in ${s.fanIn})`)
        }
        if (outAreas.size) lines.push(`Imports out: ${fmtAreas(outAreas)}`)
        if (inAreas.size) lines.push(`Imported by: ${fmtAreas(inAreas)}`)
        if (!entries.length && !keySymbols.length) {
          lines.push('(no cross-symbol edges inside this area — the map has nothing to rank here)')
        }
        return { success: true, output: lines.join('\n') }
      }

      default:
        return {
          success: false, output: '',
          error: `Unknown action "${args.action}". Use search|semantic|callers|callees|file|overview|subsystem|god|communities|path|explain|affected.`,
        }
  }
}

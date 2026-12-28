/**
 * Входной бюджет выдачи инструментов до модели.
 *
 * Детерминированный слой без LLM: получает все результаты одного tool-раунда
 * и общий token-бюджет, возвращает те же элементы в исходном порядке.
 * Полные оригиналы сохраняет вызывающий код (recall), здесь только AI-копии.
 * На каждый усечённый элемент резервируется место под маркер recall.
 *
 * Приоритеты: protected (не трогаем) → ошибки → логи → diff → визуал →
 * диагностика/саб-агенты → чтение/поиск/MCP → веб. Внутри приоритета —
 * честное распределение max-min: маленькие результаты остаются целыми.
 */
import { estimateTokens } from '../tokens/usageTracker'

/** Сколько токенов оставить вызывающему под маркер «оригинал в recall». */
export const RECALL_MARKER_RESERVE_TOKENS = 30

export interface ToolBatchItem {
  name: string
  text: string
  protected?: boolean
  args?: unknown
}

export interface BudgetedToolOutput {
  text: string
  truncated: boolean
}

type OutputKind =
  | 'error'
  | 'log'
  | 'diff'
  | 'visual'
  | 'diagnostics'
  | 'subagent'
  | 'read'
  | 'search'
  | 'mcp'
  | 'web'
  | 'text'

interface PreparedItem {
  index: number
  name: string
  text: string
  protected: boolean
  kind: OutputKind
  weight: number
  args: unknown
  fullTokens: number
  allocSize: number
  duplicateOf?: number
  pointerText?: string
  pointerTokens?: number
}

/** Вес при распределении бюджета: ошибки важнее логов, шумные страницы — ниже. */
const KIND_WEIGHT: Record<OutputKind, number> = {
  error: 20,
  log: 4,
  diff: 3,
  visual: 3,
  diagnostics: 2,
  subagent: 2,
  read: 1.5,
  search: 1.5,
  mcp: 1.5,
  text: 1.5,
  web: 1,
}

const VISUAL_TOOLS = new Set([
  'analyze_image', 'generate_image', 'analyze_video', 'analyze_audio',
  'browser_screenshot', 'screenshot',
])

const LOG_TOOLS = new Set(['run_command'])

function asText(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function argString(value: unknown, keys: string[]): string | undefined {
  const rec = asRecord(value)
  for (const key of keys) {
    const v = rec[key]
    if (typeof v === 'string' && v.trim()) return v
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  }
  return undefined
}

/** Короткий JSON-литерал для подсказки вызова инструмента. */
function q(value: string | undefined, maxLen = 80): string {
  const raw = value ?? ''
  const clipped = raw.length > maxLen ? raw.slice(0, maxLen) + '…' : raw
  return JSON.stringify(clipped)
}

function safeSlice(text: string, count: number): string {
  if (count <= 0) return ''
  if (count >= text.length) return text
  const prev = text.charCodeAt(count - 1)
  const next = text.charCodeAt(count)
  if (prev >= 0xD800 && prev <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
    return text.slice(0, count - 1)
  }
  return text.slice(0, count)
}

function splitLines(text: string): string[] {
  return text.split('\n')
}

function lineNumber(line: string): number | null {
  const m = /^(\d+)\|/.exec(line)
  return m ? Number(m[1]) : null
}

function isErrorOutput(text: string): boolean {
  return (
    /(?:^|\n)\[exit:\s*(?!0\b)(-?\d+)\]/.test(text)
    || /(?:^|\n)\[stderr\]:/.test(text)
    || /<tool_use_error>/i.test(text)
    || /(?:^|\n)(?:Error|TypeError|RangeError|ReferenceError|SyntaxError|URIError|EvalError|AggregateError):/.test(text)
    || /(?:^|\n)(?:Uncaught|Traceback \(most recent call last\)|panic:|fatal:)/.test(text)
    || /(?:^|\n)(?:FAILED|FAIL)\b/.test(text)
    || /(?:^|\n)(?:File not found|No files found \(|Command failed|Agent \S+ not found|is not supported in this context)/.test(text)
    || /"success"\s*:\s*false\b/.test(text)
    || /"isError"\s*:\s*true\b/.test(text)
    || /"is_error"\s*:\s*true\b/.test(text)
  )
}

function isLogOutput(name: string, text: string): boolean {
  if (LOG_TOOLS.has(name)) return true
  if (/^(?:get_|read_)?logs?$/.test(name)) return true
  const lines = text.split('\n')
  if (lines.length >= 6) {
    if (/(?:^|\n)\s*(?:\[?\d{4}-\d{2}-\d{2}[T ]|(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\b|npm (?:ERR!|warn)|yarn |pnpm |\[vite\]|webpack)/.test(text)) {
      return true
    }
  }
  return false
}

function isDiffOutput(text: string): boolean {
  const hasHunk = /^@@ .* @@/m.test(text)
  if (!hasHunk) return false
  return /^(?:diff --git |--- |\+\+\+ )/m.test(text)
}

function classify(name: string, text: string, args: unknown): OutputKind {
  if (isErrorOutput(text)) return 'error'
  if (isDiffOutput(text)) return 'diff'
  if (VISUAL_TOOLS.has(name)) return 'visual'
  if (name === 'get_diagnostics') return 'diagnostics'
  if (name === 'spawn_agent' || name === 'get_agent_status') return 'subagent'
  if (name.startsWith('mcp__') || name.startsWith('plugin__')
    || name === 'read_mcp_result' || name === 'discover_mcp_tools') return 'mcp'
  if (name === 'search_code' || name === 'find_files') return 'search'
  if (name === 'read_file' || name === 'read_files' || name === 'get_file_outline') return 'read'
  if (name === 'fetch_page') return 'web'
  if (isLogOutput(name, text)) return 'log'
  // JSON-результаты не имеют отдельного приоритета — важен только способ резать.
  const rec = asRecord(args)
  if (rec && (name === 'manage_chats' || name === 'read_chat')) return 'mcp'
  return 'text'
}

function duplicatePointer(first: PreparedItem): string {
  return `[Повтор вывода #${first.index + 1} (${first.name}): см. выше; полный оригинал в recall.]`
}

function prepareItems(items: ToolBatchItem[]): PreparedItem[] {
  const prepared: PreparedItem[] = []
  const seen = new Map<string, PreparedItem>()

  for (let index = 0; index < items.length; index++) {
    const raw = items[index] ?? ({} as ToolBatchItem)
    const name = asText(raw.name)
    const text = asText(raw.text)
    const protectedFlag = raw.protected === true
    const kind = classify(name, text, raw.args)
    const fullTokens = estimateTokens(text)
    const item: PreparedItem = {
      index,
      name,
      text,
      protected: protectedFlag,
      kind,
      weight: KIND_WEIGHT[kind],
      args: raw.args,
      fullTokens,
      allocSize: fullTokens,
    }

    if (text.length > 0) {
      const first = seen.get(text)
      if (first) {
        if (protectedFlag) {
          // Защищённый результат не подменяем указателем.
        } else {
          const pointer = duplicatePointer(first)
          const pointerTokens = estimateTokens(pointer)
          if (pointerTokens < fullTokens) {
            item.duplicateOf = first.index
            item.pointerText = pointer
            item.pointerTokens = pointerTokens
            item.allocSize = pointerTokens
          }
        }
      } else {
        seen.set(text, item)
      }
    }
    prepared.push(item)
  }
  return prepared
}

interface AllocationResult {
  allowances: Map<number, number>
  leftover: number
}

/**
 * Взвешенное max-min распределение: сначала полностью покрываются маленькие
 * результаты, затем остаток делится пропорционально весам (ошибки/логи
 * получают больше), но ни один непустой элемент не остаётся без доли.
 */
function allocateWeighted(
  items: Array<{ index: number; size: number; weight: number }>,
  budget: number,
): AllocationResult {
  const allowances = new Map<number, number>()
  let remaining = Math.max(0, Math.floor(budget))
  const pending = [...items].sort((a, b) => a.index - b.index)
  if (pending.length === 0) return { allowances, leftover: remaining }

  const done = new Set<number>()
  for (let guard = 0; guard <= pending.length + 2; guard++) {
    const active = pending.filter(item => !done.has(item.index))
    if (!active.length) break
    const totalWeight = active.reduce((sum, item) => sum + Math.max(0.01, item.weight), 0)
    let saturated = false
    for (const item of active) {
      const share = remaining * Math.max(0.01, item.weight) / totalWeight
      if (item.size <= share) {
        allowances.set(item.index, item.size)
        done.add(item.index)
        remaining -= item.size
        saturated = true
      }
    }
    if (saturated) continue

    // Никто не влезает целиком — делим остаток по весам; остаток от Floor
    // отдаём по одному токену самым приоритетным (больший вес, затем порядок).
    let used = 0
    const fractions: Array<{ index: number; frac: number; weight: number }> = []
    for (const item of active) {
      const exact = remaining * Math.max(0.01, item.weight) / totalWeight
      const base = Math.floor(exact)
      allowances.set(item.index, base)
      used += base
      fractions.push({ index: item.index, frac: exact - base, weight: item.weight })
    }
    let rest = remaining - used
    fractions.sort((a, b) => b.weight - a.weight || b.frac - a.frac || a.index - b.index)
    for (const entry of fractions) {
      if (rest <= 0) break
      allowances.set(entry.index, (allowances.get(entry.index) ?? 0) + 1)
      rest--
    }
    remaining = rest
    break
  }
  return { allowances, leftover: remaining }
}

function allocateByPriority(items: PreparedItem[], budget: number): Map<number, number> {
  return allocateWeighted(
    items.map(item => ({ index: item.index, size: item.allocSize, weight: item.weight })),
    budget,
  ).allowances
}

function countWillTruncate(items: PreparedItem[], allowances: Map<number, number>): number {
  let count = 0
  for (const item of items) {
    if (item.duplicateOf !== undefined) {
      count++
      continue
    }
    if (item.fullTokens > (allowances.get(item.index) ?? 0)) count++
  }
  return count
}

/** Возвращает усечённый текст и признак усечения для каждого элемента, сохраняя порядок. */
export function budgetToolBatch(
  items: Array<{ name: string; text: string; protected?: boolean; args?: unknown }>,
  maxTokens: number,
): Array<{ text: string; truncated: boolean }> {
  if (!Array.isArray(items) || items.length === 0) return []
  if (maxTokens === Number.POSITIVE_INFINITY) {
    return items.map(item => ({ text: asText(item?.text), truncated: false }))
  }
  const budget = Number.isFinite(maxTokens) ? Math.max(0, Math.floor(maxTokens)) : 0
  const prepared = prepareItems(items)

  const protectedItems = prepared.filter(item => item.protected)
  const protectedTokens = protectedItems.reduce((sum, item) => sum + item.fullTokens, 0)
  const remainingBudget = Math.max(0, budget - protectedTokens)
  const normal = prepared.filter(item => !item.protected)

  // Маркеры recall нужны только усечённым элементам. Сколько их — зависит от
  // распределения, поэтому уточняем число резервов до сходимости.
  let reserveCount = normal.reduce((n, item) => n + (item.duplicateOf !== undefined ? 1 : 0), 0)
  let allowances = new Map<number, number>()
  for (let iter = 0; iter <= normal.length + 2; iter++) {
    const contentBudget = Math.max(0, remainingBudget - reserveCount * RECALL_MARKER_RESERVE_TOKENS)
    allowances = allocateByPriority(normal, contentBudget)
    const nextCount = countWillTruncate(normal, allowances)
    if (nextCount === reserveCount) break
    reserveCount = nextCount
  }

  const results: Array<{ text: string; truncated: boolean }> = new Array(items.length)
  for (const item of prepared) {
    if (item.protected) {
      results[item.index] = { text: item.text, truncated: false }
      continue
    }
    if (item.fullTokens === 0) {
      results[item.index] = { text: item.text, truncated: false }
      continue
    }
    const allowance = allowances.get(item.index) ?? 0
    if (item.duplicateOf !== undefined) {
      const pointer = item.pointerText ?? ''
      const text = (item.pointerTokens ?? 0) <= allowance ? pointer : truncatePlain(pointer, allowance)
      results[item.index] = { text, truncated: true }
      continue
    }
    if (item.fullTokens <= allowance) {
      results[item.index] = { text: item.text, truncated: false }
      continue
    }
    results[item.index] = { text: renderTruncated(item, allowance), truncated: true }
  }
  return results
}

// ─── Токен-бюджетные примитивы ───────────────────────────────────────────────

function joinParts(parts: Array<string | undefined | null>): string {
  return parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join('\n')
}

interface FitResult {
  text: string
  count: number
}

/** Максимум единиц, которые помещаются вместе с prefix/footer в allowance токенов. */
function fitByCount(
  prefix: string,
  totalUnits: number,
  buildBody: (k: number) => string,
  buildSuffix: (k: number) => string,
  allowance: number,
): FitResult | null {
  if (allowance <= 0) return null
  const make = (k: number): string => {
    const body = k > 0 ? buildBody(k) : ''
    const suffix = buildSuffix(k)
    return joinParts([prefix, body, suffix])
  }
  if (estimateTokens(make(0)) > allowance) return null
  let lo = 0
  let hi = Math.max(0, totalUnits)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(make(mid)) <= allowance) lo = mid
    else hi = mid - 1
  }
  return { text: make(lo), count: lo }
}

/** То же для одной длинной строки: режем по символам, не разрывая суррогатную пару. */
function fitChars(
  prefix: string,
  line: string,
  buildSuffix: (shown: number) => string,
  allowance: number,
): FitResult | null {
  if (allowance <= 0) return null
  const make = (k: number): string => joinParts([prefix, safeSlice(line, k), buildSuffix(k)])
  if (estimateTokens(make(0)) > allowance) return null
  let lo = 0
  let hi = line.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(make(mid)) <= allowance) lo = mid
    else hi = mid - 1
  }
  return { text: make(lo), count: lo }
}

function minimalMarker(allowance: number): string {
  const variants = ['…[truncated; recall]', '…[truncated]', '…', '']
  for (const variant of variants) {
    if (estimateTokens(variant) <= allowance) return variant
  }
  return ''
}

function truncatePlain(text: string, allowance: number): string {
  if (allowance <= 0) return ''
  if (estimateTokens(text) <= allowance) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(safeSlice(text, mid)) <= allowance) lo = mid
    else hi = mid - 1
  }
  return safeSlice(text, lo)
}

/** Аварийный резерв, когда структурированный рендер не помещается в бюджет. */
function rawTruncateWithRange(text: string, allowance: number, hint?: string): string {
  if (allowance <= 0) return ''
  const suffix = (shown: number): string =>
    `...[truncated: показано ${shown} из ${text.length} символов; полный оригинал в recall${hint ? `; продолжить: ${hint}` : ''}]`
  if (estimateTokens(suffix(0)) > allowance) return minimalMarker(allowance)
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const candidate = joinParts([safeSlice(text, mid), suffix(mid)])
    if (estimateTokens(candidate) <= allowance) lo = mid
    else hi = mid - 1
  }
  return joinParts([safeSlice(text, lo), suffix(lo)])
}

// ─── Подсказки продолжения ───────────────────────────────────────────────────

function parseFileHeader(header: string): { path: string; total?: number; start?: number } | null {
  const m = /^\[File:\s*(.*?)\s*\|\s*(?:Lines\s+(\d+)-(\d+)\s+of\s+(\d+)|(\d+)\s+lines)/.exec(header)
  if (!m) return null
  return {
    path: m[1],
    start: m[2] ? Number(m[2]) : undefined,
    total: m[4] ? Number(m[4]) : m[5] ? Number(m[5]) : undefined,
  }
}

function searchContinuation(args: unknown): string {
  const rec = asRecord(args)
  const parts: string[] = []
  if (typeof rec.pattern === 'string') parts.push(`pattern=${q(rec.pattern, 60)}`)
  if (typeof rec.path === 'string') parts.push(`path=${q(rec.path, 50)}`)
  if (typeof rec.file_glob === 'string') parts.push(`file_glob=${q(rec.file_glob, 40)}`)
  if (typeof rec.max_results === 'number') parts.push(`max_results=${Math.max(1, Math.floor(rec.max_results))}`)
  return parts.length
    ? `search_code(${parts.join(', ')}) с более узким path/file_glob/max_results`
    : 'search_code с более узким path/file_glob/max_results'
}

function fetchContinuation(args: unknown, text: string): string {
  const rec = asRecord(args)
  let url = typeof rec.url === 'string' ? rec.url : undefined
  if (!url) {
    const m = /^url:\s*(\S+)/m.exec(text)
    if (m) url = m[1]
  }
  const section = typeof rec.section === 'string' ? rec.section : undefined
  const call: string[] = []
  if (url) call.push(`url=${q(url, 100)}`)
  if (section) call.push(`section=${q(section, 60)}`)
  else call.push('другая section или больший maxChars')
  return `fetch_page(${call.join(', ')})`
}

function diagnosticsContinuation(args: unknown, text: string): string {
  let reportId = argString(args, ['report_id'])
  if (!reportId) {
    const m = /^Report:\s*([^\s(]+)/m.exec(text)
    if (m) reportId = m[1]
  }
  return reportId ? `get_diagnostics(report_id=${q(reportId)})` : 'get_diagnostics(report_id=...)'
}

function subagentContinuation(args: unknown, text: string): string {
  let agentId = argString(args, ['agent_id', 'agentId'])
  if (!agentId) {
    const m = /\[AGENT:([^\]]+)\]/.exec(text) ?? /^Agent\s+(\S+):/m.exec(text)
    if (m) agentId = m[1]
  }
  return agentId ? `get_agent_status(agent_id=${q(agentId)})` : 'get_agent_status(agent_id=...)'
}

// ─── Чтение файлов ───────────────────────────────────────────────────────────

function renderReadFile(item: PreparedItem, allowance: number): string | null {
  const lines = splitLines(item.text)
  if (!lines.length || !lines[0].startsWith('[File:')) return null
  const header = lines[0]
  let bodyStart = -1
  for (let i = 1; i < lines.length; i++) {
    if (/^\d+\|/.test(lines[i])) { bodyStart = i; break }
  }
  if (bodyStart < 0) return null

  const body = lines.slice(bodyStart)
  const meta = parseFileHeader(header)
  const path = meta?.path || argString(item.args, ['path', 'file_path', 'file']) || 'file'
  const firstNum = lineNumber(body[0]) ?? meta?.start ?? 1
  const total = meta?.total ?? firstNum + body.length - 1
  const suffix = (k: number): string => {
    if (k === 0) {
      return `...[truncated: файл не показан по бюджету; продолжить: read_file(path=${q(path)}, offset=${firstNum}); полный оригинал в recall]`
    }
    const last = lineNumber(body[k - 1]) ?? firstNum + k - 1
    return `...[truncated: строки ${firstNum}–${last} из ${total}; продолжить: read_file(path=${q(path)}, offset=${last + 1}); полный оригинал в recall]`
  }

  const fit = fitByCount(header, body.length, k => body.slice(0, k).join('\n'), suffix, allowance)
  if (fit && fit.count > 0) return fit.text
  // Одна очень длинная строка: показываем её начало с явным диапазоном символов.
  const lineSuffix = (shown: number): string => {
    const complete = shown >= body[0].length
    return `...[truncated: строка ${firstNum} показана частично (символы 1–${shown} из ${body[0].length}); продолжить: read_file(path=${q(path)}, offset=${complete ? firstNum + 1 : firstNum}); полный оригинал в recall]`
  }
  const charFit = fitChars(header, body[0], lineSuffix, allowance)
  if (charFit && charFit.count > 0) return charFit.text
  if (fit) return fit.text
  return null
}

function sectionHeaderPath(header: string): string {
  const m = /^=== (.*?)(?: \| \d+ lines)? ===$/.exec(header)
  return m ? m[1] : header.replace(/^=== /, '').replace(/ ===$/, '')
}

function splitReadFileSections(text: string): string[][] {
  const sections: string[][] = []
  let current: string[] | null = null
  for (const line of splitLines(text)) {
    if (line.startsWith('=== ')) {
      if (current) sections.push(current)
      current = [line]
    } else if (current) {
      current.push(line)
    }
  }
  if (current) sections.push(current)
  return sections
}

function renderReadFiles(item: PreparedItem, allowance: number): string | null {
  const sections = splitReadFileSections(item.text)
  if (!sections.length) return null
  const paths = sections.map(section => sectionHeaderPath(section[0]))
  const omittedHint = (from: number): string => {
    const omitted = paths.slice(from)
    if (!omitted.length) return ''
    const named = omitted.slice(0, 4).map(p => q(p, 50)).join(', ')
    const tail = omitted.length > 4 ? ` и ещё ${omitted.length - 4}` : ''
    return `не показаны файлы: ${named}${tail}`
  }

  const wholeSuffix = (k: number): string => {
    if (k >= sections.length) return ''
    const omitted = omittedHint(k)
    const nextPath = paths[k] ?? 'file'
    const shown = k > 0 ? `показаны файлы 1–${k} из ${sections.length}` : `не показан ни один файл из ${sections.length}`
    return `...[truncated: ${shown}; ${omitted}; продолжить: read_file(path=${q(nextPath)}, offset=1); полный оригинал в recall]`
  }
  const wholeFit = fitByCount(
    '',
    sections.length,
    k => sections.slice(0, k).map(sec => sec.join('\n')).join('\n\n'),
    wholeSuffix,
    allowance,
  )
  if (wholeFit && wholeFit.count > 0) return wholeFit.text

  // Ни один файл целиком не влез — режем первый файл по строкам, остальные перечисляем.
  const first = sections[0]
  const numIdx = first.findIndex(line => /^\d+\|/.test(line))
  if (numIdx > 0) {
    const header = first[0]
    const body = first.slice(numIdx)
    const meta = /^=== (.*?) \| (\d+) lines ===$/.exec(header)
    const path = meta?.[1] ?? paths[0]
    const total = meta ? Number(meta[2]) : body.length
    const startNum = lineNumber(body[0]) ?? 1
    const otherFiles = omittedHint(1)
    const suffix = (k: number): string => {
      const last = k > 0 ? (lineNumber(body[k - 1]) ?? startNum + k - 1) : startNum - 1
      const shown = k > 0 ? `строки ${startNum}–${last} из ${total}` : 'ни одной строки'
      return `...[truncated: файл ${q(path, 60)}: показаны ${shown}; ${otherFiles || 'другие файлы не показаны'}; продолжить: read_file(path=${q(path)}, offset=${Math.max(startNum, last + 1)}); полный оригинал в recall]`
    }
    const fit = fitByCount(header, body.length, k => body.slice(0, k).join('\n'), suffix, allowance)
    if (fit && fit.count > 0) return fit.text
    const lineSuffix = (shown: number): string => {
      const complete = shown >= body[0].length
      return `...[truncated: файл ${q(path, 60)}: строка ${startNum} показана частично (символы 1–${shown} из ${body[0].length}); ${otherFiles || 'другие файлы не показаны'}; продолжить: read_file(path=${q(path)}, offset=${complete ? startNum + 1 : startNum}); полный оригинал в recall]`
    }
    const charFit = fitChars(header, body[0], lineSuffix, allowance)
    if (charFit && charFit.count > 0) return charFit.text
    if (fit) return fit.text
  }
  if (wholeFit) return wholeFit.text
  return null
}

// ─── Поиск по коду ───────────────────────────────────────────────────────────

function splitSearchBlocks(lines: string[]): { header: string; blocks: string[][] } | null {
  const first = lines.findIndex(line => line.startsWith('● '))
  if (first < 0) return null
  const header = lines.slice(0, first).join('\n')
  const blocks: string[][] = []
  let current: string[] | null = null
  for (const line of lines.slice(first)) {
    if (line.startsWith('● ')) {
      if (current) blocks.push(current)
      current = [line]
    } else if (current) {
      current.push(line)
    }
  }
  if (current) blocks.push(current)
  return blocks.length ? { header, blocks } : null
}

function renderSearchCode(item: PreparedItem, allowance: number): string | null {
  const parsed = splitSearchBlocks(splitLines(item.text))
  if (!parsed) return null
  const { header, blocks } = parsed
  const continuation = searchContinuation(item.args)
  const fileCount = (k: number, total: number): string => {
    if (k <= 0) return `не показано ни одного файла из ${total}`
    return `показаны файлы 1–${k} из ${total}`
  }

  const wholeSuffix = (k: number): string => {
    if (k >= blocks.length) return ''
    return `...[truncated: ${fileCount(k, blocks.length)}; продолжить: ${continuation}; полный оригинал в recall]`
  }
  const wholeFit = fitByCount(
    header,
    blocks.length,
    k => blocks.slice(0, k).map(block => block.join('\n')).join('\n'),
    wholeSuffix,
    allowance,
  )
  if (wholeFit && wholeFit.count > 0) return wholeFit.text

  // Первый файл не влез целиком — режем его строки, не оставляя «висячих» совпадений.
  const firstBlock = blocks[0]
  const blockHeader = firstBlock[0]
  const rows = firstBlock.slice(1)
  if (rows.length > 0) {
    const omittedFiles = blocks.length > 1 ? `; не показаны файлы 2–${blocks.length}` : ''
    const prefix = joinParts([header, blockHeader])
    const suffix = (k: number): string => {
      const shown = k > 0 ? `строки совпадений 1–${k} из ${rows.length}` : `ни одной строки совпадений из ${rows.length}`
      return `...[truncated: ${shown}${omittedFiles}; продолжить: ${continuation}; полный оригинал в recall]`
    }
    const fit = fitByCount(prefix, rows.length, k => rows.slice(0, k).join('\n'), suffix, allowance)
    if (fit && fit.count > 0) return fit.text
    const charSuffix = (shown: number): string =>
      `...[truncated: первая строка совпадений показана частично (символы 1–${shown} из ${rows[0].length})${omittedFiles}; продолжить: ${continuation}; полный оригинал в recall]`
    const charFit = fitChars(prefix, rows[0], charSuffix, allowance)
    if (charFit && charFit.count > 0) return charFit.text
    if (fit) return fit.text
  }
  if (wholeFit) return wholeFit.text
  return null
}

// ─── Команды и логи (голова + хвост) ─────────────────────────────────────────

function fitHeadTailLines(
  lines: string[],
  allowance: number,
  buildSuffix: (head: number, tail: number) => string,
): string | null {
  const n = lines.length
  if (n < 2 || allowance <= 0) return null
  const make = (kept: number): string => {
    const head = kept <= 1 ? Math.max(1, kept) : Math.max(1, Math.floor(kept * 0.4))
    const tail = Math.max(0, Math.min(kept - head, n - head))
    const headText = lines.slice(0, head).join('\n')
    const tailText = tail > 0 ? lines.slice(n - tail).join('\n') : ''
    const suffix = buildSuffix(head, tail)
    return joinParts([headText, suffix, tailText])
  }
  if (estimateTokens(make(1)) > allowance) return null
  let lo = 1
  let hi = n - 1
  if (hi < lo) return null
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(make(mid)) <= allowance) lo = mid
    else hi = mid - 1
  }
  return make(lo)
}

function renderCommandOrLog(item: PreparedItem, allowance: number): string | null {
  const lines = splitLines(item.text)
  if (lines.length < 2) return null
  const isCommand = item.name === 'run_command'
  const suffix = (head: number, tail: number): string => {
    const omitted = lines.length - head - tail
    if (omitted <= 0) return ''
    const from = head + 1
    const to = lines.length - tail
    const range = from === to ? `строка ${from}` : `строки ${from}–${to}`
    const hint = isCommand
      ? 'полный вывод в recall (recall_context mode="archive") или перезапусти run_command с перенаправлением в файл'
      : 'полный лог в recall'
    return `...[truncated: пропущены ${range} (${omitted}); продолжить: ${hint}]`
  }
  const fit = fitHeadTailLines(lines, allowance, suffix)
  if (fit) return fit
  return null
}

// ─── Универсальный построчный рендер ─────────────────────────────────────────

function renderGenericLines(
  item: PreparedItem,
  allowance: number,
  continuation?: string,
): string | null {
  const lines = splitLines(item.text)
  if (!lines.length) return null
  const hint = continuation ? `продолжить: ${continuation}; ` : ''
  const suffix = (k: number): string => {
    if (k <= 0) return `...[truncated: вывод не показан по бюджету; ${hint}полный оригинал в recall]`
    return `...[truncated: показаны строки 1–${k} из ${lines.length}; ${hint}полный оригинал в recall]`
  }
  const fit = fitByCount('', lines.length, k => lines.slice(0, k).join('\n'), suffix, allowance)
  if (fit && fit.count > 0) return fit.text
  const first = lines[0]
  const charSuffix = (shown: number): string =>
    `...[truncated: строка 1 показана частично (символы 1–${shown} из ${first.length}); ${hint}полный оригинал в recall]`
  const charFit = fitChars('', first, charSuffix, allowance)
  if (charFit && charFit.count > 0) return charFit.text
  if (fit) return fit.text
  return null
}

// ─── fetch_page ──────────────────────────────────────────────────────────────

function renderFetchPage(item: PreparedItem, allowance: number): string | null {
  const lines = splitLines(item.text)
  let prefix = ''
  let bodyLines = lines
  if (lines[0] === '---FETCH_META---') {
    const end = lines.indexOf('---END_META---', 1)
    if (end < 0) return null
    prefix = lines.slice(0, end + 1).join('\n')
    bodyLines = lines.slice(end + 1)
    while (bodyLines.length && bodyLines[0] === '') bodyLines.shift()
  }
  if (!bodyLines.length) return null
  const hint = fetchContinuation(item.args, item.text)
  const suffix = (k: number): string => {
    if (k <= 0) return `...[truncated: тело страницы не показано по бюджету; продолжить: ${hint}; полный оригинал в recall]`
    return `...[truncated: показаны строки 1–${k} из ${bodyLines.length} тела страницы; продолжить: ${hint}; полный оригинал в recall]`
  }
  const fit = fitByCount(prefix, bodyLines.length, k => bodyLines.slice(0, k).join('\n'), suffix, allowance)
  if (fit && fit.count > 0) return fit.text
  const first = bodyLines[0]
  const charSuffix = (shown: number): string =>
    `...[truncated: первая строка тела страницы показана частично (символы 1–${shown} из ${first.length}); продолжить: ${hint}; полный оригинал в recall]`
  const charFit = fitChars(prefix, first, charSuffix, allowance)
  if (charFit && charFit.count > 0) return charFit.text
  if (fit) return fit.text
  return null
}

// ─── Диагностика ─────────────────────────────────────────────────────────────

function renderDiagnostics(item: PreparedItem, allowance: number): string | null {
  const lines = splitLines(item.text)
  if (!lines.length) return null
  const mustKeepRe = /^(?:Diagnostics:|Counts:|Report:|Delta:)/
  const keepIdx = new Set<number>()
  for (let i = 0; i < lines.length; i++) if (mustKeepRe.test(lines[i])) keepIdx.add(i)
  if (keepIdx.size === 0) return null
  const prefix = [...keepIdx].sort((a, b) => a - b).map(i => lines[i]).join('\n')
  const rest = lines.filter((_, i) => !keepIdx.has(i))
  const continuation = diagnosticsContinuation(item.args, item.text)
  const suffix = (k: number): string => {
    const shown = k > 0 ? `показаны первые ${k} строк деталей из ${rest.length}` : `детали не показаны (${rest.length} строк)`
    return `...[truncated: ${shown}; продолжить: ${continuation}; полный оригинал в recall]`
  }
  const fit = fitByCount(prefix, rest.length, k => rest.slice(0, k).join('\n'), suffix, allowance)
  if (fit && fit.count > 0) return fit.text
  if (rest.length) {
    const first = rest[0]
    const charSuffix = (shown: number): string =>
      `...[truncated: первая строка деталей показана частично (символы 1–${shown} из ${first.length}); продолжить: ${continuation}; полный оригинал в recall]`
    const charFit = fitChars(prefix, first, charSuffix, allowance)
    if (charFit && charFit.count > 0) return charFit.text
  }
  if (fit) return fit.text
  return null
}

// ─── diff ────────────────────────────────────────────────────────────────────

function splitDiffBlocks(lines: string[]): string[][] {
  const hasGit = lines.some(line => line.startsWith('diff --git '))
  const isStart = (line: string): boolean => (hasGit ? line.startsWith('diff --git ') : line.startsWith('@@ '))
  const positions: number[] = []
  for (let i = 0; i < lines.length; i++) if (isStart(lines[i])) positions.push(i)
  if (positions.length < 2) return []
  const blocks: string[][] = []
  const prelude = positions[0] > 0 ? lines.slice(0, positions[0]) : []
  for (let i = 0; i < positions.length; i++) {
    const start = positions[i]
    const end = i + 1 < positions.length ? positions[i + 1] : lines.length
    const block = lines.slice(start, end)
    blocks.push(i === 0 && prelude.length ? [...prelude, ...block] : block)
  }
  return blocks
}

function renderDiff(item: PreparedItem, allowance: number): string | null {
  const lines = splitLines(item.text)
  if (!lines.length) return null
  const blocks = splitDiffBlocks(lines)
  if (blocks.length > 1) {
    const suffix = (k: number): string => {
      if (k >= blocks.length) return ''
      return `...[truncated: показаны блоки diff 1–${k} из ${blocks.length}; пропущено ${blocks.length - k}; полный diff в recall]`
    }
    const fit = fitByCount(
      '',
      blocks.length,
      k => blocks.slice(0, k).map(block => block.join('\n')).join('\n'),
      suffix,
      allowance,
    )
    if (fit && fit.count > 0) return fit.text
  }
  // Один большой хунк — режем по строкам, сохраняя заголовок файла/хунка в начале.
  const continuation = 'полный diff в recall'
  const suffix = (k: number): string => {
    if (k <= 0) return `...[truncated: diff не показан; ${continuation}]`
    return `...[truncated: показаны строки diff 1–${k} из ${lines.length}; ${continuation}]`
  }
  const fit = fitByCount('', lines.length, k => lines.slice(0, k).join('\n'), suffix, allowance)
  if (fit && fit.count > 0) return fit.text
  const first = lines[0]
  const charSuffix = (shown: number): string =>
    `...[truncated: первая строка diff показана частично (символы 1–${shown} из ${first.length}); ${continuation}]`
  const charFit = fitChars('', first, charSuffix, allowance)
  if (charFit && charFit.count > 0) return charFit.text
  if (fit) return fit.text
  return null
}

// ─── JSON: не ломать структуру и next_offset ─────────────────────────────────

function parseJsonOutput(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch {
    return { ok: false }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

const JSON_PAYLOAD_KEYS = ['text', 'content', 'body', 'preview', 'result', 'output', 'data', 'markdown', 'value']

function pickPayloadKey(obj: Record<string, unknown>): string | undefined {
  let best: string | undefined
  let bestLen = 0
  for (const key of JSON_PAYLOAD_KEYS) {
    const v = obj[key]
    if (typeof v === 'string' && v.length > bestLen) {
      best = key
      bestLen = v.length
    }
  }
  if (best) return best
  for (const [key, v] of Object.entries(obj)) {
    if (typeof v === 'string' && v.length > bestLen) {
      best = key
      bestLen = v.length
    }
  }
  return best
}

function jsonFits(text: string | null, allowance: number): boolean {
  return typeof text === 'string' && estimateTokens(text) <= allowance
}

function compactObjectJson(obj: Record<string, unknown>, allowance: number): string | null {
  const payloadKey = pickPayloadKey(obj)
  if (!payloadKey) return null
  const payload = obj[payloadKey]
  if (typeof payload !== 'string' || payload.length === 0) return null
  const offset = typeof obj.offset === 'number' && Number.isFinite(obj.offset) ? obj.offset : undefined

  const make = (k: number): string => {
    const clone: Record<string, unknown> = { ...obj, _truncated: true, _original_chars: payload.length }
    clone[payloadKey] = safeSlice(payload, k)
    if (k < payload.length) {
      if (offset !== undefined) clone.next_offset = offset + k
      else if ('next_offset' in obj) clone.next_offset = k
      else clone._shown_chars = k
    }
    return JSON.stringify(clone)
  }

  if (!jsonFits(make(1), allowance)) return null
  let lo = 1
  let hi = payload.length - 1
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (jsonFits(make(mid), allowance)) lo = mid
    else hi = mid - 1
  }
  return make(lo)
}

function compactArrayJson(arr: unknown[], allowance: number): string | null {
  if (arr.length === 0) return null
  const make = (k: number): string =>
    JSON.stringify({ _truncated: true, _items_total: arr.length, _items_shown: k, items: arr.slice(0, k) })
  if (!jsonFits(make(1), allowance)) {
    const empty = JSON.stringify({ _truncated: true, _items_total: arr.length, _items_shown: 0 })
    return jsonFits(empty, allowance) ? empty : null
  }
  let lo = 1
  let hi = arr.length - 1
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (jsonFits(make(mid), allowance)) lo = mid
    else hi = mid - 1
  }
  return make(lo)
}

function jsonSummary(parsed: unknown, originalText: string, allowance: number): string {
  const base: Record<string, unknown> = {
    _truncated: true,
    _original_chars: originalText.length,
  }
  if (isPlainObject(parsed)) {
    const priorityKeys = [
      'error', 'success', 'next_offset', 'next_search_offset', 'offset', 'match',
      'result_id', 'report_id', 'retained_chars', 'chars', 'total', 'total_matches',
      'status', 'name', 'id',
    ]
    for (const key of priorityKeys) {
      if (key in parsed && isScalar(parsed[key])) base[key] = parsed[key]
    }
    const payloadKey = pickPayloadKey(parsed)
    if (payloadKey && typeof parsed[payloadKey] === 'string') {
      const payload = parsed[payloadKey] as string
      const offset = typeof parsed.offset === 'number' && Number.isFinite(parsed.offset) ? parsed.offset : undefined
      const previewBase = (k: number): string => {
        const candidate: Record<string, unknown> = { ...base, preview: safeSlice(payload, k), _text_field: payloadKey }
        if (offset !== undefined && k > 0) candidate.next_offset = offset + k
        return JSON.stringify(candidate)
      }
      if (jsonFits(previewBase(0), allowance)) {
        let lo = 0
        const hi = Math.min(payload.length, 4000)
        if (jsonFits(previewBase(hi), allowance)) {
          lo = hi
        } else {
          let low = 0
          let high = hi
          while (low < high) {
            const mid = Math.ceil((low + high) / 2)
            if (jsonFits(previewBase(mid), allowance)) low = mid
            else high = mid - 1
          }
          lo = low
        }
        return previewBase(lo)
      }
    }
    const keys = Object.keys(parsed)
    if (keys.length) base._keys = keys.slice(0, 12)
  } else if (Array.isArray(parsed)) {
    base._items_total = parsed.length
  }
  const text = JSON.stringify(base)
  if (jsonFits(text, allowance)) return text

  // Убираем необязательные поля, пока не влезет.
  const candidate = { ...base }
  delete candidate._keys
  delete candidate.preview
  delete candidate._text_field
  const candidates: Array<Record<string, unknown>> = [candidate]
  for (const drop of ['chars', 'retained_chars', 'total_matches', 'total', 'status', 'name', 'id', 'match', 'report_id', 'result_id']) {
    delete candidate[drop]
    candidates.push({ ...candidate })
  }
  candidates.push({ _truncated: true })
  candidates.push({})
  for (const c of candidates) {
    const json = JSON.stringify(c)
    if (jsonFits(json, allowance)) return json
  }
  return ''
}

function shrinkJson(parsed: unknown, originalText: string, allowance: number): string | null {
  const minified = (() => {
    try { return JSON.stringify(parsed) } catch { return null }
  })()
  if (jsonFits(minified, allowance)) return minified

  if (isPlainObject(parsed)) {
    const compact = compactObjectJson(parsed, allowance)
    if (compact && jsonFits(compact, allowance)) return compact
  }
  if (Array.isArray(parsed)) {
    const compact = compactArrayJson(parsed, allowance)
    if (compact && jsonFits(compact, allowance)) return compact
  }
  const summary = jsonSummary(parsed, originalText, allowance)
  return jsonFits(summary, allowance) ? summary : null
}

// ─── Диспетчер усечения ──────────────────────────────────────────────────────

function fallbackTruncated(item: PreparedItem, allowance: number): string {
  let hint: string | undefined
  if (item.kind === 'subagent') hint = subagentContinuation(item.args, item.text)
  else if (item.kind === 'web') hint = fetchContinuation(item.args, item.text)
  else if (item.kind === 'diagnostics') hint = diagnosticsContinuation(item.args, item.text)
  else if (item.kind === 'search') hint = searchContinuation(item.args)
  else if (item.kind === 'mcp') hint = 'read_mcp_result(result_id=...) или recall'
  else if (item.kind === 'read') hint = `read_file(path=${q(argString(item.args, ['path', 'file_path', 'file']), 60)})`
  else if (item.kind === 'log') hint = 'полный лог в recall'
  else if (item.kind === 'error') hint = 'полный текст ошибки в recall'
  return rawTruncateWithRange(item.text, allowance, hint)
}

function renderTruncated(item: PreparedItem, allowance: number): string {
  if (allowance <= 0) return ''
  const json = parseJsonOutput(item.text)
  if (json.ok) {
    const shrunk = shrinkJson(json.value, item.text, allowance)
    if (shrunk !== null) return shrunk
    // Валидный JSON не режем сырой строкой: лучше короткий валидный JSON-конверт.
    const jsonFallbacks = [
      JSON.stringify({ _truncated: true, _original_chars: item.text.length }),
      '{"_truncated":true}',
      '{}',
      'null',
    ]
    for (const candidate of jsonFallbacks) {
      if (jsonFits(candidate, allowance)) return candidate
    }
    return allowance > 0 ? '{}' : ''
  }

  let rendered: string | null = null
  if (item.name === 'read_file') rendered = renderReadFile(item, allowance)
  else if (item.name === 'read_files') rendered = renderReadFiles(item, allowance)
  else if (item.name === 'search_code') rendered = renderSearchCode(item, allowance)
  else if (item.kind === 'diff') rendered = renderDiff(item, allowance)
  else if (item.name === 'run_command' || item.kind === 'log') rendered = renderCommandOrLog(item, allowance)
  else if (item.name === 'fetch_page') rendered = renderFetchPage(item, allowance)
  else if (item.name === 'get_diagnostics') rendered = renderDiagnostics(item, allowance)
  else if (item.kind === 'subagent') rendered = renderGenericLines(item, allowance, subagentContinuation(item.args, item.text))
  else if (item.kind === 'mcp') rendered = renderGenericLines(item, allowance, 'read_mcp_result(result_id=...) или recall')
  else if (item.kind === 'visual') rendered = renderGenericLines(item, allowance, 'повтори вызов визуального инструмента или recall')
  else rendered = renderGenericLines(item, allowance)

  if (rendered === null) rendered = fallbackTruncated(item, allowance)
  if (estimateTokens(rendered) > allowance) {
    rendered = fallbackTruncated(item, allowance)
    if (estimateTokens(rendered) > allowance) rendered = minimalMarker(allowance)
  }
  return rendered
}



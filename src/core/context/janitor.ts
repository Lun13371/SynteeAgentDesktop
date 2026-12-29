import type { ChatMessage } from './contextManager'

// recall-поиск по прошлому контексту (архив оригиналов + резюме прошлых
// сжатий). Живёт рядом с архивом, чтобы не тянуть новый модуль в Agent: там
// уже импортирован janitor, а лишний import ломал бы стенды тестов.
export {
  formatCompactSummaryList, formatRecallSearch, readCompactSummary, searchContextRecall,
  type RecallHit, type RecallSearchResult,
} from './contextRecall'
import { estimateTokensCalibrated } from '../tokens/usageTracker'
import { JANITOR_MARKER, type JanitorAction, type JanitorActionKind, type JanitorReport, type AssistantsSettings } from '../../shared/assistants'

// ── Классификация тулов ──────────────────────────────────────────────────────
/** Тулы, чьи результаты — структурное состояние для агента: не трогаем. */
export const PINNED_TOOLS = new Set(['update_todo', 'update_working_memory', 'ask_user', 'request_access', 'recall_context', 'read_mcp_result'])
/** Явные мутаторы файла: правка после чтения делает чтение устаревшим. */
export const FILE_MUTATORS = new Set(['edit_file', 'write_file'])
/** Недетерминированное влияние на диск: между дедуплицируемыми вызовами
 *  такого тула не должно быть — иначе «идентичные» результаты могли отличаться. */
export const UNKNOWN_MUTATORS = new Set(['run_command', 'execute_code'])
export const READ_TOOLS = new Set(['read_file', 'read_files'])

export const STALE_MIN_CHARS = 1200   // короче — резюме не дешевле
export const STALE_MIN_SAVED = 150    // замена должна окупиться
export const MIN_STUB_CHARS = 800     // дедуп/перечитывание коротких результатов — шум
/** Мелкие результаты (MIN_SMALL_STUB_CHARS…MIN_STUB_CHARS) по одному не
 *  индексируются, но если их суммарная экономия заметна — сворачиваются
 *  пакетом: сто одинаковых выводов по 500 символов = 50k символов истории. */
export const MIN_SMALL_STUB_CHARS = 200
export const SMALL_DUP_BATCH_MIN_TOKENS = 50
export const MAX_JANITOR_ARCHIVE_ENTRIES = 200
export const MAX_JANITOR_ARCHIVE_CHARS = 12_000_000
/** Сколько последних ходов защищены ПОЛНОСТЬЮ. Ходы старше, но ещё внутри
 *  janitorTailSteps, допускают только безопасное удаление точных повторов:
 *  пять идентичных чтений файла не нужно хранить дословно лишь потому, что
 *  они свежие. */
export const JANITOR_HARD_TAIL_STEPS = 2

// ── Разбор результатов чтения ────────────────────────────────────────────────
export interface ReadRange {
  from: number
  to: number
  total: number
}

export interface ParsedReadSection {
  /** Нормализованный путь (lowercase, \). */
  path: string
  /** Путь как в заголовке результата. */
  displayPath: string
  range: ReadRange | null
  body: string
  /** Полный исходный текст секции (с заголовком) — чтобы непокрытые секции
   *  пакетного read_files можно было оставить дословно при частичной чистке. */
  raw: string
}

export function normalizePath(p: string): string {
  const path = String(p)
  // POSIX paths are case sensitive. Only Windows paths share a folded key.
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(path) ? path.toLowerCase().replace(/\//g, '\\') : path
}

/**
 * Разбирает результат read_file/read_files на секции с путями и диапазонами
 * строк. Форматы (см. fileRead.ts):
 *  - `[File: path | Lines A-B of Z | full mode]`
 *  - `[File: path | Lines A-B of Z]`
 *  - `[File: path | Z lines]` (+ опц. `...[shown N of Z lines ...]`)
 *  - read_files: `=== path | Z lines ===` на секцию.
 */
export function parseReadSections(toolName: string, content: string): ParsedReadSection[] {
  if (toolName === 'read_file') {
    let m = content.match(/^\[File: ([^\]|]+?)\s*\|\s*Lines (\d+)-(\d+) of (\d+)(?: \| full mode)?\]\r?\n/)
    if (m) {
      return [{ path: normalizePath(m[1]), displayPath: m[1], body: content.slice(content.indexOf('\n') + 1), raw: content, range: { from: Number(m[2]), to: Number(m[3]), total: Number(m[4]) } }]
    }
    m = content.match(/^\[File: ([^\]|]+?)\s*\|\s*(\d+) lines?\]\r?\n/)
    if (m) {
      const total = Number(m[2])
      const shown = content.match(/\.\.\.\[shown (\d+) of (\d+) lines/)
      const to = shown ? Number(shown[1]) : total
      return [{ path: normalizePath(m[1]), displayPath: m[1], body: content.slice(content.indexOf('\n') + 1), raw: content, range: { from: 1, to, total } }]
    }
    return []
  }
  if (toolName === 'read_files') {
    const sections: ParsedReadSection[] = []
    const headerRe = /^=== (.+?) \| (\d+) lines? ===\r?$/gm
    const matches = [...content.matchAll(headerRe)]
    // Mixed batches also contain error/binary/not-found sections without a
    // line count. Their diagnostics cannot be replaced by later file reads.
    // Decline range-based collapse unless every section was understood.
    if ([...content.matchAll(/^=== .+ ===\r?$/gm)].length !== matches.length) return []
    if (matches[0]?.index !== 0) return []
    for (let index = 0; index < matches.length; index++) {
      const m = matches[index]
      const headerEnd = (m.index ?? 0) + m[0].length
      const nextStart = matches[index + 1]?.index ?? content.length
      const body = content.slice(headerEnd, nextStart)
      const total = Number(m[2])
      const shown = body.match(/\.\.\.\[shown (\d+) of (\d+) lines/)
      const numbered = body.match(/^\d+\|/gm)?.length ?? 0
      const to = Math.min(total, shown ? Number(shown[1]) : (numbered || Math.min(total, 250)))
      sections.push({ path: normalizePath(m[1]), displayPath: m[1], body, raw: content.slice(m.index ?? 0, nextStart), range: { from: 1, to, total } })
    }
    return sections
  }
  return []
}

function isProtectedResult(message: ChatMessage): boolean {
  const content = message.content
  return !!message.janitorProtected || !!message.imagePaths?.length || typeof content !== 'string'
    || (content.startsWith('{"result_id":') && content.includes('"read_with":"read_mcp_result"'))
}

// Only pagination metadata generated by read_file/read_files can sit outside numbered rows.
const READ_PAGINATION_METADATA = /^\.\.\.\[(?:shown \d+ of \d+ lines(?: \| (?:\d+ more lines \| )?use (?:offset=\d+ to continue(?: or offset\/limit to read in parts)?|read_file with offset to continue))?|full mode: shown lines \d+-\d+ \(~\d+ chars of \d+\) \| call read_file again with full=true to continue from line \d+)\]\r?$/

function splitsSurrogatePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1)
  const after = text.charCodeAt(offset)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
}

const parsedRows = new WeakMap<ParsedReadSection, string[] | null>()

function exactRows(section: ParsedReadSection): string[] | null {
  const cached = parsedRows.get(section)
  if (cached !== undefined) return cached
  let result: string[] | null = null
  const range = section.range
  if (range && Number.isSafeInteger(range.total) && range.from > 0 && range.to >= range.from && range.to <= range.total) {
    const rows: string[] = []
    let valid = true
    for (const line of section.body.split('\n')) {
      const separator = line.indexOf('|')
      if (separator > 0 && line.slice(0, separator) === String(range.from + rows.length)) {
        rows.push(line.slice(separator + 1))
        continue
      }
      if (line === '' || line === '\r' || READ_PAGINATION_METADATA.test(line)) continue
      valid = false
      break
    }
    if (valid && rows.length === range.to - range.from + 1) result = rows
  }
  parsedRows.set(section, result)
  return result
}

/** A single retained read must reproduce the whole section from one file version. */
export interface ReadCandidate { idx: number; section: ParsedReadSection }

interface RowInterval { from: number; to: number; total: number; rows: string[] }

function rowInterval(section: ParsedReadSection): RowInterval | null {
  const range = section.range
  if (!range) return null
  const rows = exactRows(section)
  if (!rows) return null
  return { from: range.from, to: range.to, total: range.total, rows }
}

/**
 * Доказывает ли набор более свежих чтений содержимое старого (P1-11).
 *
 * Раньше требовалось ОДНО чтение, целиком покрывающее старый диапазон, поэтому
 * `1–400`, прочитанное затем как `1–200` + `201–400`, оставалось в контексте
 * дважды. Теперь диапазоны объединяются, но с двумя гарантиями точности:
 *  • каждая строка старого диапазона воспроизводится строкой-в-строку
 *    каким-то более свежим чтением (несогласный текст не считается
 *    покрытием);
 *  • все использованные чтения согласованы между собой на пересечениях —
 *    иначе это снимки разных версий файла, и объединять их нельзя.
 */
function readCoverageAnchors(target: ParsedReadSection, candidates: ReadCandidate[]): number[] | null {
  const range = target.range
  if (!range) return null
  const targetRows = exactRows(target)
  if (!targetRows) return null
  const usable = candidates
    .map(candidate => ({ idx: candidate.idx, info: rowInterval(candidate.section) }))
    .filter((candidate): candidate is { idx: number; info: RowInterval } =>
      !!candidate.info && candidate.info.total === range.total)
  if (!usable.length) return null

  const used: number[] = []
  for (let line = range.from; line <= range.to; line++) {
    const expected = targetRows[line - range.from]
    let covered = false
    for (const candidate of usable) {
      if (line < candidate.info.from || line > candidate.info.to) continue
      if (candidate.info.rows[line - candidate.info.from] !== expected) continue
      covered = true
      if (!used.includes(candidate.idx)) used.push(candidate.idx)
      break
    }
    if (!covered) return null
  }
  // Единая версия файла: использованные чтения не должны противоречить друг другу.
  const proof = usable.filter(candidate => used.includes(candidate.idx))
  for (let i = 0; i < proof.length; i++) {
    for (let j = i + 1; j < proof.length; j++) {
      const a = proof[i].info
      const b = proof[j].info
      const from = Math.max(a.from, b.from)
      const to = Math.min(a.to, b.to)
      for (let line = from; line <= to; line++) {
        if (a.rows[line - a.from] !== b.rows[line - b.from]) return null
      }
    }
  }
  return used
}

/** Каноническая форма пути для сопоставления чтений (P1-13). */
function readPathKey(p: string): { key: string; fold: boolean } {
  const slashed = p.replace(/\\/g, '/')
  const fold = /^[a-z]:\//i.test(slashed) || slashed.startsWith('//')
  return { key: fold ? slashed.toLowerCase() : slashed, fold }
}

/** Путь того же файла в другой форме: относительный против абсолютного.
 *  `read_file` печатает разрешённый абсолютный путь, `read_files` — тот,
 *  что передал агент. Внутри одного чата рабочая папка одна, поэтому
 *  окончание пути однозначно определяет файл. */
function readPathMatches(a: string, b: string): boolean {
  if (a === b) return true
  const A = readPathKey(a)
  const B = readPathKey(b)
  const fold = A.fold || B.fold
  const x = fold ? A.key.toLowerCase() : A.key
  const y = fold ? B.key.toLowerCase() : B.key
  if (x === y) return true
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  if (!short || short.length === long.length || !long.endsWith(short)) return false
  return long[long.length - short.length - 1] === '/'
}

/** Стабильно канонизирует аргументы тула для фингерпринта (сортировка ключей). */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(x => stableStringify(x)).join(',') + ']'
  if (v && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return '{' + entries.map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`).join(',') + '}'
  }
  return JSON.stringify(v)
}

function headTail(body: string, headLen = 160, tailLen = 80): string {
  const head = body.slice(0, headLen).replace(/\n/g, ' ')
  const tail = tailLen > 0 && body.length > headLen + tailLen ? ` … ${body.slice(-tailLen).replace(/\n/g, ' ')}` : ''
  return `${head}${tail}`
}

/** Аргумент вызова для атрибуции в резюме: команда / паттерн / путь. */
export function toolCallDetail(args: Record<string, unknown> | null | undefined): string {
  if (!args) return ''
  for (const key of ['command', 'code', 'pattern', 'query', 'path']) {
    const v = args[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/**
 * Структурное резюме tool-результата с точной атрибуцией: сохраняет путь и
 * ДИАПАЗОН прочитанных строк, запрос поиска и топ-файлы, команду и ошибки.
 * `note` — вердикт о свежести («файл после чтения не менялся» и т.п.).
 * Используется и в ране (summarize_stale), и в персистентной компрессии БД.
 */
export function summarizeToolResult(toolName: string, content: string, detail?: string, note?: string): string {
  const lines = content.split('\n').length
  const notePart = note ? ` — ${note}` : ''

  if (toolName === 'read_file' || toolName === 'read_files') {
    const body = content.replace(/\[(?:Файл|File):[^\]]*\]/g, '').trim()
    const sections = parseReadSections(toolName, content)
    if (sections.length) {
      const list = sections.slice(0, 4).map(s => {
        const r = s.range
        return `${s.displayPath}${r ? `, строки ${r.from}-${r.to}${r.total ? ` из ${r.total}` : ''}` : ''}`
      }).join('; ')
      const more = sections.length > 4 ? ` +${sections.length - 4}` : ''
      return `[read] ${list}${more}${notePart}: ${headTail(body)}`
    }
    return `[read] ${detail ?? '?'} (${lines} строк)${notePart}: ${headTail(body)}`
  }
  if (toolName === 'search_code' || toolName === 'find_files') {
    const header = content.match(/\[(?:search_code|find_files): ([^\]]+)\]/)?.[1]
    // Сохраняем не только имена файлов, но и НОМЕРА СТРОК совпадений: без них
    // модель после свёртки заново запускала тот же поиск (единственный способ
    // вспомнить, где именно нашлось).
    const hits: string[] = []
    let currentFile = ''
    for (const line of content.split('\n')) {
      const fileMatch = /^●\s+(.+?)(?:\s*\([^)]*\))?\s*$/.exec(line)
      if (fileMatch) { currentFile = fileMatch[1].trim(); continue }
      const hitMatch = /^\s*[-]>?\s*(\d+):|^\s*>\s*(\d+):/.exec(line)
      const lineNo = hitMatch?.[1] ?? hitMatch?.[2]
      if (!currentFile || !lineNo) continue
      hits.push(`${currentFile}:${lineNo}`)
      if (hits.length >= 8) break
    }
    const files = [...content.matchAll(/^● (.+?)$/gm)].map(m => m[1].trim()).slice(0, 5)
    const detailPart = detail ? `«${detail.slice(0, 80)}»` : ''
    if (header || files.length) {
      const at = hits.length ? `: ${hits.join(', ')}${hits.length >= 8 ? ' …' : ''}` : ''
      const filesPart = at || (files.length ? `: ${files.join(', ')}` : '')
      return `[search] ${detailPart}${header ? ` — ${header}` : ''}${filesPart}${notePart}. Повтори поиск при необходимости.`.replace('  ', ' ')
    }
    return `[search] ${detailPart} ${content.length} симв, ${lines} строк${notePart}: ${headTail(content)}`
  }
  if (toolName === 'run_command' || toolName === 'execute_code') {
    // Раньше сводка брала первые 3 строки с «error» и хвост 200 символов:
    // терялись exit code, итог тестов и самое полезное — строка ошибки с
    // файлом и номером (TS2339 src/...:1421), которая обычно идёт ПОСЛЕ
    // слова error, а не содержит его в начале.
    const exitMatch = content.match(/\[exit: (\d+)\]/)
    const exitCode = exitMatch?.[1] ?? null
    const errLines = content.split('\n')
      .map(l => l.trim())
      .filter(l => /\b(?:error|failed|exception|traceback|not found|не найден|cannot)\b/i.test(l) || /^\S+\.\w+:\d+/.test(l))
      .slice(0, 4)
      .map(l => l.slice(0, 180))
    // Итоги тестов в разных раннерах: node --test («ℹ pass 854» / «ℹ fail 7»),
    // jest («Tests: 3 failed»), pytest («5 passed»). Собираем структурно.
    const passMatch = content.match(/(?:ℹ\s*pass\s+(\d+))|(\d+)\s+pass(?:ed)?\b/i)
    const failMatch = content.match(/(?:ℹ\s*fail\s+(\d+))|(\d+)\s+fail(?:ed)?\b/i)
    const passed = (passMatch?.[1] ?? passMatch?.[2]) ? Number(passMatch?.[1] ?? passMatch?.[2]) : null
    const failed = (failMatch?.[1] ?? failMatch?.[2]) ? Number(failMatch?.[1] ?? failMatch?.[2]) : null
    const totals = [
      passed !== null ? `pass ${passed}` : '',
      failed !== null ? `fail ${failed}` : '',
    ].filter(Boolean).join(', ')
    // TypeScript: сколько ошибок и сколько из них новые/исправленные, если
    // скрипт печатает строки «error TSxxxx».
    const tsErrors = (content.match(/error TS\d+/g) ?? []).length
    // Сборка: «✓ built in 36.32s» / «webpack compiled successfully».
    const builtIn = content.match(/(?:built in|собрано за)\s+([\d.]+\s*(?:s|ms|sec))/i)?.[1]
    const buildOk = exitCode === '0' && !!builtIn
    const verdict = exitCode === '0' && errLines.length === 0 ? 'успех' : exitCode !== null ? `exit ${exitCode}` : (buildOk ? 'сборка ок' : '')
    const tail = content.slice(-200).replace(/\n/g, ' ').trim()
    const cmdPart = detail ? `${detail.slice(0, 120)} — ` : ''
    const parts = [
      `${lines} строк вывода`,
      verdict ? `итог: ${verdict}` : '',
      buildOk ? `сборка: ок (${builtIn})` : '',
      tsErrors > 0 ? `TS-ошибок: ${tsErrors}` : '',
      totals ? `тесты: ${totals}` : '',
      errLines.length ? `ошибки: ${errLines.join(' | ')}` : '',
    ].filter(Boolean)
    return `[cmd] ${cmdPart}${parts.join('; ')}; хвост: ${tail}`
  }
  if (toolName === 'edit_file' || toolName === 'write_file') {
    const fileMatch = content.match(/([^\s]+\.[a-z]+)/i)
    return `[${toolName}] ${fileMatch?.[1] ?? detail ?? '?'} (${content.length} симв)${notePart}`
  }
  const namePart = detail ? `${detail.slice(0, 80)} — ` : ''
  return `[${toolName}] ${namePart}${content.length} симв, ${lines} строк: ${headTail(content, 150, 0)}…`
}

/**
 * Грубая оценка ЦЕННОСТИ tool-результата для сжатия (P1).
 *
 * Раньше глубокая очистка сворачивала всё, что старше хвоста и длиннее
 * 1200 символов, не различая вывод сборки и причину найденного бага. В итоге
 * модель получала «[cmd] 124 строк вывода; …хвост», не зная, что именно
 * потеряла, и не догадывалась позвать recall_context.
 *
 * critical — ошибки, стектрейсы, диагностика с file:line: уникальны и дороги
 *            для восстановления → не сворачиваем (кроме emergency).
 * noise    — успешная команда без ошибок: воспроизводима повтором → сжимаем
 *            максимально агрессивно.
 */
export type ToolResultValue = 'critical' | 'normal' | 'noise'

export function classifyToolResultValue(toolName: string, content: string): ToolResultValue {
  const text = content ?? ''
  if (!text) return 'noise'
  // «critical» — это НЕ «в тексте встретилось слово error» (оно есть и в
  // исходниках, и в больших логах), а компактный отчёт о сбое: диагностика
  // компилятора/тестов/стектрейс. Такой отчёт дёшево оставить дословно, а
  // восстановление через recall стоит модели лишнего хода. Крупные выводы
  // (> 6000 симв) остаются обычными кандидатами: сжимаются с [recall:id].
  const errLines = text.split('\n').filter(l =>
    /\b(?:error|exception|traceback|failed|failure|fatal)\b/i.test(l) || /^\S+\.\w+:\d+:/.test(l)).length
  const looksLikeFailureReport = errLines >= 2
    || /\[exit: [1-9]\d*\]/.test(text)
    || /\bTS\d{4}\b/.test(text)
    || /traceback/i.test(text)
  if (looksLikeFailureReport && text.length <= 6000) return 'critical'
  if (toolName === 'run_command' || toolName === 'execute_code') {
    return /\[exit: 0\]/.test(text) ? 'noise' : 'normal'
  }
  return 'normal'
}

/** Граница «активного хвоста»: индекс последнего из N ходов (assistant-сообщений
 *  с тулами). Всё с этим индексом и позже джанитор не трогает. Если ходов
 *  меньше N — возвращает 0 (заморожена вся история). */
export function computeTailBoundary(messages: ChatMessage[], tailSteps: number): number {
  let count = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'assistant' && m.tool_calls?.length) {
      count++
      if (count >= tailSteps) return i
    }
  }
  return 0
}

export interface JanitorArchiveEntry {
  id: string
  originalMessages: ChatMessage[]
  summary: string
  ts: number
  /** Projection was persisted explicitly for the model, not merely discovered by
   * Janitor. Reapply even inside the recent-tail exclusion after a worker restart. */
  projected?: boolean
}

/** Индекс живых сообщений для проверки достижимости архивных записей. */
export interface LiveMessageIndex {
  /** id архивных записей, на которые ссылается живая история: `[recall:id]`. */
  referenced: Set<string>
  /** tool_call_id → контенты живых tool-сообщений (оригинал ещё в контексте). */
  toolContents: Map<string, string[]>
}

/**
 * Один проход по живым сообщениям: какие recall-ссылки в них есть и какие
 * оригиналы tool-результатов ещё лежат в контексте. Нужен только когда
 * бюджет архива реально упёрся — на обычных сканах не строится.
 */
/**
 * id записей recall-архива, на которые ссылается история (`[recall:id]`).
 *
 * Нужно и для освобождения бюджета архива, и для персиста: запись с живой
 * ссылкой выкидывать нельзя — иначе в контексте остаётся `[recall:id]` без
 * оригинала, и модель получает «Context archive entry not found».
 */
export function collectRecallRefs(messages: Array<{ content?: unknown }> | null | undefined): Set<string> {
  const referenced = new Set<string>()
  for (const message of messages ?? []) {
    const content = message?.content
    if (typeof content !== 'string' || !content.includes('[recall:')) continue
    for (const match of content.matchAll(/\[recall:([^\]\s]+)\]/g)) referenced.add(match[1])
  }
  return referenced
}

export function indexLiveReferences(messages: ChatMessage[] | null | undefined): LiveMessageIndex {
  const referenced = collectRecallRefs(messages)
  const toolContents = new Map<string, string[]>()
  for (const message of messages ?? []) {
    const content = message?.content
    if (typeof content !== 'string') continue
    if (message.role === 'tool' && message.tool_call_id) {
      const list = toolContents.get(message.tool_call_id)
      if (list) list.push(content)
      else toolContents.set(message.tool_call_id, [content])
    }
  }
  return { referenced, toolContents }
}

export interface ArchiveReclaimOptions {
  /** Не освобождать записи моложе этого возраста (мс) — защита от гонки с
   *  персистом, который может ещё не видеть свежие ссылки. */
  keepRecentMs?: number
  /** Максимум освобождаемых записей за один вызов (по умолчанию — все). */
  limit?: number
}

export interface ArchiveReclaimReport {
  reclaimedIds: string[]
  freedChars: number
  keptReferenced: number
  keptLive: number
  keptRecent: number
}

export interface ArchiveCapacity {
  entries: number
  chars: number
  maxEntries: number
  maxChars: number
}

interface PlannedReplacement {
  callId: string | undefined
  original: string
  anchors: Array<{ index: number; callId: string | undefined; content: string }>
}

function sameArchiveOriginal(a: JanitorArchiveEntry, b: JanitorArchiveEntry): boolean {
  if (a.originalMessages.length !== b.originalMessages.length) return false
  return a.originalMessages.every((original, index) => {
    const other = b.originalMessages[index]
    return original?.role === other?.role
      && original?.tool_call_id === other?.tool_call_id
      && original?.content === other?.content
      && (original?.name ?? '') === (other?.name ?? '')
  })
}

/**
 * Джанитор рана: сжимает контекст в памяти. Принципы точности:
 *  - Активный хвост = последние janitorTailSteps ходов — не трогаем вовсе.
 *  - Заменяется ТОЛЬКО content у tool-результатов (парные tool_call остаются):
 *    структура сообщений валидна для провайдера, кэш инвалидируется минимально.
 *  - Свёрнутые сообщения помечаются janitorCollapsed: rereadGuard не считает
 *    их «контентом в контексте» — перечитывание после свёртки не блокируется.
 *  - Свежие чтения (файл не правился, не перекрыт) не трогаем: контент
 *    актуален, агент опирается на него в следующих правках (old_str).
 *  - Чтения с активной правкой (последняя правка файла — в активном хвосте)
 *    не трогаем: это живой срез файла для продолжающейся работы.
 *  - Перечитывания сворачиваются диапазонно: covered-правило; устаревшие
 *    чтения с завершённой работой сворачиваются с подсказкой перечитать.
 *  - Дедуп идентичных вызовов валиден, только если между ними не было мутаций.
 *  - Результаты правок (diff) и визуала никогда не сжимаются.
 *  - Бюджет архива (50 записей / 4M символов) учитывается счётчиками, а
 *    недостающее место освобождается только у недостижимых записей (нет
 *    `[recall:id]` в живой истории и нет оригинала в ней) — битых
 *    recall-ссылок не появляется.
 */
export class Janitor {
  private archive = new Map<string, JanitorArchiveEntry>()
  private pendingArchive = new Map<string, JanitorArchiveEntry>()
  /** Суммарный объём originalMessages — бюджет места считается за O(1) на
   *  кандидата. Перебор всех записей на каждого кандидата превращал скан с
   *  сотнями кандидатов в O(k·n) по большим строкам. */
  private archiveChars = 0
  private pendingChars = 0
  private archiveCounter = 0
  private lastScanRound = 0
  private lastScanState: unknown[] | null = null
  private lastScanPolicy = ''
  private readonly anchors = new WeakSet<ChatMessage>()
  private readonly plans = new WeakMap<JanitorReport, Map<number, PlannedReplacement>>()
  private settings: AssistantsSettings

  constructor(settings: AssistantsSettings) {
    this.settings = settings
  }

  updateSettings(settings: AssistantsSettings): void {
    if (JSON.stringify(settings) !== JSON.stringify(this.settings)) this.lastScanState = null
    this.settings = settings
  }

  /** Включена ли оптимизация контекста в текущих настройках. */
  isActive(): boolean {
    return this.settings?.enabled !== false && this.settings?.janitorEnabled !== false
  }

  /** Настроенный свежий хвост (в ходах) — его сегменты не трогаем. */
  getProtocolTailSteps(): number {
    return Math.max(1, this.settings?.janitorTailSteps ?? 10)
  }

  shouldScan(currentRound: number, messages?: ChatMessage[], mode: 'light' | 'deep' = 'deep', tailStepsOverride?: number, force = false): boolean {
    if (!this.settings.enabled || !this.settings.janitorEnabled) return false
    if (!force && currentRound - this.lastScanRound < this.settings.janitorScanInterval) return false
    if (!messages) return true
    // Порог — по «жёсткому» хвосту (последние JANITOR_HARD_TAIL_STEPS ходов):
    // дубли и перечитывания сворачиваются и в остальной части хвоста.
    if (computeTailBoundary(messages, this.hardTailSteps(tailStepsOverride)) === 0) return false
    const state = this.scanState(messages)
    return this.lastScanPolicy !== this.scanPolicy(mode, tailStepsOverride)
      || !this.lastScanState || state.length !== this.lastScanState.length
      || state.some((value, index) => value !== this.lastScanState![index])
  }

  /** Compare string references/values without parsing or tokenizing old outputs.
   * Hints and plain assistant prose do not make an unproductive scan useful. */
  private scanState(messages: ChatMessage[]): unknown[] {
    const state: unknown[] = []
    for (const message of messages) {
      if (message.role === 'assistant' && message.tool_calls?.length) {
        state.push('assistant', message.tool_calls.length)
        for (const call of message.tool_calls) state.push(call.id, call.function?.name, call.function?.arguments)
      } else if (message.role === 'tool') {
        state.push('tool', message.tool_call_id, message.name, message.content, message.janitorProtected, message.janitorCollapsed, message.imagePaths?.length)
      }
    }
    return state
  }

  private scanPolicy(mode: 'light' | 'deep', tailStepsOverride?: number): string {
    return `${mode}:${tailStepsOverride ?? 'normal'}`
  }

  /** Настроенный «хвост» в ходах (полная защита для summarize_stale). */
  private tailSteps(tailStepsOverride?: number): number {
    return Math.max(1, tailStepsOverride ?? this.settings.janitorTailSteps ?? 10)
  }

  /** Ходы, защищённые от любой чистки (P1-14). */
  private hardTailSteps(tailStepsOverride?: number): number {
    return Math.min(JANITOR_HARD_TAIL_STEPS, this.tailSteps(tailStepsOverride))
  }

  scan(messages: ChatMessage[], currentRound: number, mode: 'light' | 'deep' = 'deep', tailStepsOverride?: number, calibrationKey?: string): JanitorReport {
    const start = Date.now()
    this.pendingArchive.clear()
    this.pendingChars = 0
    if (!this.settings.enabled || !this.settings.janitorEnabled) {
      return { actions: [], totalTokensSaved: 0, scannedMessages: messages.length, durationMs: 0 }
    }
    this.lastScanRound = currentRound
    this.lastScanState = this.scanState(messages)
    this.lastScanPolicy = this.scanPolicy(mode, tailStepsOverride)
    const total = messages.length
    // tailStepsOverride — emergency-режим economist'а (stage 2): активный хвост
    // режется, при реальном давлении на окно свежесть хвоста дешевле
    // переполнения контекста. Emergency также разрешает сжимать свежие чтения.
    const emergency = tailStepsOverride !== undefined
    const boundary = computeTailBoundary(messages, this.tailSteps(tailStepsOverride))
    // P1-14: адаптивная защита. Последние JANITOR_HARD_TAIL_STEPS ходов
    // неприкосновенны; ходы старше, но внутри janitorTailSteps, допускают
    // только безопасное удаление точных повторов (dedup/collapse_reread) —
    // summarize_stale по-прежнему только за boundary.
    const softBoundary = computeTailBoundary(messages, this.hardTailSteps(tailStepsOverride))
    if (softBoundary === 0) return { actions: [], totalTokensSaved: 0, scannedMessages: total, durationMs: Date.now() - start }

    // callId → аргументы; callId → индекс tool-сообщения. Анализ — по всей
    // истории (чтения в хвосте тоже перекрывают старые), замены — только
    // за границей хвоста.
    interface CallInfo { name: string; args: Record<string, unknown> | null }
    const callInfo = new Map<string, CallInfo>()
    const resultIndex = new Map<string, number>()
    const latestEdits = new Map<string, number>()
    let latestUnknownMutation = -1
    for (let i = 0; i < total; i++) {
      const msg = messages[i]
      if (msg.role === 'assistant' && msg.tool_calls?.length) {
        for (const tc of msg.tool_calls) {
          let args: Record<string, unknown> | null = null
          try { args = JSON.parse(tc.function?.arguments ?? '{}') } catch { /* unknown arguments */ }
          callInfo.set(tc.id, { name: tc.function?.name ?? '', args })
        }
      } else if (msg.role === 'tool' && msg.tool_call_id) {
        resultIndex.set(msg.tool_call_id, i)
        const info = callInfo.get(msg.tool_call_id)
        if (!info) continue
        if (FILE_MUTATORS.has(info.name)) {
          const path = normalizePath(String(info.args?.path ?? ''))
          if (path) latestEdits.set(path, i)
          else latestUnknownMutation = i
        } else if (UNKNOWN_MUTATORS.has(info.name)) {
          latestUnknownMutation = i
        }
      }
    }

    const contentOf = (i: number): string => {
      const c = messages[i]?.content
      return typeof c === 'string' ? c : ''
    }
    // P1-9: индекс повторов больше НЕ сбрасывается на каждой правке/команде.
    // Дедуп подтверждается фактическим содержимым (оно одинаковое), а не
    // отсутствием мутаций между вызовами: `git status` или правка другого
    // файла больше не разрывают поиск повторов по всей истории.
    const frozen = (idx: number, kind: JanitorActionKind): boolean =>
      kind === 'summarize_stale' ? idx >= boundary : idx >= softBoundary
    const protectedResult = (idx: number): boolean => isProtectedResult(messages[idx])
    // Уже проецируемые результаты со ссылкой [recall:id] повторно не сворачиваем —
    // ссылка должна продолжать вести на полный оригинал, а не на сокращение.
    const summarized = (idx: number): boolean =>
      !!messages[idx].janitorCollapsed || contentOf(idx).startsWith(JANITOR_MARKER) || contentOf(idx).includes('[recall:')
    const required = new Set<number>()
    const skippable = (idx: number, kind: JanitorActionKind): boolean => frozen(idx, kind) || summarized(idx) || protectedResult(idx)
      || (kind === 'summarize_stale' && !!messages[idx].smartKeepExact)
      || this.anchors.has(messages[idx]) || required.has(idx)

    // Замены: индекс tool-сообщения → финальный контент (с маркером).
    const replacements = new Map<number, string>()
    const reasons = new Map<number, { kind: JanitorActionKind; what: string; saved: number }>()
    const archiveIdByIndex = new Map<number, string>()
    const plan = new Map<number, PlannedReplacement>()

    // Бюджет архива: индекс живых ссылок строится лениво — только когда места
    // реально не хватает, и только один раз на скан. Освобождаем лишь записи,
    // на которые нет [recall:id] в текущей истории и чьих оригиналов в ней
    // больше нет; остальные (живые ссылки) не трогаем.
    let liveRefs: LiveMessageIndex | null = null
    const ensureArchiveRoom = (extraChars: number): boolean => {
      if (this.hasArchiveRoom(extraChars)) return true
      if (!liveRefs) liveRefs = indexLiveReferences(messages)
      this.reclaimArchiveIndexed(liveRefs)
      return this.hasArchiveRoom(extraChars)
    }

    const put = (idx: number, text: string, kind: JanitorActionKind, what: string, anchors: number[] = [], minSaved = STALE_MIN_SAVED): void => {
      if (replacements.has(idx) || skippable(idx, kind)) return
      const content = contentOf(idx)
      let finalText = `${JANITOR_MARKER} ${text}`
      let archiveEntry: JanitorArchiveEntry | undefined
      if (kind === 'summarize_stale') {
        if (mode !== 'deep' || !messages[idx].tool_call_id) return
        const existing = this.findArchivedEntry(messages[idx].tool_call_id, content)
        if (!existing && !ensureArchiveRoom(content.length)) return
        const archiveId = existing?.id ?? `jan-${++this.archiveCounter}-${Date.now()}`
        archiveIdByIndex.set(idx, archiveId)
        finalText += ` [recall:${archiveId}]`
        archiveEntry = { id: archiveId, originalMessages: [{ ...messages[idx] }], summary: finalText, ts: existing?.ts ?? Date.now() }
      }
      // В той же шкале, что и снапшоты контекста (с калибровкой по реальным
      // prompt_tokens): иначе «−2459 tok» в карточке janitor'а и «≈1300»
      // в кольце — два разных числа об одном и том же сжатии.
      const saved = estimateTokensCalibrated(content, calibrationKey) - estimateTokensCalibrated(finalText, calibrationKey)
      if (saved < minSaved) return
      if (archiveEntry) {
        this.pendingArchive.set(archiveEntry.id, archiveEntry)
        this.pendingChars += this.entryChars(archiveEntry)
      }
      replacements.set(idx, finalText)
      plan.set(idx, {
        callId: messages[idx].tool_call_id,
        original: content,
        anchors: anchors.map(index => ({ index, callId: messages[index].tool_call_id, content: contentOf(index) })),
      })
      for (const anchor of anchors) required.add(anchor)
      reasons.set(idx, { kind, what, saved })
    }

    // Newest first: everything selected as proof stays readable and cannot
    // become a stub or be archived later in this run.
    const exact = new Map<string, number>()
    const byContent = new Map<string, number>()
    const reads = new Map<string, ReadCandidate[]>()
    const readCandidates = new Map<number, ParsedReadSection[]>()
    const smallAttempts: Array<{ idx: number; text: string; kind: JanitorActionKind; what: string; anchors: number[]; saved: number }> = []
    const finalTextOf = (text: string): string => `${JANITOR_MARKER} ${text}`
    const estimateSaved = (idx: number, text: string): number =>
      estimateTokensCalibrated(contentOf(idx), calibrationKey) - estimateTokensCalibrated(finalTextOf(text), calibrationKey)
    const collectReadCandidates = (path: string): ReadCandidate[] => {
      const out: ReadCandidate[] = []
      for (const [key, list] of reads) {
        if (key === path || readPathMatches(key, path)) out.push(...list)
      }
      return out
    }

    for (let i = total - 1; i >= 0; i--) {
      const message = messages[i]
      const callId = message.tool_call_id
      if (message.role !== 'tool' || !callId || resultIndex.get(callId) !== i) continue
      const info = callInfo.get(callId)
      if (!info?.name) continue
      if (summarized(i) || protectedResult(i)) continue
      const content = contentOf(i)

      if (content.length < MIN_STUB_CHARS) {
        // P1-15: мелкие повторы. Поодиночке они ниже порога шума, но пакет из
        // десятков одинаковых выводов — заметный вес в контексте.
        if (content.length < MIN_SMALL_STUB_CHARS) continue
        if (READ_TOOLS.has(info.name) || FILE_MUTATORS.has(info.name) || UNKNOWN_MUTATORS.has(info.name)
          || PINNED_TOOLS.has(info.name) || info.args === null) continue
        const key = `${info.name}|${stableStringify(info.args)}`
        const sameArgs = exact.get(key)
        const sameContent = byContent.get(content)
        const anchor = sameArgs !== undefined && contentOf(sameArgs) === content
          ? sameArgs
          : (sameContent !== undefined && contentOf(sameContent) === content ? sameContent : undefined)
        if (anchor !== undefined) {
          const text = anchor === sameArgs
            ? `Повтор ${info.name}: тот же результат сохранён ниже.`
            : `Тот же результат уже сохранён ниже (${info.name}).`
          smallAttempts.push({ idx: i, text, kind: 'dedup_tool_call', what: `${info.name}: мелкий повтор`, anchors: [anchor], saved: estimateSaved(i, text) })
        } else {
          if (!exact.has(key)) exact.set(key, i)
          if (!byContent.has(content)) byContent.set(content, i)
        }
        continue
      }

      if (READ_TOOLS.has(info.name)) {
        const sections = parseReadSections(info.name, content)
        if (!sections.length) continue
        if (!skippable(i, 'collapse_reread')) {
          const coverage = sections.map(section => readCoverageAnchors(section, collectReadCandidates(section.path)))
          const anchors = [...new Set(coverage.flatMap(list => list ?? []))]
          if (coverage.every(list => list !== null)) {
            const files = sections.map(section => `${section.displayPath} (${section.range!.from}–${section.range!.to})`).join(', ')
            put(i, `Результат чтения свёрнут: ${files}. Те же строки сохранены ниже, диапазон перекрыт свежим чтением.`,
              'collapse_reread', 'перечитывание свёрнуто', anchors)
          } else if (info.name === 'read_files' && coverage.some(list => list !== null && list.length > 0)) {
            // P1-12: часть файлов пакета уже перечитана — сворачиваем только
            // их, непокрытые секции остаются дословно.
            const kept = sections.map((section, index) => {
              const proof = coverage[index]
              if (!proof || !proof.length) return section.raw
              const range = section.range
              return `[read] ${section.displayPath}${range ? `, строки ${range.from}–${range.to}` : ''} — те же строки сохранены ниже.`
            })
            put(i, `Результат пакетного чтения очищен частично.\n${kept.join('\n')}`,
              'collapse_reread', 'часть пакетного чтения свёрнута', anchors)
          }
        }
        if (replacements.has(i)) continue
        if (mode === 'deep' && !skippable(i, 'summarize_stale')) readCandidates.set(i, sections)
        for (const section of sections) {
          const list = reads.get(section.path)
          if (list) list.push({ idx: i, section })
          else reads.set(section.path, [{ idx: i, section }])
        }
        continue
      }

      if (FILE_MUTATORS.has(info.name) || UNKNOWN_MUTATORS.has(info.name) || PINNED_TOOLS.has(info.name) || info.args === null) continue
      // Усечённая AI-копия НЕ доказывает совпадение оригиналов: два разных
      // вывода с одинаковым началом и хвостом выглядели бы точным дубликатом,
      // и уникальная середина потерялась бы вместе со ссылкой «сохранён ниже».
      // Такие результаты дедуп не трогает (свернуть их может только полное
      // сжатие с резюме, где оригинал уходит в архив целиком).
      if (message.viewTruncated) continue
      const key = `${info.name}|${stableStringify(info.args)}`
      const sameArgs = exact.get(key)
      const contentAnchor = byContent.get(content)
      if (sameArgs !== undefined && content === contentOf(sameArgs)) {
        put(i, `Повтор ${info.name}: тот же результат сохранён ниже.`, 'dedup_tool_call', `${info.name}: точный дубликат`, [sameArgs])
      } else if (contentAnchor !== undefined && content === contentOf(contentAnchor)) {
        // P1-10: тот же результат, полученный другим вызовом или с другими
        // аргументами. Текст совпадает целиком — информация не теряется.
        put(i, `Тот же результат уже сохранён ниже (${info.name}).`, 'dedup_tool_call', `${info.name}: тот же результат с другими аргументами`, [contentAnchor])
      }
      if (!replacements.has(i)) {
        if (!exact.has(key)) exact.set(key, i)
        if (!byContent.has(content)) byContent.set(content, i)
      }
    }

    // P1-15: мелкие повторы применяются пакетом и только если суммарная
    // экономия заметна. Якоря регистрируются в required, поэтому последующая
    // stale-чистка их не тронет.
    const smallSavings = smallAttempts.reduce((sum, attempt) => sum + Math.max(0, attempt.saved), 0)
    if (smallSavings >= SMALL_DUP_BATCH_MIN_TOKENS) {
      for (const attempt of smallAttempts) put(attempt.idx, attempt.text, attempt.kind, attempt.what, attempt.anchors, 40)
    }

    // 3) Старьё: прочие большие результаты старых сообщений → структурное
    //    резюме с атрибуцией. Результаты правок (diff) не трогаем — они
    //    несут уникальное состояние файлов.
    if (mode === 'deep') {
      for (let i = 0; i < boundary; i++) {
        if (replacements.has(i)) continue
        const msg = messages[i]
        if (msg.role !== 'tool' || !msg.tool_call_id) continue
        if (skippable(i, 'summarize_stale')) continue
        const info = callInfo.get(msg.tool_call_id)
        if (!info) continue
        if (PINNED_TOOLS.has(info.name) || FILE_MUTATORS.has(info.name)) continue
        const content = contentOf(i)
        if (content.length < STALE_MIN_CHARS) continue
        // Ошибки/диагностика — не сворачиваем: модель не знает, что именно
        // потеряла, и не восстанавливает их через recall (только emergency).
        if (!emergency && classifyToolResultValue(info.name, content) === 'critical') continue
        if (READ_TOOLS.has(info.name)) {
          const sections = readCandidates.get(i)
          if (!sections || sections.some(section => !exactRows(section))) continue
          const lastEdits = sections.map(section => latestEdits.get(section.path) ?? -1)
          const oldSnapshot = lastEdits.every(edit => edit > i && edit < boundary)
          if (!(emergency || oldSnapshot) || lastEdits.some(edit => edit >= boundary)) continue
          const note = latestUnknownMutation > i ? 'файл мог измениться после чтения' : undefined
          put(i, summarizeToolResult(info.name, content, undefined, note), 'summarize_stale',
            'точный снимок чтения сохранён в архиве')
          continue
        }
        const detail = toolCallDetail(info.args)
        put(i, summarizeToolResult(info.name, content, detail || undefined), 'summarize_stale', `[${info.name}] ${content.length} симв → резюме`)
      }
    }

    if (replacements.size === 0) {
      return { actions: [], totalTokensSaved: 0, scannedMessages: total, durationMs: Date.now() - start }
    }

    // Отчёт: по одному действию на каждую замену — описание честно говорит,
    // что именно свёрнуто и почему (UI рендерит их списком в карточке).
    const actions: JanitorAction[] = []
    for (const [idx, finalText] of replacements) {
      const { kind, what, saved } = reasons.get(idx)!
      actions.push({
        kind,
        messageIndices: [idx],
        description: what,
        tokensSaved: saved,
        replacement: finalText,
        ...(kind === 'summarize_stale' ? { archiveId: archiveIdByIndex.get(idx) } : {}),
      })
    }
    const totalTokensSaved = actions.reduce((s, a) => s + a.tokensSaved, 0)
    const report = { actions, totalTokensSaved, scannedMessages: total, durationMs: Date.now() - start }
    this.plans.set(report, plan)
    return report
  }

  apply(messages: ChatMessage[], report: JanitorReport): ChatMessage[] {
    if (report.actions.length === 0) return messages
    const plan = this.plans.get(report)
    if (!plan) return messages
    const result = [...messages]
    for (const action of report.actions) {
      for (const idx of action.messageIndices) {
        const msg = result[idx]
        const change = plan.get(idx)
        if (!change || msg?.role !== 'tool' || msg.tool_call_id !== change.callId || msg.content !== change.original
          || isProtectedResult(msg)) continue
        if (change.anchors.some(anchor => {
          const proof = messages[anchor.index]
          return proof?.role !== 'tool' || proof.tool_call_id !== anchor.callId
            || proof.content !== anchor.content || isProtectedResult(proof)
        })) continue
        if (action.kind === 'summarize_stale') {
          if (!action.archiveId) continue
          const entry = this.pendingArchive.get(action.archiveId) ?? this.archive.get(action.archiveId)
          if (!entry || entry.originalMessages[0]?.content !== msg.content) continue
          this.commitArchiveEntry(entry)
        }
        for (const anchor of change.anchors) this.anchors.add(messages[anchor.index])
        const text = action.replacement ?? `${JANITOR_MARKER} ${action.description}`
        result[idx] = { ...msg, content: text, janitorCollapsed: true }
      }
    }
    this.pendingArchive.clear()
    this.pendingChars = 0
    this.lastScanState = this.scanState(result)
    return result
  }

  recall(archiveId: string): ChatMessage[] | null {
    return this.archive.get(archiveId)?.originalMessages ?? null
  }

  recallPage(archiveId: string, offset = 0, limit = 24000, maxChars = 120000): string | null {
    const original = this.recall(archiveId)
    if (!original) return null
    const text = original.map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n')
    let start = Number.isFinite(offset) ? Math.min(text.length, Math.max(0, Math.floor(offset))) : 0
    if (splitsSurrogatePair(text, start)) start--
    const cap = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 120000
    const defaultCount = Math.min(24000, cap)
    const count = Number.isFinite(limit) ? Math.max(1, Math.min(cap, Math.floor(limit))) : defaultCount
    let end = Math.min(text.length, start + count)
    // Continuation offsets must not split a UTF-16 surrogate pair.
    if (splitsSurrogatePair(text, end)) {
      end += end - start === 1 ? 1 : -1
    }
    return `[recall:${archiveId} | chars ${start}-${end} of ${text.length}${end < text.length ? ` | next offset=${end}` : ''}]\n${text.slice(start, end)}`
  }

  getArchiveSize(): number {
    return this.archive.size
  }

  /** Текущий объём архива в символах оригиналов (учёт бюджета — O(1)). */
  getArchiveChars(): number {
    return this.archiveChars
  }

  /** Снимок лимитов и занятого места — для чистой подготовки сегментов. */
  getArchiveCapacity(): ArchiveCapacity {
    return {
      entries: this.archive.size,
      chars: this.archiveChars,
      maxEntries: MAX_JANITOR_ARCHIVE_ENTRIES,
      maxChars: MAX_JANITOR_ARCHIVE_CHARS,
    }
  }

  /** Найти уже сохранённый оригинал по точной привязке (role + callId + content + name). */
  findArchiveEntryForOriginal(original: ChatMessage): JanitorArchiveEntry | undefined {
    if (!original || typeof original.content !== 'string') return undefined
    for (const entry of this.archive.values()) {
      if (entry.originalMessages.length !== 1) continue
      const stored = entry.originalMessages[0]
      if (stored?.role === original.role && stored.tool_call_id === original.tool_call_id
        && stored.content === original.content && (stored.name ?? '') === (original.name ?? '')) return entry
    }
    return undefined
  }

  /** Проверка атомарной фиксации набора записей без изменения архива. */
  canCommitArchiveEntries(entries: JanitorArchiveEntry[]): boolean {
    const { normalized, extraChars } = this.normalizeArchiveBatch(entries)
    if (!normalized) return false
    return this.archive.size + normalized.length <= MAX_JANITOR_ARCHIVE_ENTRIES
      && this.archiveChars + extraChars <= MAX_JANITOR_ARCHIVE_CHARS
  }

  /**
   * Атомарно фиксирует подготовленные записи архива. Повторная запись с тем же
   * id и тем же оригиналом идемпотентна; тот же id с другим оригиналом
   * отклоняется, чтобы recall никогда не вернул чужой контент.
   * liveMessages нужны только для безопасного освобождения недостижимых
   * записей, если место закончилось между подготовкой и commit().
   */
  commitArchiveEntries(entries: JanitorArchiveEntry[], liveMessages?: ChatMessage[]): boolean {
    const first = this.normalizeArchiveBatch(entries)
    if (!first.normalized) return false
    let normalized = first.normalized
    let extraChars = first.extraChars
    if (this.archive.size + normalized.length > MAX_JANITOR_ARCHIVE_ENTRIES
      || this.archiveChars + extraChars > MAX_JANITOR_ARCHIVE_CHARS) {
      if (!liveMessages?.length) return false
      this.reclaimArchive(liveMessages)
      const retry = this.normalizeArchiveBatch(entries)
      if (!retry.normalized) return false
      normalized = retry.normalized
      extraChars = retry.extraChars
      if (this.archive.size + normalized.length > MAX_JANITOR_ARCHIVE_ENTRIES
        || this.archiveChars + extraChars > MAX_JANITOR_ARCHIVE_CHARS) return false
    }
    for (const entry of normalized) {
      this.commitArchiveEntry(entry)
      const match = /^jan-(\d+)-/.exec(entry.id)
      if (match) this.archiveCounter = Math.max(this.archiveCounter, Number(match[1]))
    }
    return true
  }

  private normalizeArchiveBatch(entries: JanitorArchiveEntry[]): { normalized: JanitorArchiveEntry[] | null; extraChars: number } {
    if (!Array.isArray(entries)) return { normalized: null, extraChars: 0 }
    const normalized: JanitorArchiveEntry[] = []
    const seen = new Set<string>()
    let extraChars = 0
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || !entry.id.trim()
        || !Array.isArray(entry.originalMessages) || entry.originalMessages.length === 0
        || typeof entry.summary !== 'string' || !entry.summary.includes(`[recall:${entry.id}]`)) {
        return { normalized: null, extraChars: 0 }
      }
      if (entry.originalMessages.some(message => !message || message.role !== 'tool'
        || typeof message.tool_call_id !== 'string' || !message.tool_call_id
        || typeof message.content !== 'string')) {
        return { normalized: null, extraChars: 0 }
      }
      const existing = this.archive.get(entry.id)
      if (existing) {
        if (!sameArchiveOriginal(existing, entry)) return { normalized: null, extraChars: 0 }
        continue
      }
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      normalized.push(entry)
      extraChars += this.entryChars(entry)
    }
    return { normalized, extraChars }
  }

  /**
   * Освобождает место в архиве, не порождая битых `[recall:id]`.
   *
   * Запись удаляется, только если одновременно:
   *  1. на неё нет ссылки `[recall:id]` ни в одном переданном live-сообщении
   *     (иначе модель получила бы ссылку в пустоту);
   *  2. её оригинал больше не лежит в переданных live-сообщениях (тот же
   *     tool_call_id + точный контент) — вспоминать нечего;
   *  3. она старше keepRecentMs.
   *
   * Персист: исходные tool-результаты остаются в БД сырыми. Удаление записи
   * из памяти не порождает битую ссылку в сохранённой
   * истории: при рестарте `restoreSummaries` восстановит по записи только то,
   * что осталось в архиве, а остальное прочитается из БД сырым. Поэтому
   * «безопасно освободить» = «оригинала нет в live + ссылок нет».
   */
  reclaimArchive(messages: ChatMessage[], options: ArchiveReclaimOptions = {}): ArchiveReclaimReport {
    return this.reclaimArchiveIndexed(indexLiveReferences(messages), options)
  }

  /** Снимок архива для персиста (recorder пишет per chat — worker живёт
   *  один запрос, без этого [recall:id] в истории БД теряют источник). */
  getArchiveEntries(): JanitorArchiveEntry[] {
    return [...this.archive.values()]
  }

  /**
   * Восстановление архива из персиста. Дедуп по id, счётчик jan-N
   * отводится дальше восстановленных, чтобы новые id не пересекались.
   *
   * Бюджет расходуется в порядке приоритета: сначала записи с живыми
   * ссылками (`keepIds` — то, на что ссылается текущая история), затем самые
   * свежие. Раньше обход шёл «старые → новые», и при упоре в бюджет
   * выбрасывались именно свежие записи — ровно те, чьи `[recall:id]` сейчас
   * в контексте, то есть ссылки ломались молча.
   */
  hydrateArchive(entries: JanitorArchiveEntry[], opts: { keepIds?: Iterable<string> } = {}): void {
    const keep = new Set(opts.keepIds ?? [])
    const valid = (entries ?? []).filter(e =>
      e?.id && Array.isArray(e.originalMessages) && typeof e.summary === 'string')
    const ordered = [
      ...valid.filter(e => keep.has(e.id)),
      ...valid.filter(e => !keep.has(e.id)).reverse(),
    ]
    const seen = new Set<string>()
    for (const e of ordered) {
      if (seen.has(e.id) || this.archive.has(e.id)) continue
      seen.add(e.id)
      // Бюджет — по счётчику, без пересчёта всех записей на каждую входящую.
      if (this.archive.size >= MAX_JANITOR_ARCHIVE_ENTRIES
        || this.archiveChars + this.entryChars(e) > MAX_JANITOR_ARCHIVE_CHARS) continue
      const summary = e.summary.includes(JANITOR_MARKER) ? e.summary : `${JANITOR_MARKER} ${e.summary} [recall:${e.id}]`
      this.commitArchiveEntry({ ...e, summary })
      const m = /^jan-(\d+)-/.exec(e.id)
      if (m) this.archiveCounter = Math.max(this.archiveCounter, Number(m[1]))
    }
  }

  /** Reapply committed summaries when a new worker reconstructs raw DB history. */
  restoreSummaries(messages: ChatMessage[]): number {
    // Архив проекций (active context) работает независимо от janitorEnabled:
    // результат уже сохранён с оригиналом, разворачивать его обратно на 80k — ошибка.
    if (this.settings.enabled === false || !this.archive.size) return 0
    const janitorOn = this.settings.janitorEnabled !== false
    const boundary = computeTailBoundary(messages, Math.max(1, this.settings.janitorTailSteps ?? 10))
    // При boundary === 0 короткий хвост закрыт только для обычных свёрток
    // Janitor; явные проекции (projected === true) применяются всегда — их
    // сделал сам активный контекст, и разворачивать их обратно нельзя.
    const byCall = new Map<string, JanitorArchiveEntry[]>()
    for (const entry of this.archive.values()) {
      // Only unambiguous one-original records are restored in place. Multi-original
      // segments must never be applied to a single accidentally matching message.
      if (entry.originalMessages.length !== 1) continue
      const original = entry.originalMessages[0]
      if (!original || original.role !== 'tool' || typeof original.content !== 'string'
        || !original.tool_call_id || !entry.summary.includes(`[recall:${entry.id}]`)) continue
      const candidates = byCall.get(original.tool_call_id)
      if (candidates) candidates.push(entry)
      else byCall.set(original.tool_call_id, [entry])
    }
    let restored = 0
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]
      if (message?.role !== 'tool' || !message.tool_call_id || typeof message.content !== 'string'
        || this.anchors.has(message)
        || message.content.startsWith(JANITOR_MARKER) || message.content.includes('[recall:')) continue
      const candidatesForCall = byCall.get(message.tool_call_id)
      if (!candidatesForCall?.length) continue
      const hasProjected = candidatesForCall.some(c => c.projected === true)
      // Явные проекции активного контекста (command output / read reuse) можно
      // восстанавливать и при janitorProtected (ошибки команд) и внутри tail.
      if (isProtectedResult(message) && !(janitorOn && hasProjected)) continue
      if (!janitorOn && !hasProjected) continue
      const entry = candidatesForCall.find(candidate => {
        if (candidate.projected !== true && (!janitorOn || boundary === 0 || i >= boundary)) return false
        const original = candidate.originalMessages[0]
        return original.role === message.role && original.content === message.content
          && (original.name ?? '') === (message.name ?? '')
          && candidate.summary.includes(`[recall:${candidate.id}]`)
      })
      if (!entry) continue
      messages[i] = { ...message, content: entry.summary, janitorCollapsed: true }
      restored++
    }
    return restored
  }

  private entryChars(entry: JanitorArchiveEntry): number {
    return entry.originalMessages.reduce((n, message) => n + (typeof message?.content === 'string' ? message.content.length : JSON.stringify(message?.content ?? '').length), 0)
  }

  /** Учёт бюджета места: архив + ещё не принятые (pending) записи скана. */
  private hasArchiveRoom(extraChars: number): boolean {
    return this.archive.size + this.pendingArchive.size < MAX_JANITOR_ARCHIVE_ENTRIES
      && this.archiveChars + this.pendingChars + Math.max(0, extraChars) <= MAX_JANITOR_ARCHIVE_CHARS
  }

  /** Поиск уже архивированного оригинала по callId+контенту без копирования
   *  обоих словарей в массив на каждого кандидата. */
  private findArchivedEntry(toolCallId: string, content: string): JanitorArchiveEntry | undefined {
    for (const entry of this.archive.values()) {
      const original = entry.originalMessages[0]
      if (original?.tool_call_id === toolCallId && original.content === content) return entry
    }
    for (const entry of this.pendingArchive.values()) {
      const original = entry.originalMessages[0]
      if (original?.tool_call_id === toolCallId && original.content === content) return entry
    }
    return undefined
  }

  /** Фиксация записи в архиве с поддержкой счётчика объёма. */
  private commitArchiveEntry(entry: JanitorArchiveEntry): void {
    const previous = this.archive.get(entry.id)
    if (previous === entry) return
    if (previous) this.archiveChars = Math.max(0, this.archiveChars - this.entryChars(previous))
    this.archive.set(entry.id, entry)
    this.archiveChars += this.entryChars(entry)
    this.lastScanState = null
  }

  private reclaimArchiveIndexed(live: LiveMessageIndex, options: ArchiveReclaimOptions = {}): ArchiveReclaimReport {
    const report: ArchiveReclaimReport = { reclaimedIds: [], freedChars: 0, keptReferenced: 0, keptLive: 0, keptRecent: 0 }
    if (this.archive.size === 0) return report
    const limit = options.limit === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(options.limit))
    if (limit <= 0) return report
    const keepRecentMs = Math.max(0, options.keepRecentMs ?? 0)
    const now = Date.now()
    for (const [id, entry] of this.archive) {
      if (report.reclaimedIds.length >= limit) break
      if (live.referenced.has(id)) { report.keptReferenced++; continue }
      const original = entry.originalMessages[0]
      const stillLive = original && typeof original.content === 'string'
        && (live.toolContents.get(String(original.tool_call_id ?? ''))?.some(c => c === original.content) ?? false)
      if (stillLive) { report.keptLive++; continue }
      if (keepRecentMs > 0 && now - entry.ts < keepRecentMs) { report.keptRecent++; continue }
      const chars = this.entryChars(entry)
      this.archive.delete(id)
      this.archiveChars = Math.max(0, this.archiveChars - chars)
      report.reclaimedIds.push(id)
      report.freedChars += chars
    }
    if (report.reclaimedIds.length) this.lastScanState = null
    return report
  }

  /** Устаревшие записи: только те, что старше maxAgeMs И недостижимы из
   *  переданной истории. Записи с живой ссылкой [recall:id] остаются всегда —
   *  иначе в контексте появились бы битые recall-ссылки. */
  pruneArchive(maxAgeMs: number, messages: ChatMessage[] = []): ArchiveReclaimReport {
    return this.reclaimArchive(messages, { keepRecentMs: Math.max(0, maxAgeMs) })
  }
}

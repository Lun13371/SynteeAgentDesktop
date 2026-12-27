/**
 * Локальное покрытие уже показанных строк файлов в реально отправляемом
 * контексте. Без импортов: чистые разбор и решение, без архива и I/O.
 */

export interface ReadLine {
  n: number
  text: string
}

export interface ParsedReadFile {
  path: string
  key: string
  from: number
  to: number
  total: number
  lines: ReadLine[]
}

export interface ReadReuseDecision {
  action: 'keep' | 'pointer' | 'missing'
  /** pointer — всё уже есть; missing — только недостающие строки + ориентир. */
  text?: string
  matched: number
  missing: number
  newLines: number
}

export const COVERAGE_CYCLE_HINT =
  'Повторное чтение без прогресса: измените шаг — edit_file, get_diagnostics, run_command или откройте другой диапазон через offset/limit/full.'

export function normalizeCoveragePath(p: string): string {
  const text = String(p ?? '').trim()
  if (!text) return ''
  const slashes = text.replace(/\\/g, '/')
  return /^[a-z]:\//i.test(slashes) || slashes.startsWith('//') ? slashes.toLowerCase() : slashes
}

function parseBody(content: string, start: number): ReadLine[] {
  const lines: ReadLine[] = []
  for (const raw of content.split('\n').slice(start)) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const m = /^(\d+)\|(.*)$/.exec(line)
    if (!m) continue
    const n = Number(m[1])
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) continue
    lines.push({ n, text: m[2] })
  }
  return lines
}

/**
 * Разбирает только фактический результат read_file с пронумерованными строками.
 * Архив, сводки, пропуски, пометки обрезки и указатели не имеют такого header.
 */
export function parseReadFileResult(content: string): ParsedReadFile | null {
  if (typeof content !== 'string') return null
  const firstBreak = content.indexOf('\n')
  if (firstBreak <= 0) return null
  const header = content.slice(0, firstBreak).replace(/\r$/, '')
  const ranged = /^\[File: ([^\]|]+?)\s*\|\s*Lines (\d+)-(\d+) of (\d+)(?: \| full mode)?\]$/.exec(header)
  const plain = ranged ? null : /^\[File: ([^\]|]+?)\s*\|\s*(\d+) lines?\]$/.exec(header)
  if (!ranged && !plain) return null
  const path = String(ranged ? ranged[1] : plain?.[1] ?? '').trim()
  if (!path) return null
  const lines = parseBody(content, 1)
  if (!lines.length) return null
  const first = lines[0].n
  const last = lines[lines.length - 1].n
  const from = ranged ? Number(ranged[2]) : 1
  const shown = plain && /^\.\.\.\[shown (\d+) of (\d+) lines \|/.exec(content.slice(firstBreak + 1))
  const to = ranged ? Number(ranged[3]) : Number(shown && shown[2] === plain?.[2] ? shown[1] : plain?.[2])
  const total = ranged ? Number(ranged[4]) : Number(plain?.[2] ?? last)
  if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(total)) return null
  if (from < 1 || to < from || total < to) return null
  if (first !== from || last !== to || lines.length !== to - from + 1
    || lines.some((line, i) => line.n !== from + i) || content.includes('[recall:')) return null
  return { path, key: normalizeCoveragePath(path), from, to, total, lines }
}

/**
 * Собирает реальные неизменённые строки из видимых read_file-результатов.
 * Текущие вызовы исключаются, чтобы чтение не подтверждало само себя.
 */
export function indexVisibleReads(
  messages: unknown[],
  excludeCallIds?: Iterable<string>,
): Map<string, Map<number, string>> {
  const index = new Map<string, Map<number, string>>()
  const excluded = new Set(excludeCallIds ?? [])
  for (const item of messages ?? []) {
    if (!item || typeof item !== 'object') continue
    const m = item as Record<string, unknown>
    if (m.role !== 'tool' || m.name !== 'read_file') continue
    if (typeof m.tool_call_id === 'string' && excluded.has(m.tool_call_id)) continue
    if (m.janitorCollapsed || m.janitorProtected || m.viewTruncated) continue
    if (Array.isArray(m.imagePaths) && m.imagePaths.length) continue
    if (typeof m.content !== 'string') continue
    if (m.content.includes('<untrusted_data')) continue
    const parsed = parseReadFileResult(m.content)
    if (!parsed) continue
    let lines = index.get(parsed.key)
    if (!lines) {
      lines = new Map<number, string>()
      index.set(parsed.key, lines)
    }
    for (const line of parsed.lines) {
      lines.set(line.n, line.text)
    }
  }
  return index
}

function rangesLabel(numbers: number[]): string {
  const ranges: string[] = []
  for (const n of numbers) {
    const last = ranges[ranges.length - 1]
    if (!last) { ranges.push(`${n}`); continue }
    const m = /^(.*)-(\d+)$/.exec(last)
    if (m && Number(m[2]) + 1 === n) ranges[ranges.length - 1] = `${m[1]}-${n}`
    else if (!m && Number(last) + 1 === n) ranges[ranges.length - 1] = `${last}-${n}`
    else ranges.push(`${n}`)
  }
  return ranges.join(', ')
}

/**
 * Сравнивает результат чтения с видимыми строками по пути, номерам и точному
 * тексту. Совпавшие строки можно не повторять; изменённые/недостающие идут
 * как новый текст. Другая версия файла никогда не считается покрытием.
 */
export function decideReadReuse(
  parsed: ParsedReadFile,
  index: Map<string, Map<number, string>>,
): ReadReuseDecision {
  const known = index.get(parsed.key)
  if (!known || parsed.lines.some(line => known.has(line.n) && known.get(line.n) !== line.text)) return { action: 'keep', matched: 0, missing: parsed.lines.length, newLines: parsed.lines.length }
  const missing: ReadLine[] = []
  const matchedNumbers: number[] = []
  for (const line of parsed.lines) {
    if (known.has(line.n) && known.get(line.n) === line.text) matchedNumbers.push(line.n)
    else missing.push(line)
  }
  if (!matchedNumbers.length) {
    return { action: 'keep', matched: 0, missing: missing.length, newLines: missing.length }
  }
  if (!missing.length) {
    const pointer = `[File: ${parsed.path} | Lines ${parsed.from}-${parsed.to} of ${parsed.total}] Эти строки без изменений уже есть в контексте выше — повтор не нужен; следующий шаг: edit_file, get_diagnostics или другой диапазон (offset/limit/full).`
    return { action: 'pointer', text: pointer, matched: matchedNumbers.length, missing: 0, newLines: 0 }
  }
  const missingNumbers = missing.map(line => line.n)
  const anchor = `Строки ${rangesLabel(matchedNumbers)} уже есть в контексте без изменений; ниже только недостающие ${rangesLabel(missingNumbers)} из ${parsed.total}.`
  const header = `[File: ${parsed.path} | Lines ${parsed.from}-${parsed.to} of ${parsed.total}]`
  const body = missing.map(line => `${line.n}|${line.text}`).join('\n')
  return {
    action: 'missing',
    text: `${header}\n${anchor}\n${body}`,
    matched: matchedNumbers.length,
    missing: missing.length,
    newLines: missing.length,
  }
}

/** Явный запрос фрагмента всегда разрешён и не подменяется. */
export function isExplicitReadArgs(args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  const rec = args as Record<string, unknown>
  return rec.full === true || rec.limit != null || rec.offset != null
}

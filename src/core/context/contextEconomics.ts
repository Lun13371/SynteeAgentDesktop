/**
 * contextEconomics.ts — локальный измеритель цены восстановления после сжатия.
 *
 * Отвечает на один вопрос: что агент заново получил из файлов после сжатия
 * контекста, сколько это стоило токенов и сколько шагов заняло до первого
 * полезного действия (успешная правка / проверка / ответ пользователю).
 *
 * Без I/O, без БД, без сети: только чистые функции над ChatMessage[].
 * `before` — история до конкретного сжатия, `after` — история после него
 * (возможно, ещё не завершённая: измеряется то, что уже успело произойти).
 *
 * Повторным считается только фактическое пересечение НЕИЗМЕНЁННЫХ строк
 * файла (по точному тексту строки), а не просто повторный путь. Учтены:
 *  - правки/записи (write_file, edit_file): прочитанное до правки считается
 *    устаревшим и в пересечение не попадает, изменённые строки не совпадут
 *    с прежним текстом;
 *  - многократное повторение: одна и та же неизменённая строка засчитывается
 *    один раз, сколько бы раз её ни прочитали;
 *  - пропуски и изменения: несовпавшие строки в зачёт не идут;
 *  - реальные форматы read_file (`[File: p | Lines 1-30 of 50 ...]`,
 *    `[File: p | 50 lines]`) и read_files (`=== p | 30 lines ===`);
 *  - сжатые/усечённые/защищённые результаты и untrusted-обёртки пропускаются.
 *
 * Вычисления ограничены сверху (`maxSteps`, `maxReadResults`,
 * `maxLinesPerResult`), поэтому функцию можно звать на длинной истории.
 */
import type { ChatMessage } from './contextManager'

/** Расширение ChatMessage: время сообщения в мс, если вызывающий его проставил. */
export type TimedChatMessage = ChatMessage & { timestamp?: number }

export interface RecoverySample {
  /** Токены фактически повторно полученных неизменённых строк. */
  rereadTokens: number
  /** Сколько результатов чтения содержали хотя бы одну повторную строку. */
  rereadCount: number
  /** Все токены результатов чтения после сжатия (включая новые строки). */
  readTokens: number
  /** Шаги агента до полезного действия (или до конца незавершённой истории). */
  steps: number
  /** Время от первого шага после сжатия до полезного действия, если есть timestamp. */
  timeToProgressMs?: number
  /** Наблюдались ли данные для измерения (были чтения после сжатия). */
  observed: boolean
}

export interface MeasureOptions {
  /** Локальная оценка токенов; по умолчанию ceil(len/4). */
  estimate?: (text: string) => number
  /** Предел шагов после сжатия (default 64). */
  maxSteps?: number
  /** Предел обрабатываемых результатов чтения (default 200). */
  maxReadResults?: number
  /** Предел строк на один результат чтения (default 4000). */
  maxLinesPerResult?: number
}

const DEFAULT_MAX_STEPS = 64
const DEFAULT_MAX_READ_RESULTS = 200
const DEFAULT_MAX_LINES_PER_RESULT = 4000
/** Верхняя граница оценки восстановления (1% окна в 1M токенов). */
const RECOVERY_ESTIMATE_CAP = 100_000

/** Формат fileRead.ts: `[File: <path> | Lines 1-30 of 50]`, `[File: <path> | 50 lines]`. */
const READ_FILE_HEADER = /^\[File: ([^\]|]+?)\s*\|\s*(?:Lines (\d+)-(\d+) of (\d+)(?: \| full mode)?|(\d+) lines?)\]\s*$/
/** Формат readFiles(): `=== <path> | 30 lines ===` или `=== <path> ===`. */
const READ_FILES_HEADER = /^=== (.+?)(?:\s*\|\s*\d+ lines?)?\s*===\s*$/
const NUMBERED_LINE = /^(\d+)\|(.*)$/

const READ_TOOLS = new Set(['read_file', 'read_files'])
const WRITE_TOOLS = new Set(['edit_file', 'write_file'])
const VERIFY_TOOLS = new Set(['get_diagnostics'])
const SHELL_TOOLS = new Set(['run_command', 'execute_code'])
const VERIFY_COMMAND = /(?:^|[\s;&|])(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run\s+)?(?:test|build|lint|typecheck)(?::[\w-]+)?\b|\b(?:tsc|eslint|vitest|jest|pytest|node\s+--test)\b/i

interface LineRef {
  n: number
  text: string
}

export interface ParsedReadSection {
  path: string
  key: string
  lines: LineRef[]
}

function defaultEstimate(text: string): number {
  const len = text?.length ?? 0
  return len > 0 ? Math.ceil(len / 4) : 0
}

function normalizePath(raw: string): string {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  const slashes = text.replace(/\\/g, '/')
  return /^[a-z]:\//i.test(slashes) || slashes.startsWith('//') ? slashes.toLowerCase() : slashes
}

function parseArgs(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'object' && raw !== null) return raw as Record<string, unknown>
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function parseNumberedLines(body: string, limit: number): LineRef[] {
  const lines: LineRef[] = []
  for (const raw of body.split('\n')) {
    if (lines.length >= limit) break
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const m = NUMBERED_LINE.exec(line)
    if (!m) continue
    const n = Number(m[1])
    if (!Number.isInteger(n) || n <= 0) continue
    lines.push({ n, text: m[2] })
  }
  return lines
}

function isUsableToolResult(message: TimedChatMessage): boolean {
  if (message.role !== 'tool') return false
  if (typeof message.content !== 'string' || !message.content) return false
  if (message.janitorCollapsed || message.viewTruncated) return false
  if (Array.isArray(message.imagePaths) && message.imagePaths.length) return false
  if (message.content.includes('<untrusted_data')) return false
  return true
}

/**
 * Разбирает результат чтения (read_file или read_files) на секции с
 * пронумерованными строками. Всё, что не совпало с фактическим форматом
 * (сводки, указатели, архивные проекции), игнорируется.
 */
export function parseReadSections(content: string, maxLines = DEFAULT_MAX_LINES_PER_RESULT): ParsedReadSection[] {
  if (typeof content !== 'string' || !content) return []
  const sections: ParsedReadSection[] = []
  let currentPathRaw = ''
  let currentBody: string[] = []

  const flush = (): void => {
    const raw = currentPathRaw
    currentPathRaw = ''
    const key = normalizePath(raw)
    if (key) {
      const lines = parseNumberedLines(currentBody.join('\n'), Math.max(1, maxLines))
      if (lines.length) sections.push({ path: raw.trim(), key, lines })
    }
    currentBody = []
  }

  for (const raw of content.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const fileHeader = READ_FILE_HEADER.exec(line)
    if (fileHeader) {
      flush()
      currentPathRaw = fileHeader[1]
      continue
    }
    const filesHeader = READ_FILES_HEADER.exec(line)
    if (filesHeader) {
      flush()
      currentPathRaw = filesHeader[1]
      continue
    }
    if (!currentPathRaw) continue
    if (NUMBERED_LINE.test(line)) currentBody.push(line)
  }
  flush()
  return sections
}

/**
 * Индексирует неизменённые строки, видимые модели ДО сжатия.
 * Чтение, после которого файл был изменён (в том же срезе истории),
 * устарело и в индекс не попадает: его строки уже нельзя считать прежними.
 */
function indexKnownLines(
  history: TimedChatMessage[],
  maxReadResults: number,
  maxLines: number,
): Map<string, Set<string>> {
  const known = new Map<string, Set<string>>()
  // Последний индекс правки каждого пути: чтение до неё устарело.
  const lastWrite = new Map<string, number>()
  history.forEach((message, index) => {
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return
    for (const call of message.tool_calls) {
      const name = call?.function?.name
      if (!name || !WRITE_TOOLS.has(name)) continue
      const args = parseArgs(call.function?.arguments)
      const key = normalizePath(typeof args?.path === 'string' ? args.path : '')
      if (key) lastWrite.set(key, index)
    }
  })

  const indexOf = new Map<TimedChatMessage, number>()
  history.forEach((message, index) => indexOf.set(message, index))

  let reads = 0
  for (const message of history) {
    if (reads >= maxReadResults) break
    if (!isUsableToolResult(message)) continue
    if (message.name && !READ_TOOLS.has(message.name)) continue
    const sections = parseReadSections(message.content, maxLines)
    if (!sections.length) continue
    reads++
    const at = indexOf.get(message) ?? 0
    for (const section of sections) {
      const writeAt = lastWrite.get(section.key)
      if (writeAt !== undefined && writeAt >= at) continue
      let bucket = known.get(section.key)
      if (!bucket) { bucket = new Set(); known.set(section.key, bucket) }
      for (const line of section.lines) bucket.add(line.text)
    }
  }
  return known
}

function messageTimestamp(message: TimedChatMessage): number | undefined {
  const t = (message as { timestamp?: unknown }).timestamp
  return typeof t === 'number' && Number.isFinite(t) ? t : undefined
}

/** Забирает id вызовов-проверок из очередного раунда ассистента. */
function collectVerifyCalls(message: TimedChatMessage, pending: Set<string>): void {
  if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return
  for (const call of message.tool_calls) {
    const name = call?.function?.name
    if (!name || !SHELL_TOOLS.has(name)) continue
    const args = parseArgs(call.function?.arguments)
    const cmd = typeof args?.command === 'string' ? args.command : ''
    if (cmd && VERIFY_COMMAND.test(cmd) && call.id) pending.add(call.id)
  }
}

/** Полезное действие по результату тула. */
function isProgressToolResult(message: TimedChatMessage, isVerify: boolean): boolean {
  const name = message.name ?? ''
  const content = message.content ?? ''
  if (content.startsWith('Error:')) return false
  if (WRITE_TOOLS.has(name)) {
    if (/^File (?:updated|created):/m.test(content)) return true
    if (/^\[DRY RUN\]/m.test(content)) return false
    if (content.startsWith('edit_file:')) return false
    // write_file/edit_file без строки-подтверждения (например, MCP/иной формат)
    return false
  }
  if (VERIFY_TOOLS.has(name)) return true
  if (SHELL_TOOLS.has(name) && isVerify) {
    if (content.includes('[stopped by user]')) return false
    const exitMatch = /\[exit: (-?\d+)\]/.exec(content)
    return !!exitMatch && exitMatch[1] === '0'
  }
  return false
}

function emptySample(): RecoverySample {
  return { rereadTokens: 0, rereadCount: 0, readTokens: 0, steps: 0, observed: false }
}

/**
 * Измеряет цену восстановления между двумя срезами истории одного чата.
 * Возвращает только фактические наблюдения: если после сжатия ещё не было
 * ни одного чтения, `observed=false` и нули.
 */
export function measureRecovery(
  before: TimedChatMessage[],
  after: TimedChatMessage[],
  options: MeasureOptions = {},
): RecoverySample {
  const estimate = options.estimate ?? defaultEstimate
  const maxSteps = Math.max(1, options.maxSteps ?? DEFAULT_MAX_STEPS)
  const maxReadResults = Math.max(1, options.maxReadResults ?? DEFAULT_MAX_READ_RESULTS)
  const maxLines = Math.max(1, options.maxLinesPerResult ?? DEFAULT_MAX_LINES_PER_RESULT)

  const afterList = Array.isArray(after) ? after : []
  const beforeList = Array.isArray(before) ? before : []
  if (!afterList.length) return emptySample()

  const known = indexKnownLines(beforeList, maxReadResults, maxLines)
  const rereadSeen = new Set<string>()
  const matchedLines: string[] = []
  const pendingVerify = new Set<string>()
  const writtenAfterCompact = new Set<string>()
  let rereadCount = 0
  let readTokens = 0
  let readResults = 0
  let steps = 0
  let firstTimestamp: number | undefined
  let progressTimestamp: number | undefined
  let reachedProgress = false

  const messageBudget = Math.min(afterList.length, maxSteps * 8 + 64)

  for (let i = 0; i < messageBudget; i++) {
    const message = afterList[i]
    if (!message || typeof message !== 'object') continue
    const timestamp = messageTimestamp(message)
    if (firstTimestamp === undefined && timestamp !== undefined) firstTimestamp = timestamp

    if (message.role === 'assistant') {
      if (steps >= maxSteps) break
      steps++
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      if (!toolCalls.length) {
        // Ответ пользователю без вызова тулов — работа доведена до результата.
        progressTimestamp = timestamp
        reachedProgress = true
        break
      }
      collectVerifyCalls(message, pendingVerify)
      // Правка после сжатия: последующее чтение этого файла — новая версия,
      // а не восстановление утраченного после сжатия. В пересечение не идёт.
      for (const call of toolCalls) {
        const name = call?.function?.name
        if (!name || !WRITE_TOOLS.has(name)) continue
        const args = parseArgs(call.function?.arguments)
        const key = normalizePath(typeof args?.path === 'string' ? args.path : '')
        if (key) writtenAfterCompact.add(key)
      }
      continue
    }

    if (message.role === 'tool') {
      if (message.name && READ_TOOLS.has(message.name) && isUsableToolResult(message)) {
        readResults++
        readTokens += estimate(message.content)
        const sections = parseReadSections(message.content, maxLines)
        let hitThisResult = false
        for (const section of sections) {
          if (writtenAfterCompact.has(section.key)) continue
          const bucket = known.get(section.key)
          if (!bucket) continue
          for (const line of section.lines) {
            // Пустые строки не несут информации и совпадают всегда — не в зачёт.
            if (!line.text.trim()) continue
            if (!bucket.has(line.text)) continue
            const uid = `${section.key}\u0000${line.text}`
            if (rereadSeen.has(uid)) continue
            rereadSeen.add(uid)
            hitThisResult = true
            matchedLines.push(`${line.n}|${line.text}`)
          }
        }
        if (hitThisResult) rereadCount++
      }
      const callId = message.tool_call_id ?? ''
      const progressed = isProgressToolResult(message, !!callId && pendingVerify.has(callId))
      if (progressed) {
        if (steps === 0) steps = 1
        progressTimestamp = timestamp
        reachedProgress = true
        break
      }
      if (readResults >= maxReadResults) break
      continue
    }

    if (message.role === 'user') {
      // Реплика пользователя — граница хода: дальше начинается следующий
      // запрос, к цене восстановления после сжатия он уже не относится.
      if (steps === 0) steps = 1
      break
    }
  }

  if (readResults === 0 && !reachedProgress) return emptySample()

  const sample: RecoverySample = {
    rereadTokens: matchedLines.length ? estimate(matchedLines.join('\n')) : 0,
    rereadCount,
    readTokens,
    steps,
    observed: readResults > 0,
  }
  if (reachedProgress && firstTimestamp !== undefined && progressTimestamp !== undefined
    && progressTimestamp >= firstTimestamp) {
    sample.timeToProgressMs = progressTimestamp - firstTimestamp
  }
  return sample
}

/**
 * Робастная оценка токенов восстановления для замены фиксированной константы.
 * Медиана по наблюдённым сжатиям устойчива к выбросам; 0 — данных нет и
 * подменять константу нечем. Значение ограничено сверху.
 */
export function estimateRecoveryTokens(samples: RecoverySample[]): number {
  const values: number[] = []
  for (const sample of samples ?? []) {
    if (!sample || typeof sample !== 'object') continue
    if (!sample.observed || !Number.isFinite(sample.rereadTokens) || sample.rereadTokens < 0) continue
    values.push(sample.rereadTokens)
  }
  if (!values.length) return 0
  values.sort((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  const median = values.length % 2 === 0 ? (values[mid - 1] + values[mid]) / 2 : values[mid]
  return Math.min(Math.max(0, Math.round(median)), RECOVERY_ESTIMATE_CAP)
}

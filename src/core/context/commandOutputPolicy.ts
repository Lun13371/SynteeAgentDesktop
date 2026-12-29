/**
 * Adaptive Command Output — адаптивная выдача результатов run_command.
 *
 * Принцип: щедро выдавать данные, когда они нужны, и экономно держать их в
 * активном контексте, когда работа с ними закончена.
 *
 * Лимит зависит от:
 *  - контекстного окна модели (32K … 1M);
 *  - профиля контекста (economy / balanced / maximum);
 *  - заполненности контекста (чем больше контекст занят, тем меньше лимит);
 *  - оценки токенов конкретного текста (русский, код, XML токенизируются иначе);
 *  - характера вывода: документы/JSON/XML/код получают 100% бюджета и читаются
 *    последовательно, логи установки/сборки — 10–30% после схлопывания прогресса,
 *    ошибки компиляции/трейсбеки получают приоритетную выборку по ошибкам и хвосту.
 *
 * Модуль детерминированный, без LLM, файловой системы и обращений к сети.
 */
import { estimateTokens } from '../tokens/usageTracker'
import { normalizeContextProfile, type ContextProfile } from './contextGovernor'

export const MAX_COMMAND_VIEW_CHARS = 200_000
export const MAX_RECALL_PAGE_CHARS = 120_000
export const DEFAULT_RECALL_PAGE_CHARS = 24_000
export const MAX_RECALL_SUMMARY_CHARS = 120_000

export type CommandOutputKind = 'data' | 'diagnostic' | 'log' | 'binary'

export interface CommandBudgetInput {
  contextWindow: number
  contextProfile?: ContextProfile | string
  /** Текущая оценка занятых токенов контекста (до новых tool-результатов). */
  usedTokens?: number
  /** Аварийный порог hard из contextBudget — бюджет не забирает место у ответа. */
  hardTokens?: number
  /** Профиль максимума (profile maximum на окне 1M не должен превышать 200k симв). */
  profileMaximum?: boolean
}

interface TierAnchors {
  window: number
  economy: number
  balanced: number
  maximum: number
}

const TIER_ANCHORS: TierAnchors[] = [
  { window: 32_768, economy: 6_000, balanced: 12_000, maximum: 20_000 },
  { window: 65_536, economy: 10_000, balanced: 20_000, maximum: 40_000 },
  { window: 131_072, economy: 16_000, balanced: 40_000, maximum: 80_000 },
  { window: 200_000, economy: 24_000, balanced: 60_000, maximum: 120_000 },
  { window: 400_000, economy: 32_000, balanced: 80_000, maximum: 160_000 },
  { window: 1_000_000, economy: 50_000, balanced: 120_000, maximum: 200_000 },
]

/** Ступени заполненности: доля контекста → множитель базового лимита. */
const PRESSURE_STEPS: Array<[number, number]> = [
  [0.40, 1],
  [0.50, 0.875],
  [0.60, 0.75],
  [0.70, 0.5625],
  [0.80, 0.375],
  [0.90, 0.2],
  [0.95, 0.1],
  [1.0, 0.05],
]

function pressureFactor(usedTokens: number | undefined, contextWindow: number): number {
  if (!Number.isFinite(usedTokens) || !usedTokens || usedTokens <= 0 || !(contextWindow > 0)) return 1
  const ratio = Math.max(0, usedTokens / contextWindow)
  if (ratio <= PRESSURE_STEPS[0][0]) return 1
  for (let i = 1; i < PRESSURE_STEPS.length; i++) {
    const [r1, f1] = PRESSURE_STEPS[i]
    const [r0, f0] = PRESSURE_STEPS[i - 1]
    if (ratio <= r1) return f0 + (f1 - f0) * ((ratio - r0) / (r1 - r0))
  }
  return 0.04
}

/** Базовый адаптивный лимит выдачи run_command (символов) до классификации вывода. */
export function computeCommandBudgetChars(input: CommandBudgetInput): number {
  const window = Number.isFinite(input.contextWindow) && input.contextWindow > 0
    ? Math.floor(input.contextWindow) : 128_000
  const profile = normalizeContextProfile(input.contextProfile)
  const field = profile as keyof Pick<TierAnchors, 'economy' | 'balanced' | 'maximum'>

  let base: number
  if (window <= TIER_ANCHORS[0].window) {
    const scale = window / TIER_ANCHORS[0].window
    base = Math.max(2_000, TIER_ANCHORS[0][field] * scale)
  } else if (window >= TIER_ANCHORS[TIER_ANCHORS.length - 1].window) {
    base = TIER_ANCHORS[TIER_ANCHORS.length - 1][field]
  } else {
    base = TIER_ANCHORS[0][field]
    for (let i = 1; i < TIER_ANCHORS.length; i++) {
      const prev = TIER_ANCHORS[i - 1]
      const next = TIER_ANCHORS[i]
      if (window <= next.window) {
        const t = (window - prev.window) / (next.window - prev.window)
        base = prev[field] + (next[field] - prev[field]) * t
        break
      }
    }
  }

  let limit = Math.min(MAX_COMMAND_VIEW_CHARS, Math.round(base * pressureFactor(input.usedTokens, window)))

  // Запас под ответ модели и погрешность оценки: не отдаём все оставшиеся токены.
  if (Number.isFinite(input.hardTokens) && Number.isFinite(input.usedTokens) && input.hardTokens! > 0) {
    const headroomTokens = Math.max(0, input.hardTokens! - (input.usedTokens ?? 0))
    limit = Math.min(limit, Math.floor(headroomTokens * 2.4))
  }

  return Math.max(2_000, Math.min(MAX_COMMAND_VIEW_CHARS, limit))
}

/** Адаптивный размер страницы recall_context (символов) — тоже от окна и заполненности. */
export function computeRecallPageChars(input: CommandBudgetInput): number {
  const window = Number.isFinite(input.contextWindow) && input.contextWindow > 0 ? input.contextWindow : 128_000
  const budget = computeCommandBudgetChars(input)
  // Даже на маленьком окне дефолтная страница recall комфортно читается
  // (до 24000 символов), но не больше разумной доли окна.
  const windowShare = Math.floor(window * 0.08 * 3)
  return Math.max(8_000, Math.min(DEFAULT_RECALL_PAGE_CHARS, budget, windowShare))
}

/** Потолок параметра limit в recall_context для данного окна модели (до 120 000). */
export function computeRecallPageMaxChars(input: CommandBudgetInput): number {
  const window = Number.isFinite(input.contextWindow) && input.contextWindow > 0 ? input.contextWindow : 128_000
  return Math.max(24_000, Math.min(MAX_RECALL_PAGE_CHARS, Math.floor(window * 0.3)))
}

// ─── Классификация характера вывода ──────────────────────────────────────────

const TIMESTAMP_LOG_RE = /^\s*(?:\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|(?:INFO|DEBUG|TRACE|VERBOSE)\b|\[vite\]|\[webpack\]|npm http fetch)/
const PROGRESS_NOISE_RE = /^\s*(?:npm warn deprecated|npm http fetch|npm notice|Progress:|Downloading\b.*\d+%|\[=*\s*\]+\s*\d+%|\d+(?:\.\d+)?%)/i
const DIAGNOSTIC_RE = /(?:^|\n)\[exit:\s*(?!0\b)\d+\]|Traceback \(most recent call last\)|(?:^|\s)error TS\d+|(?:^|\n)(?:FAILED|FAIL)\b|(?:^|\n)(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|Exception)\b|error\[E\d+\]/

function lineCountOf(text: string): number {
  if (!text) return 0
  let count = 1
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++
  return count
}

/** Определяет характер вывода по СОДЕРЖИМОЮ, а не только по названию команды. */
export function classifyCommandOutput(text: string): CommandOutputKind {
  if (!text) return 'data'
  const sample = text.length > 120_000 ? text.slice(0, 60_000) + '\n' + text.slice(-60_000) : text
  // Длинные непрерывные base64-блоки: модели они бесполезны, токенов съедают море.
  if (/[A-Za-z0-9+/=]{3000,}/.test(sample)) return 'binary'

  const lines = sample.split('\n')
  if (lines.length >= 20) {
    let logHits = 0
    let progressHits = 0
    for (const line of lines) {
      if (TIMESTAMP_LOG_RE.test(line)) logHits++
      if (PROGRESS_NOISE_RE.test(line)) progressHits++
    }
    if ((logHits + progressHits) / lines.length >= 0.45) return 'log'
    if (progressHits / lines.length >= 0.2) return 'log'
  }
  if (DIAGNOSTIC_RE.test(sample)) return 'diagnostic'
  // Неуверенность → полезные данные (документы, таблицы, JSON, XML, код).
  return 'data'
}

/** Доля бюджета раунда, которую может занять такой вид вывода. */
export function commandKindBudgetShare(kind: CommandOutputKind): number {
  switch (kind) {
    case 'log': return 0.25
    case 'binary': return 0.2
    case 'diagnostic': return 1
    case 'data':
    default: return 1
  }
}

// ─── Построение представлений ───────────────────────────────────────────────

function avoidSurrogateSplit(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end
  const before = text.charCodeAt(end - 1)
  const after = text.charCodeAt(end)
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) return end - 1
  return end
}

function countLinesUpTo(text: string, end: number): number {
  let n = 0
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) n++
  return n
}

/** Последовательный срез данных с границей по строке (не режем абзац посередине). */
export function sliceSequential(text: string, offset: number, maxChars: number): {
  text: string; end: number
  /** Смещение внутри text первого НЕ показанного символа (готовый offset для recall). */
  nextOffset: number
} {
  const start = Math.max(0, Math.min(text.length, Math.floor(offset)))
  const limitEnd = Math.min(text.length, start + Math.max(100, Math.floor(maxChars)))
  if (limitEnd >= text.length) return { text: text.slice(start), end: text.length, nextOffset: text.length }
  let end = avoidSurrogateSplit(text, limitEnd)
  let nextOffset = end
  const nl = text.lastIndexOf('\n', end)
  if (nl > start) {
    end = nl
    nextOffset = nl + 1 // продолжаем с первого символа следующей строки
  }
  return { text: text.slice(start, end), end, nextOffset }
}

/** Заменяет огромные base64-вставки и схлопывает повторяющиеся строки логов. */
export function condenseNoise(text: string, opts: { collapseRepeats?: boolean; stripBase64?: boolean } = {}): string {
  let out = text
  if (opts.stripBase64 !== false) {
    out = out.replace(/[A-Za-z0-9+/=]{4000,}/g, m => `[base64/binary block omitted in preview: ${m.length} chars]`)
  }
  if (opts.collapseRepeats) {
    const lines = out.split('\n')
    const result: string[] = []
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      let j = i + 1
      while (j < lines.length && lines[j] === line) j++
      const repeat = j - i
      if (repeat >= 4 && line.trim().length > 0) {
        result.push(line, `[... identical line repeated ${repeat} times ...]`)
      } else {
        for (let k = i; k < j; k++) result.push(lines[k])
      }
      i = j
    }
    out = result.join('\n')
  }
  return out
}

function stripMetaHeader(text: string): { header: string; body: string } {
  // [exit: N], опциональный note и [stdout]/[stderr] заголовки сохраняем отдельно от тела.
  const lines = text.split('\n')
  const headerLines: string[] = []
  let i = 0
  for (; i < lines.length && i < 5; i++) {
    const l = lines[i]
    if (/^(?:\[exit: -?\d+\]|\[note:|\[stopped by user\]|\[timeout:|\[stdout\]|\[stderr\]:?$)/.test(l)) {
      headerLines.push(l)
    } else {
      break
    }
  }
  return { header: headerLines.join('\n'), body: lines.slice(i).join('\n') }
}

export interface CommandRenderInput {
  text: string
  kind?: CommandOutputKind
  maxChars: number
  /** Жёсткий бюджет токенов (если задан, результат никогда не превышает его по estimateTokens). */
  maxTokens?: number
  /** Флаг того, что полный оригинал уже гарантированно лежит в архиве (ссылка ставится позже). */
  archived?: boolean
}

/**
 * Возвращает представление результата команды, уложенное в maxChars и maxTokens.
 * Поле truncated показывает, что часть данных не вошла в текущую выдачу.
 */
export function renderCommandOutput(input: CommandRenderInput): {
  text: string; truncated: boolean; kind: CommandOutputKind
  /** Смещение внутри body, после которого нужно продолжить последовательное чтение (для kind='data'). */
  bodyNextOffset?: number
} {
  const original = typeof input.text === 'string' ? input.text : ''
  const maxChars = Math.max(500, Math.floor(input.maxChars))
  const kind = input.kind ?? classifyCommandOutput(original)

  let charBudget = maxChars
  let rendered = renderWithKind(original, kind, charBudget)
  let candidate = rendered.text
  if (input.maxTokens && input.maxTokens > 0) {
    const budget = Math.floor(input.maxTokens)
    for (let i = 0; i < 6 && estimateTokens(candidate) > budget; i++) {
      const ratio = budget / estimateTokens(candidate)
      charBudget = Math.max(500, Math.floor(charBudget * Math.max(0.2, ratio) * 0.95))
      rendered = renderWithKind(original, kind, charBudget)
      candidate = rendered.text
    }
  }
  return {
    text: candidate,
    truncated: candidate.length < original.length || candidate !== original,
    kind,
    bodyNextOffset: rendered.bodyNextOffset,
  }
}

function renderWithKind(text: string, kind: CommandOutputKind, budget: number): { text: string; bodyNextOffset?: number } {
  if (text.length <= budget && kind !== 'binary') return { text }

  const { header, body } = stripMetaHeader(text)
  const totalLines = lineCountOf(text)
  const budgetForBody = Math.max(300, budget - header.length - 420)
  let bodyView = ''
  let dataEnd = 0

  if (kind === 'data') {
    // Последовательное чтение: модель получает непрерывный текст с точного начала.
    const slice = sliceSequential(body, 0, budgetForBody)
    dataEnd = slice.nextOffset
    bodyView = slice.text
    if (slice.end < body.length) {
      const remainingChars = body.length - slice.end
      bodyView += `\n\n...[continuation: ${totalLines - countLinesUpTo(body, slice.end)} lines / ${remainingChars} chars remain]...`
    }
  } else if (kind === 'diagnostic') {
    // Ошибки: сохраняем цепочку traceback/ошибок с контекстом и хвост с итогами.
    bodyView = renderDiagnosticBody(body, budgetForBody)
  } else {
    // Логи: убираем повторы/прогресс, показываем начало команд и хвост с результатом.
    const condensed = condenseNoise(body, { collapseRepeats: true, stripBase64: true })
    const headChars = Math.floor(budgetForBody * 0.3)
    const tailChars = budgetForBody - headChars
    const headPart = condensed.slice(0, headChars)
    let tailStart = condensed.length - tailChars
    if (tailStart > headChars) {
      const nl = condensed.indexOf('\n', tailStart)
      if (nl !== -1) tailStart = nl
    }
    const tailPart = condensed.slice(tailStart)
    const omittedChars = Math.max(0, tailStart - headChars)
    bodyView = omittedChars > 0
      ? `${headPart}\n\n...[log middle omitted in preview: ${omittedChars} chars; full log in archive]...\n\n${tailPart}`
      : condensed.slice(0, budgetForBody)
  }

  const headerLine = `[command output: ${kind}, ${totalLines} lines, ${text.length} chars${text.length <= budget ? '' : ', shown partially — not lost'}]\n`
  const result = `${header}\n${headerLine}${bodyView}`.trim()
  const finalText = result.length <= budget ? result : sliceSequential(result, 0, budget).text
  const completeData = kind === 'data' && dataEnd >= body.length && result.length <= budget
  return { text: finalText, bodyNextOffset: completeData ? undefined : dataEnd }
}

function renderDiagnosticBody(body: string, budget: number): string {
  if (body.length <= budget) return body
  const lines = body.split('\n')
  const important = new Set<number>()
  const isErr = (l: string) =>
    /Traceback \(most recent call last\)|^\s*File ".*", line \d+|Error\b|error\b|TS\d+|FAILED|FAIL |Exception|fatal:|panic:|assert/i.test(l)
  for (let i = 0; i < lines.length; i++) {
    if (isErr(lines[i])) {
      for (let k = Math.max(0, i - 3); k <= Math.min(lines.length - 1, i + 3); k++) important.add(k)
    }
  }
  const tailKeep = Math.max(40, Math.floor(budget / 120))
  for (let i = Math.max(0, lines.length - tailKeep); i < lines.length; i++) important.add(i)

  const picked = [...important].sort((a, b) => a - b)
  const out: string[] = []
  let last = -1
  let used = 0
  let charBudgetHit = false
  for (const idx of picked) {
    const cost = lines[idx].length + 1 + 32
    if (used + cost > budget) { charBudgetHit = true; break }
    if (last >= 0 && idx > last + 1) {
      const skipCount = idx - last - 1
      const skip = `...[skipped ${skipCount} log/context lines ...]`
      out.push(skip)
      used += skip.length + 1
    }
    out.push(lines[idx])
    used += lines[idx].length + 1
    last = idx
  }
  if (charBudgetHit && last < lines.length - 1) out.push('...[further error context omitted by budget; full output in archive]...')
  return out.join('\n')
}

/** Статистика прочитанного/сокращённого — для компактного резюме в истории. */
export function summarizeCommandForArchive(text: string, command?: string, visibleText?: string): string {
  const lines = lineCountOf(text)
  const exit = text.match(/\[exit: (-?\d+)\]/)?.[1]
  const cmdLabel = command ? ` ${command.slice(0, 90).replace(/\s+/g, ' ')}` : ''
  const base = `[run_command]${cmdLabel} — ${lines} строк, ${text.length} симв${exit !== undefined ? `, exit ${exit}` : ''}.`
  if (!visibleText || visibleText.length >= text.length - 200) return `${base} Полный вывод в архиве.`
  // Берём полезные строки из видимого среза (первые ошибки/заголовки), без маркеров recall.
  const sample = visibleText
    .replace(/\[command output:[^\]]*\]\n?/g, '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('[recall:') && !l.startsWith('...[continuation'))
    .slice(0, 6)
    .join(' | ')
    .slice(0, 700)
  return `${base} Начало: ${sample}`.slice(0, 950)
}

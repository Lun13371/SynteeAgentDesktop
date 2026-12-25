/**
 * Бюджет, укладка и проверка качества AI-резюме сжатия.
 *
 * Раньше резюме резалось по фиксированному лимиту (6000 токенов) с хвостом,
 * а затем ещё раз молча обрезалось в БД (`content.slice(0, 12000)`). При
 * структуре шаблона последними идут «Relevant Files / Remaining Work /
 * In Progress» — то есть обрезка сносила именно то, по чему модель
 * продолжает работу.
 *
 * Здесь три вещи:
 *   • адаптивный бюджет по объёму сжимаемой истории (summaryBudgetTokens);
 *   • укладка резюме в бюджет по секциям: обязательные разделы сохраняются
 *     первыми, остальные получают остаток по приоритету (fitSummaryToBudgetAsync);
 *   • проверка результата перед коммитом (checkSummaryQuality): секции на
 *     месте, факты из предыдущего резюме не потеряны, резюме не заглушка.
 *
 * Модуль чистый (core): ни БД, ни IPC. Токены — через usageTracker.
 */

import { estimateMessagesTokensAsync, truncateToTokensAsync } from '../tokens/usageTracker'

/**
 * Адаптивный бюджет резюме: сколько токенов разрешено новому резюме,
 * исходя из объёма сжимаемой истории (middle). Это ПОТОЛОК, а не норма
 * заполнения: модель обычно пишет заметно меньше.
 */
export function summaryBudgetTokens(middleTokens: number): number {
  if (!Number.isFinite(middleTokens) || middleTokens <= 0) return 2_000
  if (middleTokens < 30_000) return 2_000
  if (middleTokens < 80_000) return 3_500
  if (middleTokens < 150_000) return 5_000
  if (middleTokens < 250_000) return 7_000
  if (middleTokens < 500_000) return 10_000
  if (middleTokens < 1_000_000) return 15_000
  return 20_000
}

/** Разделы, без которых резюме бесполезно для продолжения работы. */
export const SUMMARY_MANDATORY_SECTIONS = ['active task', 'remaining work', 'in progress']

/**
 * Приоритет необязательных разделов при нехватке бюджета: важное для
 * продолжения работы идёт первым, описательная история («Completed») —
 * последней.
 */
export const SUMMARY_SECTION_PRIORITY = [
  'active task',
  'user constraints',
  'remaining work',
  'in progress',
  'key decisions',
  'relevant files',
  'goal',
  'completed',
  'historical summary',
]

/** Секции, которые шаблон суммаризатора требует заполнить. */
export const SUMMARY_REQUIRED_SECTIONS = [
  'active task', 'goal', 'completed', 'key decisions', 'relevant files', 'remaining work', 'in progress',
]

export interface SummaryQualityReport {
  ok: boolean
  reasons: string[]
  /** Технические якоря предыдущего резюме, не найденные в новом. */
  missingFacts: string[]
  /** Обязательные секции, отсутствующие в новом резюме. */
  missingSections: string[]
  tokens: number
}

/**
 * Обрезка по краям: начало (суть/постановка) + конец (ограничения, «не
 * трогай X», итог) важнее середины. Использует truncateToTokensAsync-подобную
 * логику, но в символах — для подготовки входа суммаризатора.
 */
export function clipPreservingEdges(text: string, limit: number, headRatio = 0.6): string {
  if (!text || text.length <= limit) return text ?? ''
  const head = Math.max(0, Math.floor(limit * headRatio))
  const tail = Math.max(0, limit - head)
  const omitted = text.length - head - tail
  return `${text.slice(0, head)}\n[…пропущено ${omitted} симв…]\n${tail ? text.slice(-tail) : ''}`
}

interface RawSection {
  /** Заголовок без «## » или null — преамбула до первого заголовка. */
  title: string | null
  raw: string
}

function splitSections(text: string): RawSection[] {
  const out: RawSection[] = []
  const lines = text.split('\n')
  let buf: string[] = []
  let title: string | null = null
  const flush = (): void => {
    if (buf.length === 0) return
    const raw = buf.join('\n')
    if (raw.trim()) out.push({ title, raw })
    buf = []
  }
  for (const line of lines) {
    const m = line.match(/^#{1,3}\s+(.+?)\s*$/)
    if (m) {
      flush()
      title = m[1].trim()
      buf.push(line)
    } else {
      buf.push(line)
    }
  }
  flush()
  return out
}

function sectionKey(title: string | null): string {
  return (title ?? '').toLowerCase().replace(/[^a-zа-яё \t]/gi, ' ').replace(/\s+/g, ' ').trim()
}

function priorityOf(key: string): number {
  const idx = SUMMARY_SECTION_PRIORITY.indexOf(key)
  return idx === -1 ? SUMMARY_SECTION_PRIORITY.length : idx
}

export interface FitSummaryResult {
  text: string
  truncated: boolean
  /** Разделы, которые не влезли в бюджет (по заголовкам, как их видит модель). */
  dropped: string[]
  tokens: number
  budgetTokens: number
}

/**
 * Укладывает резюме в бюджет по секциям.
 *
 * Алгоритм:
 *   1. Обязательные разделы (Active Task / Remaining Work / In Progress)
 *      получают бюджет первыми — до 40% бюджета каждый, дословно если влезают.
 *   2. Остаток раздаётся прочим разделам в порядке приоритета (полностью,
 *      если влезает; иначе — усечение `truncateToTokensAsync`).
 *   3. Раздел, которому досталось меньше 60% его размера (или меньше 150
 *      токенов), выбрасывается и попадает в `dropped` — резать заголовок без
 *      содержания смысла нет.
 *   4. В конце — строка-маркер о том, что резюме ужато бюджетом.
 */
export async function fitSummaryToBudgetAsync(text: string, budgetTokens: number): Promise<FitSummaryResult> {
  const tokensOf = async (s: string): Promise<number> =>
    s.trim() ? estimateMessagesTokensAsync([{ role: 'assistant', content: s }]) : 0

  const source = text ?? ''
  const total = await tokensOf(source)
  if (total <= budgetTokens) {
    return { text: source, truncated: false, dropped: [], tokens: total, budgetTokens }
  }

  const sections = splitSections(source)
  // Неструктурированный текст (модель не соблюла шаблон) — режем как есть.
  if (sections.length < 2) {
    const capped = await truncateToTokensAsync(source, budgetTokens)
    const out = capped.truncated
      ? `${capped.text}\n[…резюме ужато до ~${budgetTokens} токенов]`
      : capped.text
    return { text: out, truncated: capped.truncated, dropped: [], tokens: await tokensOf(out), budgetTokens }
  }

  const sizeByIndex = new Map<number, number>()
  for (let i = 0; i < sections.length; i++) sizeByIndex.set(i, await tokensOf(sections[i].raw))

  const alloc = new Map<number, number>()
  let remaining = Math.max(0, budgetTokens)

  // 1) Обязательные разделы первыми, каждый не больше 40% бюджета.
  const mandatoryCap = Math.max(300, Math.floor(budgetTokens * 0.4))
  for (let i = 0; i < sections.length; i++) {
    const key = sectionKey(sections[i].title)
    if (!SUMMARY_MANDATORY_SECTIONS.includes(key)) continue
    const want = Math.min(sizeByIndex.get(i) ?? 0, mandatoryCap, remaining)
    if (want >= 100) {
      alloc.set(i, want)
      remaining -= want
    }
  }

  // 2) Остальные — по приоритету.
  const rest = sections
    .map((s, i) => ({ i, key: sectionKey(s.title) }))
    .filter(({ i }) => !alloc.has(i))
    .sort((a, b) => priorityOf(a.key) - priorityOf(b.key) || a.i - b.i)
  for (const { i } of rest) {
    if (remaining < 120) break
    const size = sizeByIndex.get(i) ?? 0
    if (size <= remaining) {
      alloc.set(i, size)
      remaining -= size
      continue
    }
    if (size >= 250 && remaining >= Math.min(size, 300)) {
      alloc.set(i, remaining)
      remaining = 0
    }
  }

  // 3) Сборка в исходном порядке.
  const dropped: string[] = []
  const parts: string[] = []
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i]
    const size = sizeByIndex.get(i) ?? 0
    const granted = alloc.get(i)
    if (granted === undefined) {
      if (section.title) dropped.push(section.title)
      continue
    }
    if (granted >= size) {
      parts.push(section.raw)
      continue
    }
    const capped = await truncateToTokensAsync(section.raw, granted)
    if (capped.truncated) {
      parts.push(`${capped.text}\n[…раздел сокращён по бюджету]`)
    } else {
      parts.push(capped.text)
    }
  }
  const note = `[…резюме ужато по бюджету ~${budgetTokens} токенов${dropped.length ? `; пропущены разделы: ${dropped.join(', ')}` : ''}]`
  const out = `${parts.join('\n\n').trimEnd()}\n\n${note}`
  return {
    text: out,
    truncated: true,
    dropped,
    tokens: await tokensOf(out),
    budgetTokens,
  }
}

/**
 * Технические якоря текста: пути файлов, код в backticks, числа с единицами
 * (k/%, мс/ms). Именно они несут «что было сделано/решено» — их пропажа
 * при пересжатии означает потерю знаний, а не «сжатие формулировок».
 */
export function extractSummaryAnchors(text: string): string[] {
  const set = new Set<string>()
  const src = text ?? ''
  for (const m of src.matchAll(/[A-Za-z0-9_@][A-Za-z0-9_./\\-]*\.(?:ts|tsx|js|jsx|cjs|mjs|py|json|md|css|sql|rs|go|vue|yml|yaml)/g)) {
    const v = m[0].trim()
    if (v.length >= 5) set.add(v)
  }
  for (const m of src.matchAll(/`([^`\n]{4,80})`/g)) {
    const v = m[1].trim()
    if (v.length >= 4) set.add(v)
  }
  for (const m of src.matchAll(/\b\d+(?:[.,]\d+)?\s?(?:k|к|%|ms|мс)\b/gi)) {
    set.add(m[0].replace(/\s+/g, '').toLowerCase())
  }
  return [...set]
}

/**
 * Детерминированный перенос ограничений пользователя (P1).
 *
 * Модель иногда «теряет» раздел `## User Constraints` при пересжатии — а это
 * ровно то, что нельзя выводить из резюме (запреты и лимиты пользователя).
 * Поэтому блок ограничений из предыдущего резюме переносится механически:
 *   • в новом резюме раздел уже заполнен — ничего не делаем;
 *   • раздел есть, но пуст («—») — подставляем прежний текст;
 *   • раздела нет — вставляем его после `## Goal` (или в конец).
 * Работает до укладки в бюджет, поэтому `User Constraints` попадает в
 * приоритетную группу и не выбрасывается при нехватке места.
 */
const CONSTRAINT_HEADINGS = ['user constraints', 'ограничения пользователя', 'ограничения и правила']

function isPlaceholderBody(body: string): boolean {
  const clean = body.replace(/[\s—–-]+/g, '')
  return clean.length < 3
}

function findSectionRange(text: string, names: string[]): { start: number; end: number; body: string } | null {
  const lines = text.split('\n')
  let offset = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const m = line.match(/^(#{1,3})\s+(.+?)\s*$/)
    if (m && names.includes(sectionKey(m[2]))) {
      const start = offset
      // конец секции — начало следующего заголовка или конец текста
      let end = text.length
      let probe = offset + line.length + 1
      for (let j = i + 1; j < lines.length; j++) {
        probe += lines[j].length + 1
        if (/^#{1,3}\s+/.test(lines[j])) {
          end = probe - lines[j].length - 1
          break
        }
      }
      const body = text.slice(offset + line.length + 1, end).trim()
      return { start, end, body }
    }
    offset += line.length + 1
  }
  return null
}

export function carryOverUserConstraints(newSummary: string, prevSummary?: string): string {
  const next = newSummary ?? ''
  if (!prevSummary) return next
  const prev = findSectionRange(prevSummary, CONSTRAINT_HEADINGS)
  if (!prev || isPlaceholderBody(prev.body)) return next

  const block = `## User Constraints\n${prev.body}`
  const existing = findSectionRange(next, CONSTRAINT_HEADINGS)
  if (existing) {
    if (!isPlaceholderBody(existing.body)) return next
    return `${next.slice(0, existing.start)}${block}${next.slice(existing.end)}`.replace(/\n{3,}/g, '\n\n')
  }
  // Раздела нет — ставим после ## Goal, иначе после ## Active Task, иначе в конец.
  for (const anchor of ['goal', 'active task']) {
    const range = findSectionRange(next, [anchor])
    if (range) return `${next.slice(0, range.end).trimEnd()}\n\n${block}\n\n${next.slice(range.end).trimStart()}`
  }
  return `${next.trimEnd()}\n\n${block}`
}

/**
 * Проверка резюме перед коммитом. Возвращает `ok=false` только по
 * причинам, при которых сжатие заведомо вредно (заглушка, снесён шаблон,
 * потеряно больше половины технических якорей предыдущего резюме).
 * Частичная потеря якорей — не приговор: резюме могло быть переписано
 * компактнее.
 */
export function checkSummaryQuality(
  newSummary: string,
  prevSummary?: string,
  opts: { minChars?: number; requiredSections?: string[] } = {},
): SummaryQualityReport {
  const minChars = opts.minChars ?? 120
  const required = opts.requiredSections ?? SUMMARY_REQUIRED_SECTIONS
  const text = (newSummary ?? '').trim()
  const reasons: string[] = []

  if (text.length < minChars) reasons.push('too-short')

  const presentSections = new Set<string>()
  for (const line of text.split('\n')) {
    const m = line.match(/^#{1,3}\s+(.+?)\s*$/)
    if (m) presentSections.add(sectionKey(m[1]))
  }
  const missingSections = required.filter(key => !presentSections.has(key))
  // Допускаем отсутствие части разделов (пустые «—» модель иногда опускает),
  // но не когда пропала половина шаблона.
  if (missingSections.length > Math.floor(required.length / 2)) reasons.push('sections-missing')

  const prevAnchors = prevSummary ? extractSummaryAnchors(prevSummary) : []
  const missingFacts: string[] = []
  if (prevAnchors.length >= 6) {
    const haystack = text.toLowerCase()
    for (const anchor of prevAnchors) {
      if (!haystack.includes(anchor.toLowerCase())) missingFacts.push(anchor)
    }
    if (missingFacts.length / prevAnchors.length > 0.5) reasons.push('facts-dropped')
  }

  return {
    ok: reasons.length === 0,
    reasons,
    missingFacts: missingFacts.slice(0, 20),
    missingSections,
    tokens: Math.ceil(text.length / 4),
  }
}

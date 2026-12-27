/**
 * Локальный рабочий набор после сжатия контекста.
 *
 * buildWorkingSet() — чистая функция без диска и записи состояния:
 * по разрешённой истории (до divider) и живому хвосту (после) находит
 * актуальную задачу, вытаскивает короткие дословные куски кода из
 * результатов read_file (реальные номера строк) и точные new_str из
 * edit_file, и отдаёт их вместе с компактным прогрессом задачи.
 *
 * Каждая строка возвращается как есть: вызывающий сам сверяет её с диском.
 */
import type { ChatMessage } from './contextManager'

export type WorkingFragment = {
  path: string
  start: number
  lines: string[]
  score: number
}

export type WorkingSet = {
  fragments: WorkingFragment[]
  progress: string
}

const READ_TOOLS = new Set(['read_file', 'read_files', 'read'])
const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'write'])

const SECRET_RE =
  /(api[_-]?key\s*[:=]|secret\s*[:=]|password\s*[:=]|passwd\s*[:=]|token\s*[:=]\s*["']?[A-Za-z0-9._-]{8,}|sk-[A-Za-z0-9]{12,}|BEGIN [A-Z ]*PRIVATE KEY|Bearer\s+[A-Za-z0-9._-]{10,}|ghp_[A-Za-z0-9]{10,})/i

const SIGNATURE_RE =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type\s+\w+\s*=|const\s+\w+\s*=\s*(?:async\s*)?\(|let\s+\w+\s*=\s*(?:async\s*)?\(|def\s+\w+|public\s+|private\s+|protected\s+|func\s+\w+|export\s+(?:const|let|type|interface|class|function)\b)/

const ERROR_RE = /\b(error|exception|failed|failure|traceback|TS\d{4,5}|ошибк\w*|исключени\w*|падает|упал\w*)\b/i
const TEST_RE = /\b(\d+\s*(?:passed|failed|passing|failing|tests?|specs?)|(?:passed|failed|passing|failing)\s*\d+|прошл\w*\s*\d+|провал\w*\s*\d+|\d+\s*(?:прошл\w*|упал\w*|провал\w*))\b/i

const CONTINUE_RE = /(продолж\w*|дальше|далее|continue|поехали|go on|следующ\w* шаг)/i
const NEXT_RE = /(следующий шаг|следующим шагом|next step|далее нужно|дальше нужно|план\s*:)/i
const FACT_RE = /^\s*(?:[-*]|\d+[.)])?\s*(?:факт|установлено|вывод|известно|подтверждено|решение)\s*[:—-]/i
const REJECT_RE = /(отклонен\w*|отклонён\w*|не подошл\w*|не сработал\w*|отвергнут\w*|гипотез\w*.*не|rejected)/i
const PLAN_RE = /^\s*(?:[-*]|\d+[.)])?\s*\[( |x|X|~|-)\]\s+/

const STOPWORDS = new Set([
  'продолжай', 'продолжить', 'продолжаем', 'дальше', 'далее', 'пожалуйста', 'давай', 'давайте',
  'сделай', 'делай', 'нужно', 'надо', 'этом', 'этот', 'эта', 'что', 'как', 'для', 'при', 'уже',
  'continue', 'please', 'with', 'this', 'that', 'from', 'have', 'next', 'step', 'steps',
])

const MAX_LINES_PER_FRAGMENT = 24
const MAX_PROGRESS_CHARS = 900
const PROGRESS_LINE_CHARS = 160

type Obs = {
  path: string
  nums: number[]
  lines: string[]
  kind: 'read' | 'edit'
  idx: number
}

type Edit = {
  path: string
  oldLines: string[]
  newLines: string[]
  idx: number
  start?: number
}

function asText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : ''))
      .join('\n')
  }
  return ''
}

function parseJsonArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return (raw && typeof raw === 'object' ? raw as Record<string, unknown> : {})
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

const HEADER_A = /^\s*\[File:\s*([^|\]]+?)\s*\|\s*(?:Lines?\s*\d+(?:\s*-\s*\d+)?(?:\s+of\s+\d+)?|\d+ lines?)(?:\s*\|[^\]]*)?\s*\]/i
const HEADER_B = /^\s*=+\s*([^|]+?)\s*\|\s*(\d+)\s+lines?\s*=+/i
const NUMBERED = /^\s*(\d+)\|(.*)$/

function parseReadBlocks(text: string): { path: string; nums: number[]; lines: string[] }[] {
  const blocks: { path: string; nums: number[]; lines: string[] }[] = []
  let current: { path: string; nums: number[]; lines: string[] } | null = null
  for (const raw of text.split(/\r?\n/)) {
    const head = raw.match(HEADER_A) ?? raw.match(HEADER_B)
    if (head) {
      current = { path: head[1].trim(), nums: [], lines: [] }
      blocks.push(current)
      continue
    }
    if (!current) continue
    const m = raw.match(NUMBERED)
    if (m) {
      current.nums.push(Number(m[1]))
      current.lines.push(m[2])
    }
  }
  return blocks.filter((b) => b.nums.length > 0)
}

function hasSecret(line: string): boolean {
  return SECRET_RE.test(line)
}

function normLine(line: string): string {
  return line.trim()
}

function tokenize(query: string): string[] {
  const words = query.toLowerCase().match(/[a-zа-яё0-9_./-]{4,}/gi) ?? []
  const terms = new Set<string>()
  for (const w of words) {
    if (STOPWORDS.has(w)) continue
    terms.add(w)
  }
  return [...terms]
}

function collectObservations(history: ChatMessage[]): { obs: Obs[]; edits: Edit[]; texts: string[]; mapText: string } {
  const obs: Obs[] = []
  const edits: Edit[] = []
  const texts: string[] = []
  let mapText = ''

  const toolResults = new Map<string, string>()
  for (let i = 0; i < history.length; i++) {
    const m = history[i]
    if (m.role === 'tool' && m.tool_call_id) {
      toolResults.set(m.tool_call_id, asText(m.content))
    }
  }

  for (let i = 0; i < history.length; i++) {
    const m = history[i]
    const content = asText(m.content)
    if (content) texts.push(content.toLowerCase())
    const calls = Array.isArray(m.tool_calls) ? m.tool_calls : []
    for (const call of calls) {
      const fn = call?.function
      const name = String(fn?.name ?? '').toLowerCase()
      const result = toolResults.get(String((call as { id?: string }).id ?? '')) ?? ''
      if (READ_TOOLS.has(name)) {
        for (const block of parseReadBlocks(result)) {
          obs.push({ path: block.path, nums: block.nums, lines: block.lines, kind: 'read', idx: i })
        }
      } else if (EDIT_TOOLS.has(name)) {
        const args = parseJsonArgs(fn?.arguments)
        const path = String(args.path ?? args.file_path ?? args.file ?? '').trim()
        const oldStr = typeof args.old_str === 'string' ? args.old_str : ''
        const newStr = typeof args.new_str === 'string' ? args.new_str : ''
        if (path && newStr && result && !/^Error:|^\[DRY RUN\]/.test(result)) {
          const newLines = newStr.split(/\r?\n/)
          const oldLines = oldStr ? oldStr.split(/\r?\n/).map(normLine) : []
          // Точные номера строк для new_str берём из последнего чтения этого файла.
          let start: number | undefined
          if (oldLines.length > 0) {
            for (let k = obs.length - 1; k >= 0; k--) {
              const o = obs[k]
              if (o.path !== path || o.kind !== 'read') continue
              for (let s = 0; s + oldLines.length <= o.lines.length; s++) {
                let ok = true
                for (let j = 0; j < oldLines.length; j++) {
                  if (normLine(o.lines[s + j]) !== oldLines[j]) { ok = false; break }
                }
                if (ok) { start = o.nums[s]; break }
              }
              break
            }
          }
          edits.push({ path, oldLines, newLines, idx: i, start })
          if (start !== undefined) {
            const nums = newLines.map((_, k) => start! + k)
            obs.push({ path, nums, lines: newLines, kind: 'edit', idx: i })
          }
        }
      } else if (name === 'project_map') {
        if (result) mapText += '\n' + result
      }
    }
    if (m.role === 'tool' && content && !m.tool_call_id) texts.push(content.toLowerCase())
  }
  return { obs, edits, texts, mapText: mapText.toLowerCase() }
}

function staleLinesFor(edits: Edit[], path: string, afterIdx: number): Set<string> {
  const stale = new Set<string>()
  for (const e of edits) {
    if (e.path !== path || e.idx <= afterIdx) continue
    for (const l of e.oldLines) {
      const n = normLine(l)
      if (n) stale.add(n)
    }
  }
  return stale
}

function liveLineSet(live: ChatMessage[]): Set<string> {
  const set = new Set<string>()
  for (const m of live) {
    if (m.role !== 'tool' || m.janitorCollapsed) continue
    for (const b of parseReadBlocks(asText(m.content))) {
      b.lines.forEach((line, i) => set.add(JSON.stringify([b.path, b.nums[i], line])))
    }
  }
  return set
}

function matchQueryToScope(
  query: string,
  terms: string[],
  history: ChatMessage[],
  obs: Obs[],
  texts: string[],
): { mode: 'continue' | 'topic' | 'none'; hitPaths: Set<string> } {
  const q = query.toLowerCase()
  const hitPaths = new Set<string>()
  const isContinue = CONTINUE_RE.test(q) && terms.length <= 2

  // Упоминание пути файла прямо в запросе — явный возврат к теме.
  for (const o of obs) {
    const base = o.path.split(/[\\/]/).pop() ?? o.path
    const baseNoExt = base.replace(/\.[^.]+$/, '')
    if (q.includes(o.path.toLowerCase()) || (base.length >= 4 && q.includes(base.toLowerCase()))
      || (baseNoExt.length >= 5 && q.includes(baseNoExt.toLowerCase()))) {
      hitPaths.add(o.path)
    }
  }

  if (hitPaths.size > 0) return { mode: 'topic', hitPaths }

  // Совпадение ключевых слов запроса с содержимым фрагментов.
  if (terms.length > 0) {
    for (const o of obs) {
      const hay = (o.path + '\n' + o.lines.join('\n')).toLowerCase()
      if (terms.some((t) => hay.includes(t))) {
        hitPaths.add(o.path)
      }
    }
    if (hitPaths.size > 0) return { mode: 'topic', hitPaths }
    // Совпадение с текстом сообщений истории — тема связана, но кода нет в известных путях.
    if (texts.some((t) => terms.some((term) => t.includes(term)))) {
      return { mode: 'continue', hitPaths }
    }
  }

  if (isContinue) return { mode: 'continue', hitPaths }
  if (terms.length === 0 && history.length > 0 && /^(да|ок|ok|yes|дальше|делай|продолжай)[.!\s]*$/i.test(q.trim())) return { mode: 'continue', hitPaths }
  return { mode: 'none', hitPaths }
}

function buildProgress(history: ChatMessage[], mode: 'continue' | 'topic' | 'none'): string {
  if (mode === 'none') return ''
  const plan: string[] = []
  const facts: string[] = []
  const rejected: string[] = []
  const next: string[] = []
  const errors: string[] = []
  const tests: string[] = []

  const push = (arr: string[], item: string, cap: number) => {
    const s = item.trim().slice(0, PROGRESS_LINE_CHARS)
    if (!s || hasSecret(s)) return
    arr.push(s)
    if (arr.length > cap) arr.shift()
  }

  for (const m of history) {
    const text = asText(m.content)
    if (!text) continue
    if (m.role === 'tool' && !['get_diagnostics', 'run_command'].includes(m.name ?? '')) continue
    const lines = text.split(/\r?\n/)
    const localPlan: string[] = []
    for (const line of lines) {
      if (PLAN_RE.test(line)) {
        localPlan.push(line.trim())
        continue
      }
      if (m.role === 'assistant') {
        if (FACT_RE.test(line)) push(facts, line, 4)
        if (REJECT_RE.test(line) && line.trim().length < 180) push(rejected, line, 3)
        if (NEXT_RE.test(line)) push(next, line, 2)
      }
      if (ERROR_RE.test(line)) push(errors, line, 2)
      if (TEST_RE.test(line)) push(tests, line, 2)
    }
    if (localPlan.length > 0) {
      plan.length = 0
      for (const p of localPlan.slice(-8)) push(plan, p, 8)
    }
  }

  const out: string[] = []
  if (plan.length > 0) out.push('План:\n' + plan.join('\n'))
  if (facts.length > 0) out.push('Установлено:\n' + facts.map((f) => '- ' + f.replace(/^\s*(?:[-*]|\d+[.)])?\s*/, '')).join('\n'))
  if (rejected.length > 0) out.push('Отклонено:\n' + rejected.map((f) => '- ' + f.replace(/^\s*(?:[-*]|\d+[.)])?\s*/, '')).join('\n'))
  if (next.length > 0) out.push('Следующий шаг:\n' + next.map((f) => '- ' + f.replace(/^\s*(?:[-*]|\d+[.)])?\s*/, '')).join('\n'))
  if (errors.length > 0) out.push('Ошибки:\n' + errors.map((f) => '- ' + f).join('\n'))
  if (tests.length > 0) out.push('Тесты:\n' + tests.map((f) => '- ' + f).join('\n'))
  let result = out.join('\n')
  if (result.length > MAX_PROGRESS_CHARS) result = result.slice(0, MAX_PROGRESS_CHARS).trimEnd() + '\n…'
  return result
}

function estimateFragmentTokens(f: WorkingFragment): number {
  let chars = f.path.length + 8
  for (const l of f.lines) chars += l.length + 6
  return Math.ceil(chars / 4)
}

function scoreObs(
  o: Obs,
  ctx: {
    total: number
    readCounts: Map<string, number>
    editedPaths: Set<string>
    mapText: string
    errorText: string
    liveText: string
    terms: string[]
    hitPaths: Set<string>
  },
): number {
  let score = 0.2
  // Давность: свежие наблюдения важнее.
  score += (o.idx / Math.max(ctx.total - 1, 1)) * 2

  const repeats = ctx.readCounts.get(o.path) ?? 0
  if (repeats > 1) score += Math.min(repeats - 1, 3) * 0.5
  if (ctx.editedPaths.has(o.path)) score += 0.8
  if (o.kind === 'edit') score += 1.5

  for (const l of o.lines) {
    if (SIGNATURE_RE.test(l)) { score += 0.25; break }
    if (ERROR_RE.test(l) && ctx.errorText) score += 0.5
  }
  // Близость к ошибке: имя файла или символ упомянут в тексте ошибки.
  const base = (o.path.split(/[\\/]/).pop() ?? '').replace(/\.[^.]+$/, '').toLowerCase()
  if (base.length >= 4 && (ctx.errorText.includes(base) || ctx.errorText.includes(o.path.toLowerCase()))) {
    score += 1.2
  }
  // Связи символов из project_map, если он есть в истории.
  if (ctx.mapText) {
    for (const l of o.lines) {
      const m = l.match(/^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const)\s+([A-Za-z_][A-Za-z0-9_]{2,})/)
      if (m && ctx.mapText.includes(m[1].toLowerCase())) score += 0.5
    }
  }
  // Упоминание в живом хвосте — задача прямо сейчас.
  if (ctx.liveText && ctx.liveText.includes(base) && base.length >= 4) score += 2
  if (ctx.hitPaths.has(o.path)) score += 1.5
  if (ctx.terms.length > 0) {
    const hay = (o.path + '\n' + o.lines.join('\n')).toLowerCase()
    let termHits = 0
    for (const t of ctx.terms) if (hay.includes(t)) termHits += 1
    score += Math.min(termHits, 3) * 1.0
  }
  return score
}

/**
 * Отбирает актуальные фрагменты рабочей задачи и компактный прогресс.
 *
 * Чисто локальная операция: без диска, без записи состояния, без сети.
 */
export function buildWorkingSet(
  history: ChatMessage[],
  query: string,
  live: ChatMessage[],
  budgetTokens: number,
): WorkingSet {
  const empty: WorkingSet = { fragments: [], progress: '' }
  if (!Array.isArray(history) || history.length === 0) return empty
  const safeLive = Array.isArray(live) ? live.filter(Boolean) : []
  const q = String(query ?? '').slice(0, 2000)
  const taskStart = (m: ChatMessage) => m.role === 'user' && (!m.sourceRole || m.sourceRole === 'user')
    && !CONTINUE_RE.test(m.content) && tokenize(m.content).length > 0
  const lastTopic = safeLive.slice().reverse().find(taskStart)
  // Short follow-ups refer to the current topic, not every previous turn. When
  // returning to an older file, use progress from its exchange, not the latest plan.
  const focus = CONTINUE_RE.test(q) && !tokenize(q).length ? lastTopic?.content.slice(0, 2000) ?? '' : q
  const keywords = tokenize(focus).filter(t => !['исправь', 'проверь', 'теперь', 'вернемся', 'вернёмся'].includes(t)).slice(0, 12)
  const turns: ChatMessage[][] = [[]]
  for (const m of history) {
    if (!m) continue
    if (taskStart(m) && turns[turns.length - 1].length) turns.push([])
    turns[turns.length - 1].push(m)
  }
  let safeHistory = turns[turns.length - 1]
  if (keywords.length) {
    let best = 0
    for (const turn of turns) {
      const text = turn.map(m => m.content).join('\n').toLowerCase()
      const score = keywords.reduce((n, t) => n + (text.includes(t) ? (t.includes('.') ? 5 : 1) : 0), 0)
      if (score && score >= best) { safeHistory = turn; best = score }
    }
    if (!best && lastTopic && focus !== q) return empty
  }
  if (!safeHistory.length) return empty

  const terms = tokenize(q).slice(0, 12)
  const { obs, edits, texts, mapText } = collectObservations(safeHistory)
  const scope = matchQueryToScope(q, terms, safeHistory, obs, texts)
  if (scope.mode === 'none') return empty

  const progress = buildProgress(safeHistory, scope.mode)

  if (budgetTokens <= 0 || obs.length === 0) return { fragments: [], progress }

  const liveLines = liveLineSet(safeLive)
  const liveText = safeLive.slice(-80).map(m => asText(m.content).slice(-2000)).join('\n').toLowerCase()

  const errorParts = safeHistory
    .map((m) => asText(m.content))
    .join('\n')
    .split(/\r?\n/)
    .filter((l) => ERROR_RE.test(l))
    .slice(-40)
  const errorText = errorParts.join('\n').toLowerCase()

  const readCounts = new Map<string, number>()
  const editedPaths = new Set<string>()
  for (const o of obs) {
    if (o.kind === 'read') readCounts.set(o.path, (readCounts.get(o.path) ?? 0) + 1)
  }
  for (const e of edits) editedPaths.add(e.path)

  const total = safeHistory.length
  const candidates: WorkingFragment[] = []

  for (const o of obs) {
    const scoreBase = scoreObs(o, { total, readCounts, editedPaths, mapText, errorText, liveText, terms, hitPaths: scope.hitPaths })
    if (scope.mode === 'topic' && !scope.hitPaths.has(o.path)) {
      // В теме допускаем связанные файлы только по прямым совпадениям.
      const hay = (o.path + '\n' + o.lines.join('\n')).toLowerCase()
      if (!terms.some((t) => hay.includes(t))) continue
    }

    // Убираем устаревшие строки (изменённые более поздними правками) и уже
    // присутствующие в живом хвосте.
    const stale = staleLinesFor(edits, o.path, o.idx)
    const kept: { n: number; t: string }[] = []
    for (let i = 0; i < o.lines.length; i++) {
      const t = o.lines[i]
      const n = normLine(t)
      if (stale.has(n)) continue
      if (liveLines.has(JSON.stringify([o.path, o.nums[i], t]))) continue
      if (hasSecret(t)) continue
      kept.push({ n: o.nums[i], t })
    }
    if (kept.length === 0) continue

    // Резать на непрерывные отрезки, чтобы в каждом были реальные соседние
    // номера строк с диска.
    let run: { n: number; t: string }[] = []
    const flush = () => {
      if (run.length === 0) return
      const body = run.map(row => row.t).join('\n').toLowerCase()
      candidates.push({
        path: o.path,
        start: run[0].n,
        lines: run.map((x) => x.t),
        score: scoreBase + (run.some(row => SIGNATURE_RE.test(row.t)) ? 0.5 : 0)
          + (terms.some(t => body.includes(t)) ? 4 : 0)
          + (run.some(row => {
            const symbol = /(?:class|function|interface|def|const)\s+([\w$]{4,})/.exec(row.t)?.[1]?.toLowerCase()
            return symbol && (mapText.includes(symbol) || liveText.includes(symbol) || errorText.includes(symbol))
          }) ? 3 : 0),
      })
      run = []
    }
    for (const k of kept) {
      const prev = run[run.length - 1]
      if (prev && k.n === prev.n + 1 && run.length < MAX_LINES_PER_FRAGMENT) {
        run.push(k)
      } else {
        flush()
        run.push(k)
      }
    }
    flush()
  }

  // Дедупликация одинаковых (path, start) — оставляем лучший по score.
  const best = new Map<string, WorkingFragment>()
  for (const f of candidates) {
    const key = f.path + ':' + f.start
    const prev = best.get(key)
    if (!prev || f.score > prev.score) best.set(key, f)
  }

  const sorted = [...best.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.start - b.start)

  const fragments: WorkingFragment[] = []
  let used = 0
  for (const f of sorted) {
    const cost = estimateFragmentTokens(f)
    if (used + cost > budgetTokens) continue
    fragments.push({
      path: f.path,
      start: f.start,
      lines: f.lines,
      score: Math.round(f.score * 100) / 100,
    })
    used += cost
  }

  return { fragments, progress }
}

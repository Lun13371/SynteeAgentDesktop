import type { AgentStep } from './types'

/**
 * Состояние «хода работы» суб-агента для правой панели.
 *
 * Зеркалит то, что делает основной чат для своего сообщения:
 *   • ai-worker собирает collectedIters (итерации «рассуждение → тулы») и
 *     присылает их в done;
 *   • renderer чата (useToolProgress) собирает те же итерации живьём из
 *     событий agent:step / thinking_token / token.
 *
 * Суб-агент раньше копил один общий thinking на весь ран (склейка) и плоский
 * список шагов — панель не могла показать его теми же ToolChain/ThinkingBlock,
 * что и обычное сообщение. Теперь AgentManager ведёт тот же самый run-state и
 * отдаёт готовые итерации в IPC/БД.
 *
 * Модуль без зависимостей от electron/DOM — юнит-тестируется напрямую.
 */

/** Сырой шаг от воркера: core-AgentStep + генерируемые там id/timestamp. */
export type RawAgentStep = AgentStep & { id?: string; timestamp?: number }

/** Шаг итерации: только «тульные»/служебные типы, без answer/thought. */
export type SubagentIterationStep = AgentStep & {
  type: 'tool_call' | 'tool_result' | 'steer' | 'hint' | 'janitor'
  id: string
  timestamp: number
  /** true — карточка «модель начала вызывать тул», аргументы ещё стримятся. */
  pending?: boolean
}

export interface SubagentIteration {
  textBefore?: string
  thinking?: string
  thinkingMs?: number
  steps: SubagentIterationStep[]
}

let seq = 0
function uid(): string {
  seq += 1
  return `it-${Date.now().toString(36)}-${seq}`
}

/** Нормализует итерации, пришедшие из воркера в `done` (collectedIters). */
export function normalizeWorkerIterations(raw: unknown): SubagentIteration[] {
  if (!Array.isArray(raw)) return []
  const out: SubagentIteration[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const it = item as { textBefore?: unknown; thinking?: unknown; thinkingMs?: unknown; steps?: unknown }
    const steps: SubagentIterationStep[] = []
    for (const s of Array.isArray(it.steps) ? it.steps : []) {
      const step = normalizeStep(s, false)
      if (step) steps.push(step)
    }
    const textBefore = typeof it.textBefore === 'string' && it.textBefore ? it.textBefore : undefined
    const thinking = typeof it.thinking === 'string' && it.thinking ? it.thinking : undefined
    // Хвостовая итерация (финальный ответ/рассуждение) приходит БЕЗ шагов —
    // её терять нельзя.
    if (steps.length === 0 && !textBefore && !thinking) continue
    out.push({
      textBefore,
      thinking,
      thinkingMs: typeof it.thinkingMs === 'number' ? it.thinkingMs : undefined,
      steps,
    })
  }
  return out
}

function normalizeStep(raw: unknown, isPending: boolean): SubagentIterationStep | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Partial<SubagentIterationStep> & { type?: string }
  const type = s.type
  if (type !== 'tool_call' && type !== 'tool_result' && type !== 'steer' && type !== 'hint' && type !== 'janitor') {
    return null
  }
  // Копируем только поля, перечисляемые при сериализации через IPC: шаги
  // воркера не мутируют, но объекты приходят «свои» — безопаснее сложить
  // явный plain-object (он же уходит в JSON БД).
  const out: SubagentIterationStep = {
    id: typeof s.id === 'string' ? s.id : uid(),
    type,
    content: typeof s.content === 'string' ? s.content : '',
    timestamp: typeof s.timestamp === 'number' ? s.timestamp : Date.now(),
  }
  if (s.toolName) out.toolName = s.toolName
  if (s.toolArgs) out.toolArgs = s.toolArgs
  if (s.success !== undefined) out.success = s.success
  if (s.imageUrl) out.imageUrl = s.imageUrl
  if (s.imagePaths?.length) out.imagePaths = s.imagePaths
  if (s.diff) out.diff = s.diff
  if (s.callId) out.callId = s.callId
  if (s.pendingCallId) out.pendingCallId = s.pendingCallId
  if (s.serverName) out.serverName = s.serverName
  if (s.codeMode) out.codeMode = s.codeMode
  if (s.visualAnalysis) out.visualAnalysis = s.visualAnalysis
  if (s.steerId) out.steerId = s.steerId
  if (s.steerApplied !== undefined) out.steerApplied = s.steerApplied
  if (s.attachments?.length) out.attachments = s.attachments
  if (s.hintSource) out.hintSource = s.hintSource
  if (s.hintId) out.hintId = s.hintId
  if (s.janitorKind) out.janitorKind = s.janitorKind
  if (s.janitorTokensSaved !== undefined) out.janitorTokensSaved = s.janitorTokensSaved
  if (s.janitorArchiveId) out.janitorArchiveId = s.janitorArchiveId
  if (s.janitorActions?.length) out.janitorActions = s.janitorActions
  if (isPending || s.pending) out.pending = true
  return out
}

export class SubagentRunState {
  /** Закоммиченные итерации (каждая — с непустым steps). */
  iterations: SubagentIteration[] = []
  /** Текущее (ещё не закоммиченное) рассуждение. */
  thinking = ''
  thinkingMs?: number
  /** true — модель прямо сейчас стримит рассуждение. */
  thinkingLive = false
  /** Текущий (ещё не закоммиченный) текст ответа. */
  pendingText = ''

  /** Суммарное число шагов во всех итерациях. */
  get stepCount(): number {
    return this.iterations.reduce((n, it) => n + it.steps.length, 0)
  }

  onThinkingToken(token: string): void {
    if (!token) return
    this.thinking += token
    this.thinkingLive = true
  }

  onThinkingDone(ms: number): void {
    if (typeof ms === 'number' && Number.isFinite(ms)) this.thinkingMs = ms
    this.thinkingLive = false
  }

  /** Стриминг текста ответа (worker → type:'token'). */
  onText(token: string): void {
    if (token) this.pendingText += token
  }

  /** Закоммитить pending thinking/text в переданный слот и обнулить их. */
  private takePending(): { textBefore?: string; thinking?: string; thinkingMs?: number } {
    const snap = {
      textBefore: this.pendingText || undefined,
      thinking: this.thinking || undefined,
      thinkingMs: this.thinkingMs,
    }
    this.pendingText = ''
    this.thinking = ''
    this.thinkingMs = undefined
    this.thinkingLive = false
    return snap
  }

  /** Есть ли в pending что-то, что требует новой итерации. */
  private get hasPending(): boolean {
    return this.pendingText.trim().length > 0 || this.thinking.length > 0
  }

  /**
   * Положить шаг в текущую итерацию (или открыть новую, если между тулами
   * модель успела написать текст/подумать) — та же группировка, что в
   * useToolProgress (чат) и ai-worker flushIter.
   */
  private appendStep(step: SubagentIterationStep): void {
    const last = this.iterations[this.iterations.length - 1]
    if (!last || this.hasPending) {
      const pending = this.takePending()
      this.iterations.push({ ...pending, steps: [step] })
      return
    }
    last.steps.push(step)
  }

  /** Найти итерацию с pending-вызовом по pendingCallId (точный ключ). */
  private replacePending(step: SubagentIterationStep, pendingCallId?: string, toolName?: string): boolean {
    const match = (s: SubagentIterationStep): boolean =>
      s.type === 'tool_call' && s.pending === true && (pendingCallId ? s.callId === pendingCallId : s.toolName === toolName)
    for (const iter of this.iterations) {
      const idx = iter.steps.findIndex(match)
      if (idx === -1) continue
      const replaced = { ...step, id: iter.steps[idx].id }
      iter.steps[idx] = replaced
      return true
    }
    return false
  }

  /**
   * Fallback, если pendingCallId не совпал (старые/частичные события):
   * pending-карточка того же тула в ПОСЛЕДНЕЙ итерации. Без этого на один
   * реальный вызов появлялись бы две карточки, а pending висел бы спиннером.
   */
  private replacePendingInLast(step: SubagentIterationStep, toolName?: string): boolean {
    if (!toolName) return false
    const last = this.iterations[this.iterations.length - 1]
    if (!last) return false
    const idx = last.steps.findIndex(s => s.type === 'tool_call' && s.pending === true && s.toolName === toolName)
    if (idx === -1) return false
    last.steps[idx] = { ...step, id: last.steps[idx].id }
    return true
  }

  /** tool_call_pending: ранняя карточка тула (имя известно, аргументы нет). */
  onToolCallPending(raw: RawAgentStep): void {
    const step = normalizeStep(
      {
        id: uid(),
        type: 'tool_call',
        toolName: raw.toolName,
        content: raw.content ?? raw.toolName ?? 'tool',
        timestamp: Date.now(),
        callId: raw.callId,
        serverName: raw.serverName,
      },
      true,
    )
    if (step) this.appendStep(step)
  }

  /** tool_call: настоящие аргументы; заменяет pending-карточку in-place. */
  onToolCall(raw: RawAgentStep): void {
    const step = normalizeStep(
      {
        ...raw,
        id: uid(),
        type: 'tool_call',
        content: raw.content ?? raw.toolName ?? 'tool',
        timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
      },
      false,
    )
    if (!step) return
    if (this.replacePending(step, raw.pendingCallId, raw.toolName)) return
    if (raw.pendingCallId && this.replacePendingInLast(step, raw.toolName)) return
    this.appendStep(step)
  }

  /** tool_result: привязка к вызову по callId, иначе — по toolName/соседству. */
  onToolResult(raw: RawAgentStep): void {
    const result = normalizeStep(
      {
        ...raw,
        id: uid(),
        type: 'tool_result',
        content: raw.content ?? '',
        timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
      },
      false,
    )
    if (!result) return
    const iters = this.iterations
    const hasResult = (it: SubagentIteration): boolean => it.steps.some(s => s.type === 'tool_result')

    let target = -1
    if (raw.callId) {
      target = iters.findIndex(it => it.steps.some(s => s.type === 'tool_call' && s.callId === raw.callId))
    }
    if (target === -1 && raw.toolName) {
      // Самая старая итерация с тем же вызовом и без результата.
      target = iters.findIndex(it => !hasResult(it) && it.steps.some(s => s.type === 'tool_call' && s.toolName === raw.toolName))
    }
    if (target === -1) {
      // Самая старая итерация без любого результата (orphan-результат).
      target = iters.findIndex(it => !hasResult(it))
    }
    if (target === -1) {
      // Нет подходящей итерации — синтетическая пара call+result, чтобы
      // результат не потерялся (зеркало buildIterations в ToolChain).
      const call = normalizeStep(
        {
          id: uid(),
          type: 'tool_call',
          toolName: raw.toolName,
          content: raw.toolName ?? 'tool',
          timestamp: result.timestamp,
          callId: raw.callId,
        },
        false,
      )
      this.iterations.push({ steps: call ? [call, result] : [result] })
      return
    }
    iters[target].steps.push(result)
  }

  /** tool_result_update (native analyze_image): обновление существующего result. */
  onToolResultUpdate(raw: RawAgentStep): void {
    const matches = (s: SubagentIterationStep): boolean => {
      if (s.type !== 'tool_result') return false
      if (raw.callId) return s.callId === raw.callId
      return s.toolName === raw.toolName
    }
    for (const iter of this.iterations) {
      for (let i = 0; i < iter.steps.length; i++) {
        const s = iter.steps[i]
        if (!matches(s)) continue
        iter.steps[i] = {
          ...s,
          visualAnalysis: raw.visualAnalysis ?? s.visualAnalysis,
          success: raw.success !== undefined ? raw.success : s.success,
          content: raw.content || s.content,
        }
      }
    }
  }

  /** steer / hint / janitor — карточки ленты внутри итерации. */
  onAuxStep(raw: RawAgentStep): void {
    const step = normalizeStep(
      {
        ...raw,
        id: uid(),
        content: raw.content ?? '',
        timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
      },
      false,
    )
    if (step) this.appendStep(step)
  }

  /**
   * Финализация по `done` воркера: его collectedIters — авторитетный источник
   * (в них попали и хвостовые рассуждения/текст). Собранные живьём итерации
   * отбрасываем, чтобы не было расхождений.
   */
  applyWorkerIterations(raw: unknown): void {
    const iters = normalizeWorkerIterations(raw)
    if (iters.length === 0) return
    this.iterations = iters
    this.pendingText = ''
    this.thinking = ''
    this.thinkingMs = undefined
    this.thinkingLive = false
  }

  /**
   * Закоммитить незавершённые рассуждение/текст в хвостовую итерацию.
   * Нужно на терминальных переходах (error/cancel/exit), где финальный done
   * от воркера с авторитетными collectedIters уже не придёт: иначе последние
   * размышление и текст остались бы висеть вне ленты.
   */
  flushPending(): void {
    if (!this.thinking && !this.pendingText.trim()) return
    const pending = this.takePending()
    this.iterations.push({ ...pending, steps: [] })
  }

  /** Терминальное состояние (error/cancel): гасим live-флаги. */
  settle(): void {
    this.thinkingLive = false
  }
}

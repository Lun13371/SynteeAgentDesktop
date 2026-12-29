import { contextBudget, decideCleanup, smartCheckpoint } from './contextGovernor'
import { protectSmartTools, reviewSmartHistory, type SmartReview } from './smartReview'
import { archiveTool, archiveToolOriginal, prepareSegments } from './contextSegments'
import { budgetToolBatch } from './toolOutputBudget'
import {
  classifyCommandOutput, commandKindBudgetShare, computeCommandBudgetChars, renderCommandOutput,
  summarizeCommandForArchive, type CommandOutputKind,
} from './commandOutputPolicy'
import {
  COVERAGE_CYCLE_HINT, decideReadReuse, indexVisibleReads, isExplicitReadArgs, parseReadFileResult,
} from './contextCoverage'
import { computeRequestContextSnapshot, estimateTokens, getModelPriceInfo, type UsageSnapshot } from '../tokens/usageTracker'
import type { ChatMessage, ContextSettings } from './contextManager'
import type { AgentMessage, NormalizedToolCall } from '../agent/types'
import type { Janitor } from './janitor'
import { log } from '../logger'

interface Observation { key: string; cacheRead?: number; cacheWrite?: number }
interface Round {
  messages: AgentMessage[]; snapshot: UsageSnapshot; schemas: unknown[]; key: string
  model?: { providerId?: string; modelId?: string }; remaining: number; pending: number
}
interface Output {
  contentForAI: string
  success?: boolean
  janitorProtected?: boolean
  imageParts?: unknown[]
  commandProjected?: boolean
  /** Точный текст, который сохраняется в БД/UI (после маскирования секретов) —
   *  он же кладётся в архив, чтобы restoreSummaries нашёл его на след. ходе. */
  commandOriginal?: string
  /** Дополнительные служебные подсказки (errorHint), которые идут после проекции. */
  commandSuffix?: string
}

/** Run-local only: no message text is logged or retained across runs. */
export class ActiveContext {
  private last?: Observation
  private prepared?: { source: AgentMessage[]; key: string; target: number; plan: ReturnType<typeof prepareSegments> }
  private preparing = false
  private previousFailures = new Map<string, { sample: string; count: number }>()
  private lastPreparation = 0
  private lastUser?: AgentMessage
  private recentReadKeys: string[] = []
  private checkpoint = ''
  private review?: SmartReview

  /** Called only between complete rounds, never during provider streaming. */
  reviewRound(round: Round, plan: string): SmartReview | undefined {
    const { limit, estimated } = round.snapshot
    const budget = this.budget(limit)
    if (!this.settings.smartAutoCompact || this.settings.compactRelevance === false || this.settings.contextShadow
      || estimated < budget.light || estimated >= budget.hard) {
      if (this.review) this.prepared = undefined
      this.checkpoint = ''
      this.review = undefined
      return
    }
    const { reached } = smartCheckpoint(estimated, budget)
    const taskIndex = this.taskStart ? Math.max(0, round.messages.indexOf(this.taskStart)) : undefined
    const key = [round.key, limit, reached, plan, taskIndex].join(':')
    let latest = round.messages.length - 1
    while (latest > 0 && round.messages[latest].role !== 'user') latest--
    if (this.checkpoint === key && this.review && round.messages[latest] === this.lastUser) return
    this.checkpoint = key
    // Vision messages can contain image parts. Never stringify image payloads.
    const history = round.messages.map(m => typeof m.content === 'string' ? m : {
      ...m, content: m.content.filter(p => p.type === 'text').map(p => p.text).join('\n'),
    }) as ChatMessage[]
    this.review = reviewSmartHistory(history, plan, taskIndex)
    this.lastUser = round.messages[latest]
    this.prepared = undefined
    return reached ? this.review : undefined
  }

  scanView(messages: ChatMessage[]): ChatMessage[] {
    return this.review ? protectSmartTools(messages, this.review) : messages
  }

  constructor(private settings: ContextSettings, private janitor: Janitor, private taskStart?: AgentMessage) {}

  observe(key: string, cacheRead?: number, cacheWrite?: number): void {
    this.last = { key, cacheRead, cacheWrite }
  }

  /** Usage details are tied to the exact request, not to surrounding turns. */
  bind(messages: AgentMessage[], snapshot: UsageSnapshot, schemas: unknown[], key: string,
    model: { providerId?: string; modelId?: string } | undefined, remaining: number, pending = 0): Round {
    return { messages, snapshot, schemas, key, model, remaining, pending }
  }

  budget(window: number) {
    return contextBudget(window, { ...this.settings, contextShadow: !!this.settings.contextShadow })
  }

  /** Prepare immutable completed rounds while the provider processes a request.
   * Never edit a live request, nor commit a stale plan after a retry/steer. */
  prepare(round: Round): void {
    const { estimated, limit } = round.snapshot
    const budget = this.budget(limit)
    if (this.preparing || estimated < budget.prepare || estimated < this.lastPreparation + Math.min(12_000, budget.prepare / 4)) return
    this.lastPreparation = estimated
    this.preparing = true
    const source = round.messages.slice()
    const review = this.review
    const target = Math.max(0, budget.target - (round.snapshot.breakdown.tools || 0))
    setImmediate(() => {
      try {
        if (review !== this.review) return
        const plan = prepareSegments(source as ChatMessage[], target, this.janitor, review?.keepFrom)
        this.prepared = { source, key: round.key, target, plan }
      } catch { log('[context] background preparation skipped') }
      finally { this.preparing = false }
    })
  }

  allow(round: Round, saved: number, index: number, floor: number, kind: string): boolean {
    if (saved <= 0) return false
    const { key, model, snapshot, remaining, pending } = round
    const { estimated: tokens, limit } = snapshot
    const budget = this.budget(limit)
    const prefix = computeRequestContextSnapshot(round.messages.slice(0, index), limit, round.schemas, key).estimated
    const price = model?.providerId && model.modelId ? getModelPriceInfo(model.providerId, model.modelId) : null
    const cache = this.last?.key === key ? this.last : undefined
    const expectedCalls = Math.max(1, Math.min(remaining, pending ? pending * 2 : 3, 10))
    const decision = decideCleanup({ tokens, saved, firstChange: prefix, expectedCalls,
      cacheRead: cache?.cacheRead, cacheWrite: cache?.cacheWrite,
      inputRate: price?.inputPerM, readRate: price?.cacheReadPerM, writeRate: price?.cacheWritePerM,
      recallCost: price ? Math.min(2000, saved * 0.05) * price.inputPerM / 1e6 : undefined,
      pressure: budget.pressure, hard: budget.hard,
      minSavings: tokens >= budget.hard ? 1 : Math.max(floor, Math.min(8000, Math.floor(tokens * 0.02))),
    })
    // Large, reversible local wins at the working threshold are still useful
    // without a tariff. Never present these as measured monetary savings.
    const substantial = tokens >= budget.auto && saved >= Math.max(floor, tokens * 0.35)
      && (price?.cacheReadPerM == null || (!cache?.cacheRead && !cache?.cacheWrite))
    const apply = decision.apply || substantial
    log('[context] %s shadow=%s tokens=%d candidate=%d prefix=%d cached=%s calls=%d apply=%s reason=%s',
      kind, !!this.settings.contextShadow, tokens, saved, prefix, cache?.cacheRead ?? 'unknown', expectedCalls, apply,
      substantial && !decision.apply ? 'working-budget' : decision.reason)
    return apply && !this.settings.contextShadow
  }

  compact(round: Round, floor: number): boolean {
    const { snapshot, messages, key } = round
    const { estimated, limit } = snapshot
    const budget = this.budget(limit)
    if (estimated < budget.light || this.review?.keepFrom === 0) return false
    const target = Math.max(0, budget.target - (snapshot.breakdown.tools || 0))
    const ready = this.prepared
    const reusable = ready && ready.key === key && ready.target === target && ready.source.every((m, i) => m === messages[i])
    if (!reusable && estimated < budget.auto) return false
    const plan = reusable ? ready.plan : prepareSegments(messages as ChatMessage[], target, this.janitor, this.review?.keepFrom)
    if (!this.allow(round, plan.saved, plan.firstIndex, floor, 'segments')) return false
    this.prepared = undefined
    this.lastPreparation = 0
    if (!plan.commit()) return false
    const changes: number[] = []
    for (let i = 0; i < plan.messages.length; i++) {
      const m = plan.messages[i]
      if (m === messages[i]) continue
      const id = m.content.match(/\[recall:([^\]]+)\]/)?.[1]
      if (!id || !this.janitor.recall(id)) return false
      changes.push(i)
    }
    for (const i of changes) messages[i] = plan.messages[i]
    return changes.length > 0
  }

  /** Called after masking/injection checks, before tool messages enter the next request. */
  project(calls: NormalizedToolCall[], results: Map<string, Output>, snapshot: UsageSnapshot,
    messages: AgentMessage[] = [], excludedCallIds?: Iterable<string>): boolean {
    if (!this.settings.toolTruncEnabled || !calls.length) return false
    const budget = this.budget(snapshot.limit)
    const max = this.settings.contextProfile === 'maximum' ? 32000 : this.settings.contextProfile === 'economy' ? 8000 : 16000
    const allowance = Math.max(2048, Math.min(max, budget.tail, Math.floor((budget.hard - snapshot.estimated) / 2)))
    const items = calls.map(({ callId, fn, args }) => {
      const r = results.get(callId)
      const text = r?.contentForAI ?? ''
      return { name: fn.name, text, args, protected: !r?.success || !!r?.janitorProtected || !!r?.imageParts?.length
        || (r as Output & { commandProjected?: boolean })?.commandProjected === true
        || text.includes('[recall:')
        || text.includes('<untrusted_data') || ['recall_context', 'read_mcp_result', 'read_chat', 'discover_mcp_tools'].includes(fn.name)
        || (fn.name === 'read_file' && isExplicitReadArgs(args)) }
    })
    let reused = false
    const visibleReads = items.some(item => item.name === 'read_file' && !item.protected && !isExplicitReadArgs(item.args) && !this.settings.contextShadow)
      ? indexVisibleReads(messages, [...calls.map(call => call.callId), ...(excludedCallIds ?? [])]) : undefined
    if (visibleReads) {
      for (const [i, item] of items.entries()) {
        if (item.name !== 'read_file' || item.protected || isExplicitReadArgs(item.args)) continue
        const r = results.get(calls[i].callId)
        if (!r || !r.contentForAI) continue
        const parsed = parseReadFileResult(r.contentForAI)
        if (!parsed) continue
        const decision = decideReadReuse(parsed, visibleReads)
        if (decision.action === 'keep' || !decision.text || decision.text.length + 80 >= item.text.length) continue
        if (!this.settings.contextShadow) {
          const content = archiveTool(this.janitor, { role: 'tool', name: item.name, tool_call_id: calls[i].callId, content: item.text }, decision.text)
          if (content && content !== r.contentForAI) {
            r.contentForAI = content
            item.text = content
            item.protected = true
            reused = true
          }
        }
        log('[context] read-coverage action=%s matched=%d missing=%d', decision.action, decision.matched, decision.missing)
      }
    }
    if (items.reduce((n, item) => n + item.text.length, 0) < allowance) return reused
    const projected = budgetToolBatch(items, allowance)
    let removed = 0
    for (const [i, view] of projected.entries()) {
      if (!view.truncated || items[i].protected) continue
      const callId = calls[i].callId
      const r = results.get(callId)
      if (!r) continue
      if (this.settings.contextShadow) { removed += Math.max(0, r.contentForAI.length - view.text.length); continue }
      const content = archiveTool(this.janitor, { role: 'tool', name: items[i].name, tool_call_id: callId, content: items[i].text }, view.text)
      if (!content) continue
      removed += r.contentForAI.length - content.length
      r.contentForAI = content
    }
    if (removed) log('[context] batch shadow=%s removedChars=%d allowance=%d', !!this.settings.contextShadow, removed, allowance)
    return (removed > 0 && !this.settings.contextShadow) || reused
  }

  /** Local read-loop hint: identical unchanged reads without any edit progress. Never aborts. */
  readCycle(calls: NormalizedToolCall[], results: Map<string, Output>): string | null {
    if (this.settings.contextShadow) return null
    if (calls.some(c => results.get(c.callId)?.success && /^(edit_file|write_file|apply_patch|run_command|get_diagnostics)$/.test(c.fn.name))) {
      this.recentReadKeys.length = 0
      return null
    }
    for (const { fn, args, callId } of calls) {
      const r = results.get(callId)
      if (!r?.success || r.janitorProtected || r.imageParts?.length || isExplicitReadArgs(args)
        || !/^read_files?$/.test(fn.name) || !r.contentForAI || r.contentForAI.length > 100_000
        || /<untrusted_data|\[recall:/.test(r.contentForAI)) continue
      this.recentReadKeys.push(r.contentForAI)
      if (this.recentReadKeys.length > 6) this.recentReadKeys.shift()
      if (this.recentReadKeys.filter(text => text === r.contentForAI).length >= 3) {
        this.recentReadKeys.length = 0
        return COVERAGE_CYCLE_HINT
      }
    }
    return null
  }

  /**
   * Адаптивная выдача результатов run_command (вызывается ДО общего budgetToolBatch).
   *
   * 1. Полный оригинал (после маскирования секретов и error-hint) сначала
   *    сохраняется в архив Janitor — даже если он содержит ошибки/Traceback.
   * 2. Размер выдачи считается от окна модели, профиля и заполненности контекста.
   * 3. Данные (документы/JSON/XML/код) читаются последовательно; логи получают
   *    сокращение повторов и меньшую долю бюджета.
   * 4. Общий бюджет пачки инструментов соблюдается через взвешенное распределение.
   *
   * Если архив недоступен/переполнен, ссылка на recall НЕ выдаётся — вызывающий
   * знает об этом и сохраняет оригинал в истории без фиктивных обещаний.
   */
  projectCommandOutputs(
    calls: NormalizedToolCall[],
    results: Map<string, Output>,
    snapshot: UsageSnapshot,
    options?: { enabled?: boolean; readContextWindow?: number },
  ): { archivedCallIds: string[]; projectedCallIds: string[]; compactSummaries: Map<string, string> } {
    const archivedCallIds: string[] = []
    const projectedCallIds: string[] = []
    const compactSummaries = new Map<string, string>()
    if (this.settings.contextShadow || options?.enabled === false) return { archivedCallIds, projectedCallIds, compactSummaries }

    interface PendingCommand {
      callId: string
      callIndex: number
      command: string
      original: string
      kind: CommandOutputKind
      desiredChars: number
      share: number
      archiveSummary?: string
      /** Смещение начала тела внутри original.content — чтобы next offset совпадал с recallPage. */
      bodyStartInOriginal: number
      fullTokens: number
    }

    const budget = this.budget(snapshot.limit)
    const baseChars = computeCommandBudgetChars({
      contextWindow: snapshot.limit,
      contextProfile: this.settings.contextProfile,
      usedTokens: snapshot.estimated,
      hardTokens: budget.hard,
    })

    const pending: PendingCommand[] = []
    for (let i = 0; i < calls.length; i++) {
      const { callId, fn, args } = calls[i]
      const r = results.get(callId)
      if (!r || fn.name !== 'run_command' || r.imageParts?.length) continue
      // Без вывода (или если уже обработано) повторно не проецируем.
      if (r.commandProjected) continue
      // В архив идёт текст, идентичный сохранённому в БД (маскированные секреты,
      // без временных error-hint'ов текущего шага) — тогда на следующем сообщении
      // restoreSummaries сможет найти этот оригинал и свернуть его в summary.
      const originalText = r.commandOriginal ?? r.contentForAI
      // Даже маленький вывод проверяем по классификации бинарного мусора.
      const kind = classifyCommandOutput(originalText)
      const baseThreshold = Math.min(4_000, Math.floor(baseChars * 0.5))
      if (kind !== 'binary' && originalText.length <= Math.max(baseThreshold, baseChars * commandKindBudgetShare(kind))) continue

      const command = String((args as Record<string, unknown> | undefined)?.command ?? '').trim()
      // Архивируем оригинал ДО сокращения — целиком и без маркеров recall в самом тексте.
      const baseSummary = summarizeCommandForArchive(originalText, command)
      // Тело в original начинается после строк заголовка ([exit: N], note и т.д.).
      const lines = originalText.split('\n')
      let headerCount = 0
      for (const l of lines.slice(0, 5)) {
        if (/^(?:\[exit: -?\d+\]|\[note:|\[stopped by user\]|\[timeout:|\[stdout\]|\[stderr\]:?$)/.test(l)) headerCount++
        else break
      }
      const bodyOffset = headerCount > 0 ? lines.slice(0, headerCount).join('\n').length + 1 : 0

      const savedText = archiveToolOriginal(this.janitor, {
        role: 'tool',
        name: 'run_command',
        tool_call_id: callId,
        content: originalText,
      }, baseSummary)

      pending.push({
        callId, callIndex: i, command, original: originalText, kind,
        desiredChars: Math.floor(baseChars * commandKindBudgetShare(kind)),
        share: commandKindBudgetShare(kind),
        archiveSummary: savedText,
        bodyStartInOriginal: bodyOffset,
        fullTokens: estimateTokensForBudget(originalText),
      })
    }

    if (!pending.length) return { archivedCallIds, projectedCallIds, compactSummaries }

    // Общий бюджет пачки команд раунда (не меньше 4k символов на команду при наличии места).
    const totalDesired = pending.reduce((n, item) => n + item.desiredChars, 0)
    const scale = totalDesired > baseChars ? baseChars / totalDesired : 1
    let tokensSaved = 0

    for (const item of pending) {
      const r = results.get(item.callId)
      if (!r) continue
      const maxChars = Math.max(2_000, Math.floor(item.desiredChars * scale))
      const view = renderCommandOutput({ text: item.original, kind: item.kind, maxChars })

      if (view.text.length >= item.original.length - 120) {
        if (item.kind !== 'binary') {
          r.commandProjected = true
          continue
        }
      }

      if (item.archiveSummary) {
        // Реальная ссылка на архив — добавляем в самый конец представления.
        // Для последовательного чтения next offset сдвинут ровно за последний
        // показанный перенос строки в original — recallPage вернёт продолжение
        // буква в букву с первого ещё не показанного символа.
        const markerId = item.archiveSummary.match(/\[recall:([^\]]+)\]/)![1]
        const bodyLengthInOriginal = item.original.length - item.bodyStartInOriginal
        const bodyLinesTotal = item.original.slice(item.bodyStartInOriginal).split('\n').length
        const hasExactNext = item.kind === 'data' && view.bodyNextOffset !== undefined
        const shownBodyEnd = hasExactNext ? Math.min(bodyLengthInOriginal, view.bodyNextOffset!) : bodyLengthInOriginal
        const remainingLines = Math.max(0, bodyLinesTotal - countNewlines(item.original, item.bodyStartInOriginal, item.bodyStartInOriginal + shownBodyEnd))
        const remainingCharsApprox = Math.max(0, bodyLengthInOriginal - shownBodyEnd)
        const nextLimit = Math.min(120_000, Math.max(24_000, remainingCharsApprox + 64))
        const recallHint = hasExactNext && shownBodyEnd < bodyLengthInOriginal
          ? `Continue exact text: recall_context(mode="archive", archive_id="${markerId}", offset=${item.bodyStartInOriginal + shownBodyEnd}, limit=${nextLimit}). Remaining: ~${remainingLines} lines (further pages via next offset if needed).`
          : `Full original is preserved (this preview omitted/reordered noisy parts). Read any part with recall_context(mode="archive", archive_id="${markerId}", offset=0, limit=24000).`
        const next = `${view.text}\n\n[recall:${markerId}] [${recallHint}]`
        r.contentForAI = next
        archivedCallIds.push(item.callId)
      } else {
        // Архив недоступен/переполнен — честно говорим модели, как получить остальное,
        // и НЕ ставим фиктивную ссылку на recall.
        const honest = `${view.text}\n\n[Output trimmed to fit the context budget; archive was full/unavailable. Re-run with narrower output (e.g. redirect to a file and read_file with offset/limit) if you need the omitted part.]`
        r.contentForAI = honest
      }
      if (r.commandSuffix) r.contentForAI += r.commandSuffix
      r.commandProjected = true
      projectedCallIds.push(item.callId)
      tokensSaved += Math.max(0, estimateTokensForBudget(item.original) - estimateTokensForBudget(r.contentForAI))
      compactSummaries.set(item.callId, item.archiveSummary ?? summarizeCommandForArchive(item.original, item.command))
    }

    if (tokensSaved > 0) log('[context] adaptive run_command roundChars=%d projected=%d archived=%d estTokensSaved=%d',
      baseChars, projectedCallIds.length, archivedCallIds.length, tokensSaved)
    return { archivedCallIds, projectedCallIds, compactSummaries }
  }

  /**
   * При пересборке истории из БД большие выводы run_command могут прийти без
   * `[recall:]` (не попали в архив, вытеснены или это новый инкогнито-воркер).
   * Архивируем их оригинал и проецируем по текущему адаптивному бюджету ДО
   * первого запроса к модели — контекст не «раздувается» обратно на 150k.
   */
  hydrateLargeCommandHistory(
    messages: AgentMessage[],
    contextWindow: number,
    usedTokens?: number,
  ): { changed: boolean; projectedCount: number } {
    if (this.settings.contextShadow || !Array.isArray(messages) || !messages.length) {
      return { changed: false, projectedCount: 0 }
    }
    const argsByCallId = new Map<string, unknown>()
    for (const m of messages) {
      if (m.role !== 'assistant' || !m.tool_calls?.length) continue
      for (const tc of m.tool_calls) {
        const fn = (tc as { function?: { name?: string; arguments?: string } })?.function
        if (fn?.name === 'run_command') {
          const id = (tc as { id?: string }).id
          try { if (id) argsByCallId.set(id, JSON.parse(fn.arguments || '{}')) } catch { /* raw args */ }
        }
      }
    }

    // Подготавливаем виртуальные NormalizedToolCall/Result для уже имеющихся
    // tool-сообщений (только неархивированные и без ссылки на архив).
    const calls: NormalizedToolCall[] = []
    const results = new Map<string, Output>()
    const messageIndices: number[] = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (m.role !== 'tool' || m.name !== 'run_command' || (m as AgentMessage & { janitorCollapsed?: boolean }).janitorCollapsed || typeof m.content !== 'string') continue
      if (m.content.includes('[recall:') || m.content.startsWith('[Контекст оптимизирован')) continue
      const command = String((argsByCallId.get(m.tool_call_id ?? '') as Record<string, unknown> | undefined)?.command ?? '')
      // Секреты уже замаскированы в main; повторно маскируем не нужно (идентично БД).
      const kind = classifyCommandOutput(m.content)
      const baseChars = computeCommandBudgetChars({
        contextWindow,
        contextProfile: this.settings.contextProfile,
        usedTokens,
      })
      if (kind !== 'binary' && m.content.length <= baseChars * commandKindBudgetShare(kind)) continue
      const callId = m.tool_call_id ?? `hist-${i}`
      const args = command ? { command } : {}
      calls.push({
        callId,
        fn: { name: 'run_command', arguments: JSON.stringify(args) },
        args,
      } as NormalizedToolCall)
      results.set(callId, { contentForAI: m.content, commandOriginal: m.content, success: true })
      messageIndices.push(i)
    }

    if (!calls.length) return { changed: false, projectedCount: 0 }
    const snapshot = {
      limit: contextWindow,
      estimated: usedTokens ?? Math.floor(calls.length * 1000),
    } as UsageSnapshot
    const res = this.projectCommandOutputs(calls, results, snapshot, { enabled: true })
    let changed = false
    for (let i = 0; i < messageIndices.length; i++) {
      const r = results.get(calls[i].callId)
      const target = messages[messageIndices[i]] as AgentMessage & { janitorProtected?: boolean; janitorCollapsed?: boolean }
      if (r && r.contentForAI !== target.content) {
        target.content = r.contentForAI
        target.janitorCollapsed = true
        delete target.janitorProtected
        changed = true
      }
    }
    return { changed, projectedCount: changed ? res.projectedCallIds.length : 0 }
  }

  /** One local redirect per unchanged failure, never stop the run or repeat error text. */
  stalled(calls: NormalizedToolCall[], results: Map<string, Output>): boolean {
    if (this.settings.contextShadow) return false
    let stalled = false
    for (const { fn, callId } of calls) {
      const result = results.get(callId)
      if (!result) continue
      if (result.success) {
        if (/^(edit_file|write_file|apply_patch)$/.test(fn.name)) this.previousFailures.clear()
        else this.previousFailures.delete(fn.name)
        continue
      }
      const sample = result.contentForAI.slice(0, 512) + result.contentForAI.slice(-256)
      const last = this.previousFailures.get(fn.name)
      const count = last?.sample === sample ? last.count + 1 : 1
      this.previousFailures.set(fn.name, { sample, count })
      if (count === 3) stalled = true
    }
    return stalled
  }
}

function estimateTokensForBudget(text: string): number {
  return Math.max(estimateTokens(text), Math.ceil(text.length / 4))
}

function countNewlines(text: string, from: number, to: number): number {
  let n = 0
  for (let i = from; i < to; i++) if (text.charCodeAt(i) === 10) n++
  return n
}

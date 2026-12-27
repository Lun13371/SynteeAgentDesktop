import { contextBudget, decideCleanup } from './contextGovernor'
import { archiveTool, prepareSegments } from './contextSegments'
import { budgetToolBatch } from './toolOutputBudget'
import {
  COVERAGE_CYCLE_HINT, decideReadReuse, indexVisibleReads, isExplicitReadArgs, parseReadFileResult,
} from './contextCoverage'
import { computeRequestContextSnapshot, getModelPriceInfo, type UsageSnapshot } from '../tokens/usageTracker'
import type { ChatMessage, ContextSettings } from './contextManager'
import type { AgentMessage, NormalizedToolCall } from '../agent/types'
import type { Janitor } from './janitor'
import { log } from '../logger'

interface Observation { key: string; cacheRead?: number; cacheWrite?: number }
interface Round {
  messages: AgentMessage[]; snapshot: UsageSnapshot; schemas: unknown[]; key: string
  model?: { providerId?: string; modelId?: string }; remaining: number; pending: number
}
interface Output { contentForAI: string; success?: boolean; janitorProtected?: boolean; imageParts?: unknown[] }

/** Run-local only: no message text is logged or retained across runs. */
export class ActiveContext {
  private last?: Observation
  private prepared?: { source: AgentMessage[]; key: string; target: number; plan: ReturnType<typeof prepareSegments> }
  private preparing = false
  private previousFailures = new Map<string, { sample: string; count: number }>()
  private lastPreparation = 0
  private recentReadKeys: string[] = []


  constructor(private settings: ContextSettings, private janitor: Janitor) {}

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
    const target = Math.max(0, budget.target - (round.snapshot.breakdown.tools || 0))
    setImmediate(() => {
      try {
        const plan = prepareSegments(source as ChatMessage[], target, this.janitor)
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
    if (estimated < budget.light) return false
    const target = Math.max(0, budget.target - (snapshot.breakdown.tools || 0))
    const ready = this.prepared
    const reusable = ready && ready.key === key && ready.target === target && ready.source.every((m, i) => m === messages[i])
    if (!reusable && estimated < budget.auto) return false
    const plan = reusable ? ready.plan : prepareSegments(messages as ChatMessage[], target, this.janitor)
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

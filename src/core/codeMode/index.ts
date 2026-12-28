import { getQuickJS, type QuickJSDeferredPromise, type QuickJSHandle } from 'quickjs-emscripten'
import ts from 'typescript'
import type { HttpFetchRequest } from './httpFetch'

export interface CodeToolResult { success: boolean; output: string; error?: string; errorCode?: string; note?: string; executed?: boolean; [key: string]: unknown }
export interface CodeTraceEntry {
  /** Стабильный id записи. Живой трейс приходит дважды — сначала со
   *  status:'running' (вызов начался), потом финальный статус. Renderer
   *  апсертит запись по id, поэтому строки не дублируются. */
  id?: string
  name: string
  args: unknown
  result: string
  status: 'success' | 'failure' | 'running'
  /** unified diff для правок/записи файлов — в ленте вызова он и есть «вывод». */
  diff?: string
}
export interface ArtifactStore {
  save(chatId: string, value: unknown): string
  load(chatId: string, id: string): unknown | undefined
  list(chatId: string): Array<{ id: string; size: number; createdAt: number }>
  delete(chatId: string, id: string): boolean
}
export interface ExecuteCodeOptions {
  code: string
  chatId?: string
  signal?: AbortSignal
  callTool: (name: string, args: unknown, signal?: AbortSignal) => Promise<CodeToolResult> | CodeToolResult
  /** HTTP transport for guest fetch(); when omitted, fetch falls back to error. */
  fetchUrl?: (request: HttpFetchRequest, signal?: AbortSignal) => Promise<CodeToolResult>
  /** Persist oversized output and return a result id for read_mcp_result pagination. */
  saveResult?: (toolName: string, text: string) => { resultId: string; readWith: string } | undefined
  onTrace?: (entry: CodeTraceEntry) => unknown
  artifacts?: ArtifactStore
  timeoutMs?: number
  /** Wall-clock budget outside long host operations (MCP, run_command, approvals). */
  wallTimeoutMs?: number
  /** Extra wall time available while long host operations are outstanding. */
  mcpWaitBudgetMs?: number
  sanitizeTrace?: (value: unknown) => unknown
}
export interface ExecuteCodeResult extends CodeToolResult { trace?: CodeTraceEntry[] }

export const CODE_MODE_LIMITS = Object.freeze({
  codeChars: 120_000,
  /** Per-tool output returned into the script (larger outputs are stored and paged). */
  outputChars: 400_000,
  bridgeJsonChars: 1_200_000,
  /** Final script output returned to the model before result-id pagination. */
  finalOutputChars: 60_000,
  toolCalls: 1_000,
  parallelCalls: 32,
  timeoutMs: 60_000,
  wallTimeoutMs: 300_000,
  memoryBytes: 128 * 1024 * 1024,
  traceEntries: 200,
})
const MCP_WAIT_BUDGET_MS = 4 * 60 * 60 * 1000
const FORBIDDEN = new Set(['execute_code', 'executeCode', 'code_mode', 'codeMode'])
const errText = (e: unknown): string => e instanceof Error ? e.message : String(e)
/** Operations that naturally block on external servers, processes or user approvals. */
const isLongHostOp = (name: string): boolean =>
  name.startsWith('mcp__') || name.startsWith('plugin__')
  || name === 'run_command' || name === 'spawn_agent' || name === 'manage_chats'
  || name === 'request_access' || name === '__http_fetch' || name.startsWith('browser_')
  || name === 'analyze_image' || name === 'analyze_video' || name === 'analyze_audio'

export class EphemeralArtifactStore implements ArtifactStore {
  private records = new Map<string, { chatId: string; value: string; size: number; createdAt: number; expiresAt: number }>()
  private readonly options: { ttlMs?: number; perChatBytes?: number; globalBytes?: number; maxItems?: number }
  constructor(options: { ttlMs?: number; perChatBytes?: number; globalBytes?: number; maxItems?: number } = {}) { this.options = options }
  private cleanup(now = Date.now()): void { for (const [id, row] of this.records) if (row.expiresAt <= now) this.records.delete(id) }
  private used(chatId?: string): number { let n = 0; for (const r of this.records.values()) if (!chatId || r.chatId === chatId) n += r.size; return n }
  save(chatId: string, value: unknown): string {
    if (!chatId) throw new Error('Artifacts require a chatId')
    this.cleanup()
    const encoded = JSON.stringify(value)
    if (encoded === undefined) throw new Error('Artifact must be JSON serializable')
    const size = Buffer.byteLength(encoded, 'utf8')
    const per = this.options.perChatBytes ?? 20 * 1024 * 1024, global = this.options.globalBytes ?? 200 * 1024 * 1024
    if (size > per || this.used(chatId) + size > per || this.used() + size > global) throw new Error('Artifact quota exceeded')
    const max = this.options.maxItems ?? 2000
    if (this.records.size >= max) { const oldest = [...this.records.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]; if (oldest) this.records.delete(oldest[0]) }
    const id = `art_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`
    const ttl = this.options.ttlMs ?? 60 * 60 * 1000
    this.records.set(id, { chatId, value: encoded, size, createdAt: Date.now(), expiresAt: Date.now() + ttl })
    return id
  }
  load(chatId: string, id: string): unknown | undefined { this.cleanup(); const r = this.records.get(id); if (!r || r.chatId !== chatId) return undefined; return JSON.parse(r.value) }
  list(chatId: string): Array<{ id: string; size: number; createdAt: number }> { this.cleanup(); return [...this.records].filter(([, r]) => r.chatId === chatId).map(([id, r]) => ({ id, size: r.size, createdAt: r.createdAt })) }
  delete(chatId: string, id: string): boolean { this.cleanup(); const r = this.records.get(id); return !!r && r.chatId === chatId && this.records.delete(id) }
}

function jsonBounded(value: unknown, limit = CODE_MODE_LIMITS.bridgeJsonChars): string {
  const s = JSON.stringify(value)
  if (s === undefined) throw new Error('Value is not JSON serializable')
  if (Buffer.byteLength(s, 'utf8') > limit) throw new Error('Bridge JSON size limit exceeded. Pass smaller slices or save large data to a file.')
  return s
}

export async function executeCode(options: ExecuteCodeOptions): Promise<ExecuteCodeResult> {
  const { code } = options
  const externalSignal = options.signal
  const trace: CodeTraceEntry[] = []
  const fail = (error: string): ExecuteCodeResult => ({ success: false, output: '', error, ...(trace.length ? { trace } : {}) })
  if (typeof code !== 'string' || code.length > CODE_MODE_LIMITS.codeChars) return fail(`Code exceeds ${CODE_MODE_LIMITS.codeChars.toLocaleString('en-US')} character limit`)
  if (externalSignal?.aborted) return fail('Execution aborted')
  const transpiled = ts.transpileModule(`async function __user_main__(){\n${code}\n}\n__user_main__()`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None, strict: true, noEmitOnError: true },
    reportDiagnostics: true,
  })
  const fatal = (transpiled.diagnostics ?? []).filter(d => d.category === ts.DiagnosticCategory.Error)
  if (fatal.length) return fail(`TypeScript compile error: ${fatal.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('; ')}`)
  const module = await getQuickJS()
  if (externalSignal?.aborted) return fail('Execution aborted')
  const now = () => performance.now()
  const startedAt = now()
  const guestBudgetMs = Math.max(1, options.timeoutMs ?? CODE_MODE_LIMITS.timeoutMs)
  const baseWallBudgetMs = Math.max(1, options.wallTimeoutMs ?? CODE_MODE_LIMITS.wallTimeoutMs)
  const maxHostWaitMs = options.mcpWaitBudgetMs ?? MCP_WAIT_BUDGET_MS
  const executionController = new AbortController()
  let wake: (() => void) | undefined
  const forwardAbort = (): void => { executionController.abort(); wake?.() }
  externalSignal?.addEventListener('abort', forwardAbort, { once: true })
  const signal = executionController.signal
  const maxCalls = CODE_MODE_LIMITS.toolCalls
  let calls = 0, inFlight = 0
  let active = true
  let guestDeadline = Infinity
  let guestTimeLeft = guestBudgetMs
  let hostWaitMs = 0
  let hostSince = 0
  let hostInFlight = 0
  let bridgeError: string | undefined
  const wallTimeLeft = (time: number): number => startedAt + baseWallBudgetMs
    + Math.min(maxHostWaitMs, hostWaitMs + (hostInFlight ? time - hostSince : 0)) - time
  const executionError = (): string | undefined => {
    if (externalSignal?.aborted) return 'Execution aborted'
    const time = now()
    if (wallTimeLeft(time) <= 0) return 'Execution exceeded its wall-clock limit'
    if (time >= guestDeadline || guestTimeLeft <= 0) return 'Execution timed out'
    return undefined
  }
  const runGuest = <T>(run: () => T): T => {
    const start = now()
    guestDeadline = start + guestTimeLeft
    try { return run() }
    finally { guestTimeLeft -= now() - start; guestDeadline = Infinity }
  }
  const deferreds = new Set<QuickJSDeferredPromise>()
  // emitTrace — только отдать запись наверх (UI), не трогая итоговый массив;
  // pushTrace — добавить в итоговый trace и сразу же отдать наверх.
  const emitTrace = (entry: CodeTraceEntry): void => {
    try { options.onTrace?.(entry) } catch { /* instrumentation must not break execution */ }
  }
  const pushTrace = (entry: CodeTraceEntry): void => {
    if (trace.length < CODE_MODE_LIMITS.traceEntries) trace.push(entry)
    emitTrace(entry)
  }
  const runtime = module.newRuntime()
  runtime.setMemoryLimit(CODE_MODE_LIMITS.memoryBytes)
  runtime.setMaxStackSize(1024 * 1024)
  runtime.setInterruptHandler(() => !!executionError())
  const ctx = runtime.newContext()

  // Queue instead of rejecting parallel bursts: Promise.all over many calls
  // runs up to CODE_MODE_LIMITS.parallelCalls concurrently and finishes the rest.
  const pendingQueue: Array<() => void> = []
  const runOrEnqueue = (task: () => void): void => {
    if (inFlight < CODE_MODE_LIMITS.parallelCalls) startTask(task)
    else pendingQueue.push(task)
  }
  const startTask = (task: () => void): void => {
    inFlight++
    void Promise.resolve().then(task).catch(error => {
      bridgeError = errText(error)
    }).finally(() => {
      inFlight--
      const next = pendingQueue.shift()
      if (next && active && !signal.aborted) runOrEnqueue(next)
      wake?.()
    })
  }

  let promise: QuickJSHandle | undefined
  try {
    const bridge = ctx.newFunction('__bridge', (nameHandle, argsHandle) => {
      const name = ctx.getString(nameHandle)
      let args: unknown
      try { args = JSON.parse(ctx.getString(argsHandle)) } catch {
        return ctx.newString(JSON.stringify({ success: false, output: '', error: 'Invalid bridge arguments', errorCode: 'INVALID_ARGS', executed: false }))
      }
      let error: string | undefined
      try { jsonBounded(args) } catch (e) { error = errText(e) }
      if (!error && FORBIDDEN.has(name)) error = 'Recursive Code Mode execution is denied'
      const isFetchOp = name === '__http_fetch'
      const artifactOp = name.startsWith('__artifact_')
      const internalOp = artifactOp || isFetchOp
      if (!error && isFetchOp && !options.fetchUrl) error = 'fetch is not available in this execution context'
      if (!error && artifactOp && !options.chatId) error = 'Artifacts require a chatId'
      if (!error && artifactOp && !options.artifacts) error = 'Artifact store is not configured'
      if (!error && !internalOp && (calls >= maxCalls)) error = `Tool call limit (${maxCalls}) exceeded for one script. Split the work into batches.`
      if (error) return ctx.newString(JSON.stringify({ success: false, output: '', error, errorCode: 'BRIDGE_LIMIT', executed: false }))

      if (!artifactOp) calls++
      const deferred = ctx.newPromise()
      deferreds.add(deferred)
      const traceEntry: CodeTraceEntry = {
        id: `tr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        name: isFetchOp ? 'fetch' : name,
        args: options.sanitizeTrace ? options.sanitizeTrace(isFetchOp ? { ...(args as object), body: undefined } : args) : args,
        result: '',
        status: 'running',
      }
      pushTrace(traceEntry)
      const settle = (value: CodeToolResult): void => {
        if (!active) return
        const status: 'success' | 'failure' = value?.success ? 'success' : 'failure'
        const fullOutput = String(value?.output ?? '')
        const errMessage = value?.error ? String(value.error) : undefined
        // Never silently destroy the tail of an answer: if it exceeds what fits
        // on the bridge, retain the complete text for read_mcp_result.
        const needsRetention = fullOutput.length > CODE_MODE_LIMITS.outputChars
          || Buffer.byteLength(fullOutput, 'utf8') > CODE_MODE_LIMITS.bridgeJsonChars * 0.85
        const saved = needsRetention && options.saveResult ? options.saveResult(name, fullOutput) : undefined
        const inlineOutput = saved
          ? fullOutput.slice(0, Math.min(CODE_MODE_LIMITS.outputChars, 120_000))
          : fullOutput.slice(0, CODE_MODE_LIMITS.outputChars)
        const truncated = inlineOutput.length < fullOutput.length
        const bounded: Record<string, unknown> = {
          success: !!value?.success,
          output: inlineOutput,
          ...(errMessage ? { error: errMessage.slice(0, 100_000) } : {}),
          ...(truncated ? { truncated: true, chars: fullOutput.length } : {}),
        }
        if (saved) {
          bounded.result_id = saved.resultId
          bounded.read_with = saved.readWith
          bounded.note = `Full output (${fullOutput.length} chars) is saved. Read remaining parts with tools.call('${saved.readWith}', { result_id: "${saved.resultId}", offset: ${inlineOutput.length}, limit: 6000 }).`
        }
        if (typeof value?.errorCode === 'string') bounded.errorCode = value.errorCode
        if (typeof value?.note === 'string') bounded.note = value.note
        if (value?.executed === false) bounded.executed = false
        if (typeof value?.diff === 'string' && value.diff) bounded.diff = value.diff.slice(0, 20_000)

        traceEntry.result = (bounded.output ? String(bounded.output) : errMessage || '').slice(0, 1000)
        traceEntry.status = status
        if (typeof value?.diff === 'string' && value.diff) traceEntry.diff = value.diff.slice(0, 8_000)
        emitTrace(traceEntry)

        let text = JSON.stringify(bounded)
        if (Buffer.byteLength(text, 'utf8') > CODE_MODE_LIMITS.bridgeJsonChars) {
          // Last-resort shrink for a single huge string field, keeping result_id.
          const shrink = fullOutput.slice(0, 200_000)
          text = JSON.stringify({ ...bounded, output: shrink, truncated: true, chars: fullOutput.length })
        }
        ctx.newString(text).consume(deferred.resolve)
      }

      const longOp = isLongHostOp(name)
      let completed = false
      const finish = (value: CodeToolResult): void => {
        if (completed) return
        completed = true
        try { settle(value) }
        finally {
          if (longOp && --hostInFlight === 0) hostWaitMs += now() - hostSince
          if (deferreds.delete(deferred)) { try { deferred.dispose() } catch { /* runtime teardown */ } }
          wake?.()
        }
      }
      if (longOp) {
        hostInFlight++
        if (hostInFlight === 1) hostSince = now()
      }
      runOrEnqueue(async () => {
        if (!active || signal.aborted) {
          finish({ success: false, output: '', error: 'Execution aborted before the call started.', errorCode: 'ABORTED', executed: false })
          return
        }
        let result: CodeToolResult
        try {
          if (artifactOp) {
            const store = options.artifacts!
            const payload = args as { id?: string }
            if (name === '__artifact_save') result = { success: true, output: store.save(options.chatId!, args) }
            else if (name === '__artifact_load') { const v = store.load(options.chatId!, payload.id ?? ''); result = v === undefined ? { success: false, output: '', error: 'Artifact not found' } : { success: true, output: JSON.stringify(v) } }
            else if (name === '__artifact_list') result = { success: true, output: JSON.stringify(store.list(options.chatId!)) }
            else { const removed = store.delete(options.chatId!, payload.id ?? ''); result = { success: removed, output: String(removed) } }
          } else if (isFetchOp) {
            result = await options.fetchUrl!(args as HttpFetchRequest, signal)
          } else {
            result = await options.callTool(name, args, signal)
          }
        } catch (e) {
          result = { success: false, output: '', error: `Tool "${name}" threw an exception: ${errText(e)}` }
        }
        finish(result)
      })
      return deferred.handle
    })
    ctx.setProp(ctx.global, '__bridge', bridge)
    bridge.dispose()
    const bootstrap = `
      const bridge = (name, args) => Promise.resolve(__bridge(name, JSON.stringify(args ?? null))).then(JSON.parse);
      globalThis.tools = new Proxy(Object.create(null), { get: (_, name) => name === 'call' ? (n,a) => bridge(String(n), a) : (a) => bridge(String(name), a) });
      globalThis.fetch = async (url, init = {}) => {
        const target = typeof url === 'string' ? url : String((url && url.url) || url);
        const req = { url: target, method: init.method, headers: init.headers, body: typeof init.body === 'string' ? init.body : (init.body != null ? String(init.body) : undefined), timeoutMs: init.timeoutMs };
        const r = await bridge('__http_fetch', req);
        if (!r.output) throw new Error(r.error || 'fetch failed');
        const p = JSON.parse(r.output);
        return {
          ok: !!p.ok, status: p.status, statusText: p.statusText, url: p.url,
          headers: p.headers, truncated: !!p.truncated, bytes: p.bytes,
          async text() { return p.body; },
          async json() { try { return JSON.parse(p.body); } catch (e) { throw new Error('fetch response is not valid JSON (HTTP ' + p.status + '): ' + p.body.slice(0, 300)); } },
        };
      };
      globalThis.artifacts = Object.freeze({
        save: async (value) => { const r = await bridge('__artifact_save', value); if (!r.success) throw Error(r.error); return r.output; },
        load: async (id) => { const r = await bridge('__artifact_load', {id}); if (!r.success) throw Error(r.error); return JSON.parse(r.output); },
        list: async () => { const r = await bridge('__artifact_list', null); if (!r.success) throw Error(r.error); return JSON.parse(r.output); },
        delete: async (id) => { const r = await bridge('__artifact_delete', {id}); if (!r.success) throw Error(r.error); return r.output === 'true'; }
      });
      globalThis.console = Object.freeze({
        log: (...args) => globalThis.__logs.push(args.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')),
        warn: (...args) => globalThis.__logs.push(args.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')),
        error: (...args) => globalThis.__logs.push(args.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '))
      });
      globalThis.__logs = [];
      globalThis.global = undefined; globalThis.process = undefined; globalThis.require = undefined; globalThis.module = undefined; globalThis.Buffer = undefined; globalThis.XMLHttpRequest = undefined; globalThis.WebSocket = undefined;
    `
    const init = ctx.evalCode(bootstrap)
    if (init.error) { const text = ctx.dump(init.error); init.error.dispose(); return fail(String(text)) }
    init.value.dispose()
    const result = runGuest(() => ctx.evalCode(transpiled.outputText, 'code-mode.ts'))
    if (result.error) { const text = ctx.dump(result.error); result.error.dispose(); return fail(executionError() ?? String(text)) }
    promise = result.value
    while (true) {
      const executionFailure = executionError() ?? bridgeError
      if (executionFailure) return fail(executionFailure)
      const state = ctx.getPromiseState(promise)
      if (state.type === 'fulfilled') {
        const output = ctx.dump(state.value)
        if (state.value !== promise) state.value.dispose()
        const logsHandle = ctx.getProp(ctx.global, '__logs')
        const logs = ctx.dump(logsHandle); logsHandle.dispose()
        const fullText = [Array.isArray(logs) ? logs.join('\n') : '', output === undefined ? '' : typeof output === 'string' ? output : JSON.stringify(output)].filter(Boolean).join('\n')
        let text = fullText
        const extra: Record<string, unknown> = {}
        if (fullText.length > CODE_MODE_LIMITS.finalOutputChars) {
          const saved = options.saveResult?.('execute_code', fullText)
          if (saved) {
            text = `${fullText.slice(0, CODE_MODE_LIMITS.finalOutputChars)}\n\n[Output truncated for inline view: ${fullText.length} chars total. Read remaining parts without re-running the script with read_mcp_result({ result_id: "${saved.resultId}", offset: ${CODE_MODE_LIMITS.finalOutputChars}, limit: 6000 }) — or from inside Code Mode via tools.call('read_mcp_result', { result_id: "${saved.resultId}", offset, limit }).]`
            extra.result_id = saved.resultId
            extra.read_with = saved.readWith
            extra.truncated = true
            extra.chars = fullText.length
          } else {
            text = fullText.slice(0, CODE_MODE_LIMITS.finalOutputChars)
          }
        }
        return { success: true, output: text, ...extra, ...(trace.length ? { trace } : {}) }
      }
      if (state.type === 'rejected') { const message = ctx.dump(state.error); state.error.dispose(); return fail(errText(message)) }
      // Draining pending jobs runs guest promise reactions — that's CPU work
      // inside QuickJS, so it consumes the guest budget (not host waiting).
      const jobs = runGuest(() => runtime.executePendingJobs())
      if (jobs.error) { const message = ctx.dump(jobs.error); jobs.error.dispose(); return fail(executionError() ?? errText(message)) }
      if (jobs.value) continue
      const time = now()
      const wallLeft = wallTimeLeft(time)
      // While calls are still queued or running long host operations, the guest
      // loop sleeps until the next completion or the extended deadline.
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => wake?.(), Math.max(10, Math.min(60_000, wallLeft)))
        wake = () => { clearTimeout(timer); wake = undefined; resolve() }
      })
    }
  } catch (e) {
    return fail(executionError() ?? errText(e))
  } finally {
    active = false
    for (const entry of trace) {
      if (entry.status !== 'running') continue
      entry.status = 'failure'
      if (!entry.result) entry.result = 'Вызов не завершён'
      emitTrace(entry)
    }
    executionController.abort()
    externalSignal?.removeEventListener('abort', forwardAbort)
    promise?.dispose()
    for (const d of deferreds) { try { d.dispose() } catch { /* pending promises are reclaimed with the isolated runtime */ } }
    deferreds.clear()
    try { ctx.dispose() } catch { /* WASM teardown must not mask execution result */ }
    try { runtime.dispose() } catch { /* abort may leave inaccessible guest jobs; module is isolated */ }
  }
}

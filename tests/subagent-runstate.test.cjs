/* eslint-disable @typescript-eslint/no-require-imports -- Load TS module directly for unit tests. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const ts = require('typescript')

function loadRunState() {
  const source = readFileSync(join(__dirname, '../src/core/agent/subagentRunState.ts'), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  new Function('require', 'exports', js)(() => ({}), exports)
  return exports
}

const { SubagentRunState, normalizeWorkerIterations } = loadRunState()

const call = (name, extra = {}) => ({ type: 'tool_call', toolName: name, toolArgs: { q: 1 }, content: name, callId: `call-${name}`, serverName: 'fs', ...extra })
const result = (name, extra = {}) => ({ type: 'tool_result', toolName: name, content: `out-${name}`, success: true, callId: `call-${name}`, ...extra })

test('thinking не склеивается: каждый раунд — отдельная итерация со своим рассуждением', () => {
  const s = new SubagentRunState()
  s.onThinkingToken('думаю раз')
  s.onThinkingDone(1200)
  s.onToolCallPending({ type: 'tool_call_pending', toolName: 'search_code', content: 'search_code', callId: 'pending-1' })
  s.onToolCall(call('search_code', { pendingCallId: 'pending-1' }))
  s.onToolResult(result('search_code'))
  s.onThinkingToken('думаю два')
  s.onThinkingDone(800)
  s.onToolCall(call('read_file', { callId: 'call-read', pendingCallId: 'pending-2' }))
  s.onToolResult(result('read_file', { callId: 'call-read' }))
  s.onText('Готовый ответ')

  assert.equal(s.iterations.length, 2, 'два раунда → две итерации, а не один общий блок')
  assert.equal(s.iterations[0].thinking, 'думаю раз')
  assert.equal(s.iterations[0].thinkingMs, 1200)
  assert.equal(s.iterations[1].thinking, 'думаю два')
  assert.equal(s.iterations[1].thinkingMs, 800)
  assert.equal(s.iterations[0].steps.length, 2, 'call + result в первой итерации')
  assert.equal(s.iterations[1].steps.length, 2)
  // Текущее рассуждение обнулено после коммита итерации.
  assert.equal(s.thinking, '')
  assert.equal(s.pendingText, 'Готовый ответ')
})

test('tool_call_pending заменяется настоящим вызовом in-place (callId/pendingCallId)', () => {
  const s = new SubagentRunState()
  s.onToolCallPending({ type: 'tool_call_pending', toolName: 'read_file', content: 'read_file', callId: 'pending-7' })
  assert.equal(s.iterations.length, 1)
  assert.equal(s.iterations[0].steps.length, 1)
  assert.equal(s.iterations[0].steps[0].pending, true)
  const pendingId = s.iterations[0].steps[0].id

  s.onToolCall(call('read_file', { callId: 'call-7', pendingCallId: 'pending-7', toolArgs: { path: 'a.ts' } }))
  assert.equal(s.iterations.length, 1, 'никакой второй итерации')
  assert.equal(s.iterations[0].steps.length, 1, 'pending-карточка заменена, а не дописана')
  assert.equal(s.iterations[0].steps[0].id, pendingId, 'UI-идентичность карточки сохранена')
  assert.equal(s.iterations[0].steps[0].pending, undefined)
  assert.equal(s.iterations[0].steps[0].callId, 'call-7')
  assert.deepEqual(s.iterations[0].steps[0].toolArgs, { path: 'a.ts' })
})

test('fallback-матчинг pending по toolName, если pendingCallId не совпал', () => {
  const s = new SubagentRunState()
  s.onToolCallPending({ type: 'tool_call_pending', toolName: 'search_code', content: 'search_code', callId: 'pending-x' })
  s.onToolCall(call('search_code', { callId: 'call-x', pendingCallId: 'pending-other' }))
  assert.equal(s.iterations[0].steps.length, 1)
  assert.equal(s.iterations[0].steps[0].pending, undefined)
})

test('tool_result привязывается к своей итерации по callId (параллельные тулы)', () => {
  const s = new SubagentRunState()
  s.onToolCall(call('read_file', { callId: 'c1' }))
  s.onToolCall(call('search_code', { callId: 'c2' }))
  s.onToolResult(result('search_code', { callId: 'c2' }))
  s.onToolResult(result('read_file', { callId: 'c1' }))
  assert.equal(s.iterations.length, 1)
  const steps = s.iterations[0].steps
  assert.equal(steps.length, 4)
  // Результат остался в той же итерации (не появилось осиротевших итераций).
  assert.equal(steps[2].callId, 'c2')
  assert.equal(steps[3].callId, 'c1')
})

test('orphan-результат без пары не теряется', () => {
  const s = new SubagentRunState()
  s.onToolResult(result('mcp__x__tool', { callId: 'c9' }))
  assert.equal(s.iterations.length, 1)
  assert.equal(s.iterations[0].steps.length, 2)
  assert.equal(s.iterations[0].steps[0].type, 'tool_call')
  assert.equal(s.iterations[0].steps[1].type, 'tool_result')
})

test('tool_result_update правит результат по callId, не добавляя шагов', () => {
  const s = new SubagentRunState()
  s.onToolCall(call('analyze_image', { callId: 'v1' }))
  s.onToolResult(result('analyze_image', { callId: 'v1', visualAnalysis: { status: 'pending' } }))
  const before = s.iterations[0].steps.length
  s.onToolResultUpdate({ type: 'tool_result_update', toolName: 'analyze_image', callId: 'v1', content: '', visualAnalysis: { status: 'responded', findings: 'кот' }, success: true })
  assert.equal(s.iterations[0].steps.length, before)
  assert.deepEqual(s.iterations[0].steps[1].visualAnalysis, { status: 'responded', findings: 'кот' })
})

test('текст перед новым тулом становится textBefore новой итерации', () => {
  const s = new SubagentRunState()
  s.onToolCall(call('search_code'))
  s.onToolResult(result('search_code'))
  s.onText('Нашёл файл, теперь читаю.')
  s.onToolCall(call('read_file', { callId: 'c-r' }))
  assert.equal(s.iterations.length, 2)
  assert.equal(s.iterations[1].textBefore, 'Нашёл файл, теперь читаю.')
  assert.equal(s.pendingText, '')
})

test('done-итерации воркера перезаписывают живое состояние (включая хвостовой ответ)', () => {
  const s = new SubagentRunState()
  s.onThinkingToken('живое')
  s.onToolCall(call('search_code'))
  s.onToolResult(result('search_code'))
  s.onText('хвост')
  s.applyWorkerIterations([
    {
      textBefore: 'план',
      thinking: 'раунд 1',
      thinkingMs: 500,
      steps: [
        { id: 'a', type: 'tool_call', toolName: 'search_code', content: 'search_code', callId: 'c1', timestamp: 1 },
        { id: 'b', type: 'tool_result', toolName: 'search_code', content: 'ok', success: true, callId: 'c1', timestamp: 2 },
      ],
    },
    { textBefore: 'Итог', thinking: 'раунд 2', thinkingMs: 300, steps: [] },
  ])
  assert.equal(s.iterations.length, 2)
  assert.equal(s.iterations[0].thinking, 'раунд 1')
  assert.equal(s.pendingText, '')
  assert.equal(s.thinking, '')
  assert.equal(s.iterations[1].steps.length, 0)
})

test('normalizeWorkerIterations отбрасывает мусор и не-тульные шаги', () => {
  const iters = normalizeWorkerIterations([
    null,
    { steps: [] },
    { textBefore: 'x', steps: [{ type: 'thought', content: 't', timestamp: 1 }, { type: 'tool_call', toolName: 'read_file', content: 'read_file', timestamp: 2 }] },
  ])
  assert.equal(iters.length, 1)
  assert.equal(iters[0].steps.length, 1)
  assert.equal(iters[0].steps[0].type, 'tool_call')
  assert.deepEqual(normalizeWorkerIterations(undefined), [])
})

test('settle гасит live-флаги (error/cancel)', () => {
  const s = new SubagentRunState()
  s.onThinkingToken('...')
  assert.equal(s.thinkingLive, true)
  s.settle()
  assert.equal(s.thinkingLive, false)
})

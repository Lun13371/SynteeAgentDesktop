import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { URL } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'

function load(file, deps = {}, env = {}) {
  const source = fs.readFileSync(new URL('../src/' + file + '.ts', import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInNewContext(js, { exports, require: id => deps[id] ?? {}, ...env })
  return exports
}
test('SmartReviewNote: last decision, protected task, next threshold and chat isolation', () => {
  const source = fs.readFileSync(new URL('../src/renderer/src/components/ui/SmartReviewNote.tsx', import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  const deps = {
    react: { useEffect() {}, useState: () => [{ id: 'id', value: { action: 'keep', reason: 'active-files', tokens: 252000, risk: 'high' } }] },
    '../../../../core/context/contextGovernor': governor, '../../utils/compactThresholds': { readCompactPrefs: s => s },
  }
  vm.runInNewContext(js, { React, exports, require: id => deps[id] })
  const render = (chatId, smartAutoCompact = true) => renderToStaticMarkup(React.createElement(exports.default, {
    chatId, limit: 1e6, tokens: 253420, settings: { smartAutoCompact },
  }))
  assert.match(render('id'), /Контекст сохранён.*Файлы ещё нужны.*высокий.*280\s000.*26\s580/)
  assert.doesNotMatch(render('other'), /Файлы ещё нужны/)
  assert.equal(render('id', false), '')
})

const governor = load('core/context/contextGovernor')
const review = load('core/context/smartReview')
const { smartCheckpoint, contextBudget } = governor
const { reviewSmartHistory, protectSmartTools } = review
const u = content => ({ role: 'user', content })
const a = content => ({ role: 'assistant', content })
const tool = (id, path) => [
  { ...a('done'), tool_calls: [{ id, function: { name: 'read_file', arguments: JSON.stringify({ path }) } }] },
  { role: 'tool', name: 'read_file', tool_call_id: id, content: 'X'.repeat(5000) },
]

test('Smart: recheck stages scale, skip crossed stages and end at hard', () => {
  for (const factor of [1, 0.5, 0.1]) {
    const b = contextBudget(1e6 * factor)
    const steps = [0, 200000, 220000, 250000, 280000, 310000, 340000, 370000].map(n => n * factor)
    for (let i = 1; i < steps.length; i++) {
      const point = smartCheckpoint(steps[i] - 1, b)
      assert.equal(point.reached, steps[i - 1])
      assert.equal(point.next, steps[i])
    }
    assert.equal(smartCheckpoint(b.hard - 1, b).next, b.hard)
    assert.equal(smartCheckpoint(b.hard, b).next, null)
  }
  const manual = contextBudget(1e6, { compactAutoTokens: 400000 })
  assert.equal(smartCheckpoint(399999, manual).next, 400000)
  assert.ok(smartCheckpoint(400001, manual).next > 401000)
  assert.equal(smartCheckpoint(800000, contextBudget(1e6, { contextShadow: true })).next, null)
})

test('Smart: linked file, pending plan, pin, failure and unmatched tool pair extend the protected suffix', () => {
  const old = [u('closed'), a('done')]
  const task = [u('read'), ...tool('a', 'lib\\one.ts')]
  const history = [...old, ...task, u('review'), ...tool('b', 'lib/one.ts')]
  const assessment = reviewSmartHistory(history)
  assert.equal(assessment.keepFrom, old.length)
  assert.equal(assessment.reason, 'active-files')
  const view = protectSmartTools(history, assessment)
  assert.equal(view.at(-1).smartKeepExact, true)
  assert.equal(history.at(-1).smartKeepExact, undefined)
  for (const previous of [
    [u('не трогай файл'), a('ok')], [u('plan'), a('[~] fix')], [u('pin'), { ...a('ok'), contextPinned: true }],
    [...task.slice(0, -1), { ...task.at(-1), janitorProtected: true }], task.slice(0, -1),
  ]) assert.equal(reviewSmartHistory([...old, ...previous, u('new'), a('ok')]).keepFrom, old.length)
  assert.equal(reviewSmartHistory([...old, ...task, u('другая задача'), a('ok')]).risk, 'low')
  assert.equal(reviewSmartHistory([...old, ...task, u('Продолжай')]).keepFrom, old.length)
  assert.equal(reviewSmartHistory([...old, { ...u('[CURRENT TASK PLAN]\n[~] fix'), sourceRole: 'assistant' }]).latest, 0)
})

test('ActiveContext: no repeated scan within a stage; steering, new plan and pressure re-evaluate', () => {
  const { ActiveContext } = load('core/context/activeContext', { './contextGovernor': governor, './smartReview': review })
  const ctx = new ActiveContext({ smartAutoCompact: true }, {})
  const messages = [u('task'), ...tool('1', 'a.ts')]
  const run = (estimated, plan = '') => ctx.reviewRound({ messages, snapshot: { limit: 1e6, estimated }, key: 'test' }, plan)
  assert.equal(run(200000).reason, 'current-task')
  assert.equal(run(219999), undefined)
  assert.ok(run(220000))
  assert.ok(run(250000))
  assert.ok(run(280000))
  assert.ok(run(280001, '[ ] test'))
  messages.push(u('continue'))
  assert.ok(run(280002, '[ ] test'))
  assert.equal(run(880000), undefined)
  assert.equal(ctx.scanView(messages), messages)
  const vision = { role: 'user', content: [{ type: 'text', text: 'новая задача' }, { type: 'image_url', image_url: {} }] }
  const agent = new ActiveContext({ smartAutoCompact: true }, {}, vision)
  const active = [u('old'), a('done'), u('<session_context>'), vision, ...tool('vision', 'new.ts'), u('hint')]
  const assessment = agent.reviewRound({ messages: active, snapshot: { limit: 1e6, estimated: 300000 } }, '')
  assert.equal(assessment.latest, 3)
  assert.equal(agent.scanView(active)[5].smartKeepExact, true)
})

// Exercise the real two-stage scheduler with an in-memory store and fake clock.
function scheduler(data = new Map()) {
  const timers = new Set()
  const settings = { smartAutoCompact: true }
  const state = { tokens: 219999, scans: 0, activeRuns: new Map(), activeRunMeta: new Map(), chatQueues: new Map() }
  const store = { get: key => data.get(key), set: (k, v) => data.set(k, v) }
  const api = load('main/ipc/chatCompactRun', {
    electron: { app: { getPath: () => 'fake' } }, './chatShared': state, './compactOps': { compactRuns: new Map() },
    './historyCache': { onHistoryInvalidated: () => () => {} },
    '../../core/context/contextManager': { getContextSettings: () => settings, getCompactThresholds: () => ({ lightAt: 140000, autoAt: 200000 }) },
    '../../core/context/contextGovernor': governor, '../../core/context/smartReview': review,
    '../../core/context/assistantState': { loadAssistantState: () => undefined },
    '../../core/context/lightCompaction': { adaptiveMinSavingsTokens: () => 1000, previewLightToolCleanup: () => {
      state.scans++
      return { available: true, totalTokensSaved: 4000, firstChangeIndex: 0 }
    } },
    '../assistants/bridge': { getAssistantsSettings: () => ({}) }, '../services/usageLedger': { getLastChatCacheUsage: () => ({}) },
    '../../core/tokens/usageTracker': { getModelPriceInfo: () => undefined, estimateMessagesTokens: () => 0 },
    '../../core/logger': { log: () => {} }, './chatContextMeasure': { readContextStore: () => ({}), measureChatContext: async () => ({
      tokens: state.tokens, contextWindow: 1e6, settings, rawHistory: [u('active'), ...tool('2', 'b.ts')],
    }) },
  }, { setTimeout(fn) { timers.add(fn); return fn }, clearTimeout(fn) { timers.delete(fn) } })
  return { api, state, store, timers, async tick() { const fn = [...timers][0]; timers.delete(fn); await fn() } }
}

test('Smart: отказ light по тарифу не блокирует полную проверку, +1 токен на ступени сбрасывает паузу', async () => {
  const { api, state, store } = scheduler()
  const check = () => api.runSmartCompactIfDue(store, 'id', null)
  await check()
  assert.equal(api.lastSmartStatus('id').reason, 'current-task')
  await check()
  assert.equal(state.scans, 1)
  state.tokens++
  await check()
  assert.equal(state.scans, 2)
})

test('Smart: restart restores only pending normal chats; busy queue retries once free', async () => {
  const data = new Map()
  const before = scheduler(data)
  before.api.scheduleSmartCompact(before.store, 'secret', null, { incognito: true })
  before.api.scheduleSmartCompact(before.store, 'sidechat:id', null, {})
  before.api.scheduleSmartCompact(before.store, 'stopped', null, { finishReason: 'stopped' })
  for (let i = 0; i < 2; i++) before.api.scheduleSmartCompact(before.store, 'id', null, {})
  assert.equal(before.timers.size, 1)
  assert.deepEqual([...data.get('pendingSmartReviews')], ['id'])
  const after = scheduler(data)
  after.api.resumeSmartReviews(after.store, () => null)
  after.state.chatQueues.set('id', [{}])
  await after.tick()
  assert.equal(after.state.scans, 0)
  after.state.chatQueues.clear()
  await after.tick()
  assert.equal(after.state.scans, 1)
  assert.equal(after.timers.size, 0)
  assert.equal(data.get('pendingSmartReviews').length, 0)
})

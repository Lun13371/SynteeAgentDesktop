/* global require, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports -- Load AgentManager with Electron/workers replaced by test doubles. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function loadTs(file, deps, extra = []) {
  const source = readFileSync(path.join(__dirname, '..', file), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  new Function('require', 'exports', '__dirname', js)(id => deps[id] ?? {}, exports, __dirname, ...extra)
  return exports
}

const runStateExports = loadTs('src/core/agent/subagentRunState.ts', {})

async function setup(t) {
  const sent = []
  const ipcMain = new EventEmitter()
  const worker = new EventEmitter()
  worker.messages = []
  worker.postMessage = message => worker.messages.push(message)
  worker.terminate = () => Promise.resolve() 
  const deps = {
    electron: { app: { getPath: () => 'user-data' }, ipcMain },
    worker_threads: { Worker: function Worker() { return worker } },
    path,
    '../../core/agent/subagentRunState': runStateExports,
    '../../core/agent/browserWorkerBroker': { attachBrowserWorkerBroker: () => {}, disposeBrowserWorkerBroker: () => {} },
    '../../shared/finalAnswer': { stripFinalMarkers: s => String(s).replace(/<\/?final_answer>/gi, '') },
    '../../core/tools': { getToolSchemas: () => [{ function: { name: 'read_file' } }] },
    '../../core/context/fileReadCache': { getFileCacheSnapshot: () => ({}) },
    '../../core/db/chats': { getChatBrowserMode: () => false },
    '../../core/tokens/gatewayModelsCache': { getGatewayModelsCache: () => [] },
    '../../core/tokens/usageTracker': { exportCalibration: () => ({}) },
    '../../shared/subagent-roles': { getSubagentRole: () => ({ id: 'researcher', allowedTools: [] }), buildSubagentSystemPrompt: () => '' },
    '../../shared/codeNavigationGuidance': { buildSubagentMapGuidance: () => '' },
    '../assistants/bridge': { getAssistantsSettings: () => ({ enabled: false }) },
    '../ipc/chatShared': { confirmCallbacks: new Map(), questionCallbacks: new Map() },
    '../services/gatewayClient': { getGatewayAuthToken: async () => null },
    '../services/codexAuth': { getCodexAccessToken: async () => null, getCodexAccountId: () => null },
    '../services/approvalAllowlist': { persistApprovalGrant: () => {} },
    './NotificationManager': { getNotificationManager: () => ({ push: () => {} }) },
  }
  const { agentManager: manager } = loadTs('src/main/managers/AgentManager.ts', deps)
  manager.persist = () => {}
  manager.persistNow = () => {}
  manager.store = { get: (_key, fallback) => fallback }
  manager.broadcast = (channel, payload) => sent.push([channel, payload])
  manager.registerWindowGetter(() => null)
  const record = { id: 'sub', parentId: 'm1', chatId: 'chat', task: 'test', role: 'researcher', status: 'pending', steps: [], result: '', summary: '' }
  manager.agents.set(record.id, record)
  const run = manager._runWorker(record, {}, { workdir: 'C:/proj' })
  await new Promise(resolve => setImmediate(resolve))
  // Снимаем 60-минутный watchdog воркера — иначе процесс теста не завершится.
  t.after(() => {
    manager.resolvers.get('sub')?.({ summary: '' })
    manager.resolvers.delete('sub')
  })
  // Стартовый agent:update (status='running') уже отправлен — дальше считаем
  // только то, что прилетит по ходу событий.
  const updatesAtStart = sent.filter(([channel]) => channel === 'agent:update').length
  return { manager, worker, record, sent, run, updatesAtStart }
}

const msg = (type, payload) => ({ type, chatId: 'subagent:sub', msgId: 'sub', ...payload })

test('thinking стримится лёгким agent:stream, а не полным record на каждый токен', async t => {
  const { worker, sent, updatesAtStart } = await setup(t)
  worker.emit('message', msg('thinking_token', { token: 'думаю' }))
  worker.emit('message', msg('thinking_token', { token: ' дальше' }))
  const streams = () => sent.filter(([channel]) => channel === 'agent:stream')
  assert.equal(streams().length, 1, 'второй токен в окне троттлинга ждёт trailing-флеша, а не шлёт второй кадр')
  assert.equal(streams()[0][1].isThinkingLive, true)
  assert.equal(streams()[0][1].phase, 'thinking')
  assert.equal(streams()[0][1].steps, undefined, 'стрим-патч не тащит steps/iterations')

  // Trailing-флеш доносит последний токен, не потеряв его.
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(streams().length, 2)
  assert.equal(streams()[1][1].thinking, 'думаю дальше')
  assert.equal(
    sent.filter(([channel]) => channel === 'agent:update').length - updatesAtStart,
    0,
    'полный record на токен не уходит',
  )
})

test('рассуждения раундов не склеиваются: каждое остаётся в своей итерации', async t => {
  const { worker, record } = await setup(t)
  worker.emit('message', msg('thinking_token', { token: 'раунд 1' }))
  worker.emit('message', msg('thinking_done', { thinkingMs: 900 }))
  worker.emit('message', msg('step', { step: { type: 'tool_call_pending', toolName: 'read_file', content: 'read_file', callId: 'pending-1' } }))
  worker.emit('message', msg('step', { step: { type: 'tool_call', toolName: 'read_file', content: 'read_file', callId: 'call-1', pendingCallId: 'pending-1', toolArgs: { path: 'a.ts' } } }))
  worker.emit('message', msg('step', { step: { type: 'tool_result', toolName: 'read_file', content: 'ok', success: true, callId: 'call-1' } }))
  assert.equal(record.thinking, undefined, 'после коммита итерации текущее рассуждение обнулено')
  assert.equal(record.iterations.length, 1)
  assert.equal(record.iterations[0].thinking, 'раунд 1')
  assert.equal(record.iterations[0].thinkingMs, 900)
  assert.equal(record.iterations[0].steps.length, 2, 'pending-карточка заменена реальным вызовом, а не продублирована')

  worker.emit('message', msg('thinking_token', { token: 'раунд 2' }))
  worker.emit('message', msg('thinking_done', { thinkingMs: 400 }))
  worker.emit('message', msg('step', { step: { type: 'tool_call', toolName: 'read_file', content: 'read_file', callId: 'call-2', toolArgs: { path: 'b.ts' } } }))
  worker.emit('message', msg('step', { step: { type: 'tool_result', toolName: 'read_file', content: 'ok2', success: true, callId: 'call-2' } }))

  assert.equal(record.iterations.length, 2)
  assert.equal(record.iterations[1].thinking, 'раунд 2')
  assert.equal(record.iterations[1].thinkingMs, 400)
  // Плоский steps[] (для inline-карточки в чате) продолжает пополняться.
  assert.equal(record.steps.filter(s => s.type === 'tool_call').length, 2)
})

test('done: итерации воркера становятся ходом работы, статус и live-флаги гаснут', async t => {
  const { worker, record, sent } = await setup(t)
  worker.emit('message', msg('thinking_token', { token: 'живое' }))
  worker.emit('message', msg('step', { step: { type: 'tool_call', toolName: 'read_file', content: 'read_file', callId: 'call-1' } }))
  worker.emit('message', msg('token', { token: 'частичный текст' }))
  worker.emit('message', msg('done', {
    fullText: 'частичный текст',
    thinkingText: 'всё рассуждение',
    thinkingMs: 1500,
    agentSummary: undefined,
    collectedIters: [
      {
        textBefore: '',
        thinking: 'раунд 1',
        thinkingMs: 1000,
        steps: [
          { id: 'a', type: 'tool_call', toolName: 'read_file', content: 'read_file', callId: 'call-1', timestamp: 1 },
          { id: 'b', type: 'tool_result', toolName: 'read_file', content: 'ok', success: true, callId: 'call-1', timestamp: 2 },
        ],
      },
      { textBefore: 'Финальный ответ', thinking: 'раунд 2', thinkingMs: 500, steps: [] },
    ],
  }))
  assert.equal(record.status, 'done')
  assert.equal(record.iterations.length, 2)
  assert.equal(record.iterations[0].thinking, 'раунд 1')
  assert.equal(record.iterations[1].textBefore, 'Финальный ответ')
  assert.equal(record.pendingText, undefined)
  assert.equal(record.isThinkingLive, undefined)
  assert.equal(record.result, 'частичный текст')
  // Финальный апдейт — полный record, чтобы панель/карточка чата его увидели.
  const last = sent.filter(([channel]) => channel === 'agent:update').at(-1)
  assert.ok(last, 'финальный agent:update отправлен')
  assert.equal(last[1].iterations.length, 2)
})

test('отмена гасит live-рассуждение и сохраняет собранный ход работы', async t => {
  const { manager, worker, record } = await setup(t)
  worker.emit('message', msg('thinking_token', { token: 'думаю' }))
  manager.cancel('sub')
  assert.equal(record.status, 'cancelled')
  assert.equal(record.isThinkingLive, undefined)
})

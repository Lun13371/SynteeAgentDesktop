/* global require, __dirname, setImmediate, AbortController */
/* eslint-disable @typescript-eslint/no-require-imports -- Load AgentManager with Electron and workers replaced by test doubles. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function loadSource(file, deps) {
  const source = readFileSync(path.join(__dirname, '..', file), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  new Function('require', 'exports', '__dirname', js)(id => deps[id] ?? {}, exports, __dirname)
  return exports
}

// Run-state «хода работы» суб-агента — реальный модуль (AgentManager создаёт
// его как значение: new SubagentRunState()).
let _runStateExports
function loadRunState() {
  if (!_runStateExports) {
    _runStateExports = {}
    new Function('require', 'exports', ts.transpileModule(
      readFileSync(path.join(__dirname, '../src/core/agent/subagentRunState.ts'), 'utf8'),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
    ).outputText)(() => ({}), _runStateExports)
  }
  return _runStateExports
}

async function setup(t, windowGetter, extraDeps = {}) {
  const ipcMain = new EventEmitter()
  const confirmCallbacks = new Map()
  const questionCallbacks = new Map()
  const notifications = []
  const grants = []
  const worker = new EventEmitter()
  worker.messages = []
  worker.postMessage = message => worker.messages.push(message)
  function Worker() { return worker }
  const deps = {
    electron: { app: { getPath: () => 'user-data' }, ipcMain },
    worker_threads: { Worker },
    path,
    '../../core/agent/subagentRunState': loadRunState(),
    '../../core/agent/browserWorkerBroker': { attachBrowserWorkerBroker: () => {} },
    '../../core/tools': { getToolSchemas: () => ['read_file', 'ask_user', 'update_working_memory', 'update_todo'].map(name => ({ function: { name } })) },
    '../../core/context/fileReadCache': { getFileCacheSnapshot: () => ({}) },
    '../../core/db/chats': { getChatBrowserMode: () => false },
    '../../core/tokens/gatewayModelsCache': { getGatewayModelsCache: () => [] },
    '../../core/tokens/usageTracker': { exportCalibration: () => ({}) },
    '../../shared/subagent-roles': { getSubagentRole: () => ({ allowedTools: [] }), buildSubagentSystemPrompt: () => '' },
    '../../shared/codeNavigationGuidance': { buildSubagentMapGuidance: () => '' },
    '../assistants/bridge': { getAssistantsSettings: () => ({ enabled: false }) },
    '../ipc/chatShared': { confirmCallbacks, questionCallbacks },
    '../services/gatewayClient': { getGatewayAuthToken: async () => null },
    '../services/codexAuth': { getCodexAccessToken: async () => null, getCodexAccountId: () => null },
    '../services/approvalAllowlist': { persistApprovalGrant: (_store, grant) => { grants.push(grant) } },
    './NotificationManager': { getNotificationManager: () => ({ push: n => notifications.push(n) }) },
  }
  const { agentManager: manager } = loadSource('src/main/managers/AgentManager.ts', { ...deps, ...extraDeps })
  manager.persist = () => {}
  manager.broadcast = () => {}
  manager.store = { get: (_key, fallback) => fallback }
  manager.registerWindowGetter(windowGetter)
  const run = manager._runWorker({ id: 'sub', chatId: 'parent', task: 'test', role: 'implementer', status: 'pending' }, {})
  await Promise.race([new Promise(resolve => setImmediate(resolve)), run])
  t.after(() => manager.resolvers.get('sub')?.({ summary: '' }))
  assert.ok(worker)
  return { worker, ipcMain, confirmCallbacks, questionCallbacks, notifications, grants }
}

const confirmRequest = { type: 'confirm', reqId: 'c', toolName: 'write_file', args: {} }
const questionRequest = { type: 'question', reqId: 'q', questions: [{ id: 'one', question: 'Continue?' }] }
const liveWindow = (send, overrides = {}) => ({
  isDestroyed: () => false,
  webContents: { isDestroyed: () => false, isCrashed: () => false, send, ...overrides },
})

for (const [label, getWindow] of [
  ['missing window', () => null],
  ['destroyed window', () => ({ isDestroyed: () => true })],
  ['destroyed webContents', () => liveWindow(assert.fail, { isDestroyed: () => true })],
  ['crashed webContents', () => liveWindow(assert.fail, { isCrashed: () => true })],
  ['send throws', () => liveWindow(() => { throw new Error('renderer closed') })],
]) {
  test(`${label} immediately denies confirmation and errors the question`, async t => {
    const { worker, ipcMain, confirmCallbacks, questionCallbacks, notifications, grants } = await setup(t, getWindow)
    worker.emit('message', confirmRequest)
    worker.emit('message', questionRequest)
    const [, confirm, question] = worker.messages
    assert.equal(worker.messages.length, 3)
    assert.deepEqual(confirm, { type: 'confirm_reply', replyId: 'confirm-reply-c', approved: false })
    assert.equal(question.type, 'question_reply')
    assert.equal(question.replyId, 'question-reply-q')
    assert.match(question.error, /ask_user.*no live chat window/)
    assert.equal(confirmCallbacks.size + questionCallbacks.size, 0)
    assert.deepEqual(ipcMain.eventNames(), [])
    assert.deepEqual(notifications, [])
    assert.deepEqual(grants, [])
  })
}

test('live prompts still deliver and reply through IPC or notification callbacks', async t => {
  const sent = []
  const { worker, ipcMain, confirmCallbacks, questionCallbacks, notifications } = await setup(t, () => [liveWindow((...args) => sent.push(args))])
  worker.emit('message', confirmRequest)
  worker.emit('message', questionRequest)
  assert.deepEqual(sent.map(([channel]) => channel), ['agent:confirm', 'agent:question'])
  assert.deepEqual(notifications.map(n => n.reqId), ['c', 'q'])
  assert.equal(worker.messages.length, 1)
  confirmCallbacks.get('c')(true)
  const answers = [{ questionId: 'one', answer: 'yes' }]
  ipcMain.emit('agent:question:response:q', {}, answers)
  const [, confirm, question] = worker.messages
  assert.equal(confirm.approved, true)
  assert.deepEqual(question, { type: 'question_reply', replyId: 'question-reply-q', answers })
  assert.equal(confirmCallbacks.size + questionCallbacks.size, 0)
  assert.deepEqual(ipcMain.eventNames(), [])
})

test('implementer worker does not advertise parent working-memory or todo mutations', async t => {
  const { worker } = await setup(t, () => null)
  assert.deepEqual(worker.messages[0].toolSchemas.map(schema => schema.function.name), ['read_file', 'ask_user'])
})

const skill = {
  id: 'project::p::demo', name: 'demo', source: 'project', description: 'Project demo',
  filePath: path.join('demo', '.syntee', 'skills', 'demo.md'), instructions: 'Project-specific instructions',
  state: { enabled: true },
}
const workdir = path.resolve('demo')

function extensionDeps(getChatWorkdirContext) {
  const { extensionToolReply } = loadSource('src/main/ipc/extensionTools.ts', {
    path,
    '../../core/db': { getChatWorkdirContext, getAllProjects: () => [{ id: 'p', workdir }] },
    '../../core/skills/skillManager': { getSkillManager: () => ({ getAllWithState: context => {
      assert.deepEqual(context, { projectWorkdir: workdir, projectId: 'p' })
      return [skill]
    } }) },
    '../../core/skills/skillSearch': loadSource('src/core/skills/skillSearch.ts', {}),
    '../../core/skills/skillInstructions': loadSource('src/core/skills/skillInstructions.ts', { path }),
    '../../core/extensions/catalog': loadSource('src/core/extensions/catalog.ts', {
      './policy': loadSource('src/core/extensions/policy.ts', {}),
    }),
    '../../core/extensions/policy': loadSource('src/core/extensions/policy.ts', {}),
    '../../core/extensions/grants': loadSource('src/core/extensions/grants.ts', {}),
    '../../shared/skillInvocation': loadSource('src/shared/skillInvocation.ts', {}),
  })
  return { '../ipc/extensionTools': { extensionToolReply }, '../../core/logger': { log() {} } }
}

const { requestMainReply } = loadSource('src/main/workers/requestMainReply.ts', { 'node:crypto': require('node:crypto') })

function requestThrough(worker, message) {
  const pending = new Map()
  return requestMainReply(message, pending, request => {
    worker.emit('message', { ...request, chatId: 'subagent:sub' })
    const reply = worker.messages.at(-1)
    pending.get(reply.replyId)?.(reply)
  }, new AbortController().signal, 50)
}

test('subagent RPCs list and read skills in the parent project; unknown RPC replies immediately', async t => {
  const chatIds = []
  const { worker } = await setup(t, () => null, extensionDeps(chatId => {
    chatIds.push(chatId)
    return { workdir }
  }))
  const list = await requestThrough(worker, { type: 'list_extensions', options: { scope: 'skills', query: 'demo' } })
  assert.match(list.report, /project::p::demo/)
  const result = await requestThrough(worker, { type: 'get_skill', skillName: skill.id })
  assert.match(result.instructions, /Project-specific instructions/)
  assert.deepEqual(chatIds, ['parent', 'parent'])
  await assert.rejects(requestThrough(worker, { type: 'missing_handler' }), /no handler: missing_handler/)
})

test('extension backend failures propagate as errors instead of timing out or succeeding', async t => {
  const { worker } = await setup(t, () => null, extensionDeps(() => { throw new Error('test DB failure') }))
  await assert.rejects(requestThrough(worker, { type: 'get_skill', skillName: skill.id }), /test DB failure/)
})

test('worker RPC cleans pending replies after no response, cancellation and send error', async () => {
  const pending = new Map()
  const controller = new AbortController()
  const message = { type: 'get_skill' }
  await assert.rejects(requestMainReply(message, pending, () => {}, controller.signal, 5), /no reply from main/)
  assert.equal(pending.size, 0)
  const call = requestMainReply(message, pending, () => {}, controller.signal, 1000)
  assert.equal(pending.size, 1)
  controller.abort()
  await assert.rejects(call, /cancelled/)
  assert.equal(pending.size, 0)
  await assert.rejects(requestMainReply(message, pending, assert.fail, controller.signal, 1000), /cancelled/)
  await assert.rejects(requestMainReply(message, pending, () => { throw new Error('port closed') }, new AbortController().signal, 1000), /port closed/)
  assert.equal(pending.size, 0)
})

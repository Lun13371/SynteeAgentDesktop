/* eslint-disable @typescript-eslint/no-require-imports -- Load the manager with Electron and workers replaced by test doubles. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const ts = require('typescript')

const source = readFileSync(join(__dirname, '../src/main/managers/AgentManager.ts'), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
// Run-state «хода работы» суб-агента (итерации/thinking) — реальный модуль,
// как и в проде: AgentManager импортирует его как значение (new SubagentRunState).
const runStateExports = {}
new Function('require', 'exports', ts.transpileModule(
  readFileSync(join(__dirname, '../src/core/agent/subagentRunState.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText)(() => ({}), runStateExports)
const sharedWorkdir = join(process.cwd(), 'shared-test-project')
const worktree = id => ({ worktreePath: join(sharedWorkdir, id), branch: `test/${id}`, baseSha: 'test' })
const tick = () => new Promise(resolve => setImmediate(resolve))

function setup(limit, createSubagentWorktree = async (_dir, id) => worktree(id)) {
  const discarded = []
  const deps = {
    path: require('node:path'),
    '../../core/agent/subagentRunState': runStateExports,
    '../../core/agent/browserWorkerBroker': { disposeBrowserWorkerBroker: () => {} },
    '../../shared/subagent-roles': {
      getSubagentRole: (id = 'implementer') => id === 'researcher'
        ? { id, defaultIsolation: 'none', allowedTools: ['read_file'] }
        : { id, defaultIsolation: 'auto', allowedTools: [] },
    },
    './WorktreeIsolation': {
      createSubagentWorktree,
      discardWorktree: async (_dir, info) => { discarded.push(info.worktreePath) },
    },
  }
  const exports = {}
  new Function('require', 'exports', js)(id => deps[id] ?? {}, exports)
  const { agentManager: manager } = exports
  manager.getMaxParallel = () => limit
  manager.persist = () => {}
  manager.persistNow = () => {}
  const starts = []
  const finish = new Map()
  manager._runWorker = record => new Promise(resolve => {
    starts.push(record.id)
    record.status = 'running'
    manager.resolvers.set(record.id, result => {
      manager.resolvers.delete(record.id)
      resolve(result)
    })
    finish.set(record.id, () => {
      record.status = 'done'
      manager.resolvers.get(record.id)({ summary: record.id })
    })
  })
  const spawn = (id, opts = {}) => manager.spawn({
    id, parentId: 'parent', chatId: 'chat', task: id, storeData: {}, context: { workdir: sharedWorkdir }, ...opts,
  })
  return { manager, starts, finish, discarded, spawn }
}

test('the global cap rejects a call in another chat immediately, including slots still in setup', async () => {
  let prepared
  const { manager, starts, finish, spawn } = setup(2, () => new Promise(resolve => { prepared = resolve }))
  const a = spawn('a', { isolation: 'worktree' })
  const b = spawn('b', { role: 'researcher' })
  assert.deepEqual(starts, ['b'])
  assert.equal(manager.get('a').statusText, 'Подготовка к запуску')
  assert.match((await spawn('c', { chatId: 'other' })).error, /глобальный лимит.*\(2\)/)
  assert.equal(manager.get('c').status, 'error')
  prepared(worktree('a'))
  await tick()
  assert.deepEqual(starts, ['b', 'a'])
  finish.get('b')()
  assert.deepEqual(await b, { summary: 'b' })
  assert.deepEqual(starts, ['b', 'a'], 'rejected calls must not start automatically')
  const d = spawn('d', { chatId: 'other', role: 'researcher' })
  assert.deepEqual(starts, ['b', 'a', 'd'])
  finish.get('a')()
  finish.get('d')()
  await Promise.all([a, d])
})

test('worktree setup overlaps and does not hold back other agents in the same workdir', async () => {
  const prepare = new Map()
  const { manager, starts, finish, spawn } = setup(4, (_dir, id) => new Promise(resolve => prepare.set(id, resolve)))
  const a = spawn('a', { isolation: 'worktree' })
  const b = spawn('b') // auto isolates alongside another writer, even during setup
  const c = spawn('c', { isolation: 'none' })
  const d = spawn('d', { role: 'researcher' })
  assert.deepEqual([...prepare.keys()], ['a', 'b'])
  assert.deepEqual(starts, ['c', 'd'])
  prepare.get('b')(worktree('b'))
  await tick()
  assert.deepEqual(starts, ['c', 'd', 'b'])
  assert.deepEqual(manager.get('b').worktreeInfo, worktree('b'))
  prepare.get('a')(worktree('a'))
  await tick()
  assert.deepEqual(starts, ['c', 'd', 'b', 'a'])
  for (const id of starts) finish.get(id)()
  await Promise.all([a, b, c, d])
})

test('shared and fallback writers are not blocked by a writer in the same directory', async () => {
  const { manager, starts, finish, spawn } = setup(3, async () => null)
  const a = spawn('a')
  const b = spawn('b')
  const c = spawn('c', { isolation: 'none' })
  assert.deepEqual(starts, ['a', 'c'])
  assert.equal(manager.get('a').isolationMode, 'none', 'a lone auto writer sees parent edits')
  await tick()
  assert.deepEqual(starts, ['a', 'c', 'b'])
  assert.equal(manager.get('b').isolationMode, 'none')
  assert.equal(manager.get('b').isolationFallback, 'not-git')
  for (const id of starts) finish.get(id)()
  await Promise.all([a, b, c])
})

test('stopping a chat cancels startup and running agents, not other chats', async () => {
  let prepared
  const { manager, starts, finish, discarded, spawn } = setup(3, () => new Promise(resolve => { prepared = resolve }))
  const a = spawn('a', { isolation: 'worktree' })
  const b = spawn('b', { isolation: 'none' })
  const c = spawn('c', { chatId: 'other', isolation: 'none' })
  assert.equal(manager.cancelRunningInChat('chat'), 2)
  assert.equal(manager.get('a').status, 'cancelled')
  assert.match((await b).error, /отменен/)
  prepared(worktree('a'))
  assert.match((await a).error, /отменен/)
  assert.deepEqual(discarded, [worktree('a').worktreePath])
  assert.deepEqual(starts, ['b', 'c'])
  assert.equal(manager.get('c').status, 'running')
  finish.get('c')()
  assert.deepEqual(await c, { summary: 'c' })
})

test('a cancelled worker keeps its slot until termination actually finishes', async () => {
  const { manager, spawn, finish } = setup(1)
  const a = spawn('a')
  let terminated
  manager.workers.set('a', {
    postMessage: () => {},
    terminate: () => new Promise(resolve => { terminated = resolve }),
  })
  manager.cancel('a')
  assert.match((await spawn('too-early')).error, /глобальный лимит/)
  terminated(0)
  assert.match((await a).error, /отменен/)
  const b = spawn('b')
  finish.get('b')()
  assert.deepEqual(await b, { summary: 'b' })
})

test('a launch failure releases the slot for a later call', async () => {
  const { manager, spawn } = setup(1)
  manager._runWorker = async record => {
    if (record.id === 'bad') throw new Error('startup failed')
    record.status = 'done'
    return { summary: 'ok' }
  }
  assert.equal((await spawn('bad')).error, 'startup failed')
  assert.equal(manager.get('bad').status, 'error')
  assert.deepEqual(await spawn('good'), { summary: 'ok' })
})

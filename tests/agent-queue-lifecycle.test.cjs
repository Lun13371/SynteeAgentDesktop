/* eslint-disable @typescript-eslint/no-require-imports -- Load the manager with Electron and workers replaced by test doubles. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const ts = require('typescript')

function load(name, deps = {}) {
  const source = readFileSync(join(__dirname, `../src/main/managers/${name}.ts`), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  new Function('require', 'exports', js)(id => deps[id] ?? (id === 'node:path' ? require(id) : {}), exports)
  return exports
}

function setup(limit) {
  const { agentManager: manager } = load('AgentManager', {
    './agentQueue': load('agentQueue'),
    '../../shared/subagent-roles': { getSubagentRole: () => ({ id: 'researcher', defaultIsolation: 'none', allowedTools: ['read_file'] }) },
    './WorktreeIsolation': { createSubagentWorktree: async () => null },
  })
  manager.getMaxParallel = () => limit
  manager.persist = () => {}
  manager.persistNow = () => {}
  const starts = []
  const finish = new Map()
  manager._runWorker = record => new Promise(resolve => {
    starts.push(record.id)
    finish.set(record.id, () => {
      if (record.status !== 'cancelled') record.status = 'done'
      resolve({ summary: record.id, ...(record.status === 'cancelled' ? { error: 'cancelled' } : {}) })
    })
  })
  const spawn = (id, chatId = 'chat') => manager.spawn({ id, parentId: 'parent', chatId, task: id, storeData: {} })
  return { manager, starts, finish, spawn }
}
const tick = () => new Promise(resolve => setImmediate(resolve))

test('manager reserves startup slots and starts excess agents when a slot frees', async () => {
  const { starts, finish, spawn } = setup(2)
  const a = spawn('a'), b = spawn('b'), c = spawn('c')
  await tick()
  assert.deepEqual(starts, ['a', 'b'])
  finish.get('b')()
  assert.deepEqual(await b, { summary: 'b' })
  await tick()
  assert.deepEqual(starts, ['a', 'b', 'c'])
  finish.get('a')()
  finish.get('c')()
  await Promise.all([a, c])
})

test('stopping a chat settles queued calls without starting them or cancelling other chats', async () => {
  const { manager, starts, finish, spawn } = setup(1)
  const a = spawn('a'), b = spawn('b'), c = spawn('c', 'other')
  await tick()
  assert.equal(manager.cancelRunningInChat('chat'), 2)
  assert.match((await b).error, /отменен/)
  finish.get('a')()
  assert.equal((await a).error, 'cancelled')
  await tick()
  assert.deepEqual(starts, ['a', 'c'])
  finish.get('c')()
  assert.deepEqual(await c, { summary: 'c' })
})

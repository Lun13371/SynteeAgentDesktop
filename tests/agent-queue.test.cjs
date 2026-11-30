/* eslint-disable @typescript-eslint/no-require-imports -- Run the production TypeScript queue policy in node:test. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

// agentQueue.ts — чистые функции без Electron-зависимостей, поэтому
// транспилируем реальный исходник и проверяем контракт допуска.
const source = fs.readFileSync(path.join(__dirname, '../src/main/managers/agentQueue.ts'), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const queue = {}
new Function('require', 'exports', js)(require, queue)

const { canAdmit, pickNextAdmissible, roleWritesFiles, isSharedWriter } = queue

const agent = (over = {}) => ({
  id: 'a',
  workdir: 'C:/proj',
  isolationMode: 'none',
  isolated: false,
  writesFiles: true,
  ...over,
})

test('roleWritesFiles: пустой allowlist (implementer) пишет, read-only роли — нет', () => {
  assert.equal(roleWritesFiles([]), true)
  assert.equal(roleWritesFiles(undefined), true)
  assert.equal(roleWritesFiles(['read_file', 'search_code']), false)
  assert.equal(roleWritesFiles(['read_file', 'edit_file']), true)
  assert.equal(roleWritesFiles(['run_command']), true)
})

test('isSharedWriter: изолированный worktree не считается писателем общей папки', () => {
  assert.equal(isSharedWriter(agent()), true)
  assert.equal(isSharedWriter(agent({ isolationMode: 'worktree', isolated: true })), false)
  // 'worktree' без реально созданного worktree = провалившийся fallback → shared.
  assert.equal(isSharedWriter(agent({ isolationMode: 'worktree', isolated: false })), true)
  // read-only роль в общей папке никому не мешает.
  assert.equal(isSharedWriter(agent({ writesFiles: false })), false)
})

test('глобальный лимит параллельности соблюдается', () => {
  const active = [agent({ id: '1' }), agent({ id: '2' })]
  assert.equal(canAdmit(agent({ id: '3', writesFiles: false }), active, 2), false)
  assert.equal(canAdmit(agent({ id: '3', writesFiles: false }), active, 3), true)
})

test('два пишущих агента в одной общей папке не запускаются одновременно', () => {
  const active = [agent({ id: '1' })]
  assert.equal(canAdmit(agent({ id: '2' }), active, 5), false)
  // другая папка — не конфликт
  assert.equal(canAdmit(agent({ id: '2', workdir: 'C:/other' }), active, 5), true)
})

test('worktree writers can overlap each other but not an unisolated writer in the merge target', () => {
  const isolated = agent({ id: '2', isolationMode: 'worktree', isolated: true })
  const shared = agent({ id: '1' })
  assert.equal(canAdmit(isolated, [shared], 5), false)
  assert.equal(canAdmit(shared, [isolated], 5), false)
  assert.equal(canAdmit({ ...isolated, id: '3' }, [isolated], 5), true)
  assert.equal(canAdmit(agent({ id: '3', writesFiles: false }), [shared], 5), true)
})

test('read-only роли пересекаются друг с другом', () => {
  const active = [agent({ id: '1', writesFiles: false }), agent({ id: '2', writesFiles: false })]
  assert.equal(canAdmit(agent({ id: '3', writesFiles: false }), active, 5), true)
})

test('pickNextAdmissible: FIFO, но заблокированная голова не держит read-only агента', () => {
  const queued = [
    agent({ id: 'writer' }),
    agent({ id: 'reader', writesFiles: false }),
  ]
  const active = [agent({ id: 'running' })]
  // пишущий в занятой папке ждёт, read-only — проходит
  assert.equal(pickNextAdmissible(queued, active, 5), 1)
  // без писателя — строгий FIFO
  assert.equal(pickNextAdmissible(queued, [], 5), 0)
  // skip позволяет не зациклиться
  assert.equal(pickNextAdmissible(queued, [], 5, new Set(['writer'])), 1)
  // никто не проходит
  assert.equal(pickNextAdmissible(queued, [agent({ id: 'r1' }), agent({ id: 'r2' })], 2), -1)
})

test('пустая очередь и пустой список активных — безопасные границы', () => {
  assert.equal(pickNextAdmissible([], [], 5), -1)
  assert.equal(canAdmit(agent(), [], 1), true)
})

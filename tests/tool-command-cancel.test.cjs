/* global require, __dirname, process */
/* eslint-disable @typescript-eslint/no-require-imports -- Exercise the real command wrapper with a child process. */
// Регрессия для run_command: дефолтный таймаут 900 с и остановка конкретного
// вызова по AbortSignal (кнопка «Стоп» в карточке тула).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const ts = require('typescript')

const commandFile = resolve(__dirname, '../src/core/tools/command.ts')
const source = readFileSync(commandFile, 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const bindings = {}
new Function('require', 'exports', js)(
  name => name === './_shared' ? { stripAnsi: text => String(text).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '') } : require(name),
  bindings,
)
const { runCommand, DEFAULT_COMMAND_TIMEOUT_SEC } = bindings

const shell = process.platform === 'win32' ? 'powershell' : 'bash'
// Команда, которая гарантированно висит дольше любого разумного теста.
const HANGING = 'node -e "setTimeout(()=>{}, 60000)"'

test('run_command: дефолтный таймаут — 900 секунд', () => {
  assert.equal(DEFAULT_COMMAND_TIMEOUT_SEC, 900)
  // Схема тула обещает модели то же значение, иначе она передаёт свой
  // маленький timeout и снова режет долгие сборки.
  const schema = readFileSync(resolve(__dirname, '../src/shared/toolSchemas/command.ts'), 'utf8')
  assert.match(schema, /Timeout in seconds \(default 900\)/)
})

test('run_command: AbortSignal останавливает команду и возвращает частичный вывод', async () => {
  const controller = new AbortController()
  const started = Date.now()
  setTimeout(() => controller.abort(), 900)
  const result = await runCommand(HANGING, process.cwd(), shell, undefined, { signal: controller.signal })
  const elapsed = Date.now() - started

  assert.equal(result.success, false)
  assert.match(result.error, /stopped by the user/i)
  // Остановка не должна ждать собственного таймаута команды.
  assert.ok(elapsed < 15000, `команда остановилась только через ${elapsed}ms`)
  assert.match(result.output, /\[stopped by user\]/)
})

test('run_command: на POSIX команда — лидер своей группы процессов', () => {
  // Ловушка: exec() обнуляет detached, ребёнок остаётся в группе родителя, и
  // kill(-pid) даёт ESRCH. Гасится только shell, а внуки (node, npm, gradle)
  // переживают «Стоп» и держат пайпы открытыми — команда висит до своего конца.
  assert.match(source, /detached: true/)
  assert.match(source, /process\.platform !== 'win32'\) return spawnTracked/)
})

test('run_command: явный timeout продолжает работать', async () => {
  const started = Date.now()
  const result = await runCommand(HANGING, process.cwd(), shell, 1)
  const elapsed = Date.now() - started

  assert.equal(result.success, false)
  assert.match(result.output, /\[timeout: 1s/)
  assert.ok(elapsed < 15000, `таймаут сработал только через ${elapsed}ms`)
})

test('run_command: уже отменённый сигнал не запускает команду', async () => {
  const controller = new AbortController()
  controller.abort()
  const result = await runCommand('echo should-not-run', process.cwd(), shell, undefined, { signal: controller.signal })
  assert.equal(result.success, false)
  assert.match(result.error, /stopped by the user/i)
})

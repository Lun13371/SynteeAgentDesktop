/* global require, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports -- Exercise the real
   resync implementation with real fs temp directories. */
// Регрессия: resync builtin-плагина удалял папку плагина ДО копирования, и
// сбой копирования (файл занят, гонка двух hot reload) оставлял копию без
// dist/ — плагин падал при старте и больше не поднимался
// («Плагин не запущен: office-tools»). Теперь копия собирается рядом,
// старые исходники уводятся в резерв, при сбое всё возвращается на место.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ts = require('typescript')

const source = fs.readFileSync(path.join(__dirname, '../src/core/plugins/builtinPlugins.ts'), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
const loaded = { exports: {} }
const fakeRequire = (id) => {
  if (id === 'electron') return { app: { getPath: () => os.tmpdir() } }
  return require(id)
}
new Function('module', 'exports', 'require', js)(loaded, loaded.exports, fakeRequire)
const { syncBuiltinPluginDir } = loaded.exports

function makePluginDir(root, name, { withCode = true } = {}) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ id: 'demo', name: 'Demo', version: '1.0.0', builtin: true, main: 'dist/index.js' }))
  if (withCode) {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'dist', 'index.js'), 'module.exports = { activate() {} }\n')
  }
  return dir
}

test('resync переносит новую версию кода и сохраняет node_modules/cache', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-resync-ok-'))
  const src = makePluginDir(root, 'src')
  const target = makePluginDir(root, 'target')
  // рантайм-состояние в целевой копии
  fs.mkdirSync(path.join(target, 'node_modules', 'docx'), { recursive: true })
  fs.writeFileSync(path.join(target, 'node_modules', 'docx', 'index.js'), '// dep\n')
  fs.writeFileSync(path.join(target, '.npm-deps.json'), '{"docx":"9.5.1"}')
  fs.mkdirSync(path.join(target, 'cache'), { recursive: true })
  fs.writeFileSync(path.join(target, 'cache', 'x.txt'), 'cache')
  // новая версия исходника
  fs.writeFileSync(path.join(src, 'plugin.json'), JSON.stringify({ id: 'demo', name: 'Demo', version: '2.0.0', builtin: true, main: 'dist/index.js' }))
  fs.writeFileSync(path.join(src, 'dist', 'index.js'), 'module.exports = { activate() { /* v2 */ } }\n')

  assert.equal(syncBuiltinPluginDir(src, target), true)
  assert.match(fs.readFileSync(path.join(target, 'dist', 'index.js'), 'utf8'), /v2/)
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8')).version, '2.0.0')
  assert.ok(fs.existsSync(path.join(target, 'node_modules', 'docx', 'index.js')), 'node_modules сохраняется')
  assert.ok(fs.existsSync(path.join(target, '.npm-deps.json')), 'маркер зависимостей сохраняется')
  assert.ok(fs.existsSync(path.join(target, 'cache', 'x.txt')), 'cache сохраняется')
  assert.equal(fs.existsSync(target + '.resync-new'), false, 'временная папка убрана')
  assert.equal(fs.existsSync(target + '.resync-old'), false, 'резерв убран')
  fs.rmSync(root, { recursive: true, force: true })
})

test('сбой синка не оставляет копию без кода (прежний код на месте)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-resync-fail-'))
  const src = path.join(root, 'src')
  fs.mkdirSync(src, { recursive: true })
  // «битый» источник: нет plugin.json → resync обязан отказаться
  fs.writeFileSync(path.join(src, 'dist-broken.txt'), 'x')
  const target = makePluginDir(root, 'target')
  fs.writeFileSync(path.join(target, 'dist', 'index.js'), 'module.exports = { activate() { /* old */ } }\n')
  fs.mkdirSync(path.join(target, 'node_modules', 'docx'), { recursive: true })

  const ok = syncBuiltinPluginDir(src, target)
  assert.equal(ok, false, 'синк из неполного источника должен провалиться')
  assert.match(fs.readFileSync(path.join(target, 'dist', 'index.js'), 'utf8'), /old/, 'старый код остался')
  assert.ok(fs.existsSync(path.join(target, 'plugin.json')), 'манифест остался')
  assert.ok(fs.existsSync(path.join(target, 'node_modules', 'docx')), 'node_modules остался')
  assert.equal(fs.existsSync(target + '.resync-new'), false, 'временная папка убрана после сбоя')
  assert.equal(fs.existsSync(target + '.resync-old'), false, 'резерв убран после сбоя')
  fs.rmSync(root, { recursive: true, force: true })
})

test('первичная установка (папки плагина ещё нет) создаёт копию', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-resync-new-'))
  const src = makePluginDir(root, 'src')
  const target = path.join(root, 'plugins', 'demo')
  assert.equal(syncBuiltinPluginDir(src, target), true)
  assert.ok(fs.existsSync(path.join(target, 'dist', 'index.js')))
  assert.ok(fs.existsSync(path.join(target, 'plugin.json')))
  fs.rmSync(root, { recursive: true, force: true })
})

/**
 * §extensions-access — регресс: connect() во время уже идущего подключения.
 *
 * Было: при статусе 'connecting' вызов был полным no-op и возвращался сразу.
 * request_access (capability="mcp") включает сервер тумблером, тот запускает
 * подключение в фоне, а наш connectForAccess следом вызывал ensureConnected →
 * connect() → мгновенный возврат → «подключён? нет соединения» при живом
 * сервере, который через секунду становился зелёным.
 *
 * Теперь connect() отдаёт общий промис идущего подключения, поэтому любой
 * вызывающий дожидается реального результата.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)

function load(relPath, overrides = {}) {
  const abs = path.resolve(root, relPath)
  const js = nodeRequire('typescript').transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: 'commonjs', target: 'es2022', esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  new Function('exports', 'require', 'module', js)(module.exports, (spec) => {
    if (overrides[spec]) return overrides[spec]
    if (spec.startsWith('.')) return load(path.relative(root, resolveSpec(abs, spec)), overrides)
    return nodeRequire(spec)
  }, module)
  return module.exports
}
function resolveSpec(from, spec) {
  const bare = path.resolve(path.dirname(from), spec)
  for (const candidate of [bare, `${bare}.ts`, path.join(bare, 'index.ts')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  return bare
}

const { McpClient } = load('src/core/mcp/McpClient.ts', { '../logger': { log() {} } })

const config = {
  id: 'global:blender', name: 'blender', transport: 'stdio', command: 'blender-mcp', args: [],
  enabled: true, scope: { type: 'global' }, source: 'global',
}

test('connect() joins an in-flight connection instead of returning immediately', async () => {
  const client = new McpClient(config)
  let release
  client.doConnect = () => new Promise(resolve => { release = resolve })

  const first = client.connect()
  const second = client.connect()            // параллельный вызов, как из connectForAccess
  assert.equal(client.status, 'connecting')

  let secondSettled = false
  void second.then(() => { secondSettled = true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(secondSettled, false, 'второй вызов ждёт, а не возвращается сразу')

  release()
  await Promise.all([first, second])
  assert.equal(client.status, 'connected')
  assert.equal(secondSettled, true)
})

test('a repeated connect() after success is a no-op, failures are reported as error status', async () => {
  const ok = new McpClient(config)
  ok.doConnect = async () => {}
  await ok.connect()
  await ok.connect()
  assert.equal(ok.status, 'connected')

  const bad = new McpClient({ ...config, id: 'global:broken', name: 'broken' })
  bad.doConnect = async () => { throw new Error('spawn ENOENT') }
  await bad.connect()
  assert.equal(bad.status, 'error')
  assert.match(bad.error ?? '', /spawn ENOENT/)
})
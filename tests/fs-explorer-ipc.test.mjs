/**
 * Backend проводника проекта (src/main/ipc/fs.ipc.ts):
 *  - listDirectory: showAll → всё содержимое (dot-файлы, .git, node_modules)
 *    без лимита 500; без showAll — прежняя фильтрация (обратная совместимость);
 *  - searchFiles: showAll → поиск по всему проекту, честный `truncated`
 *    (проба следующего совпадения);
 *  - watchDirectories / unwatchDirectories: per-renderer нерекурсивные
 *    fs.watch на видимые папки, дебаунс событий, cleanup.
 *
 * Транспиляция на лету (тот же паттерн, что в file-inventory.test.mjs),
 * electron и core/db подменяются шимами.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)

const delay = (ms) => new Promise(r => globalThis.setTimeout(r, ms))

function transpile(relPath, requireShim = {}) {
  const source = fs.readFileSync(path.join(root, relPath), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const requireShimFn = (spec) => (requireShim[spec] ? requireShim[spec] : nodeRequire(spec))
  new Function('exports', 'require', 'module', js)(module.exports, requireShimFn, module)
  return module.exports
}

/** Мини-мок electron: реестр ipcMain.handle/on + фейковые webContents. */
function makeElectronMock() {
  const handlers = new Map()
  const listeners = new Map()
  const ipcMain = {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => listeners.set(channel, fn),
    removeHandler: (channel) => handlers.delete(channel),
    removeAllListeners: (channel) => listeners.delete(channel),
  }
  return {
    handlers,
    listeners,
    mock: { ipcMain, BrowserWindow: { getAllWindows: () => [] } },
  }
}

/** Фейковый event.sender (WebContents) с записью отправленных событий. */
function makeSender(id = 1) {
  const sent = []
  const destroyedCbs = []
  let destroyed = false
  const sender = {
    id,
    sent,
    isDestroyed: () => destroyed,
    send: (channel, payload) => sent.push({ channel, payload }),
    once: (evt, cb) => { if (evt === 'destroyed') destroyedCbs.push(cb) },
    destroy() {
      destroyed = true
      for (const cb of destroyedCbs) cb()
    },
  }
  return sender
}

function makeWorkdir(t, entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-explorer-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const [rel, kind] of Object.entries(entries)) {
    const abs = path.join(dir, rel)
    if (kind === 'dir') {
      fs.mkdirSync(abs, { recursive: true })
    } else {
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, kind)
    }
  }
  return dir
}

function loadFsIpc() {
  const electron = makeElectronMock()
  const fsIpc = transpile('src/main/ipc/fs.ipc.ts', {
    electron: electron.mock,
    '../../core/db': { getChatWorkdirContext: () => ({ workdir: null }) },
  })
  fsIpc.registerFsIPC()
  return { fsIpc, electron }
}

test('listDirectory: showAll отдаёт dot-файлы и игнорируемые папки, без лимита 500', async (t) => {
  const dir = makeWorkdir(t, {
    'a.ts': 'a',
    '.env': 'X=1',
    '.hidden-dir/.keep': '',
    'node_modules/pkg/index.js': 'x',
    '.git/HEAD': 'ref',
    'dist/bundle.js': 'x',
  })
  const { electron } = loadFsIpc()
  const list = electron.handlers.get('fs:listDirectory')
  assert.ok(list, 'fs:listDirectory зарегистрирован')

  const all = await list({}, { root: dir, relPath: '', showAll: true })
  assert.equal(all.success, true)
  const names = all.entries.map(e => e.name).sort()
  assert.deepEqual(names, ['.env', '.git', '.hidden-dir', 'a.ts', 'dist', 'node_modules'])
  assert.equal(all.truncated, false)
  // Папки идут первыми, файлы после — сортировка сохранена
  assert.equal(all.entries[0].isDir, true)

  // Без showAll — прежнее поведение (фильтрация dot/ignore-папок;
  // .env остаётся видимым как редакторский dot-файл)
  const filtered = await list({}, { root: dir, relPath: '' })
  assert.deepEqual(filtered.entries.map(e => e.name), ['.env', 'a.ts'])
})

test('listDirectory: showAll без maxEntries не обрезает список на 500', async (t) => {
  const entries = {}
  for (let i = 0; i < 620; i++) entries[`f${String(i).padStart(4, '0')}.txt`] = 'x'
  const dir = makeWorkdir(t, entries)
  const { electron } = loadFsIpc()
  const list = electron.handlers.get('fs:listDirectory')

  const all = await list({}, { root: dir, showAll: true })
  assert.equal(all.entries.length, 620)
  assert.equal(all.truncated, false)

  // Явный maxEntries по-прежнему соблюдается + честный truncated
  const capped = await list({}, { root: dir, showAll: true, maxEntries: 10 })
  assert.equal(capped.entries.length, 10)
  assert.equal(capped.truncated, true)

  // Без showAll — дефолтный лимит 500 сохранён
  const legacy = await list({}, { root: dir })
  assert.equal(legacy.entries.length, 500)
})

test('searchFiles: showAll ищет по всему проекту и возвращает truncated', async (t) => {
  const dir = makeWorkdir(t, {
    'src/needle-one.ts': 'x',
    'src/needle-two.ts': 'x',
    '.hidden/needle-three.ts': 'x',
    'node_modules/pkg/needle-four.ts': 'x',
  })
  const { electron } = loadFsIpc()
  const search = electron.handlers.get('fs:searchFiles')

  const filtered = await search({ sender: makeSender() }, { root: dir, query: 'needle' })
  assert.deepEqual(filtered.entries.map(e => e.relPath), ['src/needle-one.ts', 'src/needle-two.ts'])
  assert.equal(filtered.truncated, false)

  const all = await search({ sender: makeSender() }, { root: dir, query: 'needle', showAll: true })
  assert.equal(all.entries.length, 4)
  assert.equal(all.truncated, false)

  // Проба следующего совпадения: 4 совпадения, лимит 2 → truncated=true
  const capped = await search({ sender: makeSender() }, { root: dir, query: 'needle', showAll: true, maxResults: 2 })
  assert.equal(capped.entries.length, 2)
  assert.equal(capped.truncated, true)

  // Ровно по лимиту — не truncated (проба не нашла лишнего)
  const exact = await search({ sender: makeSender() }, { root: dir, query: 'needle', showAll: true, maxResults: 4 })
  assert.equal(exact.entries.length, 4)
  assert.equal(exact.truncated, false)
})

test('watchDirectories: события по изменившимся папкам, дебаунс, cleanup', async (t) => {
  const dir = makeWorkdir(t, { 'src/a.ts': 'a', 'src/nested/b.ts': 'b', 'docs/c.md': 'c' })
  const { electron } = loadFsIpc()
  const watch = electron.handlers.get('fs:watchDirectories')
  const unwatch = electron.listeners.get('fs:unwatchDirectories')
  const sender = makeSender(7)

  const res = watch({ sender }, { root: dir, scopeId: 'explorer-1', relPaths: ['', 'src', 'src/nested', 'missing'] })
  assert.equal(res.success, true)
  assert.deepEqual(res.watching, ['', 'src', 'src/nested'])
  // отсутствующая папка не роняет регистрацию
  assert.equal(res.watching.includes('missing'), false)

  fs.writeFileSync(path.join(dir, 'src', 'new.ts'), 'x')
  await delay(700)
  const events = sender.sent.filter(e => e.channel === 'fs:directoriesChanged')
  assert.ok(events.length >= 1, 'должно прийти событие fs:directoriesChanged')
  const payload = events[events.length - 1].payload
  assert.equal(payload.scopeId, 'explorer-1')
  // Windows ReadDirectoryChangesW может репортить и родителя ('' — mtime
  // дочерней папки), поэтому проверяем вхождение 'src' и что все пути из
  // набора отслеживаемых.
  assert.ok(payload.relPaths.includes('src'), `ожидали 'src' в ${JSON.stringify(payload.relPaths)}`)
  for (const rp of payload.relPaths) assert.ok(['', 'src', 'src/nested'].includes(rp))
  // дебаунс: несколько быстрых изменений в одну папку → одно событие
  const before = sender.sent.length
  fs.writeFileSync(path.join(dir, 'src', 'x1.ts'), 'x')
  fs.writeFileSync(path.join(dir, 'src', 'x2.ts'), 'x')
  fs.writeFileSync(path.join(dir, 'src', 'x3.ts'), 'x')
  await delay(600)
  assert.equal(sender.sent.length - before, 1)

  const list = electron.handlers.get('fs:listDirectory')
  for (const [change, expected] of [
    [() => fs.renameSync(path.join(dir, 'src', 'new.ts'), path.join(dir, 'src', 'renamed.ts')), true],
    [() => fs.unlinkSync(path.join(dir, 'src', 'renamed.ts')), false],
  ]) {
    sender.sent.length = 0
    change()
    const deadline = Date.now() + 2500
    while (!sender.sent.some(e => e.payload.relPaths.includes('src')) && Date.now() < deadline) {
      await delay(25)
    }
    assert.ok(sender.sent.some(e => e.payload.relPaths.includes('src')), 'переименование и удаление обновляют папку')
    const updated = await list({}, { root: dir, relPath: 'src', showAll: true })
    assert.equal(updated.entries.some(entry => entry.name === 'new.ts'), false)
    assert.equal(updated.entries.some(entry => entry.name === 'renamed.ts'), expected)
  }

  // Снятие видимой папки — watcher закрывается
  const shrunk = watch({ sender }, { root: dir, scopeId: 'explorer-1', relPaths: ['src'] })
  assert.deepEqual(shrunk.watching, ['src'])
  sender.sent.length = 0
  fs.writeFileSync(path.join(dir, 'docs', 'd.md'), 'x')
  await delay(500)
  assert.equal(sender.sent.length, 0, 'снятая папка не должна присылать события')

  // Явный stop
  unwatch({ sender }, 'explorer-1')
  sender.sent.length = 0
  fs.writeFileSync(path.join(dir, 'src', 'after-stop.ts'), 'x')
  await delay(500)
  assert.equal(sender.sent.length, 0, 'после unwatch событий быть не должно')
})

test('watchDirectories: cleanup при уничтожении sender и изоляция scope', async (t) => {
  const dirA = makeWorkdir(t, { 'a.txt': 'a' })
  const dirB = makeWorkdir(t, { 'b.txt': 'b' })
  const { electron } = loadFsIpc()
  const watch = electron.handlers.get('fs:watchDirectories')

  const senderA = makeSender(11)
  const senderB = makeSender(12)
  // один и тот же scopeId у разных renderer'ов — независимые watcher'ы
  assert.equal(watch({ sender: senderA }, { root: dirA, scopeId: 'same', relPaths: [''] }).success, true)
  assert.equal(watch({ sender: senderB }, { root: dirB, scopeId: 'same', relPaths: [''] }).success, true)

  senderA.destroy()
  senderA.sent.length = 0
  senderB.sent.length = 0
  fs.writeFileSync(path.join(dirA, 'a2.txt'), 'a')
  fs.writeFileSync(path.join(dirB, 'b2.txt'), 'b')
  await delay(600)
  assert.equal(senderA.sent.length, 0, 'уничтоженный sender не получает события')
  assert.ok(senderB.sent.length >= 1, 'другой renderer продолжает получать события')

  // Невалидные параметры не бросают
  assert.equal(watch({ sender: senderB }, { root: '', scopeId: 'x', relPaths: [] }).success, false)
  assert.equal(watch({ sender: senderB }, { root: dirB, scopeId: '', relPaths: [] }).success, false)
  // path traversal в relPaths отбрасывается
  const trav = watch({ sender: senderB }, { root: dirB, scopeId: 'trav', relPaths: ['../..', ''] })
  assert.deepEqual(trav.watching, [''])
})

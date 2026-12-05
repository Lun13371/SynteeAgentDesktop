/**
 * §map-range-e2e — сквозная проверка диапазонов на РЕАЛЬНЫХ компонентах.
 *
 * Все прежние тесты формата подставляли готовый `lineEnd`: если парсер запишет
 * неверный конец, они останутся зелёными. Здесь цепочка целиком:
 *
 *   парсер (Rust sidecar, tree-sitter) → definitionsToNodes → mapStore (реальная
 *   схема code_map_*) → projectMapQuery (search/explain/file) → read_file →
 *   строки исходника, которые реально увидит модель.
 *
 * Проверяется главное обещание фичи: `read: read_file offset=N limit=M` из
 * карты попадает ровно в тело символа. Плюс два случая, где наивная реализация
 * врёт: одноимённые методы в разных классах и однострочная константа.
 *
 * Если Rust-бинаря рядом нет, тест парсера честно пропускается (skip), но
 * цепочка «узлы → БД → выдача → чтение → текст» проверяется всегда.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)
const P = 'e2e'

const FIXTURE = `// fixture: форма реального TS-файла
const SIMPLE = 1

class Alpha {
  first() {
    return 1
  }

  async second(value: string) {
    const inner = () => value.length
    return inner()
  }
}

class Beta {
  first() {
    return 2
  }
}
`

const cache = new Map()

/** Загрузка TS-модуля с резолвом относительных импортов и шимами по спецификатору. */
function transpile(relPath, requireShim = {}) {
  const abs = path.resolve(root, relPath)
  if (!requireShim || !Object.keys(requireShim).length) {
    if (cache.has(abs)) return cache.get(abs)
  }
  const source = fs.readFileSync(abs, 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const req = (spec) => {
    if (requireShim[spec]) return requireShim[spec]
    if (spec.startsWith('.')) {
      const target = path.resolve(path.dirname(abs), spec)
      for (const candidate of [target, `${target}.ts`, path.join(target, 'index.ts')]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return transpile(path.relative(root, candidate))
        }
      }
    }
    return nodeRequire(spec)
  }
  new Function('exports', 'require', 'module', '__dirname', '__filename', js)(
    module.exports, req, module, path.dirname(abs), abs,
  )
  if (!Object.keys(requireShim).length) cache.set(abs, module.exports)
  return module.exports
}

/** In-memory БД с настоящей схемой карты + настоящий mapStore поверх неё. */
function setupDb() {
  const Database = nodeRequire('better-sqlite3')
  const db = new Database(':memory:')
  transpile('src/core/db/migrations/codeMap.ts').runCodeMapSchema(db)
  const store = transpile('src/core/projectMap/mapStore.ts', { '../db/handle': { getDB: () => db } })
  // Карта должна выглядеть построенной: иначе project_map честно откажется
  // отвечать («not built yet») и до проверяемых веток дело не дойдёт.
  db.prepare(`INSERT OR REPLACE INTO code_map_status (project_id, state, total_files, indexed_files, total_nodes, total_edges, started_at, updated_at, error)
              VALUES (?, 'ready', 1, 1, 10, 0, ?, ?, NULL)`)
    .run(P, Date.now(), Date.now())
  return { db, store }
}

/** project_map поверх настоящего store: подменяем только аналитику и semantic. */
function setupQuery(store) {
  const requireShim = {
    '../projectMap/mapStore': store,
    '../projectMap/mapSemantic': {
      searchSemantic: async () => ({ mode: 'lexical', hits: [], indexedDocs: 0, totalDocs: 0, lexicalReason: 'no-vectors' }),
    },
    '../projectMap/mapAnalytics': {
      godNodes: () => [],
      computeCommunities: () => ({ communities: [], assignment: new Map() }),
      findPath: () => ({ found: false, hops: [], directed: true, confidence: 1 }),
      affectedNodes: () => ({ results: [], byFile: [] }),
      getSnapshot: () => ({
        nodes: new Map(), edges: 0, outgoing: new Map(), incoming: new Map(),
        coverage: { nodesTruncated: false, edgesTruncated: false },
      }),
    },
    '../logger': { log: () => {} },
  }
  const mod = transpile('src/core/tools/projectMap.ts', requireShim)
  return (args) => mod.projectMapQuery({ budget: 4000, ...args }, P)
}

const readFileTool = transpile('src/core/tools/fileRead.ts')

/** Разложить фикстуру в temp-файл: путь нужен и парсеру, и read_file. */
function writeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'map-e2e-'))
  const abs = path.join(dir, 'fixture.ts')
  fs.writeFileSync(abs, FIXTURE, 'utf8')
  return { dir, abs, rel: 'fixture.ts' }
}

/** Узлы, записанные в БД так же, как это делает индексатор. */
function indexFile(db, store, rel, nodes, truncated = false) {
  store.replaceFile(P, {
    projectId: P, path: rel, language: 'typescript', hash: 'h', mtime: 1, size: FIXTURE.length,
    parser: 'tree-sitter', truncated, indexedAt: Date.now(),
  }, nodes, [])
}

/** Строки из вывода read_file: `123|текст`. */
function bodyLines(output) {
  return output.split('\n')
    .map(l => l.match(/^(\d+)\|(.*)$/))
    .filter(Boolean)
    .map(m => ({ n: Number(m[1]), text: m[2] }))
}

const { db, store } = setupDb()
const query = setupQuery(store)
const fx = writeFixture()

// ─── Цепочка без парсера: узлы → БД → выдача → read_file → текст ────────────

test('e2e: the read hint from explain lands exactly on the symbol body', async () => {
  const defs = [
    { name: 'SIMPLE', kind: 'variable', lineStart: 2, lineEnd: 2, signature: 'const SIMPLE = 1', parentName: null },
    { name: 'Alpha', kind: 'class', lineStart: 4, lineEnd: 15, signature: 'class Alpha', parentName: null },
    { name: 'first', kind: 'method', lineStart: 5, lineEnd: 7, signature: 'first()', parentName: 'Alpha' },
    { name: 'second', kind: 'method', lineStart: 9, lineEnd: 12, signature: 'async second(value: string)', parentName: 'Alpha' },
    { name: 'Beta', kind: 'class', lineStart: 15, lineEnd: 19, signature: 'class Beta', parentName: null },
    { name: 'first', kind: 'method', lineStart: 16, lineEnd: 18, signature: 'first()', parentName: 'Beta' },
  ]
  const resolver = transpile('src/core/projectMap/mapResolver.ts', {
    './mapStore': {
      fileNodeId: (p) => p,
      symbolNodeId: (f, name, parent) => (parent ? `${f}#${parent}.${name}` : `${f}#${name}`),
      packageNodeId: (n) => `pkg:${n}`,
      edgeId: (a, b, c, d) => `${a}|${b}|${c}|${d}`,
      ensurePackageNode: () => {},
    },
  })
  const nodes = resolver.definitionsToNodes(P, fx.rel, defs)
  indexFile(db, store, fx.rel, nodes)

  const res = await query({ action: 'explain', nodeId: `${fx.rel}#Alpha.first` })
  assert.equal(res.success, true)
  const m = res.output.match(/read: read_file offset=(\d+) limit=(\d+)/)
  assert.ok(m, `hint must be a ready command, got:\n${res.output}`)

  const offset = Number(m[1])
  const limit = Number(m[2])
  assert.equal(offset, 5, 'Alpha.first starts at line 5')
  assert.equal(limit, 3, 'lines 5-7 inclusive')

  const read = await readFileTool.readFile(fx.abs, offset, limit)
  assert.equal(read.success, true)
  const lines = bodyLines(read.output)
  assert.deepEqual(lines.map(l => l.n), [5, 6, 7], 'read_file returned exactly the hint range')
  const text = lines.map(l => l.text).join('\n')
  assert.match(text, /first\(\)/, 'the body opens with the method signature')
  assert.match(text, /return 1/, 'and includes its body — not the neighbour method')
  assert.ok(!/return 2/.test(text), 'Beta.first did not leak into the read')
})

test('e2e: same-named methods stay distinguishable end to end', async () => {
  const res = await query({ action: 'search', query: 'first' })
  assert.equal(res.success, true)
  const alpha = res.output.split('\n').find(l => l.includes('#Alpha.first'))
  const beta = res.output.split('\n').find(l => l.includes('#Beta.first'))
  assert.ok(alpha && beta, 'both same-named methods are listed with qualified nodeIds')
  assert.match(alpha, /lines 5-7/)
  assert.match(beta, /lines 16-18/)

  const betaHint = (await query({ action: 'explain', nodeId: `${fx.rel}#Beta.first` }))
    .output.match(/read: read_file offset=(\d+) limit=(\d+)/)
  assert.ok(betaHint)
  const read = await readFileTool.readFile(fx.abs, Number(betaHint[1]), Number(betaHint[2]))
  assert.match(bodyLines(read.output).map(l => l.text).join('\n'), /return 2/)
})

test('e2e: a one-line symbol gets no invented range and no fake limit', async () => {
  const res = await query({ action: 'explain', nodeId: `${fx.rel}#SIMPLE` })
  assert.equal(res.success, true)
  assert.match(res.output, /:2\b/)
  assert.match(res.output, /end line not recorded/)
  assert.ok(!/limit=1\b/.test(res.output), 'a one-line limit would claim the body is one line')
})

test('e2e: file action lists ranges that match the real source', async () => {
  const res = await query({ action: 'file', path: fx.rel })
  assert.equal(res.success, true)
  assert.match(res.output, /first \[method\] \(Alpha\) lines 5-7/)
  assert.match(res.output, /second \[method\] \(Alpha\) lines 9-12/)
  assert.ok(!/PARSE TRUNCATED/.test(res.output), 'a clean parse carries no warning')
})

// ─── Настоящий парсер: Rust sidecar ────────────────────────────────────────

test('e2e (real parser): sidecar ranges match the source text', async (t) => {
  let symbols
  try {
    const client = transpile('src/core/sidecar/sidecarClient.ts')
    symbols = await client.sidecarSymbols(fx.abs, FIXTURE)
  } catch (e) {
    t.skip(`sidecar недоступен: ${e instanceof Error ? e.message : String(e)}`)
    return
  }
  if (!symbols?.supported) {
    t.skip('sidecar не поддерживает .ts в этой сборке')
    return
  }

  const resolver = transpile('src/core/projectMap/mapResolver.ts', {
    './mapStore': {
      fileNodeId: (p) => p,
      symbolNodeId: (f, name, parent) => (parent ? `${f}#${parent}.${name}` : `${f}#${name}`),
      packageNodeId: (n) => `pkg:${n}`,
      edgeId: (a, b, c, d) => `${a}|${b}|${c}|${d}`,
      ensurePackageNode: () => {},
    },
  })
  const { db: db2, store: store2 } = setupDb()
  const query2 = setupQuery(store2)
  const nodes = resolver.definitionsToNodes(P, fx.rel, symbols.definitions)
  indexFile(db2, store2, fx.rel, nodes, symbols.truncated)

  const sourceLines = FIXTURE.split('\n')
  let checked = 0

  for (const node of nodes) {
    if (node.kind === 'file' || node.kind === 'package') continue
    if (!node.lineEnd || node.lineEnd <= node.lineStart) continue
    const body = sourceLines.slice(node.lineStart - 1, node.lineEnd).join('\n')
    assert.ok(
      body.includes(node.name) || /^\s*(class|interface|type|const|function|async)/.test(body),
      `parser range for ${node.name} (${node.lineStart}-${node.lineEnd}) does not contain it:\n${body}`,
    )
    checked++
  }
  assert.ok(checked >= 3, `expected several parsed symbols with bodies, got ${checked}`)

  // И главное: подсказка из карты читает ровно этот символ.
  const target = nodes.find(n => n.name === 'second' && n.parentName === 'Alpha')
  assert.ok(target, 'parser found Alpha.second')
  const res = await query2({ action: 'explain', nodeId: target.id })
  const m = res.output.match(/read: read_file offset=(\d+) limit=(\d+)/)
  assert.ok(m, res.output)
  const read = await readFileTool.readFile(fx.abs, Number(m[1]), Number(m[2]))
  const text = bodyLines(read.output).map(l => l.text).join('\n')
  assert.match(text, /async second/, 'the hint points at the real method signature')

  db2.close()
})

// ─── Уборка ────────────────────────────────────────────────────────────────

test.after(async () => {
  db.close()
  fs.rmSync(fx.dir, { recursive: true, force: true })
  // Парсерный тест поднимает настоящий процесс sidecar; без явной остановки
  // node --test не выходит (дочерний процесс держит event loop).
  try {
    await transpile('src/core/sidecar/sidecarClient.ts').shutdownSidecar()
  } catch { /* sidecar не поднимался — нечего останавливать */ }
})
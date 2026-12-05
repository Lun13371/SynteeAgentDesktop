/**
 * §map-honest-coverage — карта говорит, когда она знает не всё.
 *
 * Зачем: `file`/`search`/`affected` выглядели полными даже там, где парсер
 * оборвался на капе (MAX_NODES/MAX_DEFINITIONS в Rust sidecar) или файла нет
 * в индексе вовсе. Модель читала «символа нет в списке» как «нет в проекте» и
 * шла править не то место. Самая дорогая ошибка навигации.
 *
 * Фиксируются пять обязательств:
 *  1. файл вне индекса → NOT INDEXED + что делать вместо;
 *  2. усечённый разбор → PARSE TRUNCATED, список не выдаётся за полный;
 *  3. хит search из усечённого файла помечен неполным свидетельством;
 *  4. ноль матчей при наличии усечённых файлов не подаётся как доказательство;
 *  5. affected/overview не позволяют принять «нет зависимых» за факт.
 *
 * Обратная сторона тоже проверяется: у целого файла пометок НЕТ — иначе шум
 * съедает квоту бюджета в каждом ответе.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)

const P = 'p1'
const TRUNCATED = 'src/core/agent/Agent.ts'
const CLEAN = 'src/core/tools/projectMap.ts'
const MISSING = 'src/renderer/src/styles/theme.css'

const mk = (id, name, kind, opts = {}) => ({
  id,
  projectId: P,
  filePath: opts.filePath ?? CLEAN,
  name,
  kind,
  parentName: opts.parentName ?? null,
  lineStart: opts.lineStart ?? 10,
  lineEnd: opts.lineEnd ?? opts.lineStart ?? 10,
  signature: opts.signature ?? '',
  exported: opts.exported ?? false,
  doc: opts.doc ?? null,
})

const NODES = [
  mk(`${TRUNCATED}#Agent.run`, 'run', 'method', { filePath: TRUNCATED, parentName: 'Agent', lineStart: 520, lineEnd: 2631 }),
  mk(`${CLEAN}#fmtNode`, 'fmtNode', 'function', { lineStart: 58, lineEnd: 61 }),
  mk(`${CLEAN}#fmtEdge`, 'fmtEdge', 'function', { lineStart: 63, lineEnd: 70 }),
]

const FILES = [
  { projectId: P, path: TRUNCATED, language: 'typescript', hash: 'h1', mtime: 1, size: 187048, parser: 'tree-sitter', truncated: true, indexedAt: 1 },
  { projectId: P, path: CLEAN, language: 'typescript', hash: 'h2', mtime: 2, size: 30000, parser: 'tree-sitter', truncated: false, indexedAt: 1 },
]

/**
 * Шим ровно того, что зовут ветки file/search/explain/affected/overview.
 * Отличие от map-node-range: добавлены getFile и флаг truncated — без них
 * честность покрытия проверить нечем.
 */
function makeApi(files = FILES) {
  const store = {
    getStatus: () => ({ state: 'ready', totalNodes: NODES.length, totalEdges: 0, indexedFiles: files.length }),
    findNodes: (_pid, q) => NODES.filter(n => n.name.toLowerCase().includes(String(q).toLowerCase())),
    getNode: (_pid, id) => NODES.find(n => n.id === id) ?? null,
    getFile: (_pid, p) => files.find(f => f.path === p) ?? null,
    listFiles: () => files,
    getCallers: () => [],
    getCallees: () => [],
    countNodeEdges: () => 0,
    getFileSymbols: (_pid, p, limit) => {
      const all = NODES.filter(n => n.filePath === p && n.kind !== 'file')
      return { total: all.length, nodes: all.slice(0, limit) }
    },
    getFileEdges: () => [],
    getImportHubs: () => [],
  }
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
      getSnapshot: () => ({ nodes: new Map(), edges: 0, outgoing: new Map(), incoming: new Map(), coverage: { nodesTruncated: false, edgesTruncated: false } }),
    },
    '../logger': { log: () => {} },
  }

  const source = fs.readFileSync(path.join(root, 'src/core/tools/projectMap.ts'), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const req = (spec) => (requireShim[spec] ? requireShim[spec] : nodeRequire(spec))
  new Function('exports', 'require', 'module', js)(module.exports, req, module)
  return (args) => module.exports.projectMapQuery({ budget: 4000, ...args }, P)
}

const api = makeApi()

// ─── 1. Файла нет в индексе ────────────────────────────────────────────────

test('file: a file outside the index says NOT INDEXED and what to do instead', async () => {
  const res = await api({ action: 'file', path: MISSING })
  assert.equal(res.success, true)
  assert.match(res.output, /No map data for/)
  assert.match(res.output, /NOT INDEXED/)
  assert.match(res.output, /evidence of absence/)
  assert.match(res.output, /search_code/)
})

// ─── 2. Разбор усечён на капе ──────────────────────────────────────────────

test('file: a truncated parse is labelled instead of passing as a complete list', async () => {
  const res = await api({ action: 'file', path: TRUNCATED })
  assert.equal(res.success, true)
  assert.match(res.output, /PARSE TRUNCATED/)
  assert.match(res.output, /may still exist here/)
  assert.match(res.output, /run \[method\] \(Agent\) lines 520-2631/, 'known symbols are still listed')
})

test('file: a clean file carries no coverage noise at all', async () => {
  const res = await api({ action: 'file', path: CLEAN })
  assert.equal(res.success, true)
  assert.ok(!/coverage:/i.test(res.output))
  assert.ok(!/NOT INDEXED|PARSE TRUNCATED/.test(res.output))
})

// ─── 3. Хит из усечённого файла ────────────────────────────────────────────

test('search: a hit from a truncated file is marked as incomplete evidence', async () => {
  const res = await api({ action: 'search', query: 'run' })
  assert.equal(res.success, true)
  assert.match(res.output, /run \[method\] lines 520-2631/)
  assert.match(res.output, /file parse truncated — list is incomplete/)
})

test('search: a hit from a clean file is not marked', async () => {
  const res = await api({ action: 'search', query: 'fmtEdge' })
  assert.equal(res.success, true)
  assert.ok(!/parse truncated/i.test(res.output))
})

// ─── 4. Ноль матчей при усечённых файлах ───────────────────────────────────

test('search: zero matches admits that a truncation can hide the symbol', async () => {
  const res = await api({ action: 'search', query: 'definitelyNotARealSymbolXyz' })
  assert.equal(res.success, true)
  assert.match(res.output, /No symbols matching/)
  assert.match(res.output, /truncated parse/)
  assert.match(res.output, /may exist without being listed/)
  assert.ok(res.output.includes(TRUNCATED), 'names a file worth checking')
})

// ─── 5. explain / affected / overview ──────────────────────────────────────

test('explain: the coverage warning comes before the read hint', async () => {
  const res = await api({ action: 'explain', nodeId: `${TRUNCATED}#Agent.run` })
  assert.equal(res.success, true)
  assert.match(res.output, /PARSE TRUNCATED/)
  assert.ok(res.output.indexOf('PARSE TRUNCATED') < res.output.indexOf('read:'), 'warning is read first')
})

test('affected: zero dependents is not sold as proof when the target is truncated', async () => {
  const res = await api({ action: 'affected', nodeId: `${TRUNCATED}#Agent.run` })
  assert.equal(res.success, true)
  assert.match(res.output, /No dependents found/)
  assert.match(res.output, /PARSE TRUNCATED/)
})

test('overview: reports how many indexed files have an incomplete parse', async () => {
  const res = await api({ action: 'overview' })
  assert.equal(res.success, true)
  assert.match(res.output, /Parse coverage: 1 of 2 indexed files hit the parser cap/)
  assert.ok(res.output.includes(TRUNCATED))
})

test('overview: stays silent when every parse is complete', async () => {
  const cleanApi = makeApi(FILES.map(f => ({ ...f, truncated: false })))
  const res = await cleanApi({ action: 'overview' })
  assert.equal(res.success, true)
  assert.ok(!/Parse coverage:/.test(res.output), 'no caveat when there is nothing to caveat')
})
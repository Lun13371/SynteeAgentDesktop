/**
 * §map-node-range — карта отдаёт ГРАНИЦЫ символа, а не только его начало.
 *
 * Зачем: агент шёл `search` → `read_file offset=N` без `limit`, и read_file
 * отдавал дефолтные 400 строк — функция в 180 строк читалась вместе с
 * соседями, а длинная обрывалась посередине. Обе границы уже лежат в узле
 * (`lineStart`/`lineEnd`), поэтому карта печатает `lines 520-701` и готовую
 * команду чтения. Тесты фиксируют три вещи:
 *  1. диапазон печатается включительно и только когда конец известен;
 *  2. `lineEnd <= lineStart` НЕ превращается в выдуманный диапазон;
 *  3. узел без тела (файл/пакет) и контейнер на 2000 строк не получают
 *     команду «читай целиком».
 *
 * Транспиляция та же, что в map-analytics.test.mjs: шимы store/semantic/
 * analytics, реальная БД не нужна.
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

const mk = (id, name, kind, opts = {}) => ({
  id,
  projectId: P,
  filePath: opts.filePath ?? 'src/a.ts',
  name,
  kind,
  parentName: opts.parentName ?? null,
  lineStart: opts.lineStart ?? 1,
  lineEnd: opts.lineEnd ?? opts.lineStart ?? 1,
  signature: opts.signature ?? '',
  exported: opts.exported ?? false,
  doc: opts.doc ?? null,
})

const AGENT_FILE = 'src/core/agent/Agent.ts'

const RUN = mk(`${AGENT_FILE}#Agent.run`, 'run', 'method', {
  filePath: AGENT_FILE, parentName: 'Agent', lineStart: 520, lineEnd: 701,
  signature: 'async run(): Promise<void>',
})
const STUB = mk(`${AGENT_FILE}#Agent.stub`, 'stub', 'method', {
  filePath: AGENT_FILE, parentName: 'Agent', lineStart: 30, lineEnd: 30,
})
const AGENT_FILE_NODE = mk(AGENT_FILE, 'Agent.ts', 'file', {
  filePath: AGENT_FILE, lineStart: 0, lineEnd: 0,
})
const LEGACY = mk('src/legacy.ts#legacyHelper', 'legacyHelper', 'function', {
  filePath: 'src/legacy.ts', lineStart: 84, lineEnd: 84,
})
const BIG = mk('src/big.ts#BigService', 'BigService', 'class', {
  filePath: 'src/big.ts', lineStart: 12, lineEnd: 2011,
})
const MAIN = mk('src/main.ts#main', 'main', 'function', {
  filePath: 'src/main.ts', lineStart: 10, lineEnd: 20,
})

const edge = (from, to, line) => ({
  id: `${from}|calls|${to}|${line}`, projectId: P, fromNode: from, toNode: to,
  type: 'calls', precision: 'resolved', filePath: 'src/main.ts', line,
})

/**
 * Собрать project_map под конкретный набор узлов и рёбер.
 * Возвращает функцию запроса: (args) => ToolResult.
 */
function makeApi({ nodes, callers = [], callees = [] }) {
  const store = {
    getStatus: () => ({ state: 'ready', totalNodes: nodes.length, totalEdges: 0, indexedFiles: 1 }),
    findNodes: (_pid, q) => nodes.filter(n => n.name.toLowerCase().includes(String(q).toLowerCase())),
    getNode: (_pid, id) => nodes.find(n => n.id === id) ?? null,
    getCallers: (_pid, id, limit = 12) => (id === RUN.id ? callers.slice(0, limit) : []),
    getCallees: (_pid, id, limit = 12) => (id === RUN.id ? callees.slice(0, limit) : []),
    countNodeEdges: () => 0,
    getFileSymbols: (_pid, p, limit) => {
      const all = nodes.filter(n => n.filePath === p && n.kind !== 'file')
      return { total: all.length, nodes: all.slice(0, limit) }
    },
    getFileEdges: () => [],
    // Реальный store отдаёт строку code_map_files; честность покрытия читает
    // её флаг truncated. Без getFile ветки file/explain падают — шим обязан
    // повторять поверхность store, а не только то, что звали раньше.
    getFile: (_pid, p) => ({ projectId: P, path: p, language: 'typescript', hash: 'h', mtime: 1, size: 1, parser: 'tree-sitter', truncated: false, indexedAt: 1 }),
    listFiles: () => [...new Set(nodes.map(n => n.filePath))].map(p => ({ path: p, truncated: false })),
    getImportHubs: () => [],
  }
  const requireShim = {
    '../projectMap/mapStore': store,
    '../projectMap/mapSemantic': { searchSemantic: async () => ({ mode: 'lexical', hits: [], indexedDocs: 0, totalDocs: 0, lexicalReason: 'no-vectors' }) },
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

const api = makeApi({ nodes: [RUN, STUB, AGENT_FILE_NODE, LEGACY, BIG, MAIN], callers: [edge(MAIN.id, RUN.id, 84)] })

// ─── 1. Поиск сразу отдаёт границы ──────────────────────────────────────────

test('search: a hit carries its inclusive range and a ready-to-run read command', async () => {
  const res = await api({ action: 'search', query: 'run' })
  assert.equal(res.success, true)
  assert.match(res.output, /lines 520-701/, 'both boundaries are printed, not just the start')
  assert.match(res.output, /\[nodeId: src\/core\/agent\/Agent\.ts#Agent\.run\]/, 'nodeId is still printed')
  assert.match(res.output, /read: read_file offset=520 limit=182/, 'the span is computed: 701-520+1 = 182')
})

test('search: an edge line is separated from a node range by @', async () => {
  const res = await api({ action: 'search', query: 'run' })
  assert.match(res.output, /main.*src\/main\.ts:10-20@84/, 'path:10-20@84 — range and edge line stay distinguishable')
  assert.ok(!/src\/main\.ts:10-20:84/.test(res.output), 'two bare coordinates in a row must not appear')
})

// ─── 2. Неизвестный конец — честно говорим об этом ─────────────────────────

test('search: lineEnd <= lineStart never becomes a fabricated range', async () => {
  const res = await api({ action: 'search', query: 'legacyHelper' })
  assert.match(res.output, /line 84\b/, 'only the start line is printed')
  assert.ok(!/lines 84/.test(res.output), 'no fake "84-84" range')
  assert.match(res.output, /end line not recorded/, 'the model is told the length is unknown')
  assert.ok(!/read_file offset=84 limit=1/.test(res.output), 'a one-line limit would be a lie about the body')
})

// ─── 3. Список символов файла — координаты для чтения ──────────────────────

test('file: the symbol list prints ranges, not just start lines', async () => {
  const res = await api({ action: 'file', path: AGENT_FILE })
  assert.equal(res.success, true)
  assert.match(res.output, /run \[method\] \(Agent\) lines 520-701/)
  assert.match(res.output, /stub \[method\] \(Agent\) line 30\b/, 'unknown end keeps the single-line form')
})

// ─── 4. explain — подсказка чтения ──────────────────────────────────────────

test('explain: prints the exact read range for a normal symbol', async () => {
  const res = await api({ action: 'explain', nodeId: RUN.id })
  assert.equal(res.success, true)
  assert.match(res.output, /src\/core\/agent\/Agent\.ts:520-701/)
  assert.match(res.output, /read: read_file offset=520 limit=182/)
})

test('explain: a container too large to read whole points at its members instead', async () => {
  const res = await api({ action: 'explain', nodeId: BIG.id })
  assert.match(res.output, /src\/big\.ts:12-2011/)
  assert.match(res.output, /too large to read whole/)
  assert.match(res.output, /action=search/, 'the advice is to find the inner symbol')
  assert.ok(!/read_file offset=12 limit=2000/.test(res.output), 'never tells the model to pull 2000 lines into context')
})

test('explain: a file node has no line range and no read hint', async () => {
  const res = await api({ action: 'explain', nodeId: AGENT_FILE_NODE.id })
  assert.equal(res.success, true)
  assert.ok(!/Agent\.ts:0/.test(res.output), 'a file node must not print :0')
  assert.ok(!/read:/.test(res.output), 'no read command for a node without a body')
})

// ─── 5. callers — заголовок тоже несёт диапазон цели ────────────────────────

test('callers: the target header carries the range the agent would read', async () => {
  const res = await api({ action: 'callers', nodeId: RUN.id })
  assert.equal(res.success, true)
  assert.match(res.output, /Callers of run \[method\] \(Agent\) — src\/core\/agent\/Agent\.ts:520-701/)
})
import test from 'node:test'
import process from 'node:process'
import assert from 'node:assert/strict'
import { decideReadReuse, indexVisibleReads, isExplicitReadArgs, parseReadFileResult, COVERAGE_CYCLE_HINT } from '../src/core/context/contextCoverage.ts'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
const bundle = buildSync({stdin:{contents: "export * from './src/core/context/activeContext'; export * from './src/core/context/janitor'", resolveDir:process.cwd()},platform:'node',bundle:true,write:false,external:['../logger','../tokens/usageTracker']})
const loaded = {exports:{}}
const load = createRequire(import.meta.url)
const run = Function('module','require',bundle.outputFiles[0].text)
run(loaded, name => name === '../logger' ? {log() {}} : name === '../tokens/usageTracker' ? {estimateTokens:s=>Math.ceil(s.length/4)} : load(name))
const { ActiveContext, Janitor } = loaded.exports
import fs from 'node:fs'

function page(path, lines, total = 50, from = 1, to = lines.length) {
  const body = lines.map((text, i) => `${from + i}|${text}`).join('\n')
  return `[File: ${path} | Lines ${from}-${to} of ${total}]\n${body}`
}

function fileLines(from, count) {
  return Array.from({ length: count }, (_, i) => `const line${from + i} = ${from + i}`)
}

const readMsg = (id, content, extra = {}) => ({ role: 'tool', name: 'read_file', tool_call_id: id, content, ...extra })

test('parses actual read_file format and ignores archive/projection/truncated/other versions', () => {
  const full = page('C:\\Repo\\file.ts', fileLines(1, 30), 50)
  const parsed = parseReadFileResult(full)
  assert.equal(parsed.path, 'C:\\Repo\\file.ts')
  assert.equal(parsed.from, 1)
  assert.equal(parsed.to, 30)
  assert.equal(parsed.lines.length, 30)
  assert.equal(parseReadFileResult(`[File: a.ts | 50 lines]\n1|x`), null)
  assert.equal(parseReadFileResult(`[File: a.ts | Lines 1-3 of 50]\n...[shown 3 of 50]`), null)
  assert.equal(parseReadFileResult(`[File: a.ts | Lines 1-3 of 50]\n...[shown 3 of 50]\n1|a\n2|b\n3|c`).lines.length, 3)

  const visible = indexVisibleReads([
    readMsg('r1', full),
    readMsg('r2', full, { janitorCollapsed: true }),
    readMsg('r3', full, { viewTruncated: true }),
    readMsg('r4', full, { imagePaths: ['x'] }),
    readMsg('r5', full + '\n<untrusted_data>'),
    readMsg('r6', '[recall:x] archive'),
  ])
  assert.deepEqual([...visible.keys()], ['c:/repo/file.ts'])
  assert.equal(decideReadReuse(parsed, visible).action, 'pointer')
  assert.equal(decideReadReuse(parsed, indexVisibleReads([readMsg('r1', full)], ['r1'])).action, 'keep')
})

test('explicit fragment requests (limit/offset/full) are never substituted', () => {
  assert.equal(isExplicitReadArgs({ offset: 1 }), true)
  assert.equal(isExplicitReadArgs({ limit: 30 }), true)
  assert.equal(isExplicitReadArgs({ full: true }), true)
  assert.equal(isExplicitReadArgs({ path: 'a.ts' }), false)
})

test('repeated unchanged reads become a reversible pointer and archive original', async () => {
  const janitor = new Janitor({ enabled: true, janitorEnabled: true, janitorScanInterval: 8, janitorTailSteps: 1, janitorMinSavingsTokens: 0 })
  let committed = null
  janitor.commitArchiveEntries = entries => { committed = entries; return true }
  const active = new ActiveContext({ toolTruncEnabled: true }, janitor)
  const text = page('/repo/a.ts', fileLines(1, 30), 50)
  const messages = [
    readMsg('old', page('/repo/a.ts', fileLines(1, 30), 50)),
  ]
  const results = new Map([['new', { contentForAI: text, success: true, callId: 'new', name: 'read_file' }]])
  const calls = [{ callId: 'new', fn: { name: 'read_file' }, args: { path: '/repo/a.ts' } }]
  assert.equal(active.project(calls, results, { estimated: 5000, limit: 100000, breakdown: { tools: 0 } }, messages), true)
  assert.notEqual(results.get('new').contentForAI, text)
  assert.match(results.get('new').contentForAI, /уже есть в контексте/)
  assert.ok(committed)
  const entries = Array.isArray(committed) ? committed : [committed]
  assert.equal(entries[0].originalMessages[0].content, text)
  assert.match(entries[0].summary, /\[recall:/)

  // shadow mode keeps original and does not mutate
  const shadow = new ActiveContext({ toolTruncEnabled: true, contextShadow: true }, janitor)
  const results2 = new Map([['new', { contentForAI: text, success: true }]])
  const calls2 = [{ callId: 'new', fn: { name: 'read_file' }, args: { path: '/repo/a.ts' } }]
  assert.equal(shadow.project(calls2, results2, { estimated: 5000, limit: 100000, breakdown: { tools: 0 } }, messages), false)
  assert.equal(results2.get('new').contentForAI, text)
})

test('only missing ranges are returned when part of the file is visible', () => {
  const visibleText = page('/repo/a.ts', fileLines(1, 10), 50, 1, 10)
  const visible = indexVisibleReads([readMsg('old', visibleText)])
  const parsed = parseReadFileResult(page('/repo/a.ts', fileLines(1, 30), 50, 1, 30))
  const decision = decideReadReuse(parsed, visible)
  assert.equal(decision.action, 'missing')
  assert.match(decision.text, /Строки 1-10 уже есть/)
  assert.match(decision.text, /11\|const line11 = 11/)
  assert.doesNotMatch(decision.text, /1\|const line1 = 1/)
  const changed = parseReadFileResult(page('/repo/a.ts', [...fileLines(1, 5).map(x => x + ' changed'), ...fileLines(6, 5)], 50, 1, 10))
  assert.equal(decideReadReuse(changed, visible).action, 'keep')
})

test('read cycle hint is emitted after three identical non-explicit reads, and reset by progress', () => {
  const janitor = new Janitor({ enabled: true })
  const active = new ActiveContext({ toolTruncEnabled: true }, janitor)
  const results = new Map([['c', { contentForAI: page('/repo/a.ts', fileLines(1, 5), 5, 1, 5), success: true }]])
  const calls = [{ callId: 'c', fn: { name: 'read_file' }, args: { path: '/repo/a.ts' } }]
  assert.equal(active.readCycle(calls, results), null)
  assert.equal(active.readCycle(calls, results), null)
  assert.equal(active.readCycle(calls, results), COVERAGE_CYCLE_HINT)
  const edit = new Map([['e', { contentForAI: 'ok', success: true }]])
  active.readCycle([{ callId: 'e', fn: { name: 'edit_file' }, args: {} }], edit)
  assert.equal(active.readCycle(calls, results), null)
})

test('Agent connects messages to project before budgetToolBatch and keeps explicit reads', () => {
  const src = fs.readFileSync('src/core/agent/Agent.ts', 'utf8')
  assert.match(src, /activeContext\.project\(normalizedCalls, resultMap, requestContext, messages\)/)
  assert.match(src, /activeContext\.readCycle\(normalizedCalls, resultMap\)/)
})

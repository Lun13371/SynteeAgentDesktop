/**
 * Входной token-бюджет выдачи инструментов: контракт budgetToolBatch,
 * приоритеты, дедуп, tool-aware границы и сохранность JSON.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const usage = { estimateTokens: text => Math.ceil(String(text ?? '').length / 4) }
const cache = new Map()
const nodeRequire = createRequire(import.meta.url)

function loadModule(rel) {
  const norm = path.normalize(rel).replace(/\\/g, '/')
  if (cache.has(norm)) return cache.get(norm)
  const source = fs.readFileSync(path.join(root, norm), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const requireShim = (spec) => {
    const resolved = path.join(path.dirname(norm), spec).replace(/\\/g, '/')
    if (resolved.endsWith('tokens/usageTracker')) return usage
    return nodeRequire(spec)
  }
  vm.runInNewContext(js, { module, exports: module.exports, require: requireShim })
  cache.set(norm, module.exports)
  return module.exports
}

const { budgetToolBatch, RECALL_MARKER_RESERVE_TOKENS } = loadModule('src/core/context/toolOutputBudget.ts')
const tok = usage.estimateTokens

function assertBudget(results, maxTokens, { allowProtectedOverflow = false } = {}) {
  const total = results.reduce((sum, r) => sum + tok(r.text), 0)
  const reserved = results.filter(r => r.truncated).length * RECALL_MARKER_RESERVE_TOKENS
  if (!allowProtectedOverflow) {
    assert.ok(total + reserved <= maxTokens, `total ${total} + reserve ${reserved} <= ${maxTokens}`)
  }
  return total
}

function numberedFile(p, lines, total = lines.length) {
  return `[File: ${p} | Lines 1-${lines.length} of ${total}]\n` + lines.map((l, i) => `${i + 1}|${l}`).join('\n')
}

function lineOf(s) { return 'x'.repeat(s) }

test('budgetToolBatch: пустой список и полный запас не меняют текст', () => {
  const empty = budgetToolBatch([], 100)
  assert.equal(empty.length, 0)
  const items = [
    { name: 'read_file', text: 'short one' },
    { name: 'run_command', text: '[exit: 0]\nok' },
  ]
  const out = budgetToolBatch(items, 100)
  assert.equal(out.length, 2)
  assert.equal(JSON.stringify(out.map(x => x.text)), JSON.stringify(items.map(x => x.text)))
  assert.equal(JSON.stringify(out.map(x => x.truncated)), JSON.stringify([false, false]))
})

test('budgetToolBatch: 0 бюджета не падает и даёт truncated-заглушки', () => {
  const out = budgetToolBatch([{ name: 'read_file', text: 'abc'.repeat(100) }], 0)
  assert.equal(out.length, 1)
  assert.equal(out[0].text, '')
  assert.equal(out[0].truncated, true)
})

test('read_file: держит шапку, целые строки, offset продолжения и recall', () => {
  const lines = Array.from({ length: 80 }, (_, i) => `line-${i}-${lineOf(40)}`)
  const text = numberedFile('C:/x.ts', lines)
  const maxTokens = 120
  const [out] = budgetToolBatch([{ name: 'read_file', text, args: { path: 'C:/x.ts' } }], maxTokens)
  assert.equal(out.truncated, true)
  assert.match(out.text, /^\[File: C:\/x\.ts/)
  assert.match(out.text, /строки 1–\d+ из 80/)
  assert.match(out.text, /read_file\(path="C:\/x\.ts", offset=\d+\)/)
  assert.match(out.text, /recall/)
  assert.ok(tok(out.text) <= maxTokens)
  const body = out.text.split('\n').filter(l => /^\d+\|/.test(l))
  assert.ok(body.length > 0, 'должна остаться хотя бы одна целая строка')
  for (const line of body) assert.match(line, /^\d+\|line-\d+-x+$/)
  assertBudget([out], maxTokens)
})

test('read_files: не оставляет строк без заголовка файла и перечисляет пропущенные', () => {
  const a = `=== a.ts | 60 lines ===\n` + Array.from({ length: 60 }, (_, i) => `${i + 1}|${'a'.repeat(18)}`).join('\n')
  const b = `=== b.ts | 60 lines ===\n` + Array.from({ length: 60 }, (_, i) => `${i + 1}|${'b'.repeat(18)}`).join('\n')
  const maxTokens = 140
  const [out] = budgetToolBatch([{ name: 'read_files', text: `${a}\n\n${b}`, args: { paths: ['a.ts', 'b.ts'] } }], maxTokens)
  assert.equal(out.truncated, true)
  assert.match(out.text, /^=== a\.ts \| 60 lines ===/)
  assert.match(out.text, /b\.ts/)
  assert.match(out.text, /read_file\(path="b\.ts", offset=1\)|read_file\(path="a\.ts"/)
  assert.match(out.text, /recall/)
  assertBudget([out], maxTokens)
})

test('search_code: рвёт только по строкам внутри файла-блока, не по «голым» совпадениям', () => {
  const block = (file) => `● ${file} (50 matches, showing 20)\n` + Array.from({ length: 20 }, (_, i) => `  > ${i + 20}: const value${i} = ${'q'.repeat(30)}`).join('\n')
  const text = `[search_code: 100 matches in 2 files — showing 40 in 2 files (regex, smart-case)]\n${block('src/a.ts')}\n${block('src/b.ts')}`
  const maxTokens = 160
  const [out] = budgetToolBatch([{ name: 'search_code', text, args: { pattern: 'value', path: 'src', max_results: 100 } }], maxTokens)
  assert.equal(out.truncated, true)
  assert.match(out.text, /^\[search_code: 100 matches/)
  assert.match(out.text, /● src\/a\.ts/)
  assert.match(out.text, /search_code\(pattern="value"/)
  assert.match(out.text, /recall/)
  const lines = out.text.split('\n')
  for (const line of lines) {
    if (/^\s+[>-] \d+:/.test(line)) {
      const idx = lines.indexOf(line)
      assert.ok(lines.slice(0, idx).some(l => l.startsWith('● ')), `строка без файла: ${line}`)
    }
  }
  assertBudget([out], maxTokens)
})

test('run_command/log: сохраняет [exit], хвост ошибки, явный диапазон пропуска и recall', () => {
  const lines = ['[exit: 1]', '[stdout]:']
  for (let i = 0; i < 120; i++) lines.push(`stdout line ${i} ${'z'.repeat(30)}`)
  lines.push('[stderr]:', 'Error: final failure at line 42')
  const text = lines.join('\n')
  const maxTokens = 120
  const [out] = budgetToolBatch([{ name: 'run_command', text, args: { command: 'npm test' } }], maxTokens)
  assert.equal(out.truncated, true)
  assert.match(out.text, /^\[exit: 1\]/)
  assert.match(out.text, /Error: final failure at line 42/)
  assert.match(out.text, /пропущены строки \d+–\d+/)
  assert.match(out.text, /recall/)
  assertBudget([out], maxTokens)
})

test('приоритет: ошибка остаётся целиком, шумный fetch_page ужимается', () => {
  const error = '[exit: 1]\n' + 'Error: cannot resolve module foo\n' + 'E'.repeat(180)
  const page = '---FETCH_META---\nurl: https://example.test/big\n---END_META---\n\n' + Array.from({ length: 150 }, (_, i) => `paragraph ${i} ${'p'.repeat(40)}`).join('\n')
  const maxTokens = 180
  const out = budgetToolBatch([
    { name: 'fetch_page', text: page, args: { url: 'https://example.test/big' } },
    { name: 'run_command', text: error, args: { command: 'bad' } },
  ], maxTokens)
  assert.equal(out[1].text, error)
  assert.equal(out[1].truncated, false)
  assert.equal(out[0].truncated, true)
  assert.match(out[0].text, /fetch_page\(url="https:\/\/example\.test\/big"/)
  assertBudget(out, maxTokens)
})

test('protected: ошибка/diff/визуал не трогаются (даже сверх бюджета), остальное ужимается', () => {
  const protectedText = '[exit: 2]\nError: protected failure\n' + 'X'.repeat(1500)
  const noisy = 'log line '.repeat(400)
  const [p, n] = budgetToolBatch([
    { name: 'run_command', text: protectedText, protected: true },
    { name: 'run_command', text: noisy },
  ], 140)
  assert.equal(p.text, protectedText)
  assert.equal(p.truncated, false)
  assert.equal(n.truncated, true)
  assertBudget([p, n], 140, { allowProtectedOverflow: true })
})

test('дедуп: одинаковый большой вывод не оплачивается дважды', () => {
  const big = 'same result line\n'.repeat(200)
  const out = budgetToolBatch([
    { name: 'read_file', text: big, args: { path: 'a.ts' } },
    { name: 'read_file', text: big, args: { path: 'a.ts' } },
  ], 1000)
  assert.equal(out[0].text, big)
  assert.equal(out[0].truncated, false)
  assert.equal(out[1].truncated, true)
  assert.match(out[1].text, /Повтор вывода #1/)
  assert.ok(tok(out[1].text) < tok(big))
  assertBudget(out, 1000)
})

test('JSON: остаётся валидным, не режется по символам, двигает next_offset', () => {
  const obj = {
    source: 'untrusted MCP data',
    result_id: 'r1',
    offset: 200,
    next_offset: 12200,
    text: 'x'.repeat(12000),
  }
  const text = JSON.stringify(obj, null, 2)
  const maxTokens = 170
  const [out] = budgetToolBatch([{ name: 'read_mcp_result', text, args: { result_id: 'r1' } }], maxTokens)
  assert.equal(out.truncated, true)
  let parsed
  assert.doesNotThrow(() => { parsed = JSON.parse(out.text) })
  assert.equal(parsed._truncated, true)
  assert.equal(parsed.result_id, 'r1')
  assert.equal(parsed.offset, 200)
  assert.ok(typeof parsed.next_offset === 'number' && parsed.next_offset > 200 && parsed.next_offset < 12200)
  assert.ok(parsed.text.length > 0 && parsed.text.length < 12000)
  assert.ok(tok(out.text) <= maxTokens)
  assertBudget([out], maxTokens)
})

test('diff: защищённый не меняется; незащищённый режется с явной ссылкой на recall', () => {
  const diff = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,2 +1,2 @@', '-old', '+new'].join('\n')
  const [protectedOut] = budgetToolBatch([{ name: 'run_command', text: diff, protected: true }], 20)
  assert.equal(protectedOut.text, diff)
  assert.equal(protectedOut.truncated, false)

  const huge = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts']
  for (let i = 0; i < 2; i++) {
    huge.push(`@@ -${i * 10 + 1},30 +${i * 10 + 1},30 @@`)
    for (let j = 0; j < 30; j++) huge.push(`-old line ${j} ${'o'.repeat(20)}`)
    for (let j = 0; j < 30; j++) huge.push(`+new line ${j} ${'n'.repeat(20)}`)
  }
  const diffText = huge.join('\n')
  const maxTokens = 180
  const [out] = budgetToolBatch([{ name: 'run_command', text: diffText }], maxTokens)
  assert.equal(out.truncated, true)
  assert.match(out.text, /diff --git a\/a\.ts/)
  assert.match(out.text, /recall/)
  assertBudget([out], maxTokens)
})

test('get_diagnostics: сохраняет Report/report_id для страницы продолжения', () => {
  const lines = [
    'Diagnostics: FINDINGS',
    'Counts: 20 error(s) (10 new), 2 warning(s).',
    'Coverage: 3/3 requested file(s) verified.',
    'Delta: +10 new | -0 resolved | 10 pre-existing',
    'Report: rep-42 (pass report_id to page without re-running checks)',
  ]
  for (let i = 0; i < 120; i++) lines.push(`NEW [eslint] ERROR src/file${i}.ts:10:2 — long message ${'m'.repeat(35)}`)
  const text = lines.join('\n')
  const maxTokens = 140
  const [out] = budgetToolBatch([{ name: 'get_diagnostics', text, args: { report_id: 'rep-42' } }], maxTokens)
  assert.equal(out.truncated, true)
  assert.match(out.text, /Report: rep-42/)
  assert.match(out.text, /get_diagnostics\(report_id="rep-42"\)/)
  assert.match(out.text, /recall/)
  assertBudget([out], maxTokens)
})

test('fetch_page и саб-агент: метаданные/идентификатор и ссылка продолжения', () => {
  const page = [
    '---FETCH_META---', 'title: Big page', 'url: https://example.test/page', '---END_META---', '',
    ...Array.from({ length: 100 }, (_, i) => `body line ${i} ${'b'.repeat(30)}`),
  ].join('\n')
  const agent = 'agent-7'
  const agentText = `[AGENT:${agent}] Subagent finished: ` + Array.from({ length: 80 }, (_, i) => `step ${i} ${'s'.repeat(25)}`).join(' ')
  const maxTokens = 420
  const out = budgetToolBatch([
    { name: 'fetch_page', text: page, args: { url: 'https://example.test/page' } },
    { name: 'spawn_agent', text: agentText, args: { task: 'do work' } },
  ], maxTokens)
  assert.equal(out[0].truncated, true)
  assert.match(out[0].text, /^---FETCH_META---/)
  assert.match(out[0].text, /fetch_page\(url="https:\/\/example\.test\/page"/)
  assert.equal(out[1].truncated, true)
  assert.match(out[1].text, new RegExp(`get_agent_status\\(agent_id="${agent}"\\)`))
  assertBudget(out, maxTokens)
})

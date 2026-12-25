/**
 * §prompt-budget — автоматическая сводка памяти в промпте не раздувается.
 *
 * Раньше ограничение было только по числу записей, а длина title у
 * user_fact / project_decision не обрезалась: в стартовый контекст попадали
 * целые отчёты о старых задачах. Здесь зафиксированы оба лимита.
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

function load(relPath) {
  const abs = path.resolve(root, relPath)
  const source = fs.readFileSync(abs, 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  new Function('exports', 'require', 'module', js)(module.exports, nodeRequire, module)
  return module.exports
}

const budget = load('src/core/memory/store/curatedBudget.ts')

test('a single memory line is capped, the full content stays in the database', () => {
  const long = { title: '', content: 'x'.repeat(5000) }
  const line = budget.formatCuratedMemoryLine(long)
  assert.ok(line.length <= budget.CURATED_LINE_MAX_CHARS, `line is ${line.length} chars`)
  assert.ok(line.endsWith('…'))
  assert.equal(budget.formatCuratedMemoryLine({ title: '  short   title ' }), 'short title')
  assert.equal(budget.formatCuratedMemoryLine({ title: '', content: '' }), '')
})

test('the whole block respects the character budget', () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({ title: `запись ${index} ` + 'y'.repeat(200) }))
  const summary = budget.composeCuratedSummary([
    { header: '[Память о пользователе]', rows },
    { header: '[Решения проекта]', rows },
  ])
  assert.ok(summary.length <= budget.CURATED_MEMORY_MAX_CHARS, `summary is ${summary.length} chars`)
  assert.ok(summary.startsWith('[Память о пользователе]'))
})

test('group headers are paid only when something lands in the group, duplicates are dropped', () => {
  const summary = budget.composeCuratedSummary([
    { header: '[Первая]', rows: [{ title: 'одно и то же' }] },
    { header: '[Пустая]', rows: [] },
    { header: '[Вторая]', rows: [{ title: 'одно и то же' }] },
  ])
  assert.ok(!summary.includes('[Пустая]'), 'empty group header is not sent')
  assert.ok(!summary.includes('[Вторая]'), 'a group with only duplicates is skipped')
  assert.equal(summary.split('одно и то же').length - 1, 1)
})

test('a tiny budget still yields a bounded, valid block', () => {
  const summary = budget.composeCuratedSummary(
    [{ header: '[Память]', rows: [{ title: 'a'.repeat(100) }, { title: 'b'.repeat(100) }] }],
    140,
  )
  assert.ok(summary.length <= 140)
})

test('the curated summary source keeps the budget wiring', () => {
  const source = fs.readFileSync(path.join(root, 'src/core/memory/store/search.ts'), 'utf8')
  assert.ok(source.includes('composeCuratedSummary(groups, budget)'), 'assembly goes through the pure budget helper')
  assert.ok(source.includes('extractTechnicalTokens(options.query)'), 'query relevance is used when a query is known')
  assert.ok(!/const title = \(.*\) \|\| \(.*content/.test(source), 'raw untruncated titles are gone')
})

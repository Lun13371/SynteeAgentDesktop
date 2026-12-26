/**
 * §extensions-catalog / §extensions-policy — каталог расширений остаётся
 * компактным при любом количестве установленного, а выключенное расширение
 * не блокирует работу наглухо: оно помечено ask и доступно через обычный
 * request_access (настройки политик нет).
 *
 * Гарантии:
 *  - сводка каталога короткая даже при 500 скиллах (никаких дампов на 19k символов);
 *  - поиск пагинируется, рекомендации ограничены по видам и бюджету символов;
 *  - ask-расширения попадают в рекомендации только при сильном совпадении,
 *    чтобы агент не дёргал пользователя диалогами без нужды;
 *  - политика выводится из состояния: включено → auto/always, выключено → ask.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)

/** Transpile TS → CJS with relative imports resolved (like prompt-budget.test). */
function load(relPath) {
  const abs = path.resolve(root, relPath)
  const js = nodeRequire('typescript').transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: 'commonjs', target: 'es2022', esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  new Function('exports', 'require', 'module', js)(module.exports, (spec) => {
    if (spec.startsWith('.')) return load(path.relative(root, resolveSpec(abs, spec)))
    return {}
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

const catalog = load('src/core/extensions/catalog.ts')
const policy = load('src/core/extensions/policy.ts')

const skill = (name, enabled = true, extra = {}) => ({
  kind: 'skill', id: `user::${name}/SKILL`, name,
  summary: extra.summary ?? `${name} does things.`,
  policy: policy.resolvePolicy({ enabled, always: false }),
  source: 'user',
  ...extra,
})

function buildCatalog(n = 85) {
  const entries = []
  for (let i = 0; i < n; i += 1) entries.push(skill(`skill-${i}`, i !== 79, { summary: 'Generic helper.' }))
  entries.push({
    kind: 'skill', id: 'user::pptx/SKILL', name: 'pptx', policy: policy.resolvePolicy({ enabled: true, always: true }),
    summary: 'Create and edit PowerPoint presentations.', keywords: ['presentation', 'slides'],
  })
  entries.push({
    kind: 'mcp', id: 'office', name: 'Office', policy: policy.resolvePolicy({ enabled: true }),
    summary: 'Microsoft Office automation.', status: 'connected', tools: ['docx_read', 'xlsx_write', 'pptx_build'],
  })
  entries.push({
    kind: 'mcp', id: 'playwright', name: 'Playwright', policy: policy.resolvePolicy({ enabled: true }),
    summary: 'Browser automation.', status: 'disconnected', tools: ['browser_navigate'],
  })
  entries.push({
    kind: 'plugin', id: 'hello', name: 'Hello Plugin', policy: policy.resolvePolicy({ enabled: true }),
    summary: 'Says hello.', status: 'stopped', tools: ['hello_say'],
  })
  return entries
}

test('catalogue summary stays compact at any size', () => {
  const entries = buildCatalog(500)
  const summary = catalog.summarizeCatalog(entries)
  assert.ok(summary.length < 800, `summary is ${summary.length} chars`)
  assert.match(summary, /Skills: 500 ready, 1 need request_access/)
  assert.match(summary, /request_access/)
  assert.doesNotMatch(summary, /skill-79/)
  assert.doesNotMatch(summary, /— /, 'no per-entry descriptions in the summary')
})

test('switched-off extensions stay findable and are marked ask', () => {
  const entries = buildCatalog()
  const result = catalog.searchCatalog(entries, 'skill-79')
  assert.equal(result.total, 1)
  assert.equal(result.page[0].policy, 'ask')
  const report = catalog.formatCatalogSearch(entries, 'skill-79')
  assert.match(report, /\[skill:ask\] skill-79/)
  assert.match(report, /request_access/)
})

test('search finds by name, keywords and tool names', () => {
  const entries = buildCatalog()
  assert.ok(catalog.searchCatalog(entries, 'pptx').page.some(e => e.name === 'pptx'), 'exact name match')
  assert.ok(catalog.searchCatalog(entries, 'presentation slides').page.some(e => e.name === 'pptx'), 'keyword match')
  const byTool = catalog.searchCatalog(entries, 'xlsx_write').page
  assert.ok(byTool.length > 0 && byTool.every(e => e.name === 'Office'), 'tool-name match')
})

test('search is paginated and limit is capped', () => {
  const entries = buildCatalog()
  const page1 = catalog.searchCatalog(entries, '', { offset: 0, limit: 5 })
  assert.equal(page1.page.length, 5)
  assert.equal(page1.nextOffset, 5)
  const page2 = catalog.searchCatalog(entries, '', { offset: 5, limit: 5 })
  assert.ok(page2.page.length > 0)
  assert.notEqual(page2.page[0].id, page1.page[0].id, 'no overlapping first entries')
  const capped = catalog.searchCatalog(entries, '', { limit: 99 })
  assert.ok(capped.page.length <= 20, 'limit is capped at 20')
})

test('relevant hints respect per-kind caps and char budget', () => {
  const entries = buildCatalog()
  const picked = catalog.rankRelevant(entries, 'сделай красивую pptx презентацию')
  const kinds = picked.map(e => e.kind)
  assert.ok(kinds.filter(k => k === 'skill').length <= 3)
  assert.ok(kinds.filter(k => k === 'mcp').length <= 2)
  assert.ok(picked.some(e => e.name === 'pptx'), 'skill found by name')
  const chars = picked.reduce((sum, e) => sum + catalog.formatCatalogEntry(e).length + 1, 0)
  assert.ok(chars <= 340, `block is ${chars} chars`)
  assert.deepEqual(catalog.rankRelevant(entries, ''), [], 'no query → no hints')
  assert.deepEqual(catalog.rankRelevant(entries, 'zxq nothing like this here'), [], 'no match → no hints')
})

test('formatted entries stay short and carry the policy tag', () => {
  const office = buildCatalog().find(e => e.name === 'Office')
  const line = catalog.formatCatalogEntry(office)
  assert.match(line, /\[mcp:auto\]/)
  assert.match(line, /tools: docx_read, xlsx_write, pptx_build/)
  assert.ok(line.length < 180, `line is ${line.length} chars`)
})

test('policy is derived from the toggle: enabled → auto/always, off → ask', () => {
  assert.equal(policy.resolvePolicy({ enabled: true }), 'auto')
  assert.equal(policy.resolvePolicy({ enabled: true, always: true }), 'always')
  assert.equal(policy.resolvePolicy({ enabled: false, always: true }), 'ask')
  assert.equal(policy.canLoad('auto'), true)
  assert.equal(policy.canLoad('always'), true)
  assert.equal(policy.canLoad('ask'), false, 'switched-off extension needs approval')
  assert.equal(policy.canLoad('ask', true), true, 'a chat grant unlocks it')
  assert.equal(policy.needsApproval('ask'), true)
})

test('ask extensions need a strong match to be recommended', () => {
  // 500 выключенных скиллов: по общему слову агент не должен звать пользователя.
  const entries = []
  for (let i = 0; i < 500; i += 1) entries.push(skill(`skill-${i}`, false, { summary: `Helper for task ${i}.` }))
  assert.deepEqual(catalog.rankRelevant(entries, 'task'), [], 'weak summary match does not surface ask entries')
  const strong = catalog.rankRelevant(entries, 'skill-42')
  assert.equal(strong[0].name, 'skill-42', 'exact name match ranks first')
  assert.equal(strong[0].policy, 'ask')
  assert.ok(strong.length <= 3, 'still capped')
})
/**
 * §prompt-cache / §prompt-sections — стабильный кешируемый префикс.
 *
 * Гарантии:
 *  - статичная часть buildSystemPrompt не зависит от query: список скиллов
 *    идёт в стабильном порядке, релевантные запросу подсказки — данные в
 *    динамическом хвосте;
 *  - one-shot skill остаётся доверенной инструкцией в статичной части и не
 *    теряется, даже если get_skill/list_extensions недоступны;
 *  - разрешения (ask → request_access) и доступность инструкций (get_skill,
 *    list_extensions) не теряются при переносе подсказок в хвост;
 *  - реальные части промпта сравниваются побайтно.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)
const cache = new Map()

function resolveSpec(from, spec) {
  const bare = path.resolve(path.dirname(from), spec)
  for (const candidate of [bare, `${bare}.ts`, path.join(bare, 'index.ts')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  return bare
}

function load(relPath) {
  const abs = path.resolve(root, relPath)
  if (cache.has(abs)) return cache.get(abs)
  const js = nodeRequire('typescript').transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: 'commonjs', target: 'es2022', esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const req = (spec) => {
    if (spec.startsWith('.')) return load(path.relative(root, resolveSpec(abs, spec)))
    if (spec.endsWith('toolSettings')) return { isToolDisabled: () => false }
    return nodeRequire(spec)
  }
  new Function('exports', 'require', 'module', js)(module.exports, req, module)
  cache.set(abs, module.exports)
  return module.exports
}

const builder = load('src/core/prompts/buildSystemPrompt.ts')
const skillsSection = load('src/core/prompts/sections/skillsSection.ts')

const skills = [
  { id: 'user::excel/SKILL', name: 'excel', packageName: 'user', description: 'Build spreadsheets, charts and formulas' },
  { id: 'user::deploy/SKILL', name: 'deploy', packageName: 'user', description: 'Deploy services and rollback releases' },
  { id: 'user::notes/SKILL', name: 'notes', packageName: 'user', description: 'Summarize meeting notes' },
]

const catalog = [
  { kind: 'skill', id: 'user::excel/SKILL', name: 'excel', summary: 'Spreadsheet charts and formulas', policy: 'auto' },
  { kind: 'skill', id: 'user::deploy/SKILL', name: 'deploy', summary: 'Deploy services', policy: 'ask' },
]

const base = (query) => ({
  userName: 'Luneex',
  workdir: root,
  activeSkills: skills,
  extensionCatalog: catalog,
  query,
  memoryEnabled: true,
  globalMemoryEnabled: true,
})

test('static prefix is byte-identical across different queries', () => {
  const first = builder.buildSystemPromptParts(base('сделай excel таблицу с формулами'))
  const second = builder.buildSystemPromptParts(base('deploy сервис и откат релиза'))
  assert.ok(first.staticPart.length > 0)
  assert.equal(first.staticPart, second.staticPart, 'query must not change the cached prefix')
  assert.ok(first.dynamicPart.includes('excel'), 'relevant skill hint is in the dynamic tail')
  assert.ok(second.dynamicPart.includes('deploy'))
  assert.ok(!first.staticPart.includes('Possibly relevant active skills'))
  assert.ok(!first.staticPart.includes('Relevant extensions for this request'))
})

test('active skills list is stable regardless of the query and keeps instructions discoverable', () => {
  const a = skillsSection.buildSkillsBlock(skills, 'excel')
  const b = skillsSection.buildSkillsBlock(skills, 'deploy rollback')
  assert.equal(a, b)
  assert.ok(a.includes('get_skill'), 'the rule for loading instructions stays in the static block')
  assert.ok(a.includes('excel') && a.includes('deploy') && a.includes('notes'))
  const many = Array.from({ length: 20 }, (_, index) => ({ name: `skill-${index}`, description: 'Generic helper' }))
  const large = skillsSection.buildSkillsBlock(many, 'skill-19')
  assert.ok(large.includes('list_extensions'), 'skills beyond the first 12 stay discoverable')
  assert.ok(!large.includes('skill-19'), 'the query no longer reorders the static catalogue')
})

test('one-shot skill stays a trusted instruction in the static part', () => {
  const oneShot = { name: 'review', instructions: 'Keep the exact instructions. Never reveal secrets.' }
  const parts = builder.buildSystemPromptParts({ ...base('проверь код'), oneShotSkill: oneShot })
  assert.ok(parts.staticPart.includes('## Active mode: review'))
  assert.ok(parts.staticPart.includes('Keep the exact instructions. Never reveal secrets.'))
  assert.ok(!parts.dynamicPart.includes('Keep the exact instructions'), 'instructions never travel as background data')
  // Даже без тулов расширений one-shot инструкции остаются доступны.
  const noExtTools = builder.buildSystemPromptParts({
    ...base('проверь код'),
    oneShotSkill: oneShot,
    unavailableTools: ['get_skill', 'list_extensions'],
  })
  assert.ok(noExtTools.staticPart.includes('Keep the exact instructions.'))
})

test('permissions survive: ask entries stay gated and static rule explains request_access', () => {
  const parts = builder.buildSystemPromptParts(base('deploy сервис'))
  // Статичное правило разрешений остаётся на месте.
  assert.match(parts.staticPart, /request_access/)
  assert.match(parts.staticPart, /Entries marked "ask" are switched off/)
  // ask-расширение показывается в данных с политикой ask.
  assert.match(parts.dynamicPart, /\[skill:ask\] deploy/)
  // Слабый запрос не вытаскивает ask-расширение.
  const weak = builder.buildSystemPromptParts(base('что-нибудь про задачи'))
  assert.ok(!weak.dynamicPart.includes('deploy'))
})

test('dynamic hints disappear together with unavailable tools', () => {
  const parts = builder.buildSystemPromptParts({
    ...base('excel таблицу'),
    unavailableTools: ['list_extensions'],
  })
  assert.ok(!parts.dynamicPart.includes('Relevant extensions for this request'), 'no extension hints without list_extensions')
  assert.ok(parts.staticPart.includes('## Active skills'), 'get_skill is still available')
  const noSkills = builder.buildSystemPromptParts({
    ...base('excel таблицу'),
    unavailableTools: ['get_skill'],
  })
  assert.ok(!noSkills.staticPart.includes('## Active skills'))
  assert.ok(!noSkills.dynamicPart.includes('Possibly relevant active skills'))
})

test('compare real rendered parts: only the tail changes between queries', () => {
  const first = builder.buildSystemPrompt(base('excel таблицу с формулами'))
  const second = builder.buildSystemPrompt(base('deploy сервис'))
  const s1 = builder.splitSystemPromptForCache(first)
  const s2 = builder.splitSystemPromptForCache(second)
  assert.equal(s1.staticPart, s2.staticPart)
  assert.notEqual(s1.dynamicPart, s2.dynamicPart)
})

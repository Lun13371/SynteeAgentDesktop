/**
 * §skills-sections — большой скилл отдаёт оглавление разделов, а параметр
 * section возвращает только выбранную часть (экономия контекста при повторном
 * чтении после сжатия).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)

function load(relPath) {
  const abs = path.resolve(root, relPath)
  const js = nodeRequire('typescript').transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: 'commonjs', target: 'es2022', esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  new Function('exports', 'require', 'module', js)(module.exports, (spec) => nodeRequire(spec), module)
  return module.exports
}

const { getSkillInstructions, extractSkillSections } = load('src/core/skills/skillInstructions.ts')

const bigBody = [
  '# Big Skill',
  'Intro paragraph.',
  '## Charts',
  'Make charts with native shapes. '.repeat(160),
  '### Chart types',
  'Line, bar, pie. '.repeat(120),
  '## Animations',
  'Animate slides. '.repeat(160),
].join('\n')

const skills = [
  {
    id: 'user::big/SKILL', name: 'big', source: 'user', description: 'Large skill',
    instructions: bigBody, filePath: path.join('userData', 'skills', 'big', 'SKILL.md'),
  },
  {
    id: 'user::small/SKILL', name: 'small', source: 'user', description: 'Small skill',
    instructions: '# Small\nDo the thing.', filePath: path.join('userData', 'skills', 'small', 'SKILL.md'),
  },
]

test('large skills get an outline, small ones do not', () => {
  const big = getSkillInstructions(skills, 'big')
  assert.match(big, /## Разделы скилла/)
  assert.match(big, /- Charts/)
  assert.match(big, /- Animations/)
  assert.match(big, /- Chart types/)
  assert.match(big, /get_skill с параметром section/)
  assert.ok(big.includes('Make charts with native shapes.'), 'instructions are still complete, never truncated')

  const small = getSkillInstructions(skills, 'small')
  assert.ok(!small.includes('## Разделы скилла'))
})

test('section returns only that part of the skill', () => {
  const part = getSkillInstructions(skills, 'big', 'Animations')
  assert.match(part, /Раздел: Animations/)
  assert.match(part, /Animate slides\./)
  assert.ok(!part.includes('Make charts with native shapes.'), 'other sections are not loaded')
  assert.ok(part.length < getSkillInstructions(skills, 'big').length / 2)
  // Вложенный раздел тоже загружается отдельно.
  const nested = getSkillInstructions(skills, 'big', 'chart types')
  assert.match(nested, /Line, bar, pie\./)
  assert.ok(!nested.includes('Animate slides.'))
})

test('unknown section lists what is available', () => {
  const missing = getSkillInstructions(skills, 'big', 'Nope')
  assert.match(missing, /не найден/)
  assert.match(missing, /- Charts/)
  assert.ok(!missing.includes('Make charts with native shapes.'))
})

test('section extraction respects heading levels', () => {
  const headings = extractSkillSections(bigBody)
  assert.deepEqual(headings.map(h => `${h.level}:${h.title}`), ['2:Charts', '3:Chart types', '2:Animations'])
  const charts = headings[0]
  assert.ok(bigBody.slice(charts.start, charts.end).includes('Chart types'), 'parent section includes its subsections')
  assert.ok(!bigBody.slice(charts.start, charts.end).includes('Animate slides.'))
})
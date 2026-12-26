/**
 * Skills 2.0 — форматы скиллов, пакетная загрузка, автокоманды и режимы вызова.
 *
 * Контракты:
 *   - SKILL.md / .mdc / .instructions.md / legacy .md распознаются, а
 *     reference-документы и commands/ внутри пакета скиллами не становятся;
 *   - пакет сохраняет структуру: packageName = первая папка в skills/;
 *   - frontmatter: multiline description, allowed-tools, argument-hint,
 *     user-invocable, disable-model-invocation, metadata;
 *   - каждый включённый user-invocable скилл даёт /команду; конфликты имён
 *     квалифицируются пакетом, системные команды не перекрываются;
 *   - manual-only скилл не попадает к агенту, model-only — в /меню;
 *   - команды: .md с $ARGUMENTS/$1, Gemini TOML, Copilot *.prompt.md,
 *     команды внутри пакетов скиллов.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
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
  new Function('exports', 'require', 'module', js)(module.exports, (spec) => {
    if (spec.startsWith('.')) return load(path.relative(root, resolveSpec(abs, spec)))
    return nodeRequire(spec)
  }, module)
  cache.set(abs, module.exports)
  return module.exports
}

const format = load('src/core/skills/skillFormat.ts')
const loader = load('src/core/skills/skillLoader.ts')
const commandFormat = load('src/core/commands/commandFormat.ts')
const slash = load('src/shared/slashCommands.ts')
const skillCommands = load('src/shared/skillCommands.ts')
const invocation = load('src/shared/skillInvocation.ts')

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `syntee-skills-${name}-`))
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

// ── YAML frontmatter ────────────────────────────────────────────────────────

test('frontmatter: multiline description, arrays, booleans, nested metadata', () => {
  const parsed = format.parseFrontmatter(`---
name: code-review
description: >
  Проверяет изменения в коде и ищет
  логические ошибки.
version: 1.2.0
argument-hint: "[файл или папка]"
user-invocable: true
disable-model-invocation: false
allowed-tools:
  - read_file
  - search_code
metadata:
  author: syntee
  tags: review, quality
---
# Body
Do the review.`)
  assert.equal(parsed.hasFrontmatter, true)
  assert.equal(parsed.body, '# Body\nDo the review.')
  const fm = format.normalizeSkillFrontmatter(parsed.data)
  assert.equal(fm.name, 'code-review')
  assert.match(fm.description, /Проверяет изменения в коде и ищет логические ошибки\./)
  assert.equal(fm.version, '1.2.0')
  assert.equal(fm.argumentHint, '[файл или папка]')
  assert.deepEqual(fm.allowedTools, ['read_file', 'search_code'])
  assert.equal(fm.userInvocable, true)
  assert.equal(fm.disableModelInvocation, false)
  assert.deepEqual(fm.metadata, { author: 'syntee', tags: 'review, quality' })
})

test('frontmatter: inline list, literal block, unknown keys are reported', () => {
  const parsed = format.parseFrontmatter(`---
name: x
description: |
  Line one
  Line two
allowed-tools: [read_file, "search_code"]
model: opus
---
Body`)
  const fm = format.normalizeSkillFrontmatter(parsed.data)
  assert.deepEqual(fm.allowedTools, ['read_file', 'search_code'])
  assert.equal(fm.description, 'Line one\nLine two')
  assert.deepEqual(fm.unknownKeys, ['model'])
})

// ── formats ─────────────────────────────────────────────────────────────────

test('format detection and entrypoint rules', () => {
  assert.equal(format.detectSkillFormat('SKILL.md'), 'skill-md')
  assert.equal(format.detectSkillFormat('rule.mdc'), 'cursor-rule')
  assert.equal(format.detectSkillFormat('web.instructions.md'), 'copilot-instructions')
  assert.equal(format.detectSkillFormat('plain.md'), 'plain-md')

  const empty = format.normalizeSkillFrontmatter({})
  assert.equal(format.isSkillEntrypoint('SKILL.md', empty, true), true)
  assert.equal(format.isSkillEntrypoint('prompt.prompt.md', { name: 'a', description: 'b', raw: {}, unknownKeys: [] }, false), false)
  assert.equal(format.isSkillEntrypoint('rule.mdc', empty, false), false)
  assert.equal(format.isSkillEntrypoint('rule.mdc', { ...empty, description: 'Cursor rule' }, false), true)
  assert.equal(format.isSkillEntrypoint('web.instructions.md', empty, false), true)
  // reference-документ внутри пакета скиллом не становится
  assert.equal(format.isSkillEntrypoint('guide.md', empty, true), false)
  // старый одиночный .md вне пакета — остаётся скиллом
  assert.equal(format.isSkillEntrypoint('legacy.md', empty, false), true)
  assert.equal(format.isSkillEntrypoint('README.md', empty, false), false)
})

// ── loader: package structure ───────────────────────────────────────────────

test('loader preserves package folder and ignores commands/references as skills', () => {
  const rootDir = tmpDir('loader')
  const skillsRoot = path.join(rootDir, 'skills')
  // сборник: skills/<пакет>/skills/<скилл>/SKILL.md + commands/ + reference
  write(path.join(skillsRoot, 'superpowers', 'skills', 'brainstorming', 'SKILL.md'), '---\nname: brainstorming\ndescription: Проработать идею\n---\nBrainstorm instructions')
  write(path.join(skillsRoot, 'superpowers', 'skills', 'brainstorming', 'references', 'guide.md'), '# Reference\nNot a skill')
  write(path.join(skillsRoot, 'superpowers', 'commands', 'plan.md'), '---\ndescription: План\n---\nMake a plan')
  write(path.join(skillsRoot, 'superpowers', 'skills', 'debugging', 'SKILL.md'), '---\ndescription: Систематическая диагностика\n---\nDebug instructions')
  write(path.join(skillsRoot, 'superpowers', 'skills', 'debugging', 'agents', 'openai.yaml'), 'display_name: Debugging')
  // одиночный скилл в собственной папке
  write(path.join(skillsRoot, 'frontend-design', 'SKILL.md'), '---\nname: frontend-design\ndescription: Современный интерфейс\nargument-hint: "[описание]"\n---\nDesign instructions')
  // легаси-файл в корне
  write(path.join(skillsRoot, 'legacy.md'), '---\nname: legacy\ndescription: Старый скилл\n---\nLegacy body')

  const skills = loader.scanSkillDirectory(skillsRoot, 'user')
  const byName = Object.fromEntries(skills.map(s => [s.name, s]))
  assert.deepEqual(Object.keys(byName).sort(), ['brainstorming', 'debugging', 'frontend-design', 'legacy'])
  assert.equal(byName.brainstorming.packageName, 'superpowers')
  assert.equal(byName.brainstorming.format, 'skill-md')
  assert.equal(byName.brainstorming.packageDir, path.join(skillsRoot, 'superpowers'))
  assert.equal(byName['frontend-design'].packageName, 'frontend-design')
  assert.equal(byName['frontend-design'].argumentHint, '[описание]')
  assert.equal(byName.legacy.packageName, undefined)
  assert.equal(byName.debugging.metadata['codex.displayName'], 'Debugging')
  // commands/plan.md не стал скиллом
  assert.ok(!skills.some(s => s.name === 'plan' || s.filePath.includes(`${path.sep}commands${path.sep}`)))
  fs.rmSync(rootDir, { recursive: true, force: true })
})

test('loader reads Cursor .mdc and Copilot .instructions.md', () => {
  const rootDir = tmpDir('cursor')
  write(path.join(rootDir, 'repo', 'typescript.mdc'), '---\ndescription: TypeScript rules\nglobs: "**/*.ts"\n---\nUse strict types.')
  write(path.join(rootDir, 'repo', 'tests.instructions.md'), '---\napplyTo: "**/*.test.ts"\n---\nAlways test edge cases.')
  const skills = loader.scanSkillDirectory(rootDir, 'user')
  const cursor = skills.find(s => s.format === 'cursor-rule')
  const copilot = skills.find(s => s.format === 'copilot-instructions')
  assert.ok(cursor, 'cursor rule loaded')
  assert.equal(cursor.description, 'TypeScript rules')
  assert.equal(cursor.applyHint, '**/*.ts')
  assert.ok(copilot, 'copilot instructions loaded')
  assert.equal(copilot.description, '**/*.test.ts')
  fs.rmSync(rootDir, { recursive: true, force: true })
})

// ── skill invocation + auto commands ────────────────────────────────────────

const baseSkill = (over = {}) => ({
  id: `user::${over.name ?? 'skill'}/SKILL`,
  name: 'skill',
  description: 'Описание',
  source: 'user',
  format: 'skill-md',
  ...over,
})

test('invocation modes follow frontmatter and state override', () => {
  assert.equal(invocation.skillInvocation({}, undefined), 'both')
  assert.equal(invocation.skillInvocation({ disableModelInvocation: true }, undefined), 'manual')
  assert.equal(invocation.skillInvocation({ userInvocable: false }, undefined), 'model')
  assert.equal(invocation.skillInvocation({ disableModelInvocation: true }, { invocation: 'both' }), 'both')
  assert.equal(invocation.isModelInvocable({ disableModelInvocation: true }, undefined), false)
  assert.equal(invocation.isUserInvocable({ userInvocable: false }, undefined), false)
  assert.equal(invocation.isUserInvocable({ disableModelInvocation: true }, undefined), true)
})

test('every enabled user-invocable skill becomes a slash command', () => {
  const commands = skillCommands.buildSkillCommands([
    baseSkill({ name: 'brainstorming', description: 'Проработать идею', packageName: 'superpowers' }),
    baseSkill({ name: 'Frontend Design', packageName: 'frontend-design' }),
    baseSkill({ name: 'manual-only', disableModelInvocation: true, packageName: 'ops' }),
    baseSkill({ name: 'agent-only', userInvocable: false, packageName: 'ops' }),
    baseSkill({ name: 'off', state: { enabled: false, scope: { type: 'global' } } }),
  ])
  assert.deepEqual(commands.map(c => c.name), ['brainstorming', 'frontend-design', 'manual-only'])
  const brainstorm = commands[0]
  assert.equal(brainstorm.origin, 'skill')
  assert.equal(brainstorm.skillId, 'user::brainstorming/SKILL')
  assert.equal(brainstorm.packageName, 'superpowers')
  assert.equal(brainstorm.formatLabel, 'Agent Skill')
  assert.equal(commands[2].invocation, 'manual')
  // /-команда скилла без аргументов просит применить скилл явно
  assert.match(skillCommands.skillCommandPrompt(brainstorm, ''), /brainstorming|Проработать/)
  assert.equal(skillCommands.skillCommandPrompt(brainstorm, 'идея для фичи'), 'идея для фичи')
})

test('name conflicts use package namespace and never shadow system commands', () => {
  const commands = skillCommands.buildSkillCommands([
    baseSkill({ name: 'review', packageName: 'superpowers' }),
    baseSkill({ name: 'review', packageName: 'engineering' }),
    baseSkill({ name: 'compact', packageName: 'helpers' }),
    baseSkill({ name: 'take', packageName: 'img' }),
  ], { reservedNames: ['take'] })
  const names = commands.map(c => c.name)
  assert.ok(names.includes('superpowers:review'))
  assert.ok(names.includes('engineering:review'))
  assert.ok(names.includes('helpers:compact'), 'builtin /compact is protected')
  assert.ok(names.includes('img:take'), 'reserved command name is qualified')
  assert.ok(!names.includes('compact'))
  assert.ok(!names.includes('take'))
  // все имена уникальны
  assert.equal(new Set(names).size, names.length)
})

test('filterCommands searches name, package and description; category filter works', () => {
  const commands = skillCommands.buildSkillCommands([
    baseSkill({ name: 'brainstorming', description: 'Проработать идею перед реализацией', packageName: 'superpowers' }),
  ])
  const custom = [...commands, { name: 'mycmd', label: '/mycmd', description: 'Моя команда', icon: 'x', systemPrompt: () => '', custom: true, source: 'project', origin: 'command' }]
  assert.ok(slash.filterCommands('/brain', custom).some(c => c.name === 'brainstorming'))
  assert.ok(slash.filterCommands('/superpowers', custom).some(c => c.name === 'brainstorming'), 'package search')
  assert.ok(slash.filterCommands('/реализацией', custom).some(c => c.name === 'brainstorming'), 'description search')
  assert.deepEqual(slash.filterCommands('/', custom, { category: 'skills' }).map(c => c.name), ['brainstorming'])
  assert.deepEqual(slash.filterCommands('/', custom, { category: 'commands' }).map(c => c.name), ['mycmd'])
  assert.equal(slash.commandCategory(commands[0]), 'skills')
  assert.equal(slash.commandCategory(custom[1]), 'commands')
  assert.equal(slash.commandCategory(slash.SLASH_COMMANDS[0]), 'system')
  assert.equal(slash.describeCommandSource(commands[0]), 'superpowers')
})

test('hydrateCommands restores skill and template prompts after IPC', () => {
  const skillCmd = { ...skillCommands.buildSkillCommands([baseSkill({ name: 'review' })])[0], systemPrompt: undefined }
  const templateCmd = { name: 'tpl', label: '/tpl', description: '', icon: 'x', promptTemplate: 'Check $1 in $ARGUMENTS', custom: true, source: 'user' }
  const [hydratedSkill, hydratedTpl] = slash.hydrateCommands([skillCmd, templateCmd])
  assert.match(hydratedSkill.systemPrompt(''), /review/)
  assert.equal(hydratedSkill.systemPrompt('код'), 'код')
  assert.equal(hydratedTpl.systemPrompt('src a b'), 'Check src in src a b')
})

// ── commands: md / toml / prompt / package layout ───────────────────────────

test('markdown command supports $ARGUMENTS, $1 and YAML arguments block', () => {
  const doc = commandFormat.parseCommandDocument(`---
name: review
description: Код-ревью
argument-hint: файл или папка
allowed-tools: read_file, search_code
arguments:
  - name: mode
    description: Режим
    choices: ask, plan, code
    default: ask
    required: true
arguments_note: ignored
---
Review $1 with focus: $ARGUMENTS`)
  assert.equal(doc.frontmatter.name, 'review')
  assert.equal(doc.frontmatter.description, 'Код-ревью')
  assert.deepEqual(doc.frontmatter.allowedTools, ['read_file', 'search_code'])
  assert.equal(doc.frontmatter.arguments[0].name, 'mode')
  assert.deepEqual(doc.frontmatter.arguments[0].choices, ['ask', 'plan', 'code'])
  assert.equal(doc.frontmatter.arguments[0].required, true)
  assert.equal(slash.renderCommandTemplate(doc.template, 'src/core security'), 'Review src/core with focus: src/core security')
  // без плейсхолдеров аргумент дописывается
  assert.equal(slash.renderCommandTemplate('Plain prompt', 'extra'), 'Plain prompt\n\nArgument: extra')
  assert.equal(slash.renderCommandTemplate('Plain prompt', ''), 'Plain prompt')
})

test('Gemini TOML command and Copilot prompt file are parsed', () => {
  const toml = commandFormat.parseTomlCommand(`description = "Объяснить код"
prompt = """
Объясни $ARGUMENTS
кратко и по делу
"""`)
  assert.equal(toml.description, 'Объяснить код')
  assert.match(toml.prompt, /Объясни \$ARGUMENTS/)
  assert.match(toml.prompt, /кратко и по делу/)

  const doc = commandFormat.parseCommandDocument('---\ndescription: Мой промпт\n---\nСделай $ARGUMENTS\n')
  assert.equal(doc.frontmatter.description, 'Мой промпт')
})

test('collectCommandFiles distinguishes classic dirs and skills packages', () => {
  const dir = tmpDir('commands')
  write(path.join(dir, 'commands', 'git', 'commit.md'), '---\ndescription: commit\n---\nmsg $ARGUMENTS')
  write(path.join(dir, 'skills', 'superpowers', 'skills', 'brainstorming', 'SKILL.md'), '---\ndescription: b\n---\nbody')
  write(path.join(dir, 'skills', 'superpowers', 'commands', 'plan.md'), '---\ndescription: plan\n---\nplan $ARGUMENTS')
  write(path.join(dir, 'skills', 'superpowers', 'commands', 'review.toml'), 'description = "r"\nprompt = "review $ARGUMENTS"')
  write(path.join(dir, 'skills', 'superpowers', 'skills', 'brainstorming', 'references', 'notes.md'), 'not a command')
  write(path.join(dir, 'skills', 'copilot', 'templates', 'fix.prompt.md'), '---\ndescription: fix\n---\nfix $ARGUMENTS')

  assert.deepEqual(commandFormat.collectCommandFiles(path.join(dir, 'commands'), 'classic'), ['git/commit.md'])
  assert.deepEqual(commandFormat.collectCommandFiles(path.join(dir, 'skills'), 'skills'), [
    'copilot/templates/fix.prompt.md',
    'superpowers/commands/plan.md',
    'superpowers/commands/review.toml',
  ])
  fs.rmSync(dir, { recursive: true, force: true })
})

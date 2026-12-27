/**
 * Установка пакетов скиллов: одна папка на пакет, сохранение структуры,
 * атомарная перезапись, безопасная распаковка ZIP и предпросмотр.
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

const installer = load('src/core/skills/skillInstaller.ts')
const loader = load('src/core/skills/skillLoader.ts')

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `syntee-install-${name}-`))
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

test('package name is a single safe folder name', () => {
  assert.equal(installer.sanitizePackageName('https://github.com/obra/superpowers'), 'superpowers')
  assert.equal(installer.sanitizePackageName('repo-main.zip'), 'repo-main')
  assert.equal(installer.sanitizePackageName('../../etc/passwd'), 'passwd')
  assert.equal(installer.sanitizePackageName('..'), '')
  assert.equal(installer.sanitizePackageName('CON'), 'CON-pkg')
  assert.equal(installer.sanitizePackageName('Мой Скилл'), 'Мой-Скилл')
})

test('install keeps package structure and wraps it into its own folder', () => {
  const workspace = tmpDir('pkg')
  const source = path.join(workspace, 'repo')
  write(path.join(source, 'skills', 'brainstorming', 'SKILL.md'), '---\nname: brainstorming\ndescription: Идеи\n---\nBody')
  write(path.join(source, 'skills', 'brainstorming', 'references', 'guide.md'), '# Guide')
  write(path.join(source, 'commands', 'plan.md'), '---\ndescription: План\n---\nPlan $ARGUMENTS')
  write(path.join(source, 'scripts', 'run.sh'), 'echo hi')
  write(path.join(source, '.git', 'config'), 'ignored')

  const targetRoot = path.join(workspace, 'skills')
  const result = installer.installPackageFromDirectory(source, targetRoot, 'superpowers')
  assert.equal(result.ok, true, result.error)
  assert.equal(result.packageName, 'superpowers')
  assert.equal(result.installed, 1)
  assert.deepEqual(result.commands, ['commands/plan.md'])
  const dest = path.join(targetRoot, 'superpowers')
  assert.equal(result.dir, dest)
  assert.ok(fs.existsSync(path.join(dest, 'skills', 'brainstorming', 'SKILL.md')), 'nested structure preserved')
  assert.ok(fs.existsSync(path.join(dest, 'skills', 'brainstorming', 'references', 'guide.md')))
  assert.ok(fs.existsSync(path.join(dest, 'scripts', 'run.sh')))
  assert.ok(!fs.existsSync(path.join(dest, '.git')), 'vcs metadata not copied')

  // скиллы читаются из установленной папки, packageName = папка
  const skills = loader.scanSkillDirectory(targetRoot, 'user')
  assert.equal(skills.length, 1)
  assert.equal(skills[0].packageName, 'superpowers')
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('zip-style wrapper folder is flattened, single skill picks its name', () => {
  const workspace = tmpDir('wrap')
  const source = path.join(workspace, 'repo-main')
  write(path.join(source, 'frontend-design', 'SKILL.md'), '---\nname: frontend-design\ndescription: UI\n---\nUI body')
  const targetRoot = path.join(workspace, 'skills')
  const suggested = installer.suggestPackageName('repo-main', source)
  assert.equal(suggested, 'frontend-design')
  const result = installer.installPackageFromDirectory(source, targetRoot, suggested)
  assert.equal(result.ok, true, result.error)
  assert.ok(fs.existsSync(path.join(targetRoot, 'frontend-design', 'SKILL.md')))
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('existing package is protected unless overwrite is requested', () => {
  const workspace = tmpDir('conflict')
  const source = path.join(workspace, 'src')
  write(path.join(source, 'SKILL.md'), '---\nname: demo\ndescription: v1\n---\nV1')
  const targetRoot = path.join(workspace, 'skills')

  const first = installer.installPackageFromDirectory(source, targetRoot, 'demo')
  assert.equal(first.ok, true, first.error)

  write(path.join(source, 'SKILL.md'), '---\nname: demo\ndescription: v2\n---\nV2')
  write(path.join(source, 'references', 'extra.md'), '# extra')
  const second = installer.installPackageFromDirectory(source, targetRoot, 'demo')
  assert.equal(second.ok, false)
  assert.match(second.error, /уже установлен/)
  assert.match(fs.readFileSync(path.join(targetRoot, 'demo', 'SKILL.md'), 'utf8'), /V1/, 'old files untouched')

  const third = installer.installPackageFromDirectory(source, targetRoot, 'demo', { overwrite: true })
  assert.equal(third.ok, true, third.error)
  assert.match(fs.readFileSync(path.join(targetRoot, 'demo', 'SKILL.md'), 'utf8'), /V2/)
  assert.ok(fs.existsSync(path.join(targetRoot, 'demo', 'references', 'extra.md')))
  // никаких временных папок не осталось
  assert.deepEqual(fs.readdirSync(targetRoot).sort(), ['demo'])
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('source without skills or commands is rejected', () => {
  const workspace = tmpDir('empty')
  write(path.join(workspace, 'src', 'README.md'), '# nothing here')
  const result = installer.installPackageFromDirectory(path.join(workspace, 'src'), path.join(workspace, 'skills'), 'empty')
  assert.equal(result.ok, false)
  assert.match(result.error, /не найдено/)
  assert.ok(!fs.existsSync(path.join(workspace, 'skills', 'empty')))
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('zip extraction blocks path traversal and keeps package files', () => {
  const AdmZip = nodeRequire('adm-zip')
  const workspace = tmpDir('zip')
  const good = path.join(workspace, 'good.zip')
  const zip = new AdmZip()
  zip.addFile('repo-main/SKILL.md', Buffer.from('---\nname: pack\ndescription: zipped\n---\nZip body'))
  zip.addFile('repo-main/commands/task.md', Buffer.from('---\ndescription: task\n---\nDo $ARGUMENTS'))
  zip.writeZip(good)

  const out = path.join(workspace, 'out')
  assert.equal(installer.extractZipSafely(good, out).ok, true)
  assert.ok(fs.existsSync(path.join(out, 'repo-main', 'SKILL.md')))

  const evil = path.join(workspace, 'evil.zip')
  const evilZip = new AdmZip()
  evilZip.addFile('../escape.txt', Buffer.from('nope'))
  evilZip.writeZip(evil)
  const out2 = path.join(workspace, 'out2')
  const bad = installer.extractZipSafely(evil, out2)
  // adm-zip канонизирует имя при сборке архива; главное — ничего не записано
  // вне целевой папки: либо отказ, либо файл остался внутри out2.
  assert.ok(!fs.existsSync(path.join(workspace, 'escape.txt')), 'nothing written outside dest')
  if (bad.ok) assert.ok(fs.existsSync(path.join(out2, 'escape.txt')), 'sanitized entry stays inside dest')
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('raw markdown becomes a SKILL.md inside its own folder', () => {
  const workspace = tmpDir('raw')
  const contentDir = path.join(workspace, 'content')
  const staged = installer.stageRawSkillMarkdown('---\nname: my-skill\ndescription: single\n---\nBody', 'my-skill.md', contentDir)
  assert.equal(staged.packageName, 'my-skill')
  assert.ok(fs.existsSync(path.join(contentDir, 'SKILL.md')))
  const targetRoot = path.join(workspace, 'skills')
  const result = installer.installPackageFromDirectory(contentDir, targetRoot, staged.packageName)
  assert.equal(result.ok, true, result.error)
  const skills = loader.scanSkillDirectory(targetRoot, 'user')
  assert.equal(skills.length, 1)
  assert.equal(skills[0].name, 'my-skill')
  assert.equal(skills[0].packageName, 'my-skill')
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('preview summary reports skills, commands, scripts and size', () => {
  const workspace = tmpDir('summary')
  write(path.join(workspace, 'SKILL.md'), '---\nname: demo\ndescription: demo\n---\nBody')
  write(path.join(workspace, 'skills', 'second', 'SKILL.md'), '---\nname: second\ndescription: two\n---\nBody2')
  write(path.join(workspace, 'commands', 'run.md'), '---\ndescription: run\n---\nrun')
  write(path.join(workspace, 'scripts', 'hello.py'), 'print(1)')
  const summary = installer.summarizePackage(workspace, 'demo')
  assert.equal(summary.skills.length, 2)
  assert.deepEqual(summary.commands, ['commands/run.md'])
  assert.equal(summary.scripts, 1)
  assert.ok(summary.totalFiles >= 4)
  assert.ok(summary.sizeBytes > 0)
  fs.rmSync(workspace, { recursive: true, force: true })
})

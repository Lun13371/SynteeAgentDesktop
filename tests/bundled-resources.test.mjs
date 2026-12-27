/**
 * Bundled resources resolution — skills/commands must be found both in packaged
 * builds (process.resourcesPath) and in dev, where Electron's resourcesPath
 * points at node_modules/electron/dist/resources and has no skills/.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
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
    // commands/skill loaders import electron for app.getPath; tests run in plain Node.
    if (spec === 'electron') return { app: { getPath: () => os.tmpdir(), isPackaged: false, getAppPath: () => root } }
    return nodeRequire(spec)
  }, module)
  cache.set(abs, module.exports)
  return module.exports
}

const { bundledResourceCandidates, findBundledResourceDir } = load('src/shared/bundledResources.ts')
const loader = load('src/core/skills/skillLoader.ts')

test('packaged: only process.resourcesPath, no cwd fallback', () => {
  const ctx = { isPackaged: true, resourcesPath: 'C:/App/resources', appPath: 'C:/App/resources/app.asar', cwd: 'C:/Users/x' }
  assert.deepEqual(bundledResourceCandidates(ctx, 'skills'), [path.join('C:/App/resources', 'skills')])
  assert.equal(findBundledResourceDir(ctx, ['skills'], () => false), '', 'missing packaged folder returns empty, not cwd')
})

test('dev: skips missing resourcesPath and finds repo resources via appPath/dirname/cwd', () => {
  // electron-vite dev: appPath = repo root, resourcesPath = electron dist
  const exists = (p) => p.replace(/\\/g, '/').endsWith('project/resources/skills')
  const found = findBundledResourceDir({ appPath: 'C:/project', resourcesPath: 'C:/project/node_modules/electron/dist/resources' }, ['skills'], exists)
  assert.equal(found, path.join('C:/project', 'resources', 'skills'))

  // npm start: electron out/main/index.js → __dirname/../../resources
  const foundStart = findBundledResourceDir({ dirname: 'C:/project/out/main', cwd: 'C:/tmp' }, ['skills'], exists)
  assert.equal(foundStart, path.join('C:/project', 'resources', 'skills'))

  // none existing → empty string, caller just skips builtin source
  assert.equal(findBundledResourceDir({ dirname: 'C:/project/out/main', cwd: 'C:/tmp' }, ['skills'], () => false), '')
})

test('loadAllSkills sees the repo builtin skills even when resourcesPath is wrong', () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-builtin-'))
  const prev = process.resourcesPath
  try {
    // dev: resourcesPath points at Electron dist, which has no skills/
    Object.defineProperty(process, 'resourcesPath', { value: path.join(root, 'node_modules', 'electron', 'dist', 'resources'), configurable: true })
    const skills = loader.loadAllSkills(userData, undefined, undefined)
    const names = skills.filter(s => s.source === 'builtin').map(s => s.name)
    assert.ok(names.length >= 16, `expected bundled builtin skills, got ${names.length}`)
    for (const expected of ['find-skills', 'speech', 'transcribe', 'video-frames', 'create-sound', 'remotion-best-practices', 'blender-skills', 'blender-image-to-3d', 'game-studio']) {
      assert.ok(names.includes(expected), `missing builtin skill ${expected}`)
    }
  } finally {
    Object.defineProperty(process, 'resourcesPath', { value: prev, configurable: true })
    fs.rmSync(userData, { recursive: true, force: true })
  }
})

test('loadAllCommands finds bundled commands in dev', () => {
  const commandsLoader = load('src/core/commands/commandLoader.ts')
  const prev = process.resourcesPath
  try {
    Object.defineProperty(process, 'resourcesPath', { value: path.join(root, 'node_modules', 'electron', 'dist', 'resources'), configurable: true })
    const commands = commandsLoader.loadAllCommands(undefined, undefined)
    const names = commands.map(c => c.name)
    assert.ok(commands.some(c => c.source === 'builtin'), 'builtin commands must load in dev')
    assert.ok(names.includes('review') || names.includes('git') || names.includes('tests'), `bundled resources/commands missing: ${names.join(', ')}`)
    assert.ok(names.includes('compile') || names.includes('docx') || names.length >= 5, `expected several builtin commands, got: ${names.join(', ')}`)
  } finally {
    Object.defineProperty(process, 'resourcesPath', { value: prev, configurable: true })
  }
})

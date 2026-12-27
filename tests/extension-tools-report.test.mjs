/**
 * §extensions-catalog — поведение самого списка/чтения расширений в main.
 *
 * Проверяем не только чистые функции каталога, но и проводку extensionTools:
 *  - list_extensions без запроса отдаёт короткую сводку по количествам, а не
 *    дамп на 19k символов;
 *  - list_extensions({ query }) находит подходящие расширения;
 *  - выключенный скилл помечен ask, а get_skill отвечает адресным «нужен
 *    request_access» вместо инструкций;
 *  - scope="skills" сохраняет построчный поиск; scope="installation" — справку.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)

function load(relPath, overrides = {}) {
  const abs = path.resolve(root, relPath)
  if (overrides[relPath]) return overrides[relPath]
  const js = nodeRequire('typescript').transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: 'commonjs', target: 'es2022', esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  new Function('exports', 'require', 'module', js)(module.exports, (spec) => {
    if (overrides[spec]) return overrides[spec]
    if (spec.startsWith('.')) return load(path.relative(root, resolveSpec(abs, spec)), overrides)
    return nodeRequire(spec)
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

const workdir = path.resolve('demo')

const skills = [
  {
    id: 'user::pptx/SKILL', name: 'pptx', source: 'user', description: 'Create and edit PowerPoint presentations.',
    instructions: 'PPTX INSTRUCTIONS', filePath: path.join('userData', 'skills', 'pptx', 'SKILL.md'),
    baseDir: path.join('userData', 'skills', 'pptx'), state: { enabled: true },
  },
  {
    id: 'user::secret/SKILL', name: 'secret', source: 'user', description: 'Switched-off private workflow.',
    instructions: 'SECRET INSTRUCTIONS', filePath: path.join('userData', 'skills', 'secret', 'SKILL.md'),
    state: { enabled: false },
  },
]
const mcpServers = [{
  id: 'global:office', name: 'Office', transport: 'stdio', enabled: true, status: 'connected',
  scope: { type: 'global' }, source: 'global', tools: [{ shortName: 'xlsx_write', name: 'mcp__office__xlsx_write' }],
}]
const plugins = [{
  id: 'hello', manifest: { name: 'Hello Plugin', description: 'Says hello.' }, source: 'global',
  state: { enabled: true }, status: 'running', tools: [{ shortName: 'hello_say' }],
}]

const policy = load('src/core/extensions/policy.ts')
const catalog = load('src/core/extensions/catalog.ts', { './policy': policy })
const grants = load('src/core/extensions/grants.ts')
const { extensionToolReply, collectExtensionCatalog } = load('src/main/ipc/extensionTools.ts', {
  path,
  electron: { app: { getPath: () => 'userData' } },
  '../../core/db': { getChatWorkdirContext: () => ({ workdir }), getAllProjects: () => [{ id: 'p', workdir }] },
  '../../core/logger': { log() {} },
  '../../core/mcp/McpManager': { getMcpManager: () => ({ getAllServers: () => mcpServers, isScopeApplicable: () => true }) },
  '../../core/plugins/pluginManager': { getPluginManager: () => ({ getAllWithState: () => plugins }) },
  '../../core/skills/skillManager': { getSkillManager: () => ({ getAllWithState: () => skills }) },
  '../../core/extensions/catalog': catalog,
  '../../core/extensions/policy': policy,
  '../../core/extensions/grants': grants,
})

const reply = (message, chatId = 'chat-1') => extensionToolReply(chatId, { replyId: 'r', ...message })

test('catalog snapshot carries policies, not instructions', () => {
  const entries = collectExtensionCatalog({ projectWorkdir: workdir, projectId: 'p' })
  const byName = Object.fromEntries(entries.map(entry => [entry.name, entry]))
  assert.equal(byName.pptx.policy, 'auto')
  assert.equal(byName.secret.policy, 'ask', 'switched-off skill stays reachable through request_access')
  assert.equal(byName.Office.policy, 'always')
  assert.ok(byName.Office.tools.includes('xlsx_write'))
  for (const entry of entries) {
    assert.ok(!JSON.stringify(entry).includes('INSTRUCTIONS'), 'instructions never enter the catalogue')
    assert.ok(!JSON.stringify(entry).includes('userData'), 'paths never enter the catalogue')
  }
})

test('list_extensions without a query is a short summary, not a dump', () => {
  const report = reply({ type: 'list_extensions' }).report
  assert.ok(report.length < 800, `summary is ${report.length} chars`)
  assert.match(report, /Skills: 1 ready, 1 need request_access/)
  assert.match(report, /MCP servers: 1 ready/)
  assert.match(report, /Plugins: 1 ready/)
  assert.ok(!report.includes('secret'), 'no per-extension names in the summary')
  assert.ok(!report.includes('PPTX INSTRUCTIONS'))
})

test('list_extensions with a query finds the right extension', () => {
  const found = reply({ type: 'list_extensions', options: { query: 'pptx presentation' } }).report
  assert.match(found, /\[skill:auto\] pptx/)
  const office = reply({ type: 'list_extensions', options: { query: 'xlsx_write' } }).report
  assert.match(office, /\[mcp:always\] Office/)
  const askOne = reply({ type: 'list_extensions', options: { query: 'secret' } }).report
  assert.match(askOne, /\[skill:ask\] secret/, 'switched-off skill is findable')
  assert.match(askOne, /request_access/, 'and the agent is told how to ask for it')
})

test('get_skill: enabled skill loads, switched-off skill points at request_access', () => {
  const served = reply({ type: 'get_skill', skillName: 'pptx' }).instructions
  assert.match(served, /PPTX INSTRUCTIONS/)

  const askOnly = reply({ type: 'get_skill', skillName: 'user::secret/SKILL' }).instructions
  assert.match(askOnly, /request_access/)
  assert.match(askOnly, /user::secret\/SKILL/)
  assert.ok(!askOnly.includes('SECRET INSTRUCTIONS'), 'instructions are not leaked')

  // Подтверждённый в чате скилл читается.
  grants.grantExtension('chat-granted', 'skill', 'user::secret/SKILL')
  assert.match(reply({ type: 'get_skill', skillName: 'secret' }, 'chat-granted').instructions, /SECRET INSTRUCTIONS/)

  const missing = reply({ type: 'get_skill', skillName: 'nope' }).instructions
  assert.match(missing, /не найден/)
  assert.match(missing, /list_extensions/)
})

test('scope=skills keeps paged search and marks switched-off skills', () => {
  const report = reply({ type: 'list_extensions', options: { scope: 'skills', query: 'pptx' } }).report
  assert.match(report, /user::pptx\/SKILL/)
  assert.match(report, /1 skill is switched off in settings/)
  assert.match(report, /request_access/)
  const all = reply({ type: 'list_extensions', options: { scope: 'skills', query: 'secret' } }).report
  assert.match(all, /user::secret\/SKILL/)
  assert.match(all, /inactive/)
})

test('scope=installation still returns install reference', () => {
  const report = reply({ type: 'list_extensions', options: { scope: 'installation' } }).report
  assert.match(report, /Where to install extensions/)
  assert.match(report, /\.syntee\/skills\//)
  assert.match(report, /mcp\.json/)
})
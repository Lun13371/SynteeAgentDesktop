/**
 * §extensions-access — обычный request_access для skills и MCP.
 *
 * Проверяем сквозной путь без Electron и без пользовательских настроек:
 *  - включённый скилл читается без вопросов;
 *  - выключенный скилл (ask) — диалог; при согласии грант на чат, и get_skill
 *    отдаёт инструкции; при отказе гранта нет и агент получает «продолжай без него»;
 *  - включённый MCP-сервер подключается и отдаёт тулы без диалога;
 *  - выключенный MCP-сервер (ask) — диалог, при согласии грант + подключение;
 *  - грант живёт только в своём чате.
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

function load(relPath, overrides = {}) {
  const abs = path.resolve(root, relPath)
  if (cache.has(abs)) return cache.get(abs)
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
  cache.set(abs, module.exports)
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
const policy = load('src/core/extensions/policy.ts')
const grants = load('src/core/extensions/grants.ts')
const catalog = load('src/core/extensions/catalog.ts', { './policy': policy })

// ── Мир теста ───────────────────────────────────────────────────────────────
const skills = [
  {
    id: 'user::pptx/SKILL', name: 'pptx', source: 'user', description: 'Make presentations.',
    instructions: 'PPTX INSTRUCTIONS', filePath: path.join('userData', 'skills', 'pptx', 'SKILL.md'),
    state: { enabled: true },
  },
  {
    id: 'user::secret/SKILL', name: 'secret', source: 'user', description: 'Switched-off workflow.',
    instructions: 'SECRET INSTRUCTIONS', filePath: path.join('userData', 'skills', 'secret', 'SKILL.md'),
    state: { enabled: false },
  },
]
const servers = [{
  id: 'global:office', name: 'Office', transport: 'stdio', enabled: true, status: 'connected',
  scope: { type: 'global' }, source: 'global',
  tools: [{
    serverId: 'global:office', serverName: 'Office', name: 'mcp__office__xlsx_write',
    shortName: 'xlsx_write', description: 'Write cells', inputSchema: { type: 'object', properties: {} },
  }],
}]
const disabledServer = {
  id: 'global:figma', name: 'Figma', transport: 'stdio', enabled: false, status: 'disconnected',
  scope: { type: 'global' }, source: 'global',
  tools: [{
    serverId: 'global:figma', serverName: 'Figma', name: 'mcp__figma__export',
    shortName: 'export', description: 'Export node', inputSchema: { type: 'object', properties: {} },
  }],
}
const dialogs = []
let answer = true
let connectCalls = []
const enableCalls = []
const enabledCalls = []

const mcpManager = {
  // Как в McpManager: тулы выключенного сервера наружу не отдаются (для UI это
  // правильно), поэтому запрос доступа должен брать их грантовым путём.
  getAllServers: () => [servers[0], disabledServer].map(server => ({
    ...server,
    tools: server.enabled ? server.tools : [],
  })),
  isScopeApplicable: () => true,
  requiresApproval: () => false,
  setServerEnabled: (server, enabled) => {
    enableCalls.push([server.id, enabled])
    server.enabled = enabled
  },
  connectForAccess: async (serverId) => {
    connectCalls.push(serverId)
    const target = serverId === disabledServer.id ? disabledServer : servers[0]
    Object.assign(target, { status: 'connected' })
    return { connected: true }
  },
  getToolsForGrantedServers: (serverIds) => [servers[0], disabledServer]
    .filter(server => serverIds.includes(server.id) && server.status === 'connected')
    .flatMap(server => server.tools),
}
const skillManager = {
  getAllWithState: () => skills,
  patchState: (skillId, patch) => {
    enabledCalls.push([skillId, patch.enabled])
    const target = skills.find(skill => skill.id === skillId)
    if (target) target.state = { ...target.state, ...patch }
  },
}

// ── Плагины ──────────────────────────────────────────────────────────────────
const pluginToolsById = {
  'user:pdf-tools': [{
    pluginId: 'user:pdf-tools',
    name: 'plugin__user:pdf-tools__pdf_merge',
    shortName: 'pdf_merge',
    description: 'Merge PDF files',
    inputSchema: { type: 'object', properties: { files: { type: 'array' } } },
    requiresApproval: true,
  }, {
    pluginId: 'user:pdf-tools',
    name: 'plugin__user:pdf-tools__pdf_info',
    shortName: 'pdf_info',
    description: 'Read PDF metadata',
    inputSchema: { type: 'object', properties: {} },
  }],
}
const pluginRecords = [
  {
    id: 'user:pdf-tools',
    source: 'user',
    manifest: { name: 'PDF Tools', permissions: ['fs:read', 'net'] },
    state: { enabled: false, scope: { type: 'global' }, consented: false },
  },
  {
    id: 'user:other-project',
    source: 'user',
    manifest: { name: 'Other Project Plugin', permissions: [] },
    state: { enabled: false, scope: { type: 'projects', projectIds: ['other-p'] }, consented: false },
  },
  {
    id: 'global:autostarted',
    source: 'global',
    manifest: { name: 'Already Enabled Plugin', permissions: [] },
    state: { enabled: true, scope: { type: 'global' }, consented: true },
  },
]
const runningPlugins = new Set()
const pluginStartCalls = []
const pluginSetEnabledCalls = []
const pluginConsentCalls = []
const pluginManager = {
  getAllWithState: () => pluginRecords.map(p => ({
    ...p,
    state: { ...p.state },
    tools: runningPlugins.has(p.id) ? (pluginToolsById[p.id] ?? []) : [],
    status: runningPlugins.has(p.id) ? 'running' : 'stopped',
  })),
  setConsented: (id, consented) => {
    pluginConsentCalls.push([id, consented])
    const target = pluginRecords.find(p => p.id === id)
    if (target) target.state.consented = consented
  },
  start: async (id) => {
    pluginStartCalls.push(id)
    runningPlugins.add(id)
  },
  setEnabled: async (id, enabled) => {
    pluginSetEnabledCalls.push([id, enabled])
    const target = pluginRecords.find(p => p.id === id)
    if (target) target.state.enabled = enabled
    if (!enabled) runningPlugins.delete(id)
  },
  getActiveToolsForChat: ({ isIncognito } = {}) => {
    if (isIncognito) return []
    return pluginRecords
      .filter(p => p.state.enabled && runningPlugins.has(p.id))
      .flatMap(p => pluginToolsById[p.id] ?? [])
  },
}

const dbStub = {
  getChatWorkdirContext: () => ({ workdir }),
  getAllProjects: () => [{ id: 'p', workdir }],
  getDB: () => ({
    prepare: () => ({
      get: (chatId) => ({ incognito: chatId.startsWith('incognito') ? 1 : 0 }),
    }),
  }),
}

const extensionAccess = load('src/main/services/extensionAccess.ts', {
  '../../core/db': dbStub,
  '../../core/logger': { log() {} },
  '../../core/mcp/McpManager': { getMcpManager: () => mcpManager },
  '../../core/plugins/pluginManager': { getPluginManager: () => pluginManager },
  '../../core/skills/skillManager': { getSkillManager: () => skillManager },
  './agentConfirm': { confirmWithUser: async (_win, options) => { dialogs.push(options); return answer } },
})
const { extensionToolReply } = load('src/main/ipc/extensionTools.ts', {
  path,
  electron: { app: { getPath: () => 'userData' } },
  '../../core/db': { getChatWorkdirContext: () => ({ workdir }), getAllProjects: () => [{ id: 'p', workdir }] },
  '../../core/logger': { log() {} },
  '../../core/mcp/McpManager': { getMcpManager: () => mcpManager },
  '../../core/plugins/pluginManager': { getPluginManager: () => ({ getAllWithState: () => [] }) },
  '../../core/skills/skillManager': { getSkillManager: () => skillManager },
  '../../core/extensions/catalog': catalog,
})

const ask = (chatId, kind, id, reason) => extensionAccess.handleExtensionAccessRequest({
  win: { webContents: { send() {} } }, chatId, kind, id, reason, signal: undefined,
})
const getSkill = (chatId, name) => extensionToolReply(chatId, { replyId: 'r', type: 'get_skill', skillName: name }).instructions
const report = (chatId, options) => extensionToolReply(chatId, { replyId: 'r', type: 'list_extensions', options }).report

test('switched-off skill: normal request opens it after approval, denial keeps it closed', async () => {
  // До запроса: скилл виден в каталоге как ask и не читается.
  assert.match(report('chat-a', { query: 'secret' }), /\[skill:ask\] secret/)
  assert.match(getSkill('chat-a', 'secret'), /request_access/)
  assert.equal(dialogs.length, 0, 'reading a skill never shows a dialog on its own')

  answer = false
  const declined = await ask('chat-a', 'skill', 'user::secret/SKILL', 'нужен для задачи')
  assert.equal(declined.enabled, false)
  assert.match(declined.output, /отклонил/)
  assert.equal(grants.isExtensionGranted('chat-a', 'skill', 'user::secret/SKILL'), false)
  assert.match(getSkill('chat-a', 'secret'), /request_access/, 'still closed after denial')
  assert.equal(dialogs.length, 1)
  assert.match(dialogs[0].title, /secret/)
  assert.match(dialogs[0].title, /нужен для задачи/)

  answer = true
  const approved = await ask('chat-a', 'skill', 'secret', 'нужен для задачи')
  assert.equal(approved.enabled, true)
  assert.deepEqual(enabledCalls.at(-1), ['user::secret/SKILL', true], 'approval flips the same toggle as the settings UI')
  assert.equal(grants.isExtensionGranted('chat-a', 'skill', 'user::secret/SKILL'), true)
  assert.match(getSkill('chat-a', 'secret'), /SECRET INSTRUCTIONS/)
  assert.match(report('chat-a', { query: 'secret' }), /\[skill:auto\]/, 'enabled skill is usable directly')
  assert.equal(dialogs.length, 2)

  // Разрешение включило скилл в настройках — он доступен и в других чатах.
  assert.match(getSkill('chat-b', 'secret'), /SECRET INSTRUCTIONS/)
  assert.equal(dialogs.length, 2, 'no dialog once the skill is enabled')

  // Включённый скилл читается без вопросов.
  assert.match(getSkill('chat-a', 'pptx'), /PPTX INSTRUCTIONS/)
})

test('unknown extension ids fail with a search hint', async () => {
  const result = await ask('chat-a', 'skill', 'nope', 'x')
  assert.equal(result.success, false)
  assert.match(result.error, /не найден/)
  assert.match(result.error, /list_extensions/)
})

test('enabled MCP server connects and returns its tools without a dialog', async () => {
  const before = dialogs.length
  const result = await ask('chat-a', 'mcp', 'global:office', 'нужно записать xlsx')
  assert.equal(result.success, true)
  assert.equal(result.enabled, true)
  assert.equal(result.capability, 'mcp')
  assert.deepEqual(connectCalls, ['global:office'])
  assert.equal(result.tools.length, 1)
  assert.equal(result.tools[0].name, 'mcp__office__xlsx_write')
  assert.equal(result.tools[0].requiresApproval, false, 'per-tool approval flag travels with the tool')
  assert.equal(dialogs.length, before, 'already-enabled server needs no confirmation')
})

test('switched-off MCP server asks the user, then enables it, connects and returns tools', async () => {
  answer = true
  const result = await ask('chat-a', 'mcp', 'global:figma', 'нужно выгрузить макет')
  assert.equal(result.success, true)
  assert.equal(result.enabled, true)
  assert.match(dialogs.at(-1).title, /Figma/)
  assert.deepEqual(enableCalls.at(-1), ['global:figma', true], 'approval flips the server toggle, not just this chat')
  assert.ok(connectCalls.includes('global:figma'), 'server is connected on approval')
  // Тулы выключенного сервера getAllServers() маскирует — раньше из-за этого
  // запрос падал с «подключён, но не отдал ни одного тула».
  assert.equal(result.tools.length, 1)
  assert.equal(result.tools[0].name, 'mcp__figma__export')
  assert.match(report('chat-a', { query: 'figma' }), /\[mcp:auto\]/)
})

test('grants are per chat and can be revoked', () => {
  grants.grantExtension('chat-x', 'mcp', 'global:office')
  assert.equal(grants.isExtensionGranted('chat-x', 'mcp', 'global:office'), true)
  assert.equal(grants.isExtensionGranted('chat-y', 'mcp', 'global:office'), false)
  grants.revokeExtension('chat-x', 'mcp', 'global:office')
  assert.equal(grants.isExtensionGranted('chat-x', 'mcp', 'global:office'), false)
  grants.grantExtension('chat-x', 'skill', 'user::pptx/SKILL')
  grants.clearChatGrants('chat-x')
  assert.deepEqual(grants.listChatGrants('chat-x'), [])
})

// ── Плагины: request_access(capability="plugin") ─────────────────────────────

test('catalogue hints tell the agent to use capability "plugin" for [plugin:ask]', () => {
  const pluginEntry = {
    kind: 'plugin', id: 'user:pdf-tools', name: 'PDF Tools', summary: 'Merge PDFs.',
    policy: 'ask', source: 'user', tools: ['pdf_merge'],
  }
  const report = catalog.formatCatalogSearch([pluginEntry], 'pdf')
  assert.match(report, /\[plugin:ask\]/)
  assert.match(report, /"plugin" for \[plugin:ask\]/)
  const summary = catalog.summarizeCatalog([pluginEntry])
  assert.match(summary, /capability "skill"\/"mcp"\/"plugin"/)
})

test('switched-off plugin: denial keeps it off, approval consents, enables, starts and returns tools', async () => {
  const beforeDialogs = dialogs.length
  const beforeStarts = pluginStartCalls.length

  // Отказ: ни запуска, ни enabled, ни consent, ни гранта.
  answer = false
  const declined = await ask('chat-plugin-a', 'plugin', 'user:pdf-tools', 'нужно склеить PDF')
  assert.equal(declined.success, true)
  assert.equal(declined.enabled, false)
  assert.match(declined.output, /отклонил/)
  assert.equal(pluginStartCalls.length, beforeStarts)
  assert.equal(pluginSetEnabledCalls.length, 0)
  assert.equal(pluginConsentCalls.length, 0)
  assert.equal(grants.isExtensionGranted('chat-plugin-a', 'plugin', 'user:pdf-tools'), false)
  assert.match(dialogs.at(-1).title, /PDF Tools/)
  assert.match(dialogs.at(-1).title, /fs:read, net/, 'permissions are shown in the confirmation dialog')

  // Согласие: consent + enabled + старт + тулы с per-tool requiresApproval.
  answer = true
  const approved = await ask('chat-plugin-a', 'plugin', 'PDF Tools', 'нужно склеить PDF')
  assert.equal(approved.success, true)
  assert.equal(approved.enabled, true)
  assert.equal(approved.capability, 'plugin')
  assert.deepEqual(pluginConsentCalls.at(-1), ['user:pdf-tools', true])
  assert.ok(pluginStartCalls.includes('user:pdf-tools'))
  assert.deepEqual(pluginSetEnabledCalls.at(-1), ['user:pdf-tools', true])
  assert.equal(grants.isExtensionGranted('chat-plugin-a', 'plugin', 'user:pdf-tools'), true)
  assert.equal(approved.tools.length, 2)
  const byName = Object.fromEntries(approved.tools.map(tool => [tool.name, tool]))
  assert.equal(byName['plugin__user:pdf-tools__pdf_merge'].requiresApproval, true)
  assert.equal(byName['plugin__user:pdf-tools__pdf_info'].requiresApproval, false)
  assert.ok(approved.tools.every(tool => tool.serverId === 'user:pdf-tools'))
  assert.ok(dialogs.length >= beforeDialogs + 2)
})

test('already-enabled plugin starts without a confirmation dialog and respects scope/incognito', async () => {
  answer = false // диалогов быть не должно
  const beforeDialogs = dialogs.length
  const enabled = await ask('chat-plugin-b', 'plugin', 'global:autostarted', 'нужен инструмент')
  assert.equal(enabled.success, true)
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.capability, 'plugin')
  assert.equal(dialogs.length, beforeDialogs, 'enabled plugin needs no dialog')

  // Scope чужого проекта — отказ до диалога и без запуска.
  const otherProject = await ask('chat-plugin-b', 'plugin', 'user:other-project', 'хочу')
  assert.equal(otherProject.success, false)
  assert.match(otherProject.error, /областью применения/)
  assert.equal(pluginRecords.find(p => p.id === 'user:other-project').state.enabled, false)

  // Инкогнито — отказ.
  const incognito = await ask('incognito-chat', 'plugin', 'user:pdf-tools', 'хочу')
  assert.equal(incognito.success, false)
  assert.match(incognito.error, /инкогнито/)
  assert.equal(dialogs.length, beforeDialogs)
})

test('plugin without AI tools succeeds with explanatory output instead of a hard failure', async () => {
  const emptyPlugin = {
    id: 'user:ui-only',
    source: 'user',
    manifest: { name: 'UI Only', permissions: [] },
    state: { enabled: true, scope: { type: 'global' }, consented: true },
  }
  pluginRecords.push(emptyPlugin)
  runningPlugins.add(emptyPlugin.id)
  const result = await ask('chat-plugin-ui', 'plugin', 'user:ui-only', 'панель плагина')
  assert.equal(result.success, true)
  assert.equal(result.enabled, true)
  assert.equal(result.capability, 'plugin')
  assert.equal(result.tools, undefined)
  assert.match(result.output, /не зарегистрировал AI-тулов/)
})

test('request_access schema accepts plugin and stays in getToolSchemas even with browser+image on', () => {
  // getToolSchemas импортирует только относительные модули — грузим настоящий.
  const loadSchemas = (relPath) => {
    const abs = path.resolve(root, relPath)
    const js = nodeRequire('typescript').transpileModule(fs.readFileSync(abs, 'utf8'), {
      compilerOptions: { module: 'commonjs', target: 'es2022', esModuleInterop: true },
    }).outputText
    const module = { exports: {} }
    new Function('exports', 'require', 'module', js)(module.exports, (spec) => {
      if (spec.startsWith('.')) return loadSchemas(path.relative(root, resolveSpec(abs, spec)))
      return nodeRequire(spec)
    }, module)
    return module.exports
  }
  const { getToolSchemas } = loadSchemas('src/shared/toolSchemas/index.ts')
  for (const [browserMode, imageMode] of [[true, true], [true, false], [false, true], [false, false]]) {
    const schemas = getToolSchemas({ browserMode, imageMode })
    assert.ok(schemas.some(s => s.function.name === 'request_access'), `request_access missing for browser=${browserMode}, image=${imageMode}`)
  }
  const found = getToolSchemas({ browserMode: true, imageMode: true }).find(s => s.function.name === 'request_access')
  assert.ok(found.function.parameters.properties.capability.enum.includes('plugin'))
  assert.match(found.function.description, /plugin \(capability "plugin" \+ id\)/)
})
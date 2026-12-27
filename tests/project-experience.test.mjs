/* global URL */
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = new URL('../', import.meta.url)

function loadTs(relPath, overrides = {}) {
  const source = readFileSync(new URL(relPath, root), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', js)(name => {
    if (Object.prototype.hasOwnProperty.call(overrides, name)) return overrides[name]
    return require(name)
  }, module, module.exports)
  return module.exports
}

const OPTIONAL_GROUPS = [{
  label: 'test',
  tools: [
    { name: 'manage_dots', label: 'Dots' },
    { name: 'search_web', label: 'Web' },
    { name: 'generate_image', label: 'Image' },
    { name: 'get_skill', label: 'Skill' },
    { name: 'discover_mcp_tools', label: 'Discover' },
    { name: 'read_mcp_result', label: 'Mcp page' },
    { name: 'read_file', label: 'Core exposed by mistake' },
  ],
}]
const CORE_TOOLS = ['read_file', 'run_command', 'search_code', 'edit_file', 'project_map']

function loadExperience(db) {
  return loadTs('src/core/context/projectExperience.ts', {
    '../db/handle': { getDB: () => db },
    '../../shared/toolSettings': {
      OPTIONAL_TOOL_GROUPS: OPTIONAL_GROUPS,
      PROTECTED_CORE_TOOLS: CORE_TOOLS,
    },
  })
}

function createDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE chats (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      is_incognito INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE agent_logs (
      id TEXT PRIMARY KEY,
      chat_id TEXT,
      type TEXT NOT NULL,
      tool TEXT,
      args TEXT,
      result TEXT,
      error TEXT,
      created_at INTEGER NOT NULL
    );
  `)
  return db
}

function addProject(db, id) {
  db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run(id, id)
}

function addChat(db, id, projectId, incognito = 0) {
  db.prepare('INSERT INTO chats (id, project_id, is_incognito) VALUES (?, ?, ?)').run(id, projectId, incognito)
}

let logSeq = 0
function addLog(db, chatId, commandOrTool, opts = {}) {
  const isCommand = typeof commandOrTool === 'string' && opts.command !== false
  const tool = opts.tool ?? (isCommand ? 'run_command' : String(commandOrTool))
  const args = opts.args ?? (isCommand ? { command: commandOrTool } : {})
  const success = opts.success !== false
  const id = opts.id ?? `log-${++logSeq}`
  db.prepare(`
    INSERT INTO agent_logs (id, chat_id, type, tool, args, result, error, created_at)
    VALUES (?, ?, 'tool_call', ?, ?, ?, ?, ?)
  `).run(
    id, chatId, tool, JSON.stringify(args),
    success ? 'ok' : null,
    success ? null : (opts.error ?? 'command failed'),
    opts.createdAt ?? (1_700_000_000_000 + logSeq),
  )
  return id
}

test('command practice is normalized to a short safe signature', () => {
  const { normalizeCommandPractice, containsSecretLike } = loadExperience(createDb())

  const tests = normalizeCommandPractice('npm test -- tests/foo.test.ts')
  assert.equal(tests?.key, 'command:npm test')
  assert.equal(tests?.title, 'npm test')
  assert.ok(tests?.content.includes('npm test'))
  assert.ok(!tests?.content.includes('tests/foo'))

  assert.equal(normalizeCommandPractice('npm run typecheck -- --pretty false')?.title, 'npm run typecheck')
  assert.equal(normalizeCommandPractice('python -m pytest -q tests/foo.py')?.title, 'python -m pytest')
  assert.equal(
    normalizeCommandPractice('powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build.ps1')?.title,
    'powershell -File scripts/build.ps1',
  )
  assert.equal(normalizeCommandPractice('bash scripts/test.sh --watch')?.title, 'bash scripts/test.sh')
  assert.equal(normalizeCommandPractice('./gradlew test --info')?.title, './gradlew test')
  assert.equal(normalizeCommandPractice('go test ./... -race')?.title, 'go test')

  // Секреты и токены не попадают даже в сигнатуру.
  assert.equal(normalizeCommandPractice('npm run deploy -- --token sk-1234567890abcdef'), null)
  assert.equal(normalizeCommandPractice('API_KEY=super123 npm test'), null)
  assert.equal(normalizeCommandPractice('curl https://user:pass@example.com'), null)
  assert.equal(containsSecretLike('Bearer abcdefghijklmnop'), true)
  assert.equal(containsSecretLike('npm test'), false)
})

test('practice is verified only after successes in different chats and learning is idempotent', () => {
  const db = createDb()
  addProject(db, 'pA')
  addProject(db, 'pB')
  addChat(db, 'c1', 'pA')
  addChat(db, 'c2', 'pA')
  addChat(db, 'c3', 'pB')
  addChat(db, 'c4', null)
  addChat(db, 'c5', 'pA', 1)
  addChat(db, 'c6', 'pA')
  const exp = loadExperience(db)

  addLog(db, 'c1', 'npm test', { createdAt: 1000 })
  const first = exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c1', now: 1100 })
  assert.equal(first.projectId, 'pA')
  assert.equal(first.updated, 1)
  assert.deepEqual(exp.getProjectPractices('pA'), [], 'один успех — ещё не подтверждённая практика')

  addLog(db, 'c2', 'npm test -- --watch', { createdAt: 2000 })
  const second = exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c2', now: 2100 })
  assert.equal(second.updated, 1)
  assert.equal(second.verified, 1)
  const verified = exp.getProjectPractices('pA')
  assert.equal(verified.length, 1)
  assert.equal(verified[0].key, 'command:npm test')
  assert.equal(verified[0].successCount, 2)
  assert.equal(verified[0].sessionCount, 2)
  assert.equal(verified[0].status, 'verified')
  assert.ok(exp.formatProjectExperience('pA').includes('npm test'))

  // Повторная обработка тех же логов не удваивает счётчики.
  const replay = exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c1', now: 2200 })
  assert.equal(replay.processedLogs, 0)
  assert.equal(exp.getProjectPractices('pA')[0].successCount, 2)

  // Чужой проект, чат без проекта и инкогнито не обучают pA.
  addLog(db, 'c3', 'npm run lint')
  assert.equal(exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c3' }).skipped, 'project-mismatch')
  addLog(db, 'c4', 'npm run lint')
  assert.equal(exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c4' }).skipped, 'unbound-chat')
  addLog(db, 'c5', 'npm run lint')
  assert.equal(exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c5' }).skipped, 'incognito')
  assert.equal(exp.getProjectPractices('pB').length, 0)
  assert.deepEqual(exp.getProjectPractices('missing'), [])

  // Секретная команда не создаёт практику.
  addLog(db, 'c2', 'npm run deploy -- --token sk-1234567890abcdef')
  const secret = exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c2', now: 3000 })
  assert.equal(secret.processedLogs, 1)
  assert.ok(!exp.getProjectPractices('pA').some(p => p.key.includes('deploy')))

  // Противоречие: тот же npm test упал — счёт снижен, практика снята с выдачи.
  addLog(db, 'c2', 'npm test -- --watch', { success: false, createdAt: 4000 })
  const contradiction = exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c2', now: 4100 })
  assert.equal(contradiction.penalized, 1)
  assert.deepEqual(exp.getProjectPractices('pA'), [], 'провал пенализирует подтверждённую практику')
  const row = db.prepare("SELECT success_count, failure_count, score, status FROM project_experience WHERE project_id = 'pA' AND key = 'command:npm test'").get()
  assert.equal(row.success_count, 2)
  assert.equal(row.failure_count, 1)
  assert.equal(row.score, 0)
  assert.equal(row.status, 'candidate')

  // Новый успех в третьем чате снова подтверждает практику (3 успеха / 1 провал).
  addLog(db, 'c6', 'npm test', { createdAt: 5000 })
  exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c6', now: 5100 })
  const recovered = exp.getProjectPractices('pA')
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].failureCount, 1)
  assert.equal(recovered[0].sessionCount, 3)
  assert.equal(recovered[0].status, 'verified')
})

test('repeated contradictions mark practice contradicted and suppress it', () => {
  const db = createDb()
  addProject(db, 'pA')
  addChat(db, 'c1', 'pA')
  addChat(db, 'c2', 'pA')
  const exp = loadExperience(db)

  addLog(db, 'c1', 'npm run build')
  addLog(db, 'c2', 'npm run build')
  exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c1' })
  exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c2' })
  assert.equal(exp.getProjectPractices('pA').length, 1)

  addLog(db, 'c1', 'npm run build', { success: false })
  addLog(db, 'c2', 'npm run build', { success: false })
  exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c1' })
  exp.learnProjectExperienceFromLogs({ projectId: 'pA', chatId: 'c2' })
  const row = db.prepare("SELECT status FROM project_experience WHERE project_id = 'pA' AND key = 'command:npm run build'").get()
  assert.equal(row.status, 'contradicted')
  assert.equal(exp.getProjectPractices('pA').length, 0)
  assert.equal(exp.formatProjectExperience('pA'), '')
})

test('projectToolProfile returns rare/unused non-core builtins only with enough history', () => {
  const db = createDb()
  addProject(db, 'pA')
  addProject(db, 'pB')
  addChat(db, 'c1', 'pA')
  addChat(db, 'c2', 'pA')
  addChat(db, 'c3', 'pB')
  addChat(db, 'c5', 'pA', 1)
  const exp = loadExperience(db)

  assert.deepEqual(exp.projectToolProfile('pA'), [], 'без истории — пусто')
  assert.deepEqual(exp.projectToolProfile('missing'), [])

  // 10 вызовов в одном чате — истории недостаточно (нужны разные чаты).
  for (let i = 0; i < 10; i++) addLog(db, 'c1', 'manage_dots', { command: false })
  assert.deepEqual(exp.projectToolProfile('pA'), [])

  // 20 вызовов в двух чатах: manage_dots частый, search_web редкий (1), остальные не использованы.
  for (let i = 0; i < 8; i++) addLog(db, 'c1', 'manage_dots', { command: false })
  for (let i = 0; i < 2; i++) addLog(db, 'c2', 'manage_dots', { command: false })
  addLog(db, 'c2', 'search_web', { command: false })
  // Шум из инкогнито и чужого проекта не должен считаться историей pA.
  for (let i = 0; i < 5; i++) addLog(db, 'c5', 'generate_image', { command: false })
  for (let i = 0; i < 5; i++) addLog(db, 'c3', 'get_skill', { command: false })

  assert.deepEqual(exp.projectToolProfile('pA'), ['generate_image', 'get_skill', 'search_web'])
  assert.deepEqual(exp.projectToolProfile('pB'), [], 'у pB истории недостаточно')
})

test('outcomeExtractor triggers deterministic project practice learning and drops secret lessons', async () => {
  let learnArgs = null
  const saved = []
  const logs = Array.from({ length: 5 }, (_, i) => ({
    id: `l${i}`, chatId: 'chat-1', type: 'tool_call', tool: 'run_command', args: { command: 'npm test' },
    result: 'ok', error: null, createdAt: 1000 + i,
  }))
  class FakeAI {
    async streamChat(_messages, handlers) {
      handlers.onToken(JSON.stringify({
        outcomes: [
          { title: 'Run tests', content: 'Use npm test for this project', importance: 0.9 },
          { title: 'Leaked secret', content: 'Use token=sk-1234567890abcdef for auth', importance: 0.9 },
        ],
      }))
      handlers.onDone()
    }
  }
  const extractor = loadTs('src/core/memory/outcomeExtractor.ts', {
    '../context/projectExperience': {
      containsSecretLike: value => /secret|sk-[a-z0-9]{8,}/i.test(value),
      learnProjectExperienceFromLogs: params => {
        learnArgs = params
        return { projectId: params.projectId, processedLogs: 5, updated: 1, verified: 1, penalized: 0 }
      },
    },
    './globalMemorySettings': {
      getMemorySettings: () => ({ enabled: true, global: true, project: true, chat: true, auto: true }),
      getGlobalMemoryEnabled: () => true,
    },
    './MemoryStore': {
      saveMemoryItem: async item => { saved.push(item); return item },
    },
    '../db/memory': { getRecentAgentLogs: () => logs },
    '../ai/AIClient': { AIClient: FakeAI },
    '../ai/llmJson': {
      extractJsonFromLlmResponse: raw => JSON.parse(raw),
    },
  })

  const result = await extractor.extractAndSaveOutcomes({}, { chatId: 'chat-1', projectId: 'pA' })
  assert.deepEqual(learnArgs, { projectId: 'pA', chatId: 'chat-1' })
  assert.equal(result.extracted, 1)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].content, 'Use npm test for this project')
  assert.equal(saved[0].projectId, 'pA')
})

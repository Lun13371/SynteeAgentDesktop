/* global require, __dirname, AbortController, AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval, process, Buffer */
/* eslint-disable @typescript-eslint/no-require-imports -- End-to-end Agent.run + real run_command subprocess. */
/**
 * Сквозной тест боевого пути Adaptive Command Output:
 *
 *   модель вызывает run_command → реальный дочерний процесс печатает большой
 *   «документ» → toolDispatcher (без smartTrimOutput) → Agent.ts (маскирование
 *   секретов, commandOriginal) → ActiveContext.projectCommandOutputs → Janitor
 *   архив + адаптивный вид модели → модель вызывает recall_context и дочитывает
 *   середину без повторного запуска команды.
 *
 * Также проверяем новый воркер на следующем сообщении чата: restoreSummaries
 * заменяет сохранённый в БД полный вывод на ссылку [recall:id] без раздувания
 * контекста.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const ROOT = path.resolve(__dirname, '..')
// Стенд изолированно транспилирует модули несколько раз — каждый модуль может
// регистрировать свой process.on('exit') в том же процессе runner'а.
process.setMaxListeners(Math.max(process.getMaxListeners(), 50))
const cache = new Map()

function loadTs(absFile, overrides = {}, extraGlobals = {}, useCache = false) {
  const key = absFile
  if (useCache && cache.has(key)) return cache.get(key)
  const source = fs.readFileSync(absFile, 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: absFile,
  }).outputText
  const module = { exports: {} }
  const loadReal = (name) => {
    if (name.startsWith('.')) {
      const base = path.resolve(path.dirname(absFile), name)
      const candidate = fs.existsSync(base) && fs.statSync(base).isFile() ? base
        : fs.existsSync(base + '.ts') ? base + '.ts'
          : fs.existsSync(path.join(base, 'index.ts')) ? path.join(base, 'index.ts') : base
      return loadTs(candidate, {}, {}, false)
    }
    return require(name)
  }
  const localRequire = (name) => {
    if (Object.hasOwn(overrides, name)) {
      const stub = overrides[name]
      if (stub && typeof stub === 'object' && !Array.isArray(stub)) {
        try { return { ...loadReal(name), ...stub } } catch { return stub }
      }
      return stub
    }
    if (name.startsWith('.')) {
      const base = path.resolve(path.dirname(absFile), name)
      const candidate = fs.existsSync(base) && fs.statSync(base).isFile() ? base
        : fs.existsSync(base + '.ts') ? base + '.ts'
          : fs.existsSync(path.join(base, 'index.ts')) ? path.join(base, 'index.ts') : base
      return loadTs(candidate, overrides, extraGlobals, useCache)
    }
    return require(name)
  }
  new Function('require', 'module', 'exports', '__filename', '__dirname', ...Object.keys(extraGlobals), js)(
    localRequire, module, module.exports, absFile, path.dirname(absFile), ...Object.values(extraGlobals),
  )
  if (useCache) cache.set(key, module.exports)
  return module.exports
}

const assistantSettings = {
  enabled: true, janitorEnabled: true, navigatorEnabled: false, watcherEnabled: false,
  janitorTailSteps: 10, janitorMinSavingsTokens: 300, hintBudgetTokens: 0, hintCooldownRounds: 0,
  orchestratorEnabled: false,
}
const contextSettings = {
  toolTruncEnabled: true, toolMaxChars: 6000, contextProfile: 'balanced', contextShadow: false,
  rollingEnabled: false,
}
const tokensStub = {
  calibrationKey: () => '',
  estimateTokens: s => Math.ceil(String(s || '').length / 4),
  estimateTokensCalibrated: s => Math.ceil(String(s || '').length / 4),
  computeRequestContextSnapshot: (messages, limit = 128000) => {
    const chars = messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length), 0)
    return { estimated: Math.ceil(chars / 4), pct: Math.round(chars / 4 / limit * 100), limit, breakdown: { tools: 0 } }
  },
}

let providerClient = null
const defaultOverrides = {
  '../ai/AIClient': { AIClient: class { constructor() { return providerClient } } },
  '../ai/visionSupport': { agentModelSupportsVision: () => false },
  '../ai/toolImageHistory': { hydrateHistoryContents: history => history.map(m => m.content) },
  '../ai/shared': { MAX_TOOL_TIMEOUT_MS: 60_000, MAX_RUN_COMMAND_TIMEOUT_MS: 120_000, MAX_MEDIA_TOOL_TIMEOUT_MS: 60_000 },
  '../../shared/assistants': { DEFAULT_ASSISTANTS_SETTINGS: assistantSettings },
  '../../shared/toolSettings': {
    filterToolSchemas: schemas => schemas,
    getToolSettings: () => ({ customToolsEnabled: true, disabledTools: [] }),
    isToolDisabled: () => false,
  },
  '../../shared/subagent-roles': { getSubagentRole: () => undefined },
  '../../shared/imageFormat': { ImageRequestBudget: class { accept() {} reject() { return null } } },
  '../../shared/steer': { STEER_MARKER: '[[steer]]' },
  '../../shared/finalAnswer': { isFinalAnswerToolName: () => false, takeFinalAnswerToolCalls: c => ({ calls: c, removed: 0, text: '' }) },
  '../context/assistantState': loadTs(path.join(ROOT, 'src/core/context/assistantState.ts')),
  '../context/constitution': { Constitution: class { list() { return [] } serialize() { return '' } hydrate() {} addExplicit() { return [] } } },
  '../context/projectExperience': { projectToolProfile: () => [] },
  '../context/hintBudget': { consumeHintBudget: () => ({ selected: [], remaining: [] }), MAX_PENDING_HINTS: 10 },
  '../skills/skillManager': { getSkillManager: () => ({}) },
  '../tokens/usageTracker': tokensStub,
  '../prompts/buildSystemPrompt': { sanitizeToolInstructions: t => t, splitSystemPromptForCache: p => ({ staticPart: p || '', dynamicPart: '' }) },
  '../context/contextManager': {
    truncateToolResult: (s, n) => s.length <= n ? s : s.slice(0, n),
    getContextSettings: () => contextSettings,
    getModelContextWindow: () => 128_000,
    getHardLimitTokens: () => 120_000,
    getHardLimitTargetTokens: () => 20_000,
  },
  '../logger': { log() {} },
  './injectionGuard': { scanForInjection: () => ({ suspicious: false }), wrapUntrustedContent: s => s, isScannedTool: () => false, isWebSourceTool: () => false },
  './commandSafety': { isSecretPath: () => false, maskSecretValues: s => s, needsApproval: () => ({ confirm: false }), resolveAutoModeSettings: () => ({}) },
}

function createHarness(responses) {
  const calls = []
  const steps = []
  const answers = []
  providerClient = {
    async chatWithTools(messages, schemas, _sig, _role, _tok, _ctx, _rate, _retry, onUsage) {
      calls.push({ messages: JSON.parse(JSON.stringify(messages)), schemas: schemas.map(s => s.function.name) })
      if (onUsage) onUsage({ promptTokens: 100, completionTokens: 20, totalTokens: 120 })
      const next = responses.shift()
      if (!next) return { content: 'Готово.', tool_calls: [], hadStreamedTokens: false }
      return typeof next === 'function' ? next(messages) : next
    },
    async complete() { return 'judged' },
  }

  const store = {
    data: { contextSettings, assistantsSettings: assistantSettings },
    get(key) { return key === undefined ? this.data : this.data[key] },
    set(key, value) { this.data[key] = value },
    delete() {},
    has() { return false },
  }

  const { Agent } = loadTs(path.join(ROOT, 'src/core/agent/Agent.ts'), defaultOverrides, {
    console: { log() {}, warn() {}, error() {} },
  }, true)
  const agent = new Agent(store, 'main')
  agent.setAssistantsSettings(assistantSettings)
  agent.assistantsSettings = assistantSettings
  agent.toolDispatcher.workdir = ROOT
  return {
    agent,
    calls,
    steps,
    answers,
    run: () => agent.run('прочитай документ', {
      onStep: s => steps.push(s),
      onDone: answer => { answers.push(answer) },
      onError: e => { throw e },
      onStatus: () => {},
    }, 12, undefined, 'test system prompt', undefined, undefined),
  }
}

test('Agent.run: большой вывод команды не теряет середину, а остаток дочитывается через recall_context', async () => {
  // Документ 1800 абзацев (~110 000 символов) с уникальной серединой на строке 901.
  // Строится внутри дочернего процесса ASCII-скриптом — без лимитов длины аргументов shell.
  const script = `let s=''; for(let i=1;i<=1800;i++){ s+='Para '+String(i).padStart(4,'0')+' '+(i===901?'UNIQUE_MIDDLE_SENTENCE_ABOUT_STRUCTURE':'document paragraph content about thesis structure and formatting')+'\\n'; } process.stdout.write(s);`

  let providerCalls = 0
  const responses = [
    {
      content: '',
      tool_calls: [{ id: 'cmd-1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: `node -e ${JSON.stringify(script)}` }) } }],
      hadStreamedTokens: false,
    },
    (messages) => {
      providerCalls++
      const toolMsg = messages.filter(m => m.role === 'tool' && m.tool_call_id === 'cmd-1').pop()
      assert.ok(toolMsg, 'модель получила результат команды')
      assert.ok(toolMsg.content.length > 2000, 'получен содержательный объём')
      // Если бюджет окна 128K позволил — текст целиком; если нет — реальный recall.
      if (toolMsg.content.includes('[recall:')) {
        const id = toolMsg.content.match(/\[recall:([^\]]+)\]/)[1]
        const offMatch = toolMsg.content.match(/offset=(\d+), limit=(\d+)/)
        return {
          content: '',
          tool_calls: [{
            id: 'rc-1', type: 'function', function: {
              name: 'recall_context',
              arguments: JSON.stringify(offMatch
                ? { mode: 'archive', archive_id: id, offset: Number(offMatch[1]), limit: Number(offMatch[2]) }
                : { mode: 'archive', archive_id: id, offset: 30000, limit: 20000 }),
            },
          }],
          hadStreamedTokens: false,
        }
      }
      return { content: 'FULL_DOC_OK', tool_calls: [], hadStreamedTokens: true }
    },
    (messages) => {
      providerCalls++
      const recallMsg = messages.filter(m => m.role === 'tool' && m.tool_call_id === 'rc-1').pop()
      assert.ok(recallMsg && recallMsg.content.length > 500,
        `recall_context вернул страницу оригинала; получено: ${JSON.stringify(recallMsg)}`)
      assert.ok(recallMsg.content.includes('Para '), 'середина документа восстановлена')
      return { content: 'RECALL_OK', tool_calls: [], hadStreamedTokens: true }
    },
    'done',
  ]

  // Окно 32K: бюджет команды ~12K символов, документ 110K идёт через архив.
  defaultOverrides['../context/contextManager'].getModelContextWindow = () => 32_768
  defaultOverrides['../context/contextManager'].getHardLimitTokens = () => 30_000
  const h = createHarness(responses)
  await h.run()
  assert.equal(h.agent.janitor.getArchiveSize(), 1,
    `оригинал команды лежит в архиве Janitor; tool результаты: ${JSON.stringify(h.steps.filter(s => s.type === 'tool_result').map(s => [s.toolName, s.success, String(s.content).slice(0, 300)]))}`)
  assert.ok(h.calls.length <= 3)
  assert.ok(h.answers.some(a => a.includes('RECALL_OK')), `итоговый ответ агента: ${JSON.stringify(h.answers)}`)
  assert.ok(h.calls.some(c => c.schemas.includes('recall_context')), 'схема recall_context доступна модели')
  assert.ok(providerCalls >= 2)
})

test('Новый ход пользователя в том же чате: история из БД не возвращает 100k+ вывода обратно в запрос', async () => {
  const { messageToContextMessages } = loadTs(path.join(ROOT, 'src/main/ipc/chatContextHelpers.ts'), {}, {})
  // Соберём Message с полным выводом, который уже сохранён в архиве прошлого рана.
  const raw = `[exit: 0]\n` + Array.from({ length: 2500 }, (_, i) => `ROW_${i} ` + 'a'.repeat(40)).join('\n')
  const entryId = 'seg-archived-cmd-1'
  const { Janitor } = loadTs(path.join(ROOT, 'src/core/context/janitor.ts'))
  const janitor = new Janitor(assistantSettings)
  janitor.commitArchiveEntries([{
    id: entryId,
    originalMessages: [{ role: 'tool', name: 'run_command', tool_call_id: 'prev-call', content: raw }],
    summary: `[Контекст оптимизирован локальным помощником] [run_command] 2500 строк [recall:${entryId}]`,
    ts: Date.now(),
    projected: true,
  }])

  // messageToContextMessages из main возвращает полный оригинал (из tool_steps в БД).
  const contextMsgs = messageToContextMessages({
    id: 'm1', chatId: 'c1', role: 'assistant', content: '', createdAt: 0, isPinned: 0,
    toolSteps: [
      { type: 'tool_call', callId: 'prev-call', toolName: 'run_command', toolArgs: { command: 'python old.py' } },
      { type: 'tool_result', callId: 'prev-call', toolName: 'run_command', content: raw },
    ],
  }, false, { toolTruncEnabled: true, toolMaxChars: 6000 })
  assert.equal(contextMsgs.find(m => m.role === 'tool').content, raw, 'БД отдаёт полный оригинал')

  // При старте нового воркера restoreSummaries подменяет его на проекцию с recall.
  const restored = janitor.restoreSummaries(contextMsgs)
  assert.equal(restored, 1, 'restoreSummaries применил ранее сохранённую проекцию к полному оригиналу из БД')
  const toolMsg = contextMsgs.find(m => m.role === 'tool')
  assert.ok(toolMsg.content.length < 1000)
  assert.ok(toolMsg.content.includes(`[recall:${entryId}]`))
  // Оригинал остаётся доступен для восстановления.
  assert.equal(janitor.recall(entryId)[0].content, raw)
})

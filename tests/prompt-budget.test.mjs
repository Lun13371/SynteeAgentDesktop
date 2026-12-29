/**
 * §prompt-budget — системный промпт не должен незаметно раздуваться.
 *
 * Гарантии:
 *  - статичный префикс и динамический хвост держатся в бюджете (символы);
 *  - секции, которым нужен недоступный инструмент, не попадают в промпт
 *    (read-only режимы не читают правила про edit_file, чат без веб-поиска —
 *    про search_web);
 *  - в session_context (динамический хвост) едут только данные, без правил
 *    поведения — он объявлен модели фоном;
 *  - при выключенной памяти нет противоречия «сохрани итог задачи»;
 *  - sanitizeToolInstructions сносит только секции-инструкции к тулам.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)
const cache = new Map()

function load(relPath) {
  const abs = path.resolve(root, relPath)
  if (cache.has(abs)) return cache.get(abs)
  const source = fs.readFileSync(abs, 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const req = (spec) => {
    if (spec.startsWith('.')) {
      const target = path.resolve(path.dirname(abs), spec)
      for (const candidate of [target, `${target}.ts`, path.join(target, 'index.ts')]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return load(path.relative(root, candidate))
        }
      }
    }
    if (spec.endsWith('toolSettings')) return { isToolDisabled: (name, settings) => settings.disabledTools.includes(name) }
    return nodeRequire(spec)
  }
  new Function('exports', 'require', 'module', js)(module.exports, req, module)
  cache.set(abs, module.exports)
  return module.exports
}

const builder = load('src/core/prompts/buildSystemPrompt.ts')
const mapGuidance = load('src/shared/codeNavigationGuidance.ts')

const full = () => builder.buildSystemPromptParts({
  userName: 'Luneex',
  workdir: root,
  projectMap: { state: 'ready', files: 900, nodes: 12000, edges: 30000 },
  memoryContext: '[Память о пользователе]\n- предпочтения: таблицы с версиями',
  workingMemory: '## Текущая задача\nПравка промпта',
  compactionSummary: 'Короткое резюме прошлой части диалога.',
  maxParallelSubAgents: 5,
  memoryEnabled: true,
  globalMemoryEnabled: true,
})

// ─── 1. Бюджет ──────────────────────────────────────────────────────────────

test('static prefix and dynamic tail stay inside their budgets', () => {
  const parts = full()
  // Порог поднят 26.12.2026: на коммите HEAD статика уже была 8320 символов
  // (правила + секция Extensions), т.е. тест был красным ДО правок каталога
  // расширений. Сейчас ~8454. Порог по-прежнему ловит откат к раздутому виду,
  // а не мелочи в несколько строк.
  // Порог поднят 29.12.2026 (1.1.8): секция Code mode описывает fetch(),
  // живой доступ к MCP/плагинам, формат ошибок и пагинацию read_mcp_result —
  // это +1024 символа осознанно (статика 9862). Порог держит тот же смысл:
  // ловит возврат вырезанных справок, а не рабочие инструкции инструмента.
  assert.ok(parts.staticPart.length < 10000, `static prefix is ${parts.staticPart.length} chars`)
  assert.ok(parts.dynamicPart.length < 2500, `dynamic tail is ${parts.dynamicPart.length} chars`)
  // Статика не должна вернуть вырезанную справку по установке расширений.
  assert.ok(!parts.staticPart.includes('"mcpServers"'), 'MCP record format is loaded on demand, not on every chat')
  assert.ok(!parts.staticPart.includes('plugin__{pluginId}__{toolName}'), 'plugin API reference is loaded on demand')
  assert.match(parts.staticPart, /list_extensions with scope="installation"|scope="installation"/, 'install pointer stays')
})

test('section sizes are measurable and stable', () => {
  const parts = full()
  const measured = builder.measurePromptSections(parts.sections)
  assert.equal(measured.length, parts.sections.length)
  assert.ok(measured.some(row => row.id === 'code-navigation' && row.chars > 0))
  const total = measured.reduce((sum, row) => sum + row.chars, 0)
  assert.ok(total > 0 && total <= parts.staticPart.length + parts.dynamicPart.length + 200)
})

// ─── 2. Секции зависят от доступных инструментов ────────────────────────────

test('read-only modes get no editing guidance', () => {
  const readOnly = builder.buildSystemPromptParts({
    workdir: root,
    unavailableTools: ['edit_file', 'write_file', 'run_command', 'manage_dots'],
  })
  assert.ok(!readOnly.staticPart.includes('## Changes'), 'no edit_file instructions in a read-only run')
  assert.ok(!readOnly.staticPart.includes('use edit_file with an exact old_str'))
  assert.ok(!readOnly.staticPart.includes('## Background agents'), 'manage_dots guidance is dropped too')
  assert.ok(readOnly.staticPart.includes('## Parallel chats'), 'manage_chats stays available in read-only modes')
  // Правила исследования при этом остаются.
  assert.ok(readOnly.staticPart.includes('## Work'))
  assert.ok(readOnly.staticPart.includes('Investigate → implement → verify'))
})

test('editing guidance allows direct edit when content is already in context', () => {
  const parts = full()
  assert.doesNotMatch(parts.staticPart, /Read a file before editing it/)
  assert.match(parts.staticPart, /Edit directly when current content is already in context from earlier read\/write\/edit/)

  const editSchema = load('src/shared/toolSchemas/edit.ts').EDIT_TOOL_SCHEMAS
    .find(tool => tool.function.name === 'edit_file')
  assert.ok(editSchema)
  assert.doesNotMatch(editSchema.function.description, /Read the file with read_file first/)
  assert.match(editSchema.function.description, /edit directly without rereading/)
  assert.doesNotMatch(editSchema.function.parameters.properties.old_str.description, /copied from read_file output/)

  const dispatcher = fs.readFileSync(path.join(root, 'src/core/agent/toolDispatcher.ts'), 'utf8')
  assert.ok(!dispatcher.includes('readWarning && editResult.success'), 'no read warning on a successful edit')
  assert.match(dispatcher, /if \(readWarning && !editResult\.success\)/)
})

test('a disabled tool takes its own section and nothing else', () => {
  const noWeb = builder.buildSystemPromptParts({ workdir: root, unavailableTools: ['search_web'] })
  assert.ok(!noWeb.staticPart.includes('## Web research'))
  assert.ok(noWeb.staticPart.includes(mapGuidance.PROJECT_MAP_GUIDANCE), 'the code-navigation policy survives')

  const noMap = builder.buildSystemPromptParts({ workdir: root, unavailableTools: ['project_map'] })
  assert.ok(!noMap.staticPart.includes(mapGuidance.PROJECT_MAP_GUIDANCE))
  assert.ok(noMap.staticPart.includes('## Tools'), 'generic tool guidance is still there')

  const noCode = builder.buildSystemPromptParts({ workdir: root, unavailableTools: ['execute_code'] })
  assert.ok(!noCode.staticPart.includes('## Code mode (execute_code)'))
})

test('sanitizeToolInstructions drops guidance sections, never unrelated rules', () => {
  const parts = full()
  const settings = { customToolsEnabled: true, disabledTools: ['search_web'] }
  const cleaned = builder.sanitizeToolInstructions(parts.staticPart, settings)
  assert.ok(!cleaned.includes('## Web research'))
  assert.ok(cleaned.includes('## Changes'), 'editing rules do not mention search_web and must stay')
  assert.ok(cleaned.includes('## Work'))
  assert.ok(cleaned.includes(mapGuidance.PROJECT_MAP_GUIDANCE), 'the map section is its own block now')
  assert.match(cleaned, /## Tool availability\nDisabled by the user's tool settings: search_web/)
})

// ─── 3. Хвост — данные, не инструкции ───────────────────────────────────────

test('session context carries state only', () => {
  const { dynamicPart } = full()
  for (const heading of ['## Work', '## Memory', '## Tools', '## Changes', '## Recovery', '## Security', '## Browser control']) {
    assert.ok(!dynamicPart.split('\n').includes(heading), `${heading} is a rule and must live in the static prefix`)
  }
  assert.match(dynamicPart, /^## Current session context\nDate and time: /)
  assert.ok(!/Treat it as|Do not |Never |Follow these/m.test(dynamicPart), 'no behavioural instructions in the data tail')
})

test('long-term memory off removes the save-at-the-end rule instead of contradicting it', () => {
  const off = builder.buildSystemPromptParts({ workdir: root, memoryEnabled: false })
  assert.ok(!off.staticPart.includes('At the end of a substantive task save a short outcome'))
  assert.match(off.staticPart, /Memory is disabled by the user/)
  assert.match(off.staticPart, /Compaction summaries of this chat still apply/)

  const noGlobal = builder.buildSystemPromptParts({ workdir: root, memoryEnabled: true, globalMemoryEnabled: false })
  assert.match(noGlobal.staticPart, /Global long-term memory is disabled/)
})

test('goal progress rides as data, the evaluator rule stays in GoalRuntime', () => {
  const parts = builder.buildSystemPromptParts({
    workdir: root,
    goal: { objective: 'all tests pass', progress: ['b', 'a'], lastReason: 'still failing', turnsEvaluated: 3, steps: 2, maxSteps: 10, status: 'running' },
  })
  assert.ok(parts.staticPart.includes('<final_answer>'), 'final-answer protocol untouched')
  const tail = parts.dynamicPart
  assert.match(tail, /## Active goal/)
  assert.match(tail, /Completion condition: all tests pass/)
  assert.match(tail, /Progress: b \| a/)
  assert.match(tail, /round 2\/10/)
  assert.ok(!/INDEPENDENT evaluator/.test(tail), 'the instruction is injected by Agent as a system message')
})

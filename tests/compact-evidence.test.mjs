/**
 * Компактные доказательства чтения файлов перед суммаризацией:
 *   • read_file/read_files сохраняют пути, реальные диапазоны строк и точные
 *     сигнатуры из разных частей диапазона (а не первые 300 символов);
 *   • в read_files сохраняются ВСЕ файлы, включая ошибочные секции;
 *   • подсказки продолжения (offset) не теряются;
 *   • весь digest остаётся в прежнем порядке бюджета и не копирует файл;
 *   • промпт суммаризации просит сохранить прогресс, неудачные попытки,
 *     архитектурные связи, следующий шаг и места восстановления, не выдумывая
 *     фактов; схема разделов и сигнатуры не меняются.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function loadContextManager() {
  const source = fs.readFileSync(path.join(root, 'src/core/context/contextManager.ts'), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  const requireShim = (spec) => {
    const resolved = path.join('src/core/context', spec).replace(/\\/g, '/')
    if (resolved.endsWith('tokens/usageTracker')) {
      return {
        estimateTokens: t => Math.ceil((t ?? '').length / 4),
        estimateMessagesTokens: msgs => msgs.reduce((n, m) => n + Math.ceil((m.content ?? '').length / 4), 0),
        estimateMessagesTokensAsync: async msgs => msgs.reduce((n, m) => n + Math.ceil((m.content ?? '').length / 4), 0),
        truncateToTokensAsync: async (text, _max) => ({ text, tokens: Math.ceil(text.length / 4), truncated: false }),
        TOOL_SCHEMAS_OVERHEAD: 0,
        getHardLimitTokens: () => 200000,
        getHardLimitTargetTokens: () => 160000,
        ROLLING_TRIGGER_PCT: 85,
      }
    }
    if (resolved.endsWith('context/contextGovernor')) {
      const govSrc = fs.readFileSync(path.join(root, 'src/core/context/contextGovernor.ts'), 'utf8')
      const govJs = ts.transpileModule(govSrc, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
      const govModule = { exports: {} }
      vm.runInNewContext(govJs, { module: govModule, exports: govModule.exports, require: () => ({}) })
      return govModule.exports
    }
    if (resolved.endsWith('context/summaryQuality')) {
      const sqSrc = fs.readFileSync(path.join(root, 'src/core/context/summaryQuality.ts'), 'utf8')
      const sqJs = ts.transpileModule(sqSrc, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
      const sqModule = { exports: {} }
      vm.runInNewContext(sqJs, { module: sqModule, exports: sqModule.exports, require: requireShim })
      return sqModule.exports
    }
    if (resolved.endsWith('tokens/modelCatalog')) return { getCatalogModel: () => undefined }
    if (resolved.endsWith('tokens/ModelContextLimits')) return { getContextLimit: () => 200000 }
    if (resolved.endsWith('shared/data/builtinModels')) return { BUILTIN_MODELS: [] }
    if (resolved.endsWith('tokens/gatewayModelsCache')) return { getGatewayModelsCache: () => [], GATEWAY_PROVIDER_ID: 'gateway' }
    return {}
  }
  vm.runInNewContext(js, { module, exports: module.exports, require: requireShim })
  return module.exports
}

const cm = loadContextManager()
const { buildSummaryPrompt, SUMMARY_SYSTEM_PROMPT } = cm

// ── Фикстуры в РЕАЛЬНОМ формате src/core/tools/fileRead.ts ──────────────────

function numbered(from, to, make) {
  return Array.from({ length: to - from + 1 }, (_, i) => `${from + i}|${make(from + i)}`).join('\n')
}

/** read_file c offset/limit: заголовок + нумерованные строки + хвостовая подсказка. */
function readFileResult(file, from, to, total, make, hint = '') {
  const header = `[File: ${file} | Lines ${from}-${to} of ${total}]`
  return `${header}${hint}\n${numbered(from, to, make)}`
}

const toolMsg = (name, content) => ({ role: 'tool', name, content })

// Файл, где функция объявлена в начале, в середине и в конце: старый
// слив первых 300 символов видел только `import`.
function makeTsLine(n) {
  if (n <= 6) return `import { dep${n} } from './dep${n}'`
  if (n === 405) return '  export function earlySignature(a: number, b: string): boolean {'
  if (n === 450) return '  export async function importantMiddleFunction(ctx: ActiveContext): Promise<void> {'
  if (n === 790) return 'export interface LateInterface { value: number }'
  if (n === 1000) return 'export const finalConst = 42'
  return `  const filler${n} = runStep(${n}, 'FILLER_MARKER_${n}')`
}

test('read_file: путь, реальный диапазон строк и сигнатуры из разных частей', () => {
  const raw = readFileResult('src/core/context/activeContext.ts', 401, 800, 1200, makeTsLine)
  assert.ok(raw.length > 400)
  const { userContent } = buildSummaryPrompt([toolMsg('read_file', raw)])
  // путь и реальный диапазон (не «1200 строк» общей строкой)
  assert.match(userContent, /src\/core\/context\/activeContext\.ts/)
  assert.match(userContent, /401-800/)
  assert.match(userContent, /из 1200/)
  // точная сигнатура из середины диапазона — раньше терялась целиком
  assert.match(userContent, /importantMiddleFunction/)
  // сигнатуры не только из первых 300 символов
  assert.match(userContent, /earlySignature/)
  assert.match(userContent, /LateInterface/)
  // номера строк реальные
  assert.match(userContent, /450:/)
  // целый файл не копируется
  assert.doesNotMatch(userContent, /FILLER_MARKER_450/)
})

test('read_file: подсказка продолжения offset сохраняется', () => {
  const raw = readFileResult(
    'src/core/context/contextManager.ts', 1, 400, 1200, makeTsLine,
    '\n...[shown 400 of 1200 lines | use offset=401 to continue or offset/limit to read in parts]',
  )
  const { userContent } = buildSummaryPrompt([toolMsg('read_file', raw)])
  assert.match(userContent, /1-400/)
  assert.match(userContent, /offset=401/)
})

test('read_file full mode: диапазон и «continue from line» отражаются', () => {
  const body = numbered(1, 120, makeTsLine)
  const raw = `[File: src/core/agent/Agent.ts | Lines 1-120 of 900 | full mode]\n` +
    `...[full mode: shown lines 1-120 (~5000 chars of 90000) | call read_file again with full=true to continue from line 121]\n${body}`
  const { userContent } = buildSummaryPrompt([toolMsg('read_file', raw)])
  assert.match(userContent, /src\/core\/agent\/Agent\.ts/)
  assert.match(userContent, /1-120/)
  assert.match(userContent, /продолжить: offset=121/)
})

test('read_files: все файлы сохраняются, а не только первый', () => {
  const a = `=== src/core/context/a.ts | 300 lines ===\n${numbered(1, 250, makeTsLine)}`
  const b = `=== src/core/context/b.ts | 90 lines ===\n${numbered(1, 90, n => n === 45 ? 'export function secondFileFunction() {}' : `  const b${n} = ${n}`)}`
  const c = `=== src/main/missing.ts ===\n[File not found]`
  const raw = [a, b, c].join('\n\n')
  assert.ok(raw.length > 400)
  const { userContent } = buildSummaryPrompt([toolMsg('read_files', raw)])
  assert.match(userContent, /src\/core\/context\/a\.ts/)
  assert.match(userContent, /src\/core\/context\/b\.ts/)
  assert.match(userContent, /secondFileFunction/)
  assert.match(userContent, /src\/main\/missing\.ts/)
  assert.match(userContent, /File not found/)
  // диапазоны реальные
  assert.match(userContent, /1-250/)
  assert.match(userContent, /1-90/)
})

test('read_files: ограничение размера digest — прежний порядок бюджета', () => {
  const files = Array.from({ length: 10 }, (_, i) => {
    const body = numbered(1, 200, n => n % 20 === 0 ? `export function fn_${i}_${n}() {}` : `  const line${n} = 'payload_${i}_${n}'`)
    return `=== src/mod${i}.ts | 500 lines ===\n${body}`
  }).join('\n\n')
  const { userContent } = buildSummaryPrompt([toolMsg('read_files', files)])
  const line = userContent.split('\n').find(l => l.startsWith('Tool(read_files):')) ?? ''
  const digest = line.slice('Tool(read_files): '.length).split('\n[Tools called:')[0]
  assert.ok(digest.length <= 1000, `digest вырос за бюджет: ${digest.length}`)
  assert.ok(digest.length > 300, 'digest не должен откатываться к прежним 300 символам')
  assert.match(digest, /src\/mod0\.ts/)
  // Ни один файл не копируется целиком
  assert.doesNotMatch(digest, /payload_0_50/)
})

test('read_file: digest ограничен прежним бюджетом (<= 520 символов)', () => {
  const raw = readFileResult('src/huge.ts', 1, 2000, 2000, n => `  const huge${n} = 'X${n}'`)
  const { userContent } = buildSummaryPrompt([toolMsg('read_file', raw)])
  const line = userContent.split('\n').find(l => l.startsWith('Tool(read_file):')) ?? ''
  const digest = line.slice('Tool(read_file): '.length)
  assert.ok(digest.length <= 520, `read_file digest слишком длинный: ${digest.length}`)
})

test('старый/нераспознанный формат не роняет и не выдумывает диапазон', () => {
  const raw = '[Файл: src/legacy.ts]\n' + 'const x = 1\n'.repeat(100)
  const { userContent } = buildSummaryPrompt([toolMsg('read_file', raw)])
  assert.match(userContent, /src\/legacy\.ts/)
  assert.match(userContent, /диапазон строк неизвестен/)
  // пустой/мусорный результат
  const garbage = buildSummaryPrompt([toolMsg('read_file', 'x'.repeat(600))])
  assert.match(garbage.userContent, /Tool\(read_file\)/)
})

test('buildSummaryPrompt сохраняет схему разделов и не меняет интерфейс', () => {
  const result = buildSummaryPrompt([{ role: 'user', content: 'hi' }], undefined, undefined, undefined)
  assert.equal(result.systemPrompt, SUMMARY_SYSTEM_PROMPT)
  for (const section of ['## Active Task', '## Goal', '## User Constraints', '## Completed', '## Key Decisions', '## Relevant Files', '## Remaining Work', '## In Progress']) {
    assert.ok(SUMMARY_SYSTEM_PROMPT.includes(section), `секция ${section} должна остаться`)
    assert.equal(SUMMARY_SYSTEM_PROMPT.split(section).length - 1, 1, `секция ${section} не должна дублироваться`)
  }
  // порядок разделов прежний
  const order = ['## Active Task', '## Goal', '## User Constraints', '## Completed', '## Key Decisions', '## Relevant Files', '## Remaining Work', '## In Progress']
  let last = -1
  for (const s of order) {
    const idx = SUMMARY_SYSTEM_PROMPT.indexOf(s)
    assert.ok(idx > last, `порядок разделов изменён на ${s}`)
    last = idx
  }
})

test('SUMMARY_SYSTEM_PROMPT просит сохранить прогресс, попытки, связи, шаг и места восстановления', () => {
  assert.match(SUMMARY_SYSTEM_PROMPT, /Current progress of the Active Task/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /Failed attempts and dead ends/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /Architectural links/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /exact next step/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /Places to restore from/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /line ranges/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /DO NOT INVENT FACTS/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /DO NOT INVENT FACTS[\s\S]*не проверено/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /Do NOT invent file paths, line numbers/)
  // прежние критические правила не потеряны
  assert.match(SUMMARY_SYSTEM_PROMPT, /User CONSTRAINTS verbatim/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /Your ONLY output is the summary in the template/)
})

test('read_file digest попадает в промпт как факт, а не сырой файл', () => {
  const raw = readFileResult('src/core/context/contextManager.ts', 505, 560, 1170, n =>
    n === 505 ? 'export function buildSummaryPrompt(messages: ChatMessage[], prevSummary?: string): SummaryPromptResult {' : `  const body${n} = 'UNIQUE_BODY_${n}'`)
  const { userContent } = buildSummaryPrompt([
    { role: 'user', content: 'Продолжай рефакторинг' },
    { role: 'assistant', content: 'Читаю buildSummaryPrompt' },
    toolMsg('read_file', raw),
  ])
  assert.match(userContent, /buildSummaryPrompt\(messages: ChatMessage\[\], prevSummary\?: string\)/)
  assert.match(userContent, /505-560/)
  assert.doesNotMatch(userContent, /UNIQUE_BODY_540/)
})

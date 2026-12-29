/* global require, __dirname, TextEncoder, URL, setTimeout, clearTimeout */
/* eslint-disable @typescript-eslint/no-require-imports -- test production TS module with fake dependencies */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

function load(file, dependencies = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } }).outputText
  const loaded = { exports: {} }
  vm.runInNewContext(code, { module: loaded, exports: loaded.exports, TextEncoder, URL, setTimeout, clearTimeout,
    require: name => name in dependencies ? dependencies[name] : require(name) })
  return loaded.exports
}

const { modelNeedsReasoningPassback, stripNonPortableAssistantFields } = load('src/core/ai/AIClient.ts', {
  openai: class {},
  '@anthropic-ai/sdk': class {},
  worker_threads: { isMainThread: true, workerData: {} },
  '../../shared/reasoningModels': { buildReasoningParams: () => ({}), responsesReasoningParam: () => ({}) },
  '../tokens/gatewayModelsCache': { GATEWAY_PROVIDER_ID: 'syntee-gateway', getGatewayModelsCache: () => [] },
  '../tokens/modelCatalog': { getCatalogModel: () => null },
  '../../shared/roundRobin': { getNextApiKey: () => null },
  '../../shared/constants': { getIdentityHeaders: () => ({}), getOpencodeZenHeaders: () => ({}), isOpencodeProvider: () => false },
  './anthropicConverters': { isAnthropicProvider: () => false },
  './shared': { log: () => {}, sleep: async () => {}, backoffDelay: () => 0, OVERALL_TIMEOUT_MS: 1000, DEFAULT_TEMPERATURE: 0.3, DEFAULT_MAX_TOKENS: 1024, extractReasoningText: value => value },
  './anthropicNative': {},
  './toolImageMessages': { routeToolImagesToUser: messages => messages, summarizeImagePayload: () => ({}) },
  './toolCallHistory': { repairToolCallHistory: messages => messages },
  '../tokens/usageTracker': {},
  './mediaSupport': { resolveMediaTransport: () => null },
  './requestUsage': {},
  '../context/contextManager': { getModelContextWindow: () => 128000, getCompactThresholds: () => ({ recommendAt: 60000, repeatAt: 80000, lightAt: 90000, autoAt: 100000 }) },
  '../tokens/contextDetail': { buildContextDetailSnapshot: () => ({ total: 0, categories: [], groups: [] }) },
  './roleModelResolver': { buildRoleCandidateChainInStoreData: () => [], resolveRoleInStoreData: () => null },
  './modelCooldown': {
    isGatewayModelCoolingDown: () => false, isModelFailoverEligible: () => false,
    markGatewayModelFailure: () => {}, markGatewayModelSuccess: () => {},
  },
})

test('gpt-модели через Syntee-Gateway не получают reasoning_content обратно', () => {
  const gatewayMeta = { reasoning: { supported: true, levels: ['low', 'medium', 'high'] } }
  assert.equal(modelNeedsReasoningPassback('gpt-6.3-astra', 'syntee-gateway', gatewayMeta), false)
  assert.equal(modelNeedsReasoningPassback('o3-mini', 'syntee-gateway', gatewayMeta), false)
  // GLM/DeepSeek/Qwen через gateway — passback остаётся как был (строгий thinking mode)
  assert.equal(modelNeedsReasoningPassback('deepseek-v4.1-flash-1214', 'syntee-gateway', gatewayMeta), true)
  assert.equal(modelNeedsReasoningPassback('glm-5', 'syntee-gateway', null), true)
})

test('каталог models.dev: effort-модели без passback, toggle/always_on — с passback', () => {
  const effort = { reasoningOptions: [{ type: 'effort', values: ['low', 'medium', 'high'] }] }
  const toggle = { reasoningOptions: [{ type: 'toggle' }, { type: 'budget_tokens', min: 1024 }] }
  const budget = { reasoningOptions: [{ type: 'budget_tokens', min: 1024 }] }
  assert.equal(modelNeedsReasoningPassback('gpt-5.2', 'openai', effort), false)
  assert.equal(modelNeedsReasoningPassback('glm-5', 'custom', toggle), true)
  assert.equal(modelNeedsReasoningPassback('deepseek-r1', 'custom', { reasoningOptions: [] }), true)
  assert.equal(modelNeedsReasoningPassback('claude-opus-4-6', 'anthropic', budget), false)
  // неизвестный провайдер/каталог — прежнее поведение (эхо остаётся)
  assert.equal(modelNeedsReasoningPassback('whatever', 'custom', null), true)
})

test('stripNonPortableAssistantFields убирает reasoning/refusal только с assistant', () => {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello', reasoning_content: 'thinking' },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'refusal', refusal: 'no' }], refusal: 'no', reasoning: 'legacy' },
    { role: 'tool', tool_call_id: 'c1', content: 'result' },
  ]
  const snapshot = JSON.parse(JSON.stringify(messages))

  const cleaned = stripNonPortableAssistantFields(messages, false)

  const assistant = cleaned.filter(message => message.role === 'assistant')
  assert.equal(assistant.length, 2)
  assert.equal('reasoning_content' in assistant[0], false)
  assert.equal('reasoning' in assistant[1], false)
  assert.equal('refusal' in assistant[1], false)
  assert.deepEqual(assistant[1].content, [{ type: 'text', text: 'ok' }])
  assert.deepEqual(cleaned[0], messages[0])
  assert.deepEqual(cleaned[4], messages[4])
  // исходный массив не мутирован
  assert.deepEqual(messages, snapshot)
})

test('passback-режим сохраняет reasoning_content, но снимает refusal', () => {
  const messages = [
    { role: 'assistant', content: 'hello', reasoning_content: 'thinking', refusal: 'no' },
  ]
  const cleaned = stripNonPortableAssistantFields(messages, true)
  assert.equal(cleaned[0].reasoning_content, 'thinking')
  assert.equal('refusal' in cleaned[0], false)
})

test('без непортабельных полей возвращается тот же массив', () => {
  const messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }]
  assert.equal(stripNonPortableAssistantFields(messages, false), messages)
})

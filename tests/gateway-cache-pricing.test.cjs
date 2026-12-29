/* global require, __dirname, TextEncoder, URL, setTimeout, clearTimeout */
/* eslint-disable @typescript-eslint/no-require-imports -- Test production modules with the real gateway cache and temporary SQLite ledger. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const Database = require('better-sqlite3')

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

const gatewayModelsCache = load('src/core/tokens/gatewayModelsCache.ts')
const gatewayIpc = load('src/main/ipc/gateway.ipc.ts', {
  electron: { ipcMain: { handle: () => {} }, BrowserWindow: { getAllWindows: () => [] } },
  '../services/gatewayClient': {
    getGatewayAuthToken: async () => null,
    forceRefreshGatewayToken: async () => null,
    getGatewayApiUrl: () => 'http://gateway.test',
    GatewayAuthError: class extends Error {},
  },
  '../services/tokenStore': { hasTokens: () => false },
  '../services/modelRecommendationSync': {
    enableRoleAutoMode: () => ({}), getRoleAssignmentModes: () => ({}), isGatewayModelCoolingDown: () => false,
    resolveEffectiveRoleModel: () => ({}), setRoleManualMode: () => ({}), syncAutoAssignmentsWithGateway: () => false,
  },
  '../../core/tokens/gatewayModelsCache': gatewayModelsCache,
  '../../core/tokens/gatewayRecommendationsCache': { setGatewayRecommendationsCache: () => {} },
  '../../shared/gatewayRecommendations': { GATEWAY_PROVIDER_ID: 'syntee-gateway' },
  '../../shared/types': {},
})
const contextUsage = load('src/shared/contextUsage.ts')
const usage = load('src/core/tokens/usageTracker.ts', {
  './modelCatalog': { getExactCatalogModel: () => null },
  './gatewayModelsCache': gatewayModelsCache,
  '../../shared/data/builtinModels': { BUILTIN_MODELS: [] },
  '../../shared/imageFormat': { IMAGE_TOKEN_COST: 1000 },
  '../../shared/contextUsage': contextUsage,
})
const observer = load('src/core/ai/requestUsage.ts', { '../tokens/usageTracker': usage })
const schema = load('src/core/db/migrations/aiUsage.ts')
const ledger = load('src/main/services/usageLedger.ts', {
  '../../core/db/handle': {}, '../../core/tokens/usageTracker': usage,
  '../../core/ai/requestUsage': observer, '../../core/logger': { log: () => {} },
})

test('gateway mapping carries only optional cache tariffs actually returned', () => {
  const mapped = gatewayIpc.toModelMeta({
    id: 'cached-model', object: 'model',
    pricing: { input_price: 1, output_price: 2, cache_read_price: 0.1, cache_write_price: 1.25, unit: 'per_1m_tokens' },
  })
  assert.equal(mapped.inputPrice, 1)
  assert.equal(mapped.outputPrice, 2)
  assert.equal(mapped.cacheReadPrice, 0.1)
  assert.equal(mapped.cacheWritePrice, 1.25)

  const legacy = gatewayIpc.toModelMeta({
    id: 'legacy-model', object: 'model',
    pricing: { input_price: 0.001, output_price: 0.002, cache_read_price: 0.0001, cache_write_price: 0, unit: 'per_1k_tokens' },
  })
  assert.equal(legacy.cacheReadPrice, 0.1)
  assert.equal(legacy.cacheWritePrice, 0, 'explicit zero cache tariff must stay free')

  const missing = gatewayIpc.toModelMeta({
    id: 'no-cache-tariff', object: 'model',
    pricing: { input_price: 1, output_price: 2, unit: 'per_1m_tokens' },
  })
  assert.equal(missing.cacheReadPrice, undefined)
  assert.equal(missing.cacheWritePrice, undefined)
  assert.equal('cacheReadPrice' in missing, false)
  assert.equal('cacheWritePrice' in missing, false)

  const invalid = gatewayIpc.toModelMeta({
    id: 'invalid-cache-tariff', object: 'model',
    pricing: { input_price: 1, output_price: 2, cache_read_price: -1, cache_write_price: Number.NaN, unit: 'per_1m_tokens' },
  })
  assert.equal(invalid.cacheReadPrice, undefined)
  assert.equal(invalid.cacheWritePrice, undefined)

  const image = gatewayIpc.toModelMeta({
    id: 'image-model', object: 'model',
    pricing: { input_price: 0.04, output_price: 0.08, cache_read_price: 0.01, cache_write_price: 0.02, unit: 'per_image' },
  })
  assert.equal(image.cacheReadPrice, undefined, 'non-token units are not cache token tariffs')
  assert.equal(image.cacheWritePrice, undefined)
})

test('gateway cache tariffs reach calculateUsageCost; absent or invalid rates use input price', () => {
  gatewayModelsCache.setGatewayModelsCache([
    gatewayIpc.toModelMeta({
      id: 'gw-cached', object: 'model',
      pricing: { input_price: 1, output_price: 2, cache_read_price: 0.1, cache_write_price: 1.25, unit: 'per_1m_tokens' },
    }),
    gatewayIpc.toModelMeta({
      id: 'gw-no-cache', object: 'model',
      pricing: { input_price: 1, output_price: 2, unit: 'per_1m_tokens' },
    }),
    gatewayIpc.toModelMeta({
      id: 'gw-partial-cache', object: 'model',
      pricing: { input_price: 1, output_price: 2, cache_read_price: 0.1, cache_write_price: -1, unit: 'per_1m_tokens' },
    }),
    gatewayIpc.toModelMeta({
      id: 'gw-free-cache', object: 'model',
      pricing: { input_price: 1, output_price: 2, cache_read_price: 0.1, cache_write_price: 0, unit: 'per_1m_tokens' },
    }),
  ])

  const cached = usage.getModelPriceInfo('syntee-gateway', 'gw-cached')
  assert.equal(cached.inputPerM, 100)
  assert.equal(cached.outputPerM, 200)
  assert.equal(cached.cacheReadPerM, 10)
  assert.equal(cached.cacheWritePerM, 125)
  assert.equal(usage.calculateUsageCost(cached, 900_000, 100_000, 200_000, 200_000), 97)

  const noCache = usage.getModelPriceInfo('syntee-gateway', 'gw-no-cache')
  assert.equal(noCache.cacheReadPerM, undefined)
  assert.equal(noCache.cacheWritePerM, undefined)
  assert.equal('cacheReadPerM' in noCache, false)
  assert.equal('cacheWritePerM' in noCache, false)
  assert.equal(usage.calculateUsageCost(noCache, 1_000_000, 0, 1_000_000, 0), 100,
    'known gateway tariff without cache rates retains ordinary input cost')

  const partial = usage.getModelPriceInfo('syntee-gateway', 'gw-partial-cache')
  assert.equal(partial.cacheReadPerM, 10)
  assert.equal(partial.cacheWritePerM, undefined, 'invalid write rate must not be invented')
  assert.equal(usage.calculateUsageCost(partial, 1_000_000, 0, 500_000, 300_000), 55)

  const freeCache = usage.getModelPriceInfo('syntee-gateway', 'gw-free-cache')
  assert.equal(freeCache.cacheWritePerM, 0)
  assert.equal(usage.calculateUsageCost(freeCache, 1_000_000, 0, 0, 1_000_000), 0)
})

test('gateway cache tariffs alone never price a model and ledger billing uses returned rates', () => {
  gatewayModelsCache.setGatewayModelsCache([
    gatewayIpc.toModelMeta({
      id: 'cache-only', object: 'model',
      pricing: { input_price: 1, output_price: 2, cache_read_price: 0.1, cache_write_price: 1.25, unit: 'per_image' },
    }),
    { id: 'cache-only-tariffs', providerId: 'syntee-gateway', name: 'cache-only', contextWindow: 0,
      cacheReadPrice: 0.1, cacheWritePrice: 1.25, speed: 'fast', capabilities: [] },
    gatewayIpc.toModelMeta({
      id: 'gw-billed', object: 'model',
      pricing: { input_price: 1, output_price: 2, cache_read_price: 0.1, cache_write_price: 1.25, unit: 'per_1m_tokens' },
    }),
  ])
  assert.equal(usage.getModelPriceInfo('syntee-gateway', 'cache-only'), null)
  assert.equal(usage.getModelPriceInfo('syntee-gateway', 'cache-only-tariffs'), null,
    'cache rates cannot replace missing input/output tariffs')

  const db = new Database(':memory:')
  schema.runAIUsageSchema(db)
  observer.setAIUsageSink(event => ledger.recordAIUsage(event, db))
  try {
    const identity = { providerId: 'syntee-gateway', modelId: 'gw-billed', pricing: usage.getModelPriceInfo('syntee-gateway', 'gw-billed') }
    ledger.recordAIUsage({
      ...identity, requestId: 'gw-request', chatId: 'gateway-chat', source: 'main', timestamp: 1000,
      inputTokens: 900_000, outputTokens: 100_000, cacheReadTokens: 200_000, cacheWriteTokens: 200_000,
      complete: true, finished: true,
    }, db)
    const billing = ledger.getChatCost('gateway-chat', db)
    assert.equal(billing.sessionUnpricedRequests, 0)
    assert.ok(Math.abs(billing.sessionCostCents - 97) < 1e-9)
  } finally {
    observer.setAIUsageSink(null)
    db.close()
  }
})

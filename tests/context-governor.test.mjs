/**
 * Context Governor — единый бюджет контекста и решение об очистке.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'src/core/context/contextGovernor.ts'), 'utf8')
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const mod = { exports: {} }
vm.runInNewContext(js, { module: mod, exports: mod.exports, require: () => ({}) })
const { contextBudget, decideCleanup } = mod.exports

test('contextBudget: balanced на 1M — 100k / 140k / 200k / 280k, target 90k, tail 50k, hard с резервом', () => {
  const b = contextBudget(1_000_000)
  assert.equal(b.prepare, 100_000)
  assert.equal(b.light, 140_000)
  assert.equal(b.auto, 200_000)
  assert.ok(b.pressure >= 270_000 && b.pressure <= 300_000, 'pressure около 280k')
  assert.equal(b.target, 90_000)
  assert.ok(b.tail >= 45_000 && b.tail <= 55_000, 'tail около 50k')
  assert.ok(b.hard > b.pressure && b.hard < 1_000_000, 'hard оставляет резерв на вывод и ошибку')
  assert.ok(b.prepare < b.light && b.light < b.auto && b.auto < b.pressure && b.pressure < b.hard)
})

test('contextBudget: economy ниже balanced, maximum близок к прежнему и выше balanced', () => {
  const balanced = contextBudget(1_000_000, { contextProfile: 'balanced' })
  const economy = contextBudget(1_000_000, { contextProfile: 'economy' })
  const maximum = contextBudget(1_000_000, { contextProfile: 'maximum' })
  for (const key of ['prepare', 'light', 'auto', 'pressure', 'target', 'tail', 'hard']) {
    assert.ok(economy[key] < balanced[key], `economy.${key} < balanced.${key}`)
    assert.ok(maximum[key] > balanced[key], `maximum.${key} > balanced.${key}`)
  }
  assert.ok(maximum.auto >= 650_000 && maximum.auto <= 750_000, 'maximum близок к прежнему auto 750k')
  // Неизвестный профиль трактуется как balanced.
  assert.deepEqual(contextBudget(1_000_000, { contextProfile: 'nonsense' }), balanced)
})

test('contextBudget: уменьшается с окном и не разгоняется выше якорей 1M', () => {
  const big = contextBudget(1_000_000)
  const half = contextBudget(500_000)
  const small = contextBudget(200_000)
  for (const key of ['prepare', 'light', 'auto', 'pressure', 'target', 'tail', 'hard']) {
    assert.ok(small[key] < half[key], `200k.${key} < 500k.${key}`)
    assert.ok(half[key] < big[key], `500k.${key} < 1M.${key}`)
  }
  const huge = contextBudget(2_000_000)
  for (const key of ['prepare', 'light', 'auto', 'pressure', 'target', 'tail']) {
    assert.equal(huge[key], big[key], `выше 1M ${key} не растёт`)
  }
  assert.ok(huge.hard > big.hard, 'hard следует за окном: резерв на вывод остаётся долей окна')
  assert.equal(contextBudget(200_000).auto, 40_000)
  // Некорректное окно — безопасный дефолт 128k.
  assert.deepEqual(contextBudget(0), contextBudget(128_000))
})

test('contextBudget: ручной compactAutoTokens не игнорируется и клампится окном', () => {
  assert.equal(contextBudget(1_000_000, { compactAutoTokens: 300_000 }).auto, 300_000)
  assert.equal(contextBudget(200_000, { compactAutoTokens: 900_000 }).auto, 200_000)
  for (const bad of [0, -1, NaN, undefined, null, 'x']) {
    assert.equal(contextBudget(1_000_000, { compactAutoTokens: bad }).auto, 200_000, `override=${String(bad)}`)
  }
  const manualLow = contextBudget(1_000_000, { compactAutoTokens: 50_000 })
  assert.equal(manualLow.auto, 50_000)
  assert.ok(manualLow.light < manualLow.auto && manualLow.prepare < manualLow.light)
})

test('contextBudget: contextShadow сохраняет прежние пороги и прежний хвост', () => {
  const old = contextBudget(1_000_000, { contextShadow: true, contextProfile: 'economy' })
  assert.equal(old.prepare, 220_000)
  assert.equal(old.pressure, 280_000)
  assert.equal(old.light, 200_000)
  assert.equal(old.auto, 750_000)
  assert.equal(old.tail, 100_000, 'прежний tail — 10% окна')
  assert.equal(contextBudget(20_000, { contextShadow: true }).tail, 3_000, 'минимум 3000 сохранён')
  assert.equal(contextBudget(20_000, {}).tail, 1_000, 'balanced tail 5% окна')
})

function decision(over = {}) {
  return decideCleanup({
    tokens: 250_000,
    saved: 40_000,
    firstChange: 150_000,
    expectedCalls: 5,
    inputRate: 3,
    cacheRead: 0,
    cacheWrite: 0,
    summaryCost: 0.01,
    recallCost: 0.005,
    pressure: 400_000,
    hard: 900_000,
    minSavings: 5_000,
    ...over,
  })
}

test('decideCleanup: очистка без кэша окупается на ожидаемых запросах', () => {
  const d = decision()
  assert.equal(d.apply, true)
  assert.equal(d.reason, 'worthwhile')
  assert.ok(d.benefit > 0)
  assert.ok(Math.abs(d.benefit - (5 * 40_000 * 3 / 1e6 - 0.015)) < 1e-9)
})

test('decideCleanup: потерянный кэш и прогрев суффикса важнее экономии токенов', () => {
  const base = {
    tokens: 210_000, saved: 20_000, firstChange: 0, expectedCalls: 2,
    inputRate: 3, readRate: 0.3, writeRate: 3.75, cacheRead: 190_000, cacheWrite: 0,
    summaryCost: 0, recallCost: 0, pressure: 400_000, hard: 900_000, minSavings: 5_000,
  }
  const cold = decision(base)
  assert.equal(cold.apply, false)
  assert.equal(cold.reason, 'cache-rewarm')
  assert.ok(cold.benefit < 0)

  const warmPrefix = decision({ ...base, tokens: 300_000, firstChange: 250_000, expectedCalls: 20 })
  assert.equal(warmPrefix.apply, true, 'длинный неизменный префикс снижает прогрев')
  assert.ok(warmPrefix.benefit > 0)

  // Чем больше закэшированный суффикс, тем дороже его повторный прогрев.
  const coldMany = decision({ ...base, expectedCalls: 10 })
  const smallCache = decision({ ...base, expectedCalls: 10, cacheRead: 10_000 })
  assert.equal(coldMany.apply, false)
  assert.equal(smallCache.apply, true, 'почти нет потерянного кэша — экономия окупается')
})

test('decideCleanup: давление и аварийный предел важнее экономии кэша', () => {
  const base = {
    tokens: 210_000, saved: 20_000, firstChange: 0, expectedCalls: 1,
    inputRate: 3, readRate: 0.3, writeRate: 3.75, cacheRead: 200_000, cacheWrite: 0,
    summaryCost: 1, recallCost: 1, minSavings: 5_000,
  }
  const atPressure = decision({ ...base, tokens: 300_000, pressure: 280_000, hard: 880_000 })
  assert.equal(atPressure.apply, true)
  assert.equal(atPressure.reason, 'pressure')
  assert.ok(atPressure.benefit < 0, 'при давление очистка всё равно применяется')

  const atHard = decision({ ...base, tokens: 900_000, pressure: 280_000, hard: 880_000, cacheRead: 900_000 })
  assert.equal(atHard.apply, true)
  assert.equal(atHard.reason, 'hard-limit')
})

test('decideCleanup: неизвестные цены консервативны, но не блокируют давление', () => {
  const noRates = decision({ inputRate: undefined })
  assert.equal(noRates.apply, false)
  assert.equal(noRates.reason, 'pricing-unknown')
  assert.equal(noRates.benefit, undefined)

  const pressureNoRates = decision({ inputRate: undefined, tokens: 300_000, pressure: 280_000 })
  assert.equal(pressureNoRates.apply, true)
  assert.equal(pressureNoRates.reason, 'pressure')
})

test('decideCleanup: minSavings и разовые расходы соблюдаются', () => {
  assert.equal(decision({ saved: 2_000, minSavings: 5_000 }).reason, 'below-min-savings')
  assert.equal(decision({ saved: 0 }).apply, false)
  assert.equal(decision({ tokens: 300_000, saved: 2_000, pressure: 280_000, minSavings: 5_000 }).apply, false)
  const costly = decision({ saved: 10_000, expectedCalls: 1, inputRate: 3, summaryCost: 0.05 })
  assert.equal(costly.apply, false)
  assert.equal(costly.reason, 'costs-exceed-benefit')
})

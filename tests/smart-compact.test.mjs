/**
 * Smart-компакция и пороги (getCompactThresholds).
 *
 * Семантика smart-режима:
 *   • tail — свежий связный хвост из ЦЕЛЫХ недавних обменов (user → ответы);
 *     новейший обмен берётся всегда, старшие — пока влезают в бюджет;
 *   • tail НЕ мутируется и НЕ тримится (БД перезагрузит историю);
 *   • relevance-гейт отказывается сжимать, когда пользы нет;
 *   • сбой/пустое/неправдоподобное резюме или отсутствие реального выигрыша —
 *     compressed=false, без fallback-резюме и без коммита.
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
const { applyRollingWindowAsync, getCompactThresholds, getContextSettings, DEFAULT_CONTEXT_SETTINGS, buildSummaryPrompt } = cm

// ── Фикстуры ────────────────────────────────────────────────────────────────
let seq = 0
const u = (text) => [{ role: 'user', content: text, messageId: `m${seq++}` }]
const aText = (text) => [{ role: 'assistant', content: text, messageId: `m${seq++}` }]
const aAgent = (text, nTools, resultChars = 50) => {
  const id = `m${seq++}`
  const out = [{
    role: 'assistant',
    content: text,
    tool_calls: Array.from({ length: nTools }, (_, i) => ({
      id: `call_${id}_${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' },
    })),
    messageId: id,
  }]
  for (let i = 0; i < nTools; i++) {
    out.push({
      role: 'tool',
      content: `tool result ${i}: ${'x'.repeat(resultChars)}`,
      tool_call_id: `call_${id}_${i}`,
      name: 'read_file',
      messageId: id,
    })
  }
  return out
}

// Окно 20k → бюджет хвоста = max(3000, 10%) = 3000 токенов (12000 символов).
const SETTINGS = { rollingKeepFirst: 2, rollingKeepLast: 20, rollingTriggerPct: 85, contextLimitTokens: 20000 }
const GOOD_SUMMARY = [
  '## Active Task',
  'Проверить сжатие контекста: свежий хвост сохранён, старая история в резюме.',
  '',
  '## Goal',
  'Прогон юнит-тестов компакции.',
  '',
  '## User Constraints',
  '— тестовые данные, ограничений нет.',
  '',
  '## Completed',
  'Собрана история сообщений и вызвана компакция.',
  '',
  '## Key Decisions',
  'Хвост — 10% окна контекста; резюме проверяется на качество.',
  '',
  '## Relevant Files',
  'src/core/context/contextManager.ts',
  '',
  '## Remaining Work',
  'Проверить результат сжатия и хвост.',
  '',
  '## In Progress',
  '—',
].join('\n')
const SUMMARY = GOOD_SUMMARY

test('автопроверка сохраняет мега-ход без потери данных и не запрашивает AI', async () => {
  const history = [...u('текущая задача'), ...aAgent('работаю', 20, 6000)]
  let calls = 0
  const result = await smart(history, { ...SETTINGS, smartReview: { keepFrom: 0, reason: 'current-task' } }, async () => { calls++; return SUMMARY })
  assert.equal(result.skipReason, 'current-task')
  assert.equal(calls, 0)
  assert.equal(result.messages, history)
})

test('частичное автосжатие сохраняет связанные обмены сверх бюджета, проверяет итоговые секции', async () => {
  const old = [...u('old'), ...aText('answer '.repeat(24000))]
  const live = [...u('связанный вопрос'), ...aAgent('done', 12, 4000), ...u('продолжай'), ...aText('итог')]
  const history = [...old, ...live]
  const settings = { ...SETTINGS, smartReview: { keepFrom: old.length, reason: 'active-files' } }
  const result = await smart(history, settings, async () => SUMMARY)
  assert.equal(result.compressed, true)
  assert.equal(result.trimmedToolResults, 0)
  assert.equal(result.messages.length, live.length)
  result.messages.forEach((m, i) => assert.equal(m, live[i]))
  const rejected = await smart(history, settings, async () => SUMMARY.replace('## In Progress', '## More'))
  assert.equal(rejected.skipReason, 'summary-low-quality')
  assert.equal(rejected.messages, history)
  const withAnchor = [{ ...history[0], content: 'Учти src/project/config.ts' }, ...history.slice(1)]
  const missingPath = await smart(withAnchor, settings, async () => SUMMARY)
  assert.equal(missingPath.skipReason, 'summary-low-quality')
})
const smart = (messages, settings, summaryFn, prevSummary) =>
  applyRollingWindowAsync(messages, settings ?? SETTINGS, summaryFn, prevSummary, true, 'smart')

// ── getCompactThresholds ────────────────────────────────────────────────────

test('пороги: balanced — prepare 10% · light 14% · auto 20% · pressure 28%, якорь 1M', () => {
  const j = (t) => JSON.stringify(t)
  // 1M-окно balanced: подготовка 100k, тихая чистка 140k, полная smart
  // 200k, давление 280k (раньше всего — prepare).
  assert.equal(j(getCompactThresholds(1_000_000, {})), j({ recommendAt: 100000, repeatAt: 280000, lightAt: 140000, autoAt: 200000 }))
  // Меньше окно — пропорционально меньше бюджет.
  assert.equal(j(getCompactThresholds(200_000, {})), j({ recommendAt: 20000, repeatAt: 56000, lightAt: 28000, autoAt: 40000 }))
  assert.equal(j(getCompactThresholds(128_000, {})), j({ recommendAt: 12800, repeatAt: 35840, lightAt: 17920, autoAt: 25600 }))
  // На больших окнах бюджет не разгоняется выше якорей 1M.
  assert.equal(getCompactThresholds(1_050_000, {}).autoAt, 200000)
  assert.equal(getCompactThresholds(2_000_000, {}).autoAt, 200000)
  assert.equal(getCompactThresholds(700_000, {}).autoAt, 140000)
})

test('пороги: профили economy ниже balanced, maximum близок к прежним', () => {
  const balanced = getCompactThresholds(1_000_000, { contextProfile: 'balanced' })
  const economy = getCompactThresholds(1_000_000, { contextProfile: 'economy' })
  const maximum = getCompactThresholds(1_000_000, { contextProfile: 'maximum' })
  assert.ok(economy.recommendAt < balanced.recommendAt)
  assert.ok(economy.lightAt < balanced.lightAt)
  assert.ok(economy.autoAt < balanced.autoAt)
  assert.ok(economy.repeatAt < balanced.repeatAt)
  assert.ok(maximum.recommendAt > balanced.recommendAt)
  assert.ok(maximum.lightAt > balanced.lightAt)
  assert.ok(maximum.autoAt > balanced.autoAt)
  assert.ok(maximum.autoAt <= 750_000 && maximum.autoAt >= 650_000, 'maximum близок к прежнему auto 750k')
  // Неизвестный профиль → balanced.
  assert.equal(JSON.stringify(getCompactThresholds(1_000_000, { contextProfile: 'unknown' })), JSON.stringify(balanced))
})

test('пороги: contextShadow сохраняет прежние пороги', () => {
  const j = (t) => JSON.stringify(t)
  assert.equal(
    j(getCompactThresholds(1_000_000, { contextShadow: true })),
    j({ recommendAt: 220000, repeatAt: 280000, lightAt: 200000, autoAt: 750000 }),
  )
  assert.equal(
    j(getCompactThresholds(200_000, { contextShadow: true, contextProfile: 'economy' })),
    j({ recommendAt: 100000, repeatAt: 120000, lightAt: 140000, autoAt: 160000 }),
  )
})

test('пороги: валидные переопределения учитываются', () => {
  const t = getCompactThresholds(200_000, { compactRecommendTokens: 90_000, compactAutoTokens: 180_000 })
  assert.equal(t.recommendAt, 90000)
  assert.equal(t.autoAt, 180000)
  assert.ok(t.lightAt > t.recommendAt && t.lightAt < t.autoAt, 'light между ручным prepare и auto')
  assert.ok(t.repeatAt > t.autoAt, 'давление выше auto')
})

test('пороги: мусорные переопределения (0/NaN/отрицательные) → авто', () => {
  for (const bad of [0, -1, NaN, undefined, null, 'x']) {
    assert.equal(
      JSON.stringify(getCompactThresholds(200_000, { compactRecommendTokens: bad, compactAutoTokens: bad })),
      JSON.stringify({ recommendAt: 20000, repeatAt: 56000, lightAt: 28000, autoAt: 40000 }),
      `override=${String(bad)}`,
    )
  }
})

test('пороги: переопределения сверх окна клампятся, ступени не ломаются', () => {
  const big = getCompactThresholds(200_000, { compactRecommendTokens: 900_000, compactAutoTokens: 900_000 })
  assert.ok(big.recommendAt <= 200_000 && big.autoAt <= 200_000 && big.repeatAt <= 200_000)
  assert.ok(big.recommendAt <= big.autoAt && big.lightAt <= big.autoAt && big.repeatAt >= big.autoAt)

  const reversed = getCompactThresholds(200_000, { compactRecommendTokens: 190_000, compactAutoTokens: 100_000 })
  assert.ok(reversed.recommendAt < reversed.autoAt, `${reversed.recommendAt} < ${reversed.autoAt}`)
  assert.ok(reversed.lightAt <= reversed.autoAt, `${reversed.lightAt} <= ${reversed.autoAt}`)
  assert.ok(reversed.repeatAt >= reversed.autoAt, `${reversed.repeatAt} >= ${reversed.autoAt}`)
  assert.ok(reversed.autoAt <= 200_000)
})

test('getContextSettings: профиль и shadow читаются из flat и вложенных настроек', () => {
  assert.equal(getContextSettings({}).contextProfile, 'balanced')
  assert.equal(getContextSettings({}).contextShadow, false)
  const flat = getContextSettings({ contextProfile: 'economy', contextShadow: true })
  assert.equal(flat.contextProfile, 'economy')
  assert.equal(flat.contextShadow, true)
  const nested = getContextSettings({ contextSettings: { contextProfile: 'maximum', contextShadow: true } })
  assert.equal(nested.contextProfile, 'maximum')
  assert.equal(nested.contextShadow, true)
  const bad = getContextSettings({ contextProfile: 'oops', contextShadow: 'yes' })
  assert.equal(bad.contextProfile, 'balanced')
  assert.equal(bad.contextShadow, false)
})

test('настройки smart-компакции по умолчанию', () => {
  assert.equal(DEFAULT_CONTEXT_SETTINGS.smartAutoCompact, true)
  assert.equal(DEFAULT_CONTEXT_SETTINGS.compactReminders, true)
  assert.equal(DEFAULT_CONTEXT_SETTINGS.showCompactResult, true)
  assert.equal(DEFAULT_CONTEXT_SETTINGS.compactRelevance, true)
  assert.equal(DEFAULT_CONTEXT_SETTINGS.compactRecommendTokens, 0)
  assert.equal(DEFAULT_CONTEXT_SETTINGS.compactAutoTokens, 0)
  assert.equal(DEFAULT_CONTEXT_SETTINGS.contextProfile, 'balanced')
  assert.equal(DEFAULT_CONTEXT_SETTINGS.contextShadow, false)
})

// ── Smart: выбор хвоста ─────────────────────────────────────────────────────

test('smart: хвост — целые свежие обмены по budget.tail; shadow хранит прежний хвост', async () => {
  const e1 = [...u('старый вопрос ' + 'a'.repeat(11000)), ...aText('старый ответ')]     // ~3000 ток
  const e2 = [...u('вопрос 2 ' + 'b'.repeat(3000)), ...aText('ответ 2 ' + 'c'.repeat(500))] // ~1000 ток
  const e3 = [...u('вопрос 3 ' + 'd'.repeat(3000)), ...aText('ответ 3 ' + 'e'.repeat(500))] // ~1000 ток
  const history = [...e1, ...e2, ...e3]

  // Окно 20k, balanced: budget.tail = 5% = 1000 токенов → влезает только e3.
  let captured = ''
  const result = await smart(history, SETTINGS, async (_sys, user) => { captured = user; return SUMMARY })
  assert.equal(result.compressed, true)
  assert.equal(JSON.stringify(result.messages.map(m => m.messageId)), JSON.stringify(e3.map(m => m.messageId)))
  assert.equal(result.removedCount, 4, 'removedCount — реальные Message (e1 + e2), не ChatMessage')
  assert.equal(result.summaryAdded, true)
  assert.match(captured, /старый вопрос/)
  assert.doesNotMatch(captured, /вопрос 3/, 'свежий обмен не суммаризуется')

  // contextShadow: прежний хвост max(3000, 10% окна) = 3000 → влезают e2 + e3.
  let shadowCaptured = ''
  const shadowResult = await smart(history, { ...SETTINGS, contextShadow: true }, async (_sys, user) => {
    shadowCaptured = user
    return SUMMARY
  })
  assert.equal(shadowResult.compressed, true)
  assert.equal(JSON.stringify(shadowResult.messages.map(m => m.messageId)), JSON.stringify([...e2, ...e3].map(m => m.messageId)))
  assert.match(shadowCaptured, /старый вопрос/)
  assert.doesNotMatch(shadowCaptured, /вопрос 2/, 'e2 в прежнем хвосте не суммаризуется')
})

test('smart: свежий мега-ход ужимает старые tool-результаты хвоста, последние 8 — дословно', async () => {
  // Два старых обмена (~4000 ток каждый) + свежий мега-ход на 10 tool-результатов
  // по 6000 символов (~15000 ток при бюджете хвоста 1000) — «сжатие этапов
  // внутри огромного агентского хода» (P2).
  const stale = [
    ...u('старый вопрос ' + 'a'.repeat(11800)), ...aText('старый ответ ' + 'b'.repeat(3900)),
    ...u('ещё вопрос ' + 'a'.repeat(11800)), ...aText('ещё ответ ' + 'b'.repeat(3900)),
  ]
  const fresh = [...u('сделай задачу'), ...aAgent('поехали', 10, 6000)]
  const history = [...stale, ...fresh]
  const before = history.map(m => m.content)

  const result = await smart(history, SETTINGS, async () => SUMMARY)

  assert.equal(result.compressed, true)
  assert.ok(result.trimmedToolResults > 0, 'старые tool-результаты хвоста ужаты')
  const tools = result.messages.filter(m => m.role === 'tool')
  // свежие 8 — дословно, самые старые — укорочены
  for (const m of tools.slice(-8)) assert.ok(m.content.length > 5000, 'свежий результат дословно')
  for (const m of tools.slice(0, -8)) assert.ok(m.content.length < 2000, 'старый результат ужат')
  assert.equal(JSON.stringify(history.map(m => m.content)), JSON.stringify(before), 'вход не мутирован')
})

// ── Smart: relevance-гейт ───────────────────────────────────────────────────

test('smart: мало истории — отказ (insufficient-history)', async () => {
  const history = [...u('привет'), ...aText('привет!')]
  let called = false
  const result = await smart(history, SETTINGS, async () => { called = true; return SUMMARY })
  assert.equal(result.compressed, false)
  assert.equal(called, false, 'суммаризатор не вызывается')
  assert.equal(result.skipReason, 'nothing-to-compact')
})

test('smart: свежая большая задача — отказ (fresh-single-task)', async () => {
  const small = [...u('короткий вопрос'), ...aText('короткий ответ')]
  const big = [...u('огромная задача ' + 'z'.repeat(20000)), ...aText('ответ ' + 'y'.repeat(20000))]
  const result = await smart([...small, ...big], SETTINGS, async () => SUMMARY)
  assert.equal(result.compressed, false)
  assert.ok(['fresh-single-task', 'little-benefit'].includes(result.skipReason), result.skipReason)
})

test('smart: крошечный middle — отказ (little-benefit)', async () => {
  // middle ~950 ток < 1000 (абсолютный минимум пользы), при этом хвост
  // (~2100 ток) не влезает в бюджет вместе с middle → middle существует.
  const e1 = [...u('a'.repeat(3000)), ...aText('b'.repeat(800))]
  const e2 = [...u('c'.repeat(4000)), ...aText('d'.repeat(4400))]
  const result = await smart([...e1, ...e2], SETTINGS, async () => SUMMARY)
  assert.equal(result.compressed, false)
  assert.equal(result.skipReason, 'little-benefit')
})

test('smart: relevance выключена — сжимает и оставляет свежий обмен', async () => {
  const e1 = [...u('a'.repeat(4000)), ...aText('b'.repeat(4000))]
  const e2 = [...u('c'.repeat(3000)), ...aText('d'.repeat(3000))]
  // relevance off: гейт не срабатывает, свежий обмен всё равно остаётся
  const result = await smart([...e1, ...e2], { ...SETTINGS, compactRelevance: false }, async () => SUMMARY)
  assert.equal(result.compressed, true)
  assert.equal(JSON.stringify(result.messages.map(m => m.messageId)), JSON.stringify(e2.map(m => m.messageId)))
})

// ── Smart: отказ от коммита при плохом резюме ───────────────────────────────

const twoExchanges = () => [
  ...u('старый вопрос ' + 'a'.repeat(11000)), ...aText('старый ответ'),
  ...u('новый вопрос ' + 'b'.repeat(3000)), ...aText('новый ответ ' + 'c'.repeat(500)),
]

test('smart: сбой суммаризации → compressed=false, история как была', async () => {
  const history = twoExchanges()
  const result = await smart(history, SETTINGS, async () => { throw new Error('boom') })
  assert.equal(result.compressed, false)
  assert.equal(result.skipReason, 'summary-failed')
  assert.equal(result.messages, history, 'возвращается исходный массив')
  assert.equal(result.summaryContent, undefined, 'никакого fallback-резюме')
})

test('smart: пустое/заглушечное резюме → отказ', async () => {
  const history = twoExchanges()
  const result = await smart(history, SETTINGS, async () => '  ok  ')
  assert.equal(result.compressed, false)
  assert.equal(result.skipReason, 'summary-empty')
  assert.equal(result.summaryContent, undefined)
})

test('smart: неправдоподобное резюме (регургитация) → отказ', async () => {
  const history = twoExchanges()
  // middle ~3000 токенов; резюме почти того же размера — это не сжатие.
  // Сырой ответ модели — валидный шаблон, но размером почти с middle.
  const huge = GOOD_SUMMARY + '\n\n## Completed\n' + 'x'.repeat(11000)
  const result = await smart(history, SETTINGS, async () => huge)
  assert.equal(result.compressed, false)
  assert.equal(result.skipReason, 'summary-implausible')
})

test('smart: нет реального выигрыша → отказ', async () => {
  const history = twoExchanges()
  // relevance off, чтобы дойти именно до проверки выигрыша
  const result = await smart(history, { ...SETTINGS, compactRelevance: false }, async () => SUMMARY)
  // middle тут весомый — выигрыш есть; строим обратный случай: middle крошечный
  assert.equal(result.compressed, true)

  const tinyMiddle = [
    ...u('a'.repeat(100)), ...aText('b'.repeat(100)),
    ...u('c'.repeat(9000)), ...aText('d'.repeat(9000)),
  ]
  const noGain = await smart(tinyMiddle, { ...SETTINGS, compactRelevance: false }, async () => SUMMARY)
  assert.equal(noGain.compressed, false)
  assert.equal(noGain.skipReason, 'no-real-gain')
})

// ── Smart: pending tasks в промпте резюме ───────────────────────────────────

test('smart: резюме просит сохранить незавершённую работу', async () => {
  const history = twoExchanges()
  let captured = ''
  await smart(history, SETTINGS, async (_sys, user) => { captured = user; return SUMMARY })
  assert.match(captured, /PENDING WORK IS LIVE/)
  assert.match(captured, /Active Task/)

  // обычный режим (без smart) этот блок не добавляет
  const plain = buildSummaryPrompt([{ role: 'user', content: 'hi' }], undefined, undefined)
  assert.doesNotMatch(plain.userContent, /PENDING WORK IS LIVE/)
})

// ── Обычные режимы не изменились ────────────────────────────────────────────

test('full/last по-прежнему работают рядом со smart', async () => {
  const history = twoExchanges()
  const full = await applyRollingWindowAsync(history, SETTINGS, async () => SUMMARY, undefined, true, 'full')
  assert.equal(full.compressed, true)
  assert.equal(full.messages.length, 0, 'full — пустой tail')
  const last = await applyRollingWindowAsync(history, SETTINGS, async () => SUMMARY, undefined, true, 'last')
  assert.equal(last.compressed, true)
  assert.equal(last.messages.length, 1, 'last — последнее сообщение')
})


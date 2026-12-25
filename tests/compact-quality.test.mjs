/**
 * Качество сжатия (P0–P2):
 *   • адаптивный бюджет резюме и укладка по секциям (обязательные — первыми);
 *   • проверка качества резюме перед коммитом + отказ при потере фактов;
 *   • суммаризатор видит начало И конец длинного сообщения, а также args тулов;
 *   • full/last: сбой суммаризатора → сжатия нет (никакой механической вырезки);
 *   • БД хранит резюме целиком (нет второго молчаливого slice(12000));
 *   • recall-поиск по архиву и резюме прошлых сжатий.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Загрузка TS-модуля с шимом зависимостей (те же приёмы, что в соседних тестах). */
function loadTs(rel, shim) {
  const norm = rel.replace(/\\/g, '/')
  const source = fs.readFileSync(path.join(root, norm), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  vm.runInNewContext(js, { module, exports: module.exports, require: shim })
  return module.exports
}

const usageShim = () => ({
  estimateTokens: t => Math.ceil((t ?? '').length / 4),
  estimateMessagesTokens: msgs => msgs.reduce((n, m) => n + Math.ceil((m.content ?? '').length / 4), 0),
  estimateMessagesTokensAsync: async msgs => msgs.reduce((n, m) => n + Math.ceil((m.content ?? '').length / 4), 0),
  truncateToTokensAsync: async (text, max) => {
    const cap = max * 4
    return text.length > cap
      ? { text: text.slice(0, cap), tokens: max, truncated: true }
      : { text, tokens: Math.ceil(text.length / 4), truncated: false }
  },
  TOOL_SCHEMAS_OVERHEAD: 0,
  getHardLimitTokens: () => 200000,
  getHardLimitTargetTokens: () => 160000,
  ROLLING_TRIGGER_PCT: 85,
})

const sq = loadTs('src/core/context/summaryQuality.ts', (spec) => {
  if (spec.includes('tokens/usageTracker')) return usageShim()
  return {}
})

const cm = loadTs('src/core/context/contextManager.ts', (spec) => {
  const resolved = path.join('src/core/context', spec).replace(/\\/g, '/')
  if (resolved.endsWith('tokens/usageTracker')) return usageShim()
  if (resolved.endsWith('context/summaryQuality')) return sq
  if (resolved.endsWith('tokens/modelCatalog')) return { getCatalogModel: () => undefined }
  if (resolved.endsWith('tokens/ModelContextLimits')) return { getContextLimit: () => 200000 }
  if (resolved.endsWith('shared/data/builtinModels')) return { BUILTIN_MODELS: [] }
  if (resolved.endsWith('tokens/gatewayModelsCache')) return { getGatewayModelsCache: () => [], GATEWAY_PROVIDER_ID: 'gateway' }
  return {}
})

const recall = loadTs('src/core/context/contextRecall.ts', () => ({}))

const GOOD = [
  '## Active Task',
  'Довести сжатие контекста: свежий хвост сохранён, старая история в резюме.',
  '',
  '## Goal',
  'Проверка качества сжатия.',
  '',
  '## User Constraints',
  'Не менять API плагинов; без коммита.',
  '',
  '## Completed',
  'Правки в src/core/context/contextManager.ts.',
  '',
  '## Key Decisions',
  'Порог light — 200k токенов.',
  '',
  '## Relevant Files',
  'src/core/context/contextManager.ts',
  'src/main/ipc/chatCompactRun.ts',
  '',
  '## Remaining Work',
  'Прогнать тесты и сборку.',
  '',
  '## In Progress',
  '—',
].join('\n')

// ── Бюджет ──────────────────────────────────────────────────────────────────

test('адаптивный бюджет резюме растёт с объёмом сжимаемой истории', () => {
  const b = sq.summaryBudgetTokens
  assert.equal(b(10_000), 2000)
  assert.equal(b(50_000), 3500)
  assert.equal(b(100_000), 5000)
  assert.equal(b(200_000), 7000)
  assert.equal(b(400_000), 10_000)
  assert.equal(b(700_000), 15_000)
  assert.equal(b(2_000_000), 20_000)
  // монотонность
  for (const v of [0, 29_999, 30_000, 80_000, 150_000, 250_000, 500_000, 1_000_000]) {
    assert.ok(b(v) <= b(v * 4), `бюджет не должен падать при росте истории (${v})`)
  }
})

test('укладка в бюджет сохраняет обязательные разделы и помечает ужатое', async () => {
  const huge = GOOD + '\n\n' + 'filler '.repeat(4000)
  const fit = await sq.fitSummaryToBudgetAsync(huge, 600)
  assert.equal(fit.truncated, true)
  assert.match(fit.text, /## Active Task/)
  assert.match(fit.text, /## Remaining Work/)
  assert.match(fit.text, /## In Progress/)
  assert.match(fit.text, /ужато по бюджету/)
  assert.ok(fit.tokens <= 600 * 1.5, `итог должен уместиться в бюджет (${fit.tokens})`)
})

test('резюме в пределах бюджета не трогается', async () => {
  const fit = await sq.fitSummaryToBudgetAsync(GOOD, 10_000)
  assert.equal(fit.truncated, false)
  assert.equal(fit.text, GOOD)
  assert.equal(fit.dropped.length, 0)
})

// ── Проверка качества ───────────────────────────────────────────────────────

test('проверка качества: заглушка отклоняется', () => {
  const report = sq.checkSummaryQuality('ok', undefined)
  assert.equal(report.ok, false)
  assert.ok(report.reasons.includes('too-short'))
})

test('проверка качества: годное резюме принимается', () => {
  const report = sq.checkSummaryQuality(GOOD, undefined)
  assert.equal(report.ok, true, JSON.stringify(report.reasons))
  assert.equal(report.missingSections.length, 0)
})

test('проверка качества: потеря технических якорей предыдущего резюме — отказ', () => {
  const prev = [
    GOOD,
    '',
    '## Relevant Files',
    'src/core/context/janitor.ts',
    'src/core/context/lightCompaction.ts',
    'src/main/ipc/chatCompactRestore.ts',
    'src/core/db/compactHistory.ts',
    '`compactSummary`',
    '220k',
  ].join('\n')
  const dropped = [
    '## Active Task', 'Итог работы.', '',
    '## Goal', 'Цель.', '',
    '## Completed', 'Всё готово.', '',
    '## Key Decisions', '—', '',
    '## Relevant Files', '—', '',
    '## Remaining Work', '—', '',
    '## In Progress', '—',
  ].join('\n')
  const report = sq.checkSummaryQuality(JSON.stringify(GOOD), prev)
  // GOOD не содержит новых файлов/якорей — их потеря видна
  assert.equal(report.ok, false)
  assert.ok(report.reasons.includes('facts-dropped'), JSON.stringify(report.reasons))
  assert.ok(report.missingFacts.length > 0)
  // а полный отказ от содержимого тоже не принимается
  assert.equal(sq.checkSummaryQuality(dropped, prev).ok, false)
})

test('проверка качества: факты сохранены — отказ не нужен', () => {
  const prev = GOOD + '\n\nДополнительно: src/core/context/janitor.ts и `compactSummary`.'
  const next = GOOD + '\n\nСохранены src/core/context/janitor.ts и `compactSummary`.'
  assert.equal(sq.checkSummaryQuality(next, prev).ok, true)
})

// ── Вход суммаризатора (P0-4) ───────────────────────────────────────────────

test('суммаризатор видит конец длинного сообщения пользователя и args тулов', () => {
  const longReq = 'ТЗ: ' + 'a'.repeat(20000) + '\nВАЖНО: не менять API и не делать коммит'
  const { userContent } = cm.buildSummaryPrompt([
    { role: 'user', content: longReq },
    {
      role: 'assistant', content: 'смотрю файлы',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/main/ipc/chatCompactRun.ts"}' } }],
    },
    { role: 'tool', name: 'read_file', content: '[File: src/main/ipc/chatCompactRun.ts]\n1|const x = 1' },
  ])
  assert.match(userContent, /не менять API и не делать коммит/, 'конец сообщения пользователя не потерян')
  assert.ok(userContent.length < longReq.length, 'середина сообщения ужата')
  assert.match(userContent, /read_file\(\{"path":"src\/main\/ipc\/chatCompactRun\.ts"\}\)/, 'args тула переданы')
})

// ── full/last: никакой механической выжимки (P0-2) ──────────────────────────

test('full: сбой суммаризатора → сжатия нет, механической выжимки не пишем', async () => {
  const cm2 = cm
  const u = (text) => [{ role: 'user', content: text, messageId: `m${Math.random()}` }]
  const a = (text) => [{ role: 'assistant', content: text, messageId: `m${Math.random()}` }]
  const history = [...u('старый вопрос ' + 'a'.repeat(8000)), ...a('старый ответ'), ...u('новый вопрос'), ...a('новый ответ')]
  const settings = { rollingKeepFirst: 2, rollingKeepLast: 20, rollingTriggerPct: 85, contextLimitTokens: 200000 }
  const failed = await cm2.applyRollingWindowAsync(
    history, settings, async () => { throw new Error('both models down') }, undefined, true, 'full',
  )
  assert.equal(failed.compressed, false)
  assert.equal(failed.skipReason, 'summary-failed')
  assert.equal(failed.summaryContent, undefined)
  assert.equal(failed.messages, history, 'история остаётся как была')

  // без суммаризатора — тоже отказ (раньше писались 3000 символов обрезков)
  const noFn = await cm2.applyRollingWindowAsync(history, settings, undefined, undefined, true, 'full')
  assert.equal(noFn.compressed, false)
  assert.equal(noFn.skipReason, 'no-summarizer')
  assert.equal(noFn.summaryContent, undefined)
})

test('full: годное резюме коммитится и укладывается в адаптивный бюджет', async () => {
  const u = (text) => [{ role: 'user', content: text, messageId: `m${Math.random()}` }]
  const a = (text) => [{ role: 'assistant', content: text, messageId: `m${Math.random()}` }]
  const history = [...u('старый вопрос ' + 'a'.repeat(40000)), ...a('старый ответ'), ...u('новый вопрос'), ...a('новый ответ')]
  const settings = { rollingKeepFirst: 2, rollingKeepLast: 20, rollingTriggerPct: 85, contextLimitTokens: 200000 }
  const ok = await cm.applyRollingWindowAsync(history, settings, async () => GOOD, undefined, true, 'full')
  assert.equal(ok.compressed, true)
  assert.equal(ok.summaryAdded, true)
  assert.ok(ok.summaryContent.includes('## Active Task'))
  // middle ~10k+ токенов → бюджет 2000 токенов; резюме меньше бюджета — дословно
  assert.ok(!ok.summaryContent.includes('ужато по бюджету'))
})

// ── БД не режет резюме молча (P0-1) ─────────────────────────────────────────

test('chat_summaries хранит резюме целиком: второго slice(12000) нет', () => {
  const src = fs.readFileSync(path.join(root, 'src/core/db/memory.ts'), 'utf8')
  assert.doesNotMatch(src, /\.run\(chatId, content\.slice\(0,\s*12000\)/, 'молчаливая обрезка 12000 символов убрана')
  assert.match(src, /\.run\(chatId, content\.slice\(0, CHAT_SUMMARY_HARD_CAP_CHARS\)/)
  const long = GOOD + '\n' + 'x'.repeat(30000)
  assert.ok(long.length > 12000)
  assert.match(src, /CHAT_SUMMARY_HARD_CAP_CHARS/)
  // токен-бюджет резюме больше не фиксированные 6000 в contextManager
  const cmSrc = fs.readFileSync(path.join(root, 'src/core/context/contextManager.ts'), 'utf8')
  assert.doesNotMatch(cmSrc, /SUMMARY_MAX_TOKENS = 6000/)
  assert.match(cmSrc, /summaryBudgetTokens\(middleTokens\)/)
})

test('резюме не зависит от тумблера долговременной памяти', () => {
  const prompt = fs.readFileSync(path.join(root, 'src/main/ipc/chatSystemPrompt.ts'), 'utf8')
  // чтение резюме больше не под includeMemory && memorySettings.chat
  assert.doesNotMatch(prompt, /summary = includeMemory && memorySettings\.chat/)
  assert.match(prompt, /summary = !isIncognito && chatId && contextPrefs\.sources\.history/)
  assert.match(prompt, /compactionSummary: summary/)
  const builder = fs.readFileSync(path.join(root, 'src/core/prompts/buildSystemPrompt.ts'), 'utf8')
  assert.match(builder, /compactionSummary\?: string/)
  assert.match(builder, /## Earlier conversation summary/)
})

// ── recall по прошлым сжатиям (P2) ──────────────────────────────────────────

test('recall: поиск находит резюме прошлого сжатия и архивный оригинал', () => {
  const archive = [{
    id: 'jan-1-1', ts: 1000, summary: '[janitor] old result',
    originalMessages: [{ role: 'tool', name: 'run_command', content: 'npm test → 248 passed\nпорог autoAt=500000 задан в contextManager.ts' }],
  }]
  const summaries = [{ id: 'div-1', ts: 2000, mode: 'full', text: GOOD }]

  const hitSummary = recall.searchContextRecall('порог light 200k', archive, summaries)
  assert.ok(hitSummary.hits.some(h => h.source === 'summary' && h.id === 'div-1'), 'нашлось резюме')

  const hitArchive = recall.searchContextRecall('autoAt 500000', archive, summaries)
  assert.ok(hitArchive.hits.some(h => h.source === 'archive' && h.id === 'jan-1-1'), 'нашёлся архив')

  const formatted = recall.formatRecallSearch(hitSummary)
  assert.match(formatted, /recall_context\(\{ mode: "summary", compact_id: "div-1" \}\)/)

  const empty = recall.searchContextRecall('зкщьфываоывлдбжм', archive, summaries)
  assert.equal(empty.empty, true)
  assert.match(recall.formatRecallSearch(empty), /Совпадений нет/)
})

test('recall: список и чтение резюме прошлых сжатий с пагинацией', () => {
  const big = '## Active Task\n' + 'y'.repeat(9000)
  const summaries = [{ id: 'div-9', ts: 5000, mode: 'smart-auto', text: big }]
  const list = recall.formatCompactSummaryList(summaries)
  assert.match(list, /div-9/)
  assert.match(list, /режим smart-auto/)

  const page = recall.readCompactSummary(summaries, 'div-9', { offset: 0, limit: 1000 })
  assert.ok(page.startsWith('[recall summary] div-9'))
  assert.match(page, /\[next_offset: 1000\]/)
  assert.equal(recall.readCompactSummary(summaries, 'nope'), null)
  assert.match(recall.formatCompactSummaryList([]), /пока нет/)
})

// ── Прочее: скипы и откат архива ────────────────────────────────────────────

test('понятные причины отказа для новых skipReason', () => {
  const run = fs.readFileSync(path.join(root, 'src/main/ipc/chatCompactRun.ts'), 'utf8')
  assert.match(run, /case 'summary-failed'/)
  assert.match(run, /case 'summary-low-quality'/)
})

test('ограничения пользователя переносятся механически (P1)', () => {
  const prev = GOOD
  const forgotten = [
    '## Active Task', 'Довести сжатие.', '',
    '## Goal', 'Цель.', '',
    '## User Constraints', '—', '',
    '## Completed', 'Сделано.', '',
    '## Key Decisions', '—', '',
    '## Relevant Files', '—', '',
    '## Remaining Work', '—', '',
    '## In Progress', '—',
  ].join('\n')
  const carried = sq.carryOverUserConstraints(forgotten, prev)
  assert.match(carried, /## User Constraints\nНе менять API плагинов; без коммита\./, 'прежние ограничения восстановлены')

  const noSection = ['## Active Task', 'X.', '', '## Goal', 'Y.', '', '## Completed', 'Z.'].join('\n')
  const inserted = sq.carryOverUserConstraints(noSection, prev)
  assert.match(inserted, /## User Constraints/)
  // раздел вставлен до ## Completed, а не свален в конец
  assert.ok(inserted.indexOf('## User Constraints') < inserted.indexOf('## Completed'))

  // модель уже перенесла ограничения — не дублируем и не перезаписываем
  const own = GOOD.replace('Не менять API плагинов; без коммита.', 'Не трогать Sidecar.')
  assert.equal(sq.carryOverUserConstraints(own, prev), own)

  // в прошлом резюме ограничений нет — ничего не добавляем
  assert.equal(sq.carryOverUserConstraints(noSection, undefined), noSection)
})

test('архив: id записей, добавленных сжатием, сохраняются для отката', () => {
  const light = fs.readFileSync(path.join(root, 'src/main/ipc/chatCompactLight.ts'), 'utf8')
  assert.match(light, /archiveIds: addedArchiveIds/)
  const restore = fs.readFileSync(path.join(root, 'src/main/ipc/chatCompactRestore.ts'), 'utf8')
  assert.match(restore, /record\.archiveIds\?\.length/)
  assert.match(restore, /janitorArchive\.filter\(e => !drop\.has\(e\.id\)\)/)
  const history = fs.readFileSync(path.join(root, 'src/core/db/compactHistory.ts'), 'utf8')
  assert.match(history, /archive_ids/)
})

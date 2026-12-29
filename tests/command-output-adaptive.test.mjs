/**
 * Adaptive Command Output — адаптивная выдача результатов run_command.
 *
 * Проверяем реальную связку:
 *   commandOutputPolicy + ActiveContext.projectCommandOutputs + Janitor + recallPage.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'

const bundle = buildSync({
  stdin: {
    contents: `
      export * from './src/core/context/commandOutputPolicy';
      export { ActiveContext } from './src/core/context/activeContext';
      export { Janitor } from './src/core/context/janitor';
      export { contextBudget } from './src/core/context/contextGovernor';
    `,
    resolveDir: process.cwd(),
  },
  platform: 'node',
  bundle: true,
  write: false,
  external: ['../logger', '../tokens/usageTracker'],
})
const loaded = { exports: {} }
const nodeRequire = createRequire(import.meta.url)
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
  loaded,
  loaded.exports,
  (spec) => spec === '../logger' ? { log: () => {} }
    : spec === '../tokens/usageTracker' ? {
      estimateTokens: s => Math.ceil(String(s || '').length / 4),
      estimateTokensCalibrated: s => Math.ceil(String(s || '').length / 4),
      computeRequestContextSnapshot: () => ({ estimated: 0, limit: 128_000, breakdown: {} }),
    } : nodeRequire(spec),
)
const {
  computeCommandBudgetChars, computeRecallPageChars, computeRecallPageMaxChars, classifyCommandOutput,
  renderCommandOutput, ActiveContext, Janitor, contextBudget,
} = loaded.exports

const SETTINGS_BASE = {
  toolTruncEnabled: true,
  toolMaxChars: 6000,
  contextProfile: 'balanced',
  contextShadow: false,
}
const ASSISTANTS_SETTINGS = {
  enabled: true,
  janitorEnabled: true,
  janitorTailSteps: 10,
  janitorMinSavingsTokens: 300,
}

function makeEnv(opts = {}) {
  const janitor = new Janitor({ ...ASSISTANTS_SETTINGS, janitorEnabled: opts.janitorEnabled ?? true })
  const settings = { ...SETTINGS_BASE, ...(opts.settings ?? {}) }
  const active = new ActiveContext(settings, janitor)
  return { janitor, active, settings }
}

function snapshot(window, estimated = 20_000) {
  return {
    limit: window, estimated, auto: window * 0.2, pressure: window * 0.3,
    breakdown: { tools: estimated / 2, system: estimated / 4, messages: estimated / 4 },
  }
}

function runCmdCall(callId, text, command = 'python inspect_doc.py') {
  return {
    call: { callId, fn: { name: 'run_command', arguments: JSON.stringify({ command }) }, args: { command } },
    result: { contentForAI: text, commandOriginal: text, success: true },
  }
}

function runProjection(active, items, window, usedTokens = 20_000) {
  const calls = items.map(x => x.call)
  const results = new Map(items.map(x => [x.call.callId, x.result]))
  const res = active.projectCommandOutputs(calls, results, snapshot(window, usedTokens), { enabled: true })
  return { res, calls, results }
}

test('лимиты выдачи растут с окном модели и падают при заполнении контекста', () => {
  const win32 = computeCommandBudgetChars({ contextWindow: 32_768, contextProfile: 'balanced', usedTokens: 2000 })
  const win128 = computeCommandBudgetChars({ contextWindow: 128_000, contextProfile: 'balanced', usedTokens: 2000 })
  const win400 = computeCommandBudgetChars({ contextWindow: 400_000, contextProfile: 'balanced', usedTokens: 2000 })
  const win1M = computeCommandBudgetChars({ contextWindow: 1_000_000, contextProfile: 'balanced', usedTokens: 2000 })
  const win1MMax = computeCommandBudgetChars({ contextWindow: 1_000_000, contextProfile: 'maximum', usedTokens: 2000 })

  assert.ok(win32 >= 10_000 && win32 <= 13_000, `win32=${win32}`)
  assert.ok(win128 >= 35_000 && win128 <= 45_000, `win128=${win128}`)
  assert.ok(win400 >= 75_000 && win400 <= 85_000, `win400=${win400}`)
  assert.ok(win1M >= 110_000 && win1M <= 125_000, `win1M=${win1M}`)
  assert.equal(win1MMax, 200_000)
  assert.ok(win1M > win400 && win400 > win128 && win128 > win32)

  const halfFull = computeCommandBudgetChars({ contextWindow: 400_000, contextProfile: 'balanced', usedTokens: 200_000 })
  const ninetyFull = computeCommandBudgetChars({ contextWindow: 400_000, contextProfile: 'balanced', usedTokens: 360_000 })
  assert.ok(halfFull < win400 && halfFull >= 60_000)
  assert.ok(ninetyFull < 20_000)

  // Аварийный headroom ограничивает выдачу токенами окна.
  const tight = computeCommandBudgetChars({ contextWindow: 400_000, contextProfile: 'balanced', usedTokens: 350_000, hardTokens: 352_000 })
  assert.ok(tight <= 5_000)
})

test('классификация вывода: данные Word/JSON, логи установки, диагностика ошибок', () => {
  const doc = Array.from({ length: 200 }, (_, i) => `Раздел ${i + 1}. Текст документа без технических ошибок.`).join('\n')
  assert.equal(classifyCommandOutput(`[exit: 0]\n${doc}`), 'data')

  const npmLog = Array.from({ length: 300 }, (_, i) => `npm http fetch GET 200 https://registry.npmjs.org/pkg/${i}`).join('\n')
  assert.equal(classifyCommandOutput(npmLog), 'log')

  const failed = `[exit: 1]\nTraceback (most recent call last):\n  File "x.py", line 10\nValueError: bad`
  assert.equal(classifyCommandOutput(failed), 'diagnostic')

  const base64 = 'A'.repeat(5000)
  assert.equal(classifyCommandOutput(base64), 'binary')
})

test('основной сценарий Word: 500 абзацев приходят модели целиком при достаточном окне', () => {
  const paragraphs = Array.from({ length: 500 }, (_, i) => `Абзац ${String(i + 1).padStart(3, '0')}: содержимое дипломной работы.`)
  const raw = `[exit: 0]\n${paragraphs.join('\n')}`
  const { active, janitor } = makeEnv()
  const { results } = runProjection(active, [runCmdCall('c-word-1', raw)], 400_000, 15_000)
  const text = results.get('c-word-1').contentForAI
  assert.equal(text, raw, 'вывод 26k символов должен прийти полностью без потери середины')
  assert.ok(!janitor.getArchiveEntries().length || janitor.getArchiveEntries().length === 0, 'полный результат не требует архивации')
})

test('большой вывод: полный оригинал в архиве, точное продолжение через recall без повтора команды', () => {
  // 30 000 символов, чтобы превысить бюджет окна 128K (~40k для data — возьмём 95k)
  const paragraphs = Array.from({ length: 2000 }, (_, i) => `P${String(i + 1).padStart(4, '0')} ` + 'x'.repeat(35))
  const body = paragraphs.join('\n')
  const raw = `[exit: 0]\n${body}`
  assert.ok(raw.length > 80_000)

  const { active, janitor } = makeEnv()
  const item = runCmdCall('c-doc-big', raw)
  const { res, results } = runProjection(active, [item], 128_000, 20_000)
  assert.equal(res.projectedCallIds.length, 1)
  assert.equal(res.archivedCallIds.length, 1)

  const view = results.get('c-doc-big').contentForAI
  assert.ok(view.includes('P0001 '), 'первые строки присутствуют')
  assert.ok(!view.includes('P2000 '), 'конец не показан в последовательном срезе')
  assert.ok(view.length < raw.length / 2)
  assert.ok(view.includes('[recall:'), 'есть ссылка на реальный архив')

  const m = view.match(/recall_context\(mode="archive", archive_id="([^"]+)", offset=(\d+), limit=(\d+)\)/)
  assert.ok(m, `ожидаем явную подсказку recall_context, получили хвост: ${view.slice(-300)}`)
  const [, archiveId, offsetStr, limitStr] = m
  const offset = Number(offsetStr)

  // Полный оригинал сохранён в архиве целиком (100% символов, никаких потерь).
  const stored = janitor.recall(archiveId)
  assert.ok(stored)
  assert.equal(stored[0].content, raw, 'в архиве должен лежать полный неизменённый оригинал')

  // Восстановление через recallPage: префикс последнего видимого слова не разорван,
  // следующий кусок начинается ровно с продолжения среза.
  const bodyInView = view.split('\n').filter(l => l.startsWith('P')).slice(-1)[0]
  assert.ok(view.includes(bodyInView))
  const page1 = janitor.recallPage(archiveId, offset, Number(limitStr), 120_000)
  assert.ok(page1)
  // Символ прямо перед offset в оригинале — перенос строки после последней показанной строки.
  assert.equal(raw[offset - 1], '\n')
  assert.ok(page1.includes('P2000 '), 'по подсказке next offset читается хвост документа')
  // Не показана ни одна строка, которая уже была в view: первая строка page1 —
  // ровно следующая строка после последней видимой строки view.
  const lastViewLine = bodyInView
  const afterLastInOriginal = raw.slice(raw.indexOf(lastViewLine) + lastViewLine.length)
  assert.ok(page1.includes(afterLastInOriginal.slice(0, 500)), 'продолжение идёт буква в букву без пропуска и повтора')
})

test('однострочный JSON (нет \\n) тоже получает точный next offset без пропуска символов', () => {
  const jsonBody = 'A'.repeat(60000) + 'MIDDLE_TOKEN' + 'B'.repeat(60000)
  const raw = `[exit: 0]\n${jsonBody}`
  const { active, janitor } = makeEnv()
  const item = runCmdCall('c-json1', raw)
  runProjection(active, [item], 128_000, 20_000)
  const view = item.result.contentForAI
  const id = view.match(/\[recall:([^\]]+)\]/)?.[1]
  assert.ok(id)
  const m = view.match(/offset=(\d+), limit=(\d+)/)
  assert.ok(m)
  const off = Number(m[1])
  const stored = janitor.recall(id)[0].content
  assert.equal(stored, raw)
  const page = janitor.recallPage(id, off, Number(m[2]), 120_000)
  assert.ok(page.includes(jsonBody.slice(off - 10, off + 500)), 'продолжение однострочного текста с точного символа')
})

test('ошибки и таймауты тоже архивируются, но не дают фиктивную ссылку при переполнении', () => {
  const lines = Array.from({ length: 4000 }, (_, i) => `log line ${i}: processing chunk`)
  lines.push('Traceback (most recent call last):', '  File "doc.py", line 44', 'ValueError: broken table at row 999')
  const raw = `[exit: 1]\n${lines.join('\n')}`

  const { active, janitor } = makeEnv()
  const item = runCmdCall('c-err', raw)
  item.result.success = false
  item.result.janitorProtected = true
  const { results } = runProjection(active, [item], 128_000, 20_000)
  const view = results.get('c-err').contentForAI
  assert.ok(view.length < raw.length)
  assert.ok(view.includes('ValueError: broken table at row 999'), 'причина ошибки сохранена в выдаче')
  const archiveId = view.match(/\[recall:([^\]]+)\]/)?.[1]
  assert.ok(archiveId, 'ошибка должна иметь архивную запись')
  assert.equal(janitor.recall(archiveId)[0].content, raw)

  // Переполненный архив — выдаём честный текст без фиктивного [recall:].
  const fullJanitor = new Janitor(ASSISTANTS_SETTINGS)
  fullJanitor.commitArchiveEntries = () => false
  const env2 = new ActiveContext(SETTINGS_BASE, fullJanitor)
  const item2 = runCmdCall('c-full', raw)
  const { results: res2 } = runProjection(env2, [item2], 128_000, 20_000)
  const view2 = res2.get('c-full').contentForAI
  assert.ok(!view2.includes('[recall:'), 'никаких фиктивных ссылок, если архив не принял запись')
  assert.ok(view2.includes('archive was full/unavailable'))

  // При выключенном janitorEnabled, но включённом toolTruncEnabled проекция всё равно работает.
  const envOff = makeEnv({ janitorEnabled: false })
  const itemOff = runCmdCall('c-off', raw)
  runProjection(envOff.active, [itemOff], 128_000, 20_000)
  const viewOff = itemOff.result.contentForAI
  const idOff = viewOff.match(/\[recall:([^\]]+)\]/)?.[1]
  assert.ok(idOff, 'архив ссылок работает даже при janitorEnabled=false')
  assert.equal(envOff.janitor.recall(idOff)[0].content, raw)
})

test('логи и бинарный шум сокращаются сильнее, чем содержательные данные', () => {
  const logs = Array.from({ length: 6000 }, (_, i) => `2026-12-29T02:00:${String(i % 60).padStart(2, '0')} INFO request handled in ${i % 7}ms`).join('\n')
  const { active } = makeEnv()
  const item = runCmdCall('c-logs', logs, 'npm install')
  runProjection(active, [item], 400_000, 20_000)
  // Окно 400K balanced даёт ~80k лимита, доля логов 25% → ~20k символов вместо 330k.
  assert.ok(item.result.contentForAI.length < 26_000, `логи сокращены: ${item.result.contentForAI.length}`)
  assert.ok(item.result.contentForAI.includes('INFO request handled'))
  assert.ok(item.result.contentForAI.includes('[recall:'), 'полный лог сохранён в архиве')
})

test('общий бюджет пачки команд раунда: несколько больших выводов делят лимит окна', () => {
  const doc1 = Array.from({ length: 3000 }, (_, i) => `doc1 line ${i} ${'a'.repeat(30)}`).join('\n')
  const doc2 = Array.from({ length: 3000 }, (_, i) => `doc2 line ${i} ${'b'.repeat(30)}`).join('\n')
  const { active } = makeEnv()
  const a = runCmdCall('c1', `[exit: 0]\n${doc1}`)
  const b = runCmdCall('c2', `[exit: 0]\n${doc2}`)
  runProjection(active, [a, b], 128_000, 20_000)
  const totalViewChars = a.result.contentForAI.length + b.result.contentForAI.length
  assert.ok(totalViewChars < 60_000, `оба больших результата поделили бюджет раунда (~40k), сумма=${totalViewChars}`)
  assert.ok(a.result.contentForAI.includes('[recall:') && b.result.contentForAI.includes('[recall:'))
})

test('повторная проекция ActiveContext.project не режет уже сформированные ссылки recall', () => {
  const raw = `[exit: 0]\n` + Array.from({ length: 3000 }, (_, i) => `paragraph ${i} ${'y'.repeat(40)}`).join('\n')
  const { active } = makeEnv()
  const item = runCmdCall('c-keep', raw)
  const { calls, results } = runProjection(active, [item], 128_000, 20_000)
  const projectedText = results.get('c-keep').contentForAI
  assert.ok(projectedText.includes('[recall:'))
  active.project(calls, results, snapshot(128_000, 20_000), [], undefined)
  assert.equal(results.get('c-keep').contentForAI, projectedText, 'общий budgetToolBatch не должен перерезать готовую проекцию')
})

test('гидрация истории из БД: старые большие команды не раздувают контекст после перезапуска', () => {
  const oldRaw = `[exit: 0]\n` + Array.from({ length: 2500 }, (_, i) => `OLD_DOC_LINE_${i} ${'z'.repeat(40)}`).join('\n')
  const { active, janitor } = makeEnv()
  const messages = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'old-call-1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'python old.py' }) } }] },
    { role: 'tool', tool_call_id: 'old-call-1', name: 'run_command', content: oldRaw },
    { role: 'user', content: 'теперь исправь оформление' },
  ]
  const res = active.hydrateLargeCommandHistory(messages, 128_000, 40_000)
  assert.equal(res.changed, true)
  assert.ok(messages[1].content.length < oldRaw.length)
  const id = messages[1].content.match(/\[recall:([^\]]+)\]/)?.[1]
  assert.ok(id)
  assert.equal(janitor.recall(id)[0].content, oldRaw)
})

test('восстановление проекций между воркерами (restoreSummaries) и большие страницы recall', () => {
  const raw = `[exit: 0]\n` + Array.from({ length: 2500 }, (_, i) => `L${i} ${'k'.repeat(35)}`).join('\n')
  const { active, janitor } = makeEnv()
  const item = runCmdCall('c-restart', raw)
  runProjection(active, [item], 128_000, 20_000)
  const archivedFull = janitor.recall(janitor.getArchiveEntries()[0].id)[0].content
  assert.equal(archivedFull, item.result.commandOriginal)

  // Новый воркер на старте следующего сообщения получает из БД полный оригинал.
  const janitor2 = new Janitor(ASSISTANTS_SETTINGS)
  janitor2.hydrateArchive(janitor.getArchiveEntries())
  const msgs = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'c-restart', type: 'function', function: { name: 'run_command', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c-restart', name: 'run_command', content: raw },
  ]
  // Даже если в текущий момент хвост короткий (boundary=0) и janitorEnabled=false,
  // явные проекции (projected: true) восстанавливаются из архива.
  const janitor2Off = new Janitor({ ...ASSISTANTS_SETTINGS, janitorEnabled: false })
  janitor2Off.hydrateArchive(janitor.getArchiveEntries())
  const msgsOff = JSON.parse(JSON.stringify(msgs))
  assert.equal(janitor2Off.restoreSummaries(msgsOff), 1)
  assert.ok(msgsOff[1].content.includes('[recall:'))

  // Проверяем большую страницу recallPage (до 120 000 символов на окне 400K+).
  const pageCap = computeRecallPageMaxChars({ contextWindow: 400_000, contextProfile: 'balanced' })
  assert.ok(pageCap >= 100_000)
  const page = janitor.recallPage(janitor.getArchiveEntries()[0].id, 0, 50_000, pageCap)
  assert.ok(page.length > 40_000, `страница recall больше старого потолка 8000: ${page.length}`)
  assert.ok(computeRecallPageChars({ contextWindow: 400_000 }) >= 8_000)
})

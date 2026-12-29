/**
 * Лёгкая компакция («очистка инструментов») — первая ступень автосжатия.
 *
 * Проверяем:
 *   • точный повтор инструментального результата сворачивается (dedup);
 *   • свежий хвост (последние N ходов агента) не трогается;
 *   • при выключенном джаниторе / отсутствии кандидатов — compressed=false
 *     (это штатный отказ, а не ошибка и не пустая «компакция»);
 *   • архив для персиста отдаётся наружу и сливается без дублей по id;
 *   • проводка main: ужатые tool-результаты пишутся в БД, архив — в
 *     assistants-state, снимок — в chat_compact_history, без AI-вызова;
 *   • автосжатие двухступенчатое: light → перезамер → полная smart-компакция.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')

const loadCache = new Map()
function loadModule(rel) {
  const norm = path.normalize(rel).replace(/\\/g, '/')
  if (loadCache.has(norm)) return loadCache.get(norm)
  const source = fs.readFileSync(path.join(root, norm), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  const requireShim = (spec) => {
    const resolved = path.join(path.dirname(norm), spec).replace(/\\/g, '/')
    if (resolved.endsWith('tokens/usageTracker')) {
      return {
        estimateTokens: t => Math.ceil((t ?? '').length / 4),
        estimateTokensCalibrated: t => Math.ceil((t ?? '').length / 4),
      }
    }
    // janitor.ts импортирует из contextManager только типы — шим пустой.
    if (resolved.endsWith('context/contextManager')) return {}
    return loadModule(resolved.endsWith('.ts') ? resolved : resolved + '.ts')
  }
  vm.runInNewContext(js, { module, exports: module.exports, require: requireShim })
  loadCache.set(norm, module.exports)
  return module.exports
}

const { Janitor } = loadModule('src/core/context/janitor.ts')
const { runLightToolCleanup, mergeJanitorArchive } = loadModule('src/core/context/lightCompaction.ts')

const SETTINGS = {
  enabled: true, janitorEnabled: true, janitorScanInterval: 1,
  janitorTailSteps: 1, janitorMinSavingsTokens: 0,
}

// ── Фикстуры ──────────────────────────────────────────────────────────────────

const BIG = (tag) => `${tag}: ` + 'x'.repeat(2000)

let seq = 0

/** Ход агента: assistant(tool_calls) + tool-результат(ы) — один Message. */
function agentStep(toolName, args, results) {
  const id = `m${seq++}`
  const calls = results.map((_, i) => ({
    id: `call_${id}_${i}`,
    type: 'function',
    function: { name: toolName, arguments: JSON.stringify(args) },
  }))
  const out = [{ role: 'assistant', content: '', tool_calls: calls, messageId: id }]
  results.forEach((content, i) => {
    out.push({
      role: 'tool', content, tool_call_id: `call_${id}_${i}`, name: toolName, messageId: id,
    })
  })
  return out
}

const answer = (text) => [{ role: 'assistant', content: text, messageId: `m${seq++}` }]
const userMsg = (text) => [{ role: 'user', content: text, messageId: `m${seq++}` }]

// ── Тесты ────────────────────────────────────────────────────────────────────

test('light: точный повтор инструментального результата сворачивается', () => {
  const same = BIG('search')
  const history = [
    ...userMsg('найди'),
    ...agentStep('fetch_page', { url: 'https://example.test/a' }, [same]),
    ...answer('готово'),
    ...userMsg('ещё раз'),
    ...agentStep('fetch_page', { url: 'https://example.test/a' }, [same]),
    ...answer('готово'),
    // Активный хвост (последний ход) — не трогается.
    ...userMsg('финал'),
    ...agentStep('fetch_page', { url: 'https://example.test/b' }, [BIG('other')]),
    ...answer('всё'),
  ]

  const result = runLightToolCleanup(history, SETTINGS)
  assert.equal(result.compressed, true)
  assert.equal(result.actions.length, 1, 'сворачивается только старый дубликат')
  assert.equal(result.actions[0].kind, 'dedup_tool_call')
  assert.ok(result.actions[0].messageId, 'действие привязано к Message.id для персиста')
  assert.ok(result.totalTokensSaved > 0)

  // История не мутирована: Janitor.apply вернул новый массив.
  assert.equal(history.length, result.messages.length)
  const collapsed = result.messages.filter(m => m.role === 'tool' && m.janitorCollapsed)
  assert.equal(collapsed.length, 1, 'свёрнут ровно один старый tool-результат')
  // Свежий хвост сохранён дословно.
  const tail = result.messages[result.messages.length - 2]
  assert.equal(tail.role, 'tool')
  assert.equal(tail.content, BIG('other'))
  // Пользовательские сообщения и ответы не тронуты.
  assert.equal(result.messages.filter(m => m.role === 'user').length, 3)
})

test('light: нечего чистить — штатный отказ, а не пустая компакция', () => {
  const history = [
    ...userMsg('один ход'),
    ...agentStep('fetch_page', { url: 'https://example.test/unique' }, [BIG('unique')]),
    ...answer('ок'),
  ]
  const result = runLightToolCleanup(history, SETTINGS)
  assert.equal(result.compressed, false)
  assert.equal(result.skipReason, 'nothing-to-clean')
  assert.equal(result.actions.length, 0)
  assert.equal(result.messages, history, 'история возвращается как есть')
})

test('light: выключенный джанитор — честный отказ janitor-disabled', () => {
  const same = BIG('dup')
  const history = [
    ...userMsg('a'),
    ...agentStep('fetch_page', { url: 'https://e.test' }, [same]),
    ...answer('1'),
    ...userMsg('b'),
    ...agentStep('fetch_page', { url: 'https://e.test' }, [same]),
    ...answer('2'),
  ]
  const off = runLightToolCleanup(history, { ...SETTINGS, janitorEnabled: false })
  assert.equal(off.compressed, false)
  assert.equal(off.skipReason, 'janitor-disabled')
  const disabled = runLightToolCleanup(history, { ...SETTINGS, enabled: false })
  assert.equal(disabled.compressed, false)
  assert.equal(disabled.skipReason, 'janitor-disabled')
})

test('light: порог минимальной экономии уважается', () => {
  const same = BIG('dup')
  const history = [
    ...userMsg('a'),
    ...agentStep('fetch_page', { url: 'https://e.test' }, [same]),
    ...answer('1'),
    ...userMsg('b'),
    ...agentStep('fetch_page', { url: 'https://e.test' }, [same]),
    ...answer('2'),
  ]
  const result = runLightToolCleanup(history, SETTINGS, { minSavingsTokens: 10_000_000 })
  assert.equal(result.compressed, false)
  assert.equal(result.skipReason, 'little-benefit')
})

test('light: архив (summarize_stale) отдаётся наружу и сливается без дублей', () => {
  // Старый тяжёлый результат поиска + мутация-эпоха: summarize_stale создаёт
  // запись recall-архива, которую main персистит в assistants-state.
  const history = [
    ...userMsg('поиск'),
    ...agentStep('search_code', { pattern: 'needle' }, [BIG('search-hits')]),
    ...answer('нашёл'),
    ...userMsg('ещё'),
    ...agentStep('search_code', { pattern: 'other' }, [BIG('search-hits-2')]),
    ...answer('ок'),
  ]
  const result = runLightToolCleanup(history, SETTINGS)
  assert.equal(result.compressed, true)
  const stale = result.actions.find(a => a.kind === 'summarize_stale')
  assert.ok(stale, 'устаревший тяжёлый результат должен уйти в summarize_stale')
  assert.ok(result.archive.length >= 1, 'запись архива отдаётся наружу для персиста')

  const merged = mergeJanitorArchive(undefined, result.archive)
  assert.equal(merged.length, result.archive.length)
  const again = mergeJanitorArchive(merged, result.archive)
  assert.equal(again.length, merged.length, 'дубликаты по id не плодятся')

  // Запись восстанавливает оригинал: Janitor.recall по архиву.
  const janitor = new Janitor(SETTINGS)
  janitor.hydrateArchive(merged)
  const recalled = janitor.recall(merged[0].id)
  assert.ok(recalled && recalled[0].content.length > 0)
})

test('light: архив прошлых запусков не теряется при новой очистке', () => {
  const history = [
    ...userMsg('поиск'),
    ...agentStep('search_code', { pattern: 'needle' }, [BIG('search-hits')]),
    ...answer('нашёл'),
    ...userMsg('ещё'),
    ...agentStep('search_code', { pattern: 'other' }, [BIG('search-hits-2')]),
    ...answer('ок'),
  ]
  const first = runLightToolCleanup(history, SETTINGS)
  assert.ok(first.archive.length >= 1)
  // Второй проход идёт уже по очищенной истории (как в проде: DB хранит
  // свёрнутые tool_steps после первого запуска).
  const second = runLightToolCleanup(first.messages, SETTINGS, { archive: first.archive })
  assert.equal(second.compressed, false, 'второй проход по очищенной истории — нечего чистить')
  assert.equal(second.archive.length, first.archive.length, 'архив сохраняется')
})

// ── Проводка main ──────────────────────────────────────────────────────────────

test('main: лёгкая очистка персистится (tool_steps + архив + снимок) и не зовёт AI', () => {
  const light = read('src/main/ipc/chatCompactLight.ts')
  assert.match(light, /export async function runLightCompact\(/)
  assert.match(light, /const slot = acquireCompactSlot\(chatId, trigger\)/)
  assert.match(light, /const cleanup = runLightToolCleanup\(opts\.scan \?\? measured\.rawHistory, assistants, \{/)
  // Никакого суммаризатора: ни AIClient, ни summaryFn, ни buildSummaryPrompt.
  assert.doesNotMatch(light, /AIClient/)
  assert.doesNotMatch(light, /summaryFn/)
  assert.doesNotMatch(light, /buildSummaryPrompt/)
  // Персист: tool_steps + снимок, архив на диск, кэш/usage сброшены.
  assert.match(light, /persistTailToolTrimWithSnapshot\(cleanup\.messages, measured\.liveMessages\)/)
  assert.match(light, /recordCompactHistory\(\{/)
  assert.match(light, /saveAssistantState\(userDataPath, chatId, \{/)
  assert.match(light, /mergeJanitorArchive\(state\?\.janitorArchive, cleanup\.archive\)/)
  assert.match(light, /invalidateHistoryCache\(chatId\)/)
  // Плашка-разделитель ставится (тот же вид, что у сжатия), но с args='light':
  // границу live-истории она не двигает — иначе диалог выпал бы из контекста.
  assert.doesNotMatch(light, /createCompactDivider\(/)
  assert.match(light, /const divider = createLightCleanupDivider\(chatId, \{/)
  assert.match(light, /saveMessage\(divider\)/)
  assert.match(light, /dividerMessageId: divider\.id,/)
  // Пост-замер той же формулой, что у кольца контекста.
  assert.match(light, /buildSnapshotFromEstimate\(cleanup\.messages, measured\.contextWindow, \{/)
  assert.match(light, /kind: 'light'/)
})

test('main: /compact light делегируется до захвата слота, автосжатие — двухступенчатое', () => {
  const run = read('src/main/ipc/chatCompactRun.ts')
  // Делегирование стоит выше acquireCompactSlot (внутри runChatCompact).
  const delegateIdx = run.indexOf("parseCompactArgs(args).mode === 'light'")
  const slotIdx = run.indexOf('const slot = acquireCompactSlot(chatId, trigger)')
  assert.ok(delegateIdx > 0 && slotIdx > delegateIdx, 'light обрабатывается до захвата слота')
  assert.match(run, /const \{ lightAt, autoAt \} = getCompactThresholds/)
  assert.match(run, /light = await runLightCompact\(\{\s*store, chatId, win, trigger: 'auto', measured,/)
  // Фоновая очистка стартует только при заметной экономии относительно объёма.
  assert.match(run, /const minSavingsTokens = adaptiveFloor/)
  assert.match(run, /decideCleanup\(\{/)
  assert.match(run, /const afterLight = light\.stats\?\.tokensAfter \?\? tokens/)
  assert.match(run, /measured: light\.stats \? undefined : measured/)
  // Кулдаун различает ступени: отказ лёгкой очистки не откладывает полную
  // компакцию, когда контекст уже выше autoAt.
  assert.match(run, /\(skip\.stage === 'full' \|\| tokens < autoAt\)/)
  assert.match(run, /stage: 'light',/)
  assert.match(run, /stage: 'full',/)
})

test('renderer: лёгкая очистка показывает плашку (лента перечитывается) и свой тост', () => {
  const page = read('src/renderer/src/pages/Chat/ChatPage.tsx')
  assert.match(page, /const isLightCleanup = d\.kind === 'light'/)
  assert.match(page, /Результаты инструментов очищены/)
  // Лента перечитывается и для light: в ней появилась плашка со статистикой.
  const lightIdx = page.indexOf("if (isLightCleanup) {")
  const reloadIdx = page.indexOf('getMessagesPage(d.chatId, 50)')
  assert.ok(reloadIdx > 0 && lightIdx > reloadIdx, 'тост light — уже после перезагрузки ленты')
})

test('settings: подсказка про две ступени (light → auto), а не старые 70%/250k', () => {
  const tab = read('src/renderer/src/components/settings/ContextSettingsTab/ContextSettingsTab.tsx')
  assert.match(tab, /лёгкая очистка/i)
  // Полная ступень — 75% окна (на 1M это 750k), без абсолютного потолка.
  assert.match(tab, /750k/)
  assert.match(tab, /75%/)
  assert.doesNotMatch(tab, /не позже 250k/)
})

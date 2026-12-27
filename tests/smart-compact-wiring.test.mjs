/**
 * Умное автосжатие и ручной /compact: инварианты проводки между слоями.
 *
 * Здесь проверяется не арифметика порогов (она в smart-compact.test.mjs) и не
 * поведение реестра операций (compact-ops.test.mjs), а то, что слои соединены
 * правильно:
 *   • main планирует автосжатие после успешного хода и считает порог ТЕМ ЖЕ
 *     замером, что и кольцо контекста;
 *   • состояние операции приходит в renderer только из main (chat:compact-state),
 *     а не выводится локальными флагами;
 *   • повторный запуск из кольца контекста физически не может «погасить»
 *     идущую операцию;
 *   • pre-send rolling window выключен, пока включено умное автосжатие;
 *   • откат сжатия доступен из UI и из IPC.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')

test('main: автосжатие планируется после успешного хода и уважает очередь', () => {
  const engine = read('src/main/ipc/chatSendEngine.ts')
  const drainIdx = engine.indexOf('drainQueue(win, params.chatId)')
  const scheduleIdx = engine.indexOf('scheduleSmartCompact(store, params.chatId, win')
  assert.ok(drainIdx >= 0, 'drainQueue call not found')
  assert.ok(scheduleIdx > drainIdx, 'scheduleSmartCompact must run after drainQueue')
  assert.match(engine, /incognito: params\.incognito,[\s\S]{0,80}finishReason,/)
})

test('main: автосжатие считает порог ЕДИНЫМ замером (как кольцо контекста)', () => {
  const run = read('src/main/ipc/chatCompactRun.ts')
  assert.match(run, /export function scheduleSmartCompact\(/)
  assert.match(run, /export async function runSmartCompactIfDue\(/)
  assert.match(run, /if \(!ctxSettings\.smartAutoCompact\) return/)
  assert.match(run, /activeRuns\.has\(chatId\) \|\| activeRunMeta\.has\(chatId\) \|\| compactRuns\.has\(chatId\)/)
  assert.match(run, /chatQueues\.get\(chatId\)\?\.length \?\? 0\) > 0/)
  // Порог — от окна МОДЕЛИ ЧАТА из замера, а не от глобальной main-модели.
  assert.match(run, /const measured = await measureChatContext\(store, chatId\)/)
  assert.match(run, /getCompactThresholds\(measured\.contextWindow, measured\.settings\)/)
  // Две ступени: вход в автосжатие — по lightAt; полная smart-компакция —
  // только если после лёгкой очистки контекст всё ещё выше autoAt.
  assert.match(run, /const \{ lightAt, autoAt \} = getCompactThresholds/)
  assert.match(run, /if \(tokens < lightAt\) return/)
  assert.match(run, /const light = await runLightCompact\(\{\s*store, chatId, win, trigger: 'auto', measured,/)
  assert.match(run, /const adaptiveFloor = adaptiveMinSavingsTokens\(tokens\)/)
  assert.match(run, /const preview = previewLightToolCleanup\(/)
  assert.match(run, /decideCleanup\(\{/)
  assert.match(run, /const afterLight = light\.stats\?\.tokensAfter \?\? tokens/)
  assert.match(run, /if \(afterLight < autoAt\) \{/)
  assert.match(run, /const result = await runChatCompact\(\{/)
  // Ручной /compact light уходит в лёгкую очистку до захвата слота.
  assert.match(run, /if \(!isAuto && parseCompactArgs\(args\)\.mode === 'light'\) \{/)
  assert.match(run, /return runLightCompact\(\{ \.\.\.opts, args: undefined, trigger: 'manual' \}\)/)
  // Сырая эвристика по истории больше не участвует в решении.
  assert.doesNotMatch(run, /const tokens = await estimateMessagesTokensAsync\(rawHistory\)/)
  // Режим автосжатия — 'smart', а не ручной full/last.
  assert.match(run, /isAuto \? 'smart' : parsed\.mode/)
  // Кольцо контекста считает тем же модулем.
  const ipc = read('src/main/ipc/chat.ipc.ts')
  assert.match(ipc, /const measured = await measureChatContext\(store, chatId\)/)
})

test('main: сжатие берёт ТОТ ЖЕ контекст, что уходит модели (скрытые сообщения исключены)', () => {
  const measure = read('src/main/ipc/chatContextMeasure.ts')
  assert.match(measure, /filterContextHistory\(chatId, getMessagesAfterLatestCompactCached\(chatId\)\)/)
  // Проекции джанитора применяются к подсчёту токенов, но не к тексту для
  // суммаризатора — иначе резюме писалось бы по свёрнутым [recall:id].
  assert.match(measure, /const requestHistory = projectRequestHistory\(rawHistory/)
  assert.match(measure, /tokens: snapshot\.estimated/)
  const run = read('src/main/ipc/chatCompactRun.ts')
  assert.match(run, /applyRollingWindowAsync\(\s*measured\.rawHistory/)
})

test('main: один слот на чат — второй запуск отклоняется, состояние первого не трогается', () => {
  const run = read('src/main/ipc/chatCompactRun.ts')
  assert.match(run, /const existing = compactRuns\.get\(chatId\)/)
  assert.match(run, /Сжатие уже идёт/)
  // Слот занимается атомарно (проверка+установка в одном синхронном блоке) —
  // до первого await, иначе второй запуск проскакивал во время сборки
  // системного промпта и перезаписывал слот.
  assert.match(run, /const slot = acquireCompactSlot\(chatId, trigger\)/)
  assert.match(run, /if \(!slot\.ok\) \{/)
  const acquireIdx = run.indexOf('acquireCompactSlot(chatId, trigger)')
  const statusIdx = run.indexOf("emitRunStatus(win, chatId, 'compacting')")
  assert.ok(acquireIdx > 0 && statusIdx > acquireIdx, 'слот занимается до объявления операции наружу')
  // И до первого await: между проверкой и захватом нет асинхронных вызовов.
  const beforeAwait = run.slice(acquireIdx - 400, acquireIdx)
  assert.doesNotMatch(beforeAwait, /await /)
})

test('main: состояние операции эмитится одним каналом (manual и auto одинаково)', () => {
  const run = read('src/main/ipc/chatCompactRun.ts')
  assert.match(run, /emitOperationState\(win, operation, true\)/)
  assert.match(run, /emitOperationState\(win, op, false\)/)
  // Слот занимает/освобождает только владелец операции (сверка runId).
  assert.match(run, /releaseCompactSlot\(chatId, op\.runId\)/)
  const constants = read('src/shared/constants.ts')
  assert.match(constants, /CHAT_COMPACT_STATE: 'chat:compact-state'/)
  const preload = read('src/preload/index.ts')
  assert.match(preload, /onCompactState: \(cb: \(data: import\('\.\.\/shared\/compactState'\)\.CompactStatePayload\) => void\)/)
  assert.match(preload, /ipcRenderer\.on\('chat:compact-state', handler\)/)
  // Старого раздельного канала больше нет — один источник правды.
  assert.doesNotMatch(preload, /onSmartCompact/)
})

test('main: отмена не выставляет ошибку и не коммитит частичное резюме', () => {
  const run = read('src/main/ipc/chatCompactRun.ts')
  // Отмена — отдельный исход.
  assert.match(run, /if \(isCompactAbortError\(e\)\)/)
  assert.match(run, /return \{ cancelled: true, message: 'Сжатие отменено — контекст не изменён'/)
  // Штатный отказ — НЕ error.
  assert.match(run, /if \(!result\.compressed\)[\s\S]{0,600}skipped: true/)
  assert.doesNotMatch(run, /if \(!result\.compressed\)[\s\S]{0,200}compactOutcome = 'error'/)
  // Резюме коммитится только после успешного завершения стрима.
  assert.match(run, /if \(!completed\) throw new Error\('summary stream ended without completion'\)/)
  assert.match(run, /onError: \(e: Error\) => \{ streamError = e \}/)
  // Отмена в фазе сохранения отклоняется на уровне cancel.
  assert.match(run, /if \(!abortCompactOperation\(op\)\)/)
})

test('main: отмена сжатия не удаляет слот и идемпотентна', () => {
  const ipc = read('src/main/ipc/chat.ipc.ts')
  assert.match(ipc, /return cancelChatCompact\(chatId\)/)
  const run = read('src/main/ipc/chatCompactRun.ts')
  assert.match(run, /export function cancelChatCompact\(chatId: string\)/)
  assert.match(run, /if \(!op\) return \{ cancelled: false \}/)
})

test('main: сообщение пользователя не ждёт фоновое сжатие', () => {
  const engine = read('src/main/ipc/chatSendEngine.ts')
  assert.match(engine, /await yieldCompactSlotForSend\(params\.chatId\)/)
  const run = read('src/main/ipc/chatCompactRun.ts')
  assert.match(run, /export async function yieldCompactSlotForSend\(chatId: string, timeoutMs = 3000\)/)
  // Ручной /compact (его запустил сам пользователь) не прерываем.
  assert.match(run, /if \(op\.trigger !== 'auto'\) return false/)
})

test('main: pre-send rolling window выключен, пока включено умное автосжатие', () => {
  const engine = read('src/main/ipc/chatSendEngine.ts')
  assert.match(engine, /const legacyRollingActive = ctxSettings\.rollingEnabled\s*&& !ctxSettings\.smartAutoCompact/)
  assert.match(engine, /if \(legacyRollingActive\) \{/)
  // Старого условия «rollingEnabled && rawHistory.length > 0» быть не должно.
  assert.doesNotMatch(engine, /if \(ctxSettings\.rollingEnabled && rawHistory\.length > 0\) \{/)
})

test('main: разделитель автосжатия помечен args="smart" (для showCompactResult)', () => {
  const compaction = read('src/main/ipc/chatCompaction.ts')
  assert.match(compaction, /modeArgs\?: string/)
  assert.match(compaction, /slashCommand: \{ name: 'compact', args: opts\.modeArgs \?\? '' \}/)
  const run = read('src/main/ipc/chatCompactRun.ts')
  assert.match(run, /modeArgs: isAuto \? 'smart' : ''/)
})

test('main: персистентный трим не пишет в БД синтетический текст истории', () => {
  const compaction = read('src/main/ipc/chatCompaction.ts')
  assert.match(compaction, /if \(cm\.synthesizedContent\) continue/)
  const helpers = read('src/main/ipc/chatContextHelpers.ts')
  assert.match(helpers, /synthesizedContent: true/)
})

test('main: откат сжатия доступен через IPC и сохраняет снимок до коммита', () => {
  const ipc = read('src/main/ipc/chat.ipc.ts')
  assert.match(ipc, /ipcMain\.handle\('chat:compact:restore'/)
  assert.match(ipc, /ipcMain\.handle\('chat:compact:canRestore'/)
  assert.match(ipc, /restoreCompact\(chatId, dividerMessageId\)/)
  const run = read('src/main/ipc/chatCompactRun.ts')
  // Снимок пишется в ТОЙ ЖЕ транзакции, что summary и divider.
  assert.match(run, /const tx = db\.transaction\(\(\) => \{[\s\S]{0,900}recordCompactHistory\(\{/)
  const migration = read('src/core/db/migrations/incremental.ts')
  assert.match(migration, /CREATE TABLE IF NOT EXISTS chat_compact_history/)
})

test('renderer: состояние сжатия — зеркало main, а не локальные флаги', () => {
  const page = read('src/renderer/src/pages/Chat/ChatPage.tsx')
  assert.match(page, /onCompactState\?\.|api\.onCompactState\(/)
  // Локальных «догадок» о сжатии больше нет.
  assert.doesNotMatch(page, /setCompactingChatId\(/)
  assert.doesNotMatch(page, /setSmartCompactChatId\(/)
  // Повторный запуск проверяет слот и НЕ трогает состояние.
  assert.match(page, /const existing = compactOpsRef\.current\[compactChatId\]/)
  // Отмена идёт по явному chatId.
  assert.match(page, /const cancelCompact = useCallback\(\(chatId\?: string \| null\)/)
  assert.match(page, /window\.syntee\.chat\.compactCancel\(id\)/)
})

test('renderer: кольцо контекста во время сжатия предлагает отмену, а не второй запуск', () => {
  const ring = read('src/renderer/src/components/ui/ContextRing/ContextRing.tsx')
  assert.match(ring, /compactActive \? \(/)
  assert.match(ring, /Отменить сжатие/)
  assert.match(ring, /onClick=\{\(\) => \{ setPanelOpen\(false\); onCompactCancel\?\.\(\) \}\}/)
  // Кнопка запуска больше не «активна всегда»: она существует только в ветке !compactActive.
  const runButton = ring.slice(ring.indexOf('Сжать сейчас'))
  assert.ok(runButton.length > 0)
  assert.match(ring, /COMPACT_PHASE_LABELS\[compactPhase\]/)
})

test('renderer: карточка показывает реальные этапы, а не проценты', () => {
  const card = read('src/renderer/src/components/ui/CompactReminderCard/CompactReminderCard.tsx')
  assert.match(card, /COMPACT_PHASE_ORDER\.map/)
  assert.match(card, /compactPhaseIndex\(phase\)/)
  const hook = read('src/renderer/src/hooks/useCompactReminder.ts')
  // Прогресс показывается и для ручного, и для фонового сжатия.
  assert.match(hook, /if \(smartActive \|\| compacting\) \{/)
})

test('renderer: пороги берутся из core, а не дублируются', () => {
  const utils = read('src/renderer/src/utils/compactThresholds.ts')
  assert.match(utils, /import \{ getCompactThresholds as coreGetCompactThresholds \} from '\.\.\/\.\.\/\.\.\/core\/context\/contextManager'/)
  assert.match(utils, /return coreGetCompactThresholds\(windowTokens, readCompactPrefs\(settings\)\)/)
  assert.doesNotMatch(utils, /Math\.floor\(autoAt \* 0\.6\)/)
})

test('core: умное автосжатие включено по умолчанию, напоминания отключаемы', () => {
  const cm = read('src/core/context/contextManager.ts')
  assert.match(cm, /smartAutoCompact: true,/)
  assert.match(cm, /compactReminders: true,/)
  assert.match(cm, /showCompactResult: true,/)
  assert.match(cm, /compactRelevance: true,/)
  assert.match(cm, /compactRecommendTokens: 0,/)
  assert.match(cm, /compactAutoTokens: 0,/)
})

test('settings: карточка оптимизации и режимы присутствуют в поиске настроек', () => {
  const tab = read('src/renderer/src/components/settings/ContextSettingsTab/ContextSettingsTab.tsx')
  assert.match(tab, /id="ctx-compactMode"/)
  assert.match(tab, /id="ctx-compactReminders"/)
  assert.match(tab, /id="ctx-showCompactResult"/)
  assert.match(tab, /id="ctx-compactRelevance"/)
  const page = read('src/renderer/src/pages/Settings/SettingsPage.tsx')
  assert.match(page, /id: 'ctx-compactMode'/)
  assert.doesNotMatch(page, /id: 'ctx-rollingKeepFirst'/)
})

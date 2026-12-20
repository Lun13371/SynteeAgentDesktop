/**
 * Умное автосжатие: инварианты проводки между слоями.
 *
 * Здесь проверяется не арифметика порогов (она в smart-compact.test.mjs), а
 * то, что слои соединены: main планирует автосжатие после успешного хода,
 * preload отдаёт событие прогресса, renderer читает пороги из core, а
 * разделитель автосжатия помечен так, чтобы его можно было скрыть настройкой.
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

test('main: автосжатие не стартует при активном ране, очереди и выключенной настройке', () => {
  const run = read('src/main/ipc/chatCompactRun.ts')
  assert.match(run, /export function scheduleSmartCompact\(/)
  assert.match(run, /export async function runSmartCompactIfDue\(/)
  assert.match(run, /if \(!ctxSettings\.smartAutoCompact\) return/)
  assert.match(run, /activeRuns\.has\(chatId\) \|\| activeRunMeta\.has\(chatId\) \|\| compactRuns\.has\(chatId\)/)
  assert.match(run, /chatQueues\.get\(chatId\)\?\.length \?\? 0\) > 0/)
  // Порог считается той же функцией, что и в UI.
  assert.match(run, /getCompactThresholds\(realContextWindow, ctxSettings\)/)
  assert.match(run, /if \(tokens < autoAt\) return/)
  // Режим автосжатия — 'smart', а не ручной full/last.
  assert.match(run, /isAuto \? 'smart' : parsed\.mode/)
})

test('main: событие прогресса и отмена идут через существующий compactRuns', () => {
  const run = read('src/main/ipc/chatCompactRun.ts')
  assert.match(run, /CHAT_SMART_COMPACT, \{ chatId, active: true \}/)
  assert.match(run, /CHAT_SMART_COMPACT, \{ chatId, active: false \}/)
  assert.match(run, /compactRuns\.set\(chatId, controller\)/)
  const constants = read('src/shared/constants.ts')
  assert.match(constants, /CHAT_SMART_COMPACT: 'chat:smart-compact'/)
  const preload = read('src/preload/index.ts')
  assert.match(preload, /onSmartCompact: \(cb: \(data: \{ chatId: string; active: boolean \}\) => void\)/)
  assert.match(preload, /ipcRenderer\.on\('chat:smart-compact', handler\)/)
})

test('main: разделитель автосжатия помечен args="smart" (для showCompactResult)', () => {
  const compaction = read('src/main/ipc/chatCompaction.ts')
  assert.match(compaction, /modeArgs\?: string/)
  assert.match(compaction, /slashCommand: \{ name: 'compact', args: opts\.modeArgs \?\? '' \}/)
  const run = read('src/main/ipc/chatCompactRun.ts')
  assert.match(run, /modeArgs: isAuto \? 'smart' : ''/)
})

test('renderer: пороги берутся из core, а не дублируются', () => {
  const utils = read('src/renderer/src/utils/compactThresholds.ts')
  assert.match(utils, /import \{ getCompactThresholds as coreGetCompactThresholds \} from '\.\.\/\.\.\/\.\.\/core\/context\/contextManager'/)
  assert.match(utils, /return coreGetCompactThresholds\(windowTokens, readCompactPrefs\(settings\)\)/)
  // Старая копия формулы (autoAt из ecoFrac + recommendAt = 0.6 * autoAt) не должна вернуться.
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
  // Устаревшие keepFirst/keepLast больше не управляют сжатием.
  assert.doesNotMatch(page, /id: 'ctx-rollingKeepFirst'/)
})

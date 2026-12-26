/**
 * «Умная» кнопка «Сжать сейчас».
 *
 * Раньше карточка-напоминание и панель кольца звали /compact БЕЗ аргументов,
 * а это режим `full`: вся live-история уходила в AI-резюме независимо от того,
 * что контекст едва перевалил за рекомендацию (на 1M-окне — 150k из 1000k).
 *
 * Теперь кнопка спрашивает контекст: сначала бесплатная чистка инструментов,
 * резюме — только если чистки не хватило до autoAt (или чистить нечего).
 * Решение принимает main (chat:compactSuggested) по своему замеру; подпись на
 * кнопке считается по тем же порогам (suggestCompact) и не может с ним разойтись.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')

const thresholdsSrc = read('src/renderer/src/utils/compactThresholds.ts')
const pageSrc = read('src/renderer/src/pages/Chat/ChatPage.tsx')
const cardSrc = read('src/renderer/src/components/ui/CompactReminderCard/CompactReminderCard.tsx')
const ringSrc = read('src/renderer/src/components/ui/ContextRing/ContextRing.tsx')
const ipcSrc = read('src/main/ipc/chat.ipc.ts')
const runSrc = read('src/main/ipc/chatCompactRun.ts')
const preloadSrc = read('src/preload/index.ts')

/** Вырезает тела чистых функций suggestCompact/formatSavedTokens и исполняет их. */
function loadSuggestCompact() {
  const start = thresholdsSrc.indexOf('function formatSavedTokens(')
  assert.ok(start >= 0, 'formatSavedTokens not found in compactThresholds.ts')
  const end = thresholdsSrc.indexOf('\n}', thresholdsSrc.indexOf('export function suggestCompact(')) + 2
  const slice = thresholdsSrc.slice(start, end).replace(/export function suggestCompact\(/, 'function suggestCompact(')
  const js = ts.transpileModule(slice, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  // eslint-disable-next-line no-new-func
  return new Function(`${js}\nreturn suggestCompact`)()
}

test('подпись кнопки зависит от объёма контекста (пороги — те же, что у main)', () => {
  const suggest = loadSuggestCompact()
  // 1M-окно: light 200k, auto 500k.
  const thresholds = { recommendAt: 220_000, repeatAt: 280_000, lightAt: 200_000, autoAt: 500_000 }

  // Ниже autoAt кнопка обещает только бесплатную очистку — AI-резюме не будет.
  const low = suggest(150_000, thresholds)
  assert.equal(low.mode, 'light')
  assert.equal(low.label, 'Очистить инструменты')

  const mid = suggest(260_000, thresholds)
  assert.equal(mid.mode, 'light')
  assert.equal(mid.label, 'Очистить инструменты')
  assert.match(mid.hint, /без вызова AI/i)

  const high = suggest(600_000, thresholds)
  assert.equal(high.mode, 'smart')
  assert.equal(high.label, 'Сжать с резюме')
  assert.match(high.hint, /свежий хвост/i)

  // Окно ещё не замерено — порогов нет, но подпись обязана быть осмысленной.
  const unknown = suggest(0, { recommendAt: 0, repeatAt: 0, lightAt: 0, autoAt: 0 })
  assert.equal(unknown.mode, 'light')
  assert.ok(unknown.label.length > 0)
})

test('подпись кнопки учитывает предпросмотр очистки, а не только токены', () => {
  const suggest = loadSuggestCompact()
  const thresholds = { recommendAt: 220_000, repeatAt: 280_000, lightAt: 200_000, autoAt: 500_000 }
  const preview = (over) => ({
    chatId: 'c', available: true, actions: 12, estimatedSavings: 32_000,
    scannedMessages: 40, byKind: { dedup: 4, reread: 5, stale: 3 },
    janitorEnabled: true, ts: 1, ...over,
  })

  // Есть что чистить → на кнопке ожидаемая экономия.
  const ready = suggest(310_000, thresholds, preview({}))
  assert.equal(ready.mode, 'light')
  assert.match(ready.label, /Очистить инструменты · ≈32\.0k/)

  // Авто-очистка уже прошла, чистить нечего → никакого «Очистить инструменты».
  const cleaned = suggest(245_000, thresholds, preview({
    available: false, actions: 0, estimatedSavings: 0, skipReason: 'nothing-to-clean',
    lastCleanup: { at: 5, saved: 65_000, actions: 38, trigger: 'auto' },
  }))
  assert.equal(cleaned.mode, 'light')
  assert.equal(cleaned.idle, true)
  assert.match(cleaned.label, /Инструменты очищены/)

  // Ничего не чистили и чистить нечего — честный статус.
  const nothing = suggest(245_000, thresholds, preview({ available: false, actions: 0, estimatedSavings: 0 }))
  assert.equal(nothing.idle, true)
  assert.match(nothing.label, /Очистка не требуется/)

  // Выше autoAt подпись всё равно «Сжать с резюме».
  const critical = suggest(600_000, thresholds, preview({}))
  assert.equal(critical.mode, 'smart')

  // Ниже порога очистки кандидатов нет — подпись остаётся, но с честным «нечего».
  const lowIdle = suggest(120_000, thresholds, preview({ available: false, actions: 0, estimatedSavings: 0 }))
  assert.equal(lowIdle.idle, true)
  assert.equal(lowIdle.label, 'Очистить инструменты')
  assert.match(lowIdle.hint, /чистить нечего/)

  // Джанитор выключен — предпросмотр не диктует подпись.
  const off = suggest(245_000, thresholds, preview({ available: false, janitorEnabled: false }))
  assert.equal(off.idle, undefined)
  assert.equal(off.label, 'Очистить инструменты')
})

test('кнопки (карточка и кольцо) показывают подпись из suggestCompact', () => {
  assert.match(cardSrc, /suggestCompact\(tokens, thresholds, cleanupPreview\)/)
  assert.match(cardSrc, /suggestion\.label/)
  assert.doesNotMatch(cardSrc, />\s*Сжать сейчас\s*</)
  assert.match(ringSrc, /suggestCompact\(totalTokens, thresholds, cleanupPreview\)/)
  assert.match(ringSrc, /\{compactSuggestion\.label\}/)
  assert.doesNotMatch(ringSrc, />\s*Сжать сейчас\s*</)
  // Панель кольца показывает разбивку и число обработанных сообщений.
  assert.match(ringSrc, /Готово к очистке/)
  assert.match(ringSrc, /просмотрено/)
  assert.match(ringSrc, /обработано/)
})

test('карточка-напоминание при «чистить нечего» предлагает явное сжатие с резюме', () => {
  // suggestion.idle → основная кнопка запускает ручной /compact smart
  // (пользователь сам просит резюме), а не пустую очистку инструментов.
  assert.match(cardSrc, /onClick=\{suggestion\.idle && onCompactSmart \? onCompactSmart : onCompact\}/)
  assert.match(cardSrc, /'Сжать с резюме'/)
  const page = read('src/renderer/src/pages/Chat/ChatPage.tsx')
  assert.match(page, /onCompactSmart=\{\(\) => \{ void runCompact\('smart'\) \}\}/)
})

test('кнопка идёт через chat:compactSuggested, а /compact — прежним путём', () => {
  // IPC + preload
  assert.match(ipcSrc, /ipcMain\.handle\('chat:compactSuggested'/)
  assert.match(ipcSrc, /runSuggestedCompact\(\{ store, chatId/)
  assert.match(preloadSrc, /compactSuggested: \(chatId: string\) => ipcRenderer\.invoke\('chat:compactSuggested'/)
  // Предпросмотр очистки для подписи кнопки
  assert.match(ipcSrc, /ipcMain\.handle\('chat:compactPreview'/)
  assert.match(preloadSrc, /compactPreview: \(chatId: string\) => ipcRenderer\.invoke\('chat:compactPreview'/)

  // renderer: suggested → compactSuggested, явные аргументы → chat.compact
  assert.match(pageSrc, /window\.syntee\.chat\.compactSuggested\(compactChatId\)/)
  assert.match(pageSrc, /window\.syntee\.chat\.compact\(compactChatId, args \|\| undefined\)/)
  // оба входа (карточка и кольцо) просят умный режим
  assert.match(pageSrc, /onCompact=\{\(\) => \{ void runCompact\(undefined, \{ suggested: true \}\) \}\}/)
  assert.match(pageSrc, /onCompact=\{\(\) => runCompact\(undefined, \{ suggested: true \}\)\}/)
  // слэш-команда не изменилась: явные аргументы как были
  assert.match(pageSrc, /await runCompact\(slash\.args \|\| undefined\)/)
})

test('runSuggestedCompact: light первой ступенью, smart — только по остатку', () => {
  const start = runSrc.indexOf('export async function runSuggestedCompact(')
  assert.ok(start >= 0, 'runSuggestedCompact not found')
  const body = runSrc.slice(start, runSrc.indexOf('export function cancelChatCompact(', start))

  // пороги по замеру контекста, как у фонового автосжатия
  assert.match(body, /getCompactThresholds\(measured\.contextWindow, measured\.settings\)/)
  // ступень 1 — всегда чистка инструментов, до всякого суммаризатора
  assert.match(body, /runLightCompact\(\{ store, chatId, win, trigger: 'manual', measured \}\)/)
  // ступень 2 — smart, а не full
  assert.match(body, /args: 'smart'/)
  // P0-2: AI-резюме только когда контекст выше autoAt (та же подпись у кнопки);
  // «чистить нечего» ниже порога больше НЕ повод идти в суммаризатор.
  assert.match(body, /const summaryWanted = autoAt > 0 && measured\.tokens >= autoAt/)
  assert.match(body, /const needSummary = summaryWanted && \(!cleaned \|\| afterLight >= autoAt\)/)
  // после чистки замер пересчитывается (БД изменилась)
  assert.match(body, /measured: cleaned \? undefined : measured/)
  // отказ резюме не отменяет уже сделанную чистку
  assert.match(body, /if \(cleaned && \(summary\.skipped \|\| summary\.error\)\)/)
  assert.ok(body.indexOf('runLightCompact(') < body.indexOf("args: 'smart'"), 'light идёт до smart')
})

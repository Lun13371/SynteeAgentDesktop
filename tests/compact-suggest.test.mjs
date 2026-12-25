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

/** Вырезает тело функции suggestCompact и выполняет его (чистая функция). */
function loadSuggestCompact() {
  const start = thresholdsSrc.indexOf('export function suggestCompact(')
  assert.ok(start >= 0, 'suggestCompact not found in compactThresholds.ts')
  const end = thresholdsSrc.indexOf('\n}', start) + 2
  const fn = thresholdsSrc.slice(start, end)
    .replace(/export function suggestCompact\(/, 'function suggestCompact(')
    .replace(/tokens: number, thresholds: CompactThresholds\): CompactSuggestion \{/, 'tokens, thresholds) {')
  // eslint-disable-next-line no-new-func
  return new Function(`${fn}\nreturn suggestCompact`)()
}

test('подпись кнопки зависит от объёма контекста (пороги — те же, что у main)', () => {
  const suggest = loadSuggestCompact()
  // 1M-окно: light 200k, auto 500k.
  const thresholds = { recommendAt: 150_000, repeatAt: 180_000, lightAt: 200_000, autoAt: 500_000 }

  const low = suggest(150_000, thresholds)
  assert.equal(low.mode, 'light')
  assert.match(low.label, /по-умному/i)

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

test('кнопки (карточка и кольцо) показывают подпись из suggestCompact', () => {
  assert.match(cardSrc, /suggestCompact\(tokens, thresholds\)/)
  assert.match(cardSrc, /\{suggestion\.label\}/)
  assert.doesNotMatch(cardSrc, />\s*Сжать сейчас\s*</)
  assert.match(ringSrc, /suggestCompact\(totalTokens, thresholds\)/)
  assert.match(ringSrc, /\{compactSuggestion\.label\}/)
  assert.doesNotMatch(ringSrc, />\s*Сжать сейчас\s*</)
})

test('кнопка идёт через chat:compactSuggested, а /compact — прежним путём', () => {
  // IPC + preload
  assert.match(ipcSrc, /ipcMain\.handle\('chat:compactSuggested'/)
  assert.match(ipcSrc, /runSuggestedCompact\(\{ store, chatId/)
  assert.match(preloadSrc, /compactSuggested: \(chatId: string\) => ipcRenderer\.invoke\('chat:compactSuggested'/)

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
  assert.match(body, /const needSummary = cleaned \? afterLight >= autoAt : true/)
  // после чистки замер пересчитывается (БД изменилась)
  assert.match(body, /measured: cleaned \? undefined : measured/)
  // отказ резюме не отменяет уже сделанную чистку
  assert.match(body, /if \(cleaned && \(summary\.skipped \|\| summary\.error\)\)/)
  assert.ok(body.indexOf('runLightCompact(') < body.indexOf("args: 'smart'"), 'light идёт до smart')
})

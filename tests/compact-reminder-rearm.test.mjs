/**
 * Напоминание о сжатии не должно возвращаться сразу после сжатия.
 *
 * Симптом: сжали контекст (light + smart), карточка «Контекст заполнен на 14%»
 * тут же снова на экране, кнопка предлагает сжимать то, что только что сжали.
 *
 * Причины (обе закрыты):
 *  1. «пол» контекста после сжатия — системный промпт + схемы тулов + резюме +
 *     свежий хвост — это ~150-160k, а порог рекомендации был 150k. Теперь на
 *     больших окнах рекомендация начинается с 220k (см. smart-compact.test.mjs).
 *  2. snooze просто СТИРАЛСЯ после сжатия (три места в ChatPage). Теперь пишется
 *     mode='compacted' с базой токенов, и карточка перевзводится по приросту.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const require = createRequire(import.meta.url)
const esbuild = require('esbuild')

// ── Фейковый localStorage (snooze живёт там) ────────────────────────────────
const store = new Map()
globalThis.window = {
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: (k) => { store.delete(k) },
  },
}

/**
 * Компилирует настоящий исходник (TS) и подсовывает ему заглушки импортов —
 * так тест гоняет ПРОД-код хука, а не его копию.
 */
function loadModule(rel, stubs) {
  const js = esbuild.transformSync(read(rel), { loader: 'ts', format: 'cjs' }).code
  const mod = { exports: {} }
  const req = (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id]
    throw new Error(`unexpected import "${id}" in ${rel}`)
  }
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', js)(mod, mod.exports, req)
  return mod.exports
}

// 1.1M-окно: 220k / 280k / 200k / 825k (75% окна — полная ступень).
const THRESHOLDS = { recommendAt: 220_000, repeatAt: 280_000, lightAt: 200_000, autoAt: 825_000 }
const thresholds = loadModule('src/renderer/src/utils/compactThresholds.ts', {
  '../../../core/context/contextManager': { getCompactThresholds: () => THRESHOLDS },
})
const { useCompactReminder } = loadModule('src/renderer/src/hooks/useCompactReminder.ts', {
  react: {
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  },
  '../utils/compactThresholds': thresholds,
})

const LIMIT = 1_100_000
const info = (total) => ({ total, limit: LIMIT, percent: (total / LIMIT) * 100 })
const args = (total) => ({
  chatId: 'chat-1',
  info: info(total),
  isIncognito: false,
  running: false,
  queueLength: 0,
  compacting: false,
  smartActive: false,
  settingsRaw: { compactReminders: true },
})
const visibleAt = (total) => useCompactReminder(args(total)).visible

test('прирост для перевзвода: 10% окна, но не меньше 20k', () => {
  assert.equal(thresholds.compactRearmGrowth(1_100_000), 110_000)
  assert.equal(thresholds.compactRearmGrowth(1_000_000), 100_000)
  assert.equal(thresholds.compactRearmGrowth(128_000), 20_000, 'мелкое окно — нижняя граница 20k')
  assert.equal(thresholds.compactRearmGrowth(0), 20_000)
})

test('snooze режима compacted хранит базу токенов', () => {
  thresholds.saveCompactSnooze('chat-x', 'compacted', 151_600)
  const state = thresholds.loadCompactSnooze('chat-x')
  assert.equal(state.mode, 'compacted')
  assert.equal(state.tokens, 151_600)
  // Старые записи без токенов читаются (обратная совместимость формата).
  store.set('syntee.compactSnooze.chat-y', JSON.stringify({ mode: 'repeat', at: 1 }))
  assert.equal(thresholds.loadCompactSnooze('chat-y').tokens, undefined)
  assert.equal(thresholds.loadCompactSnooze('chat-y').mode, 'repeat')
})

test('карточка показывается по порогу рекомендации, пока сжатия не было', () => {
  thresholds.clearCompactSnooze('chat-1')
  assert.equal(visibleAt(200_000), false, 'ниже 220k напоминания нет')
  assert.equal(visibleAt(220_000), true)
})

test('после сжатия карточка молчит до заметного прироста', () => {
  thresholds.saveCompactSnooze('chat-1', 'compacted', 151_600)
  // 151.6k + 110k = 261.6k — раньше этого карточки быть не должно, хотя порог
  // рекомендации (220k) уже давно перейдён.
  assert.equal(visibleAt(230_000), false, 'сразу после сжатия карточка не возвращается')
  assert.equal(visibleAt(261_599), false)
  assert.equal(visibleAt(261_600), true, 'прирост добрал до базы + 10% окна')
})

test('устаревший перевзвод «compacted» без версии игнорируется', () => {
  // Старая логика перевзводила напоминание на каждой лёгкой авто-очистке:
  // в localStorage остался compacted с базой ≈ текущего контекста, из-за чего
  // карточка не показывалась никогда. Такую запись не читаем — карточка
  // возвращается на обычном пороге рекомендации.
  store.set('syntee.compactSnooze.chat-old', JSON.stringify({ mode: 'compacted', at: 1, tokens: 400_000 }))
  assert.equal(thresholds.loadCompactSnooze('chat-old'), null)
  thresholds.clearCompactSnooze('chat-1')
  thresholds.saveCompactSnooze('chat-1', 'compacted', 151_600)
  assert.notEqual(thresholds.loadCompactSnooze('chat-1'), null, 'новая запись читается')
})

test('«✕» и «Позже» работают как раньше', () => {
  thresholds.saveCompactSnooze('chat-1', 'closed')
  assert.equal(visibleAt(600_000), false, 'закрытая карточка молчит до следующего сжатия')

  thresholds.saveCompactSnooze('chat-1', 'repeat')
  assert.equal(visibleAt(220_000), false, 'после «Позже» порог — repeatAt (280k)')
  assert.equal(visibleAt(280_000), true)

  thresholds.clearCompactSnooze('chat-1')
  assert.equal(visibleAt(600_000), true, 'сброс возвращает обычный порог')
})

test('перевзвод wired в ChatPage: полное сжатие пишет compacted, откат — снимает', () => {
  const page = read('src/renderer/src/pages/Chat/ChatPage.tsx')
  // после успешного /compact (только полное — лёгкая очистка порог не двигает)
  assert.match(page, /if \(result\.stats\?\.mode !== 'light'\) \{\s*saveCompactSnooze\(compactChatId, 'compacted', result\.stats\?\.tokensAfter\)/)
  // chat:compacted (любой чат, до проверки «текущий ли он»)
  assert.match(page, /if \(d\.trigger === 'restore'\) clearCompactSnooze\(d\.chatId\)/)
  assert.match(page, /else if \(d\.kind === 'light'\) \{/)
  assert.match(page, /else saveCompactSnooze\(d\.chatId, 'compacted', d\.tokensAfter\)/)
  // в обработчике chat:compact-state snooze больше НЕ стирается
  const stateHandler = page.slice(page.indexOf('api.onCompactState('), page.indexOf('return () => { if (typeof off === \'function\') off() }'))
  assert.doesNotMatch(stateHandler, /clearCompactSnooze/)
  // хук перечитывает snooze после сжатия
  assert.match(page, /compactReminderRefreshRef\.current\?\.\(\)/)
  assert.match(read('src/renderer/src/hooks/useCompactReminder.ts'), /snooze\?\.mode === 'compacted'/)
})

test('лёгкая очистка инструментов НЕ перевзводит напоминание (иначе оно не появляется никогда)', () => {
  const page = read('src/renderer/src/pages/Chat/ChatPage.tsx')
  const handler = page.slice(page.indexOf("window.syntee.on('chat:compacted'"), page.indexOf("window.syntee.on('chat:compact-stream'"))
  assert.ok(handler.length > 0)
  // Ветка light не должна писать 'compacted' с базой tokensAfter: каждый
  // авто-проход сдвигал порог карточки на +10% окна, и она не показывалась.
  const lightBranch = handler.slice(handler.indexOf("else if (d.kind === 'light')"), handler.indexOf("} else saveCompactSnooze("))
  assert.ok(lightBranch.length > 0, 'ветка light присутствует')
  assert.doesNotMatch(lightBranch, /saveCompactSnooze/)
  assert.match(lightBranch, /if \(loadCompactSnooze\(d\.chatId\)\?\.mode === 'closed'\) clearCompactSnooze\(d\.chatId\)/)
})

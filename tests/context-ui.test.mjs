/**
 * UI/renderer: профили автоконтекста, активный бюджет, фактический кэш и
 * напоминания только по явному opt-in. Тесты гоняют настоящие исходники
 * renderer через esbuild с заглушками импортов (Node-модулей в renderer нет).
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

function load(rel, stubs, globals = {}) {
  const js = esbuild.transformSync(read(rel), { loader: rel.endsWith('.tsx') ? 'tsx' : 'ts', format: 'cjs' }).code
  const mod = { exports: {} }
  const req = (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id]
    throw new Error(`unexpected import "${id}" in ${rel}`)
  }
  new Function('module', 'exports', 'require', ...Object.keys(globals), js)(
    mod, mod.exports, req, ...Object.values(globals),
  )
  return mod.exports
}

// ── compactThresholds: новые поля prefs и безопасный дефолт напоминаний ─────
let seenThresholdSettings = null
const thresholds = load('src/renderer/src/utils/compactThresholds.ts', {
  '../../../core/context/contextManager': {
    getCompactThresholds: (windowTokens, settings) => {
      seenThresholdSettings = settings
      return { recommendAt: 100_000, repeatAt: 150_000, lightAt: 120_000, autoAt: 300_000, windowTokens }
    },
  },
})

test('профиль и теневой расчёт читаются из settings с дефолтами balanced/false', () => {
  const defaults = thresholds.readCompactPrefs({})
  assert.equal(defaults.contextProfile, 'balanced')
  assert.equal(defaults.contextShadow, false)
  assert.equal(defaults.compactReminders, false, 'напоминания по умолчанию — явный opt-in')

  const maximum = thresholds.readCompactPrefs({ contextProfile: 'maximum', contextShadow: true, compactReminders: true })
  assert.equal(maximum.contextProfile, 'maximum')
  assert.equal(maximum.contextShadow, true)
  assert.equal(maximum.compactReminders, true)

  const bad = thresholds.readCompactPrefs({ contextProfile: 'turbo', contextShadow: 'yes' })
  assert.equal(bad.contextProfile, 'balanced')
  assert.equal(bad.contextShadow, false)
})

test('getCompactThresholds передаёт профиль, теневой расчёт и ручной порог в core', () => {
  const out = thresholds.getCompactThresholds(1_000_000, {
    contextProfile: 'economy',
    contextShadow: true,
    compactAutoTokens: 250_000,
  })
  assert.equal(out.autoAt, 300_000)
  assert.equal(seenThresholdSettings.contextProfile, 'economy')
  assert.equal(seenThresholdSettings.contextShadow, true)
  assert.equal(seenThresholdSettings.compactAutoTokens, 250_000)
})

// ── contextBudget UI-адаптер ────────────────────────────────────────────────
let budgetCall = null
const budgetModule = load('src/renderer/src/utils/contextBudget.ts', {
  '../../../core/context/contextGovernor': {
    contextBudget: (windowTokens, settings) => {
      budgetCall = { windowTokens, settings }
      if (windowTokens === 7) return { prepare: 1, light: 2, auto: 3, pressure: 4, target: 0, tail: 5, hard: 6 }
      return { prepare: 80_000, light: 120_000, auto: 180_000, pressure: 190_000, target: 200_000, tail: 40_000, hard: 240_000 }
    },
  },
})

test('активный бюджет берётся из contextBudget и не рисуется без окна/target', () => {
  const budget = budgetModule.resolveActiveContextBudget(1_000_000, {
    contextProfile: 'balanced',
    compactRecommendTokens: 90_000,
    compactAutoTokens: 0,
    contextShadow: false,
  })
  assert.deepEqual(budget, {
    prepare: 80_000, light: 120_000, auto: 180_000, pressure: 190_000,
    target: 200_000, tail: 40_000, hard: 240_000,
  })
  assert.deepEqual(budgetCall, {
    windowTokens: 1_000_000,
    settings: { contextProfile: 'balanced', compactRecommendTokens: 90_000, compactAutoTokens: 0, contextShadow: false },
  })
  assert.equal(budgetModule.resolveActiveContextBudget(0, {}), null)
  assert.equal(budgetModule.resolveActiveContextBudget(7, {}), null, 'нулевой target — не выдумываем бюджет')
})

// ── useCompactReminder: нет постоянных напоминаний при smartAutoCompact ─────
const reminderStore = new Map()
globalThis.window = {
  localStorage: {
    getItem: (k) => (reminderStore.has(k) ? reminderStore.get(k) : null),
    setItem: (k, v) => { reminderStore.set(k, String(v)) },
    removeItem: (k) => { reminderStore.delete(k) },
  },
}
const { useCompactReminder } = load('src/renderer/src/hooks/useCompactReminder.ts', {
  react: {
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  },
  '../utils/compactThresholds': thresholds,
})
const reminderInfo = (total) => ({ total, limit: 1_000_000, percent: total / 10_000 })
const reminderArgs = (total, settingsRaw, extra = {}) => ({
  chatId: 'chat-ctx-ui',
  info: reminderInfo(total),
  isIncognito: false,
  running: false,
  queueLength: 0,
  compacting: false,
  smartActive: false,
  settingsRaw,
  ...extra,
})

test('при smartAutoCompact напоминание скрыто, пока нет явного opt-in', () => {
  reminderStore.clear()
  assert.equal(useCompactReminder(reminderArgs(900_000, { smartAutoCompact: true })).visible, false)
  assert.equal(useCompactReminder(reminderArgs(900_000, { smartAutoCompact: true, compactReminders: false })).visible, false)
  // Старый сохранённый дефолт (auto + reminders без профиля) не считается opt-in.
  assert.equal(useCompactReminder(reminderArgs(900_000, { smartAutoCompact: true, compactReminders: true })).visible, false)
  // Явное включение в новой версии (сохранён профиль) — показываем.
  assert.equal(useCompactReminder(reminderArgs(900_000, {
    smartAutoCompact: true, compactReminders: true, contextProfile: 'balanced',
  })).visible, true)
})

test('ручное сжатие и прогресс идущей операции не скрываются', () => {
  reminderStore.clear()
  // Рекомендательный режим: без авто, напоминания явно включены.
  assert.equal(useCompactReminder(reminderArgs(900_000, { smartAutoCompact: false, compactReminders: true })).visible, true)
  // Идущее сжатие (ручное или фоновое) — индикатор работы, а не напоминание.
  assert.equal(useCompactReminder(reminderArgs(10_000, { compactReminders: false }, { smartActive: true })).visible, true)
  assert.equal(useCompactReminder(reminderArgs(10_000, { compactReminders: false }, { compacting: true })).visible, true)
})

// ── ContextRing: режим, бюджет, фактический кэш и оптимизация ───────────────
test('ContextRing показывает профиль, активный бюджет, кэш и данные оптимизации', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const compactState = load('src/shared/compactState.ts', {})
  let stateIndex = 0
  const states = [true, null, { bottom: 0, left: 0, maxHeight: 320 }, null, false, false, false, true]
  const { default: ContextRing } = load('src/renderer/src/components/ui/ContextRing/ContextRing.tsx', {
    react: {
      useState: initial => [states[stateIndex++] ?? initial, () => {}],
      useRef: current => ({ current }),
      useEffect: () => {},
    },
    'react-dom': { createPortal: children => children },
    'framer-motion': {
      motion: { div: ({ children, id, className, style }) => React.createElement('div', { id, className, style }, children) },
      AnimatePresence: ({ children }) => children,
    },
    '../AppIcon/AppIcon': { default: () => null, __esModule: true },
    '../ContextManager/ContextManager': { default: () => null, __esModule: true },
    '../../../utils/popupAnchor': {},
    '../../../utils/contextInspectorActions': { openContextInspector: () => {} },
    '../../../utils/compactThresholds': {
      CONTEXT_PROFILE_LABELS: thresholds.CONTEXT_PROFILE_LABELS,
      CONTEXT_PROFILE_HINTS: thresholds.CONTEXT_PROFILE_HINTS,
      readCompactPrefs: () => ({
        smartAutoCompact: true,
        compactReminders: false,
        showCompactResult: true,
        compactRelevance: true,
        compactRecommendTokens: 0,
        compactAutoTokens: 0,
        contextProfile: 'maximum',
        contextShadow: true,
      }),
      getCompactThresholds: () => ({ recommendAt: 100_000, repeatAt: 150_000, lightAt: 120_000, autoAt: 300_000 }),
      suggestCompact: () => ({ mode: 'light', label: 'Очистить инструменты', hint: '' }),
    },
    '../../../store/settings.store': {
      useSettingsStore: Object.assign(
        selector => selector({ settings: { contextSettings: {} } }),
        { getState: () => ({ settings: { contextSettings: {} }, set: () => {} }) },
      ),
    },
    '../SmartReviewNote': { default: () => null, __esModule: true },
    './ContextRing.css': {},
    '../../../../../shared/compactState': compactState,
  }, { document: { body: {} }, React })
  const markup = renderToStaticMarkup(React.createElement(ContextRing, {
    contextBudget: { prepare: 80_000, light: 120_000, auto: 180_000, pressure: 190_000, target: 300_000, tail: 40_000, hard: 240_000 },
    compactSessionStats: { count: 2, totalTokensSaved: 8_000 },
    cleanupPreview: {
      janitorEnabled: true, available: true, actions: 2, estimatedSavings: 1_500,
      scannedMessages: 4, byKind: { dedup: 1, reread: 1, stale: 0 }, ts: 1,
    },
    info: {
      total: 50_000, limit: 1_000_000, percent: 5, modelId: 'audit', source: 'real',
      breakdown: { cacheReadTokens: 12_000, cacheWriteTokens: 3_000 },
      systemPrompt: 10_000, history: 20_000, historyMessages: 2,
      toolCallsTokens: 15_000, toolCallsCount: 1, currentInput: 5_000, reserved: 0,
      pricing: null, estimatedCostCents: 10, sessionCostCents: null, lastRequestCostCents: null,
      sessionRequests: 1, sessionUnpricedRequests: 0, sessionIncludesAuxiliary: false,
    },
  }))
  assert.match(markup, /Максимальный контекст/)
  assert.match(markup, /Бюджет 300(?:\.0)?k tok/)
  assert.match(markup, /теневой расчёт/)
  assert.match(markup, /ctx-profile-switch is-open/)
  assert.match(markup, /aria-expanded="true"/)
  assert.match(markup, />Эконом<\/button>/)
  assert.match(markup, />Баланс<\/button>/)
  assert.match(markup, />Максимум<\/button>/)
  assert.match(markup, /class="ctx-profile-option is-active"[^>]*title="Максимальный контекст"/)
  assert.match(markup, /Дольше сохраняет историю дословно/)
  assert.match(markup, /Кэш 24%/)
  assert.match(markup, /↓ 12(?:\.0)?k/)
  assert.match(markup, /↑ 3(?:\.0)?k/)
  assert.match(markup, /Готово к очистке: <strong>2<\/strong>/)
  assert.match(markup, /Сжатий: <strong>2<\/strong>/)
  // Скрытая рекомендация при авто без opt-in не должна показывать «Рекомендация».
  assert.doesNotMatch(markup, /ctx-step-label">Напоминание/)
})


// ── ContextRing: восстановление после сжатия ───────────────────────────────
function renderRingWithContinuity(infoContinuity, extraStates = []) {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const compactState = load('src/shared/compactState.ts', {})
  let stateIndex = 0
  const states = [true, null, { bottom: 0, left: 0, maxHeight: 320 }, null, false, false, false, true, ...extraStates]
  const { default: ContextRing } = load('src/renderer/src/components/ui/ContextRing/ContextRing.tsx', {
    react: {
      useState: initial => [states[stateIndex++] ?? initial, () => {}],
      useRef: current => ({ current }),
      useEffect: () => {},
    },
    'react-dom': { createPortal: children => children },
    'framer-motion': {
      motion: { div: ({ children, id, className, style }) => React.createElement('div', { id, className, style }, children) },
      AnimatePresence: ({ children }) => children,
    },
    '../AppIcon/AppIcon': { default: () => null, __esModule: true },
    '../ContextManager/ContextManager': { default: () => null, __esModule: true },
    '../../../utils/popupAnchor': {},
    '../../../utils/contextInspectorActions': { openContextInspector: () => {} },
    '../../../utils/compactThresholds': {
      CONTEXT_PROFILE_LABELS: thresholds.CONTEXT_PROFILE_LABELS,
      CONTEXT_PROFILE_HINTS: thresholds.CONTEXT_PROFILE_HINTS,
      readCompactPrefs: () => ({
        smartAutoCompact: true, compactReminders: false, showCompactResult: true,
        compactRelevance: true, compactRecommendTokens: 0, compactAutoTokens: 0,
        contextProfile: 'balanced', contextShadow: false,
      }),
      getCompactThresholds: () => ({ recommendAt: 0, repeatAt: 0, lightAt: 0, autoAt: 0 }),
      suggestCompact: () => ({ mode: 'light', label: 'Очистить', hint: '' }),
    },
    '../../../store/settings.store': {
      useSettingsStore: Object.assign(
        selector => selector({ settings: { contextSettings: {} } }),
        { getState: () => ({ settings: { contextSettings: {} }, set: () => {} }) },
      ),
    },
    '../SmartReviewNote': { default: () => null, __esModule: true },
    './ContextRing.css': {},
    '../../../../../shared/compactState': compactState,
  }, { document: { body: {} }, React })
  const info = {
    total: 50_000, limit: 1_000_000, percent: 5, modelId: 'audit', source: 'real',
    breakdown: {}, systemPrompt: 10_000, history: 20_000, historyMessages: 2,
    toolCallsTokens: 15_000, toolCallsCount: 1, currentInput: 5_000, reserved: 0,
    pricing: null, estimatedCostCents: null, sessionCostCents: null, lastRequestCostCents: null,
    sessionRequests: 1, sessionUnpricedRequests: 0, sessionIncludesAuxiliary: false,
    continuity: infoContinuity,
  }
  return renderToStaticMarkup(React.createElement(ContextRing, { info }))
}

test('ContextRing скрывает показатели восстановления, если статистики нет', () => {
  const markup = renderRingWithContinuity(undefined)
  assert.doesNotMatch(markup, /После сжатия/)
  assert.doesNotMatch(markup, /Рабочий набор/)
  // Пустые/нулевые samples также не показываем.
  assert.doesNotMatch(renderRingWithContinuity({ fragments: 0, files: 0, tokens: 0, rereadTokens: 0, rereadCount: 0, steps: 0, samples: 0 }), /После сжатия/)
})

test('ContextRing показывает компактные раскрываемые показатели восстановления', () => {
  const markup = renderRingWithContinuity({
    fragments: 7, files: 3, tokens: 12_000, rereadTokens: 2_500,
    rereadCount: 4, steps: 5, samples: 2, timeToProgressMs: 800,
  }, [true])
  assert.match(markup, /После сжатия/)
  assert.match(markup, /сжатий: 2/)
  assert.match(markup, /Рабочий набор: <strong>7<\/strong> фрагм\./)
  assert.match(markup, /<strong>3<\/strong> файл\./)
  assert.match(markup, /12(?:[.,]0)?k/)
  assert.match(markup, /aria-expanded="true"/)
  assert.match(markup, /aria-controls="ctx-continuity-details"/)
  assert.match(markup, /ctx-continuity-details is-open/)
  assert.match(markup, /Повторные чтения: <strong>4<\/strong>/)
  assert.match(markup, /2(?:[.,]5)?k/)
  assert.match(markup, /До прогресса: <strong>5<\/strong> шаг\./)
  assert.match(markup, /(?:0[.,]8)\s*<\/strong>\s*с/)
  assert.match(markup, /не оценка экономии/)
  assert.doesNotMatch(markup, /\$|₽|руб|сэконом/i)
})

test('settings: профиль и теневой расчёт присутствуют в UI и поиске настроек', () => {
  const tab = read('src/renderer/src/components/settings/ContextSettingsTab/ContextSettingsTab.tsx')
  assert.match(tab, /id="ctx-contextProfile"/)
  assert.match(tab, /id="ctx-contextShadow"/)
  assert.match(tab, /value: 'economy'/)
  assert.match(tab, /value: 'balanced'/)
  assert.match(tab, /value: 'maximum'/)
  assert.match(tab, /upd\(\{ contextProfile:/)
  assert.match(tab, /upd\(\{ contextShadow: v \}\)/)
  const page = read('src/renderer/src/pages/Settings/SettingsPage.tsx')
  assert.match(page, /id: 'ctx-contextProfile'/)
  assert.match(page, /id: 'ctx-contextShadow'/)
})

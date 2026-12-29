/* global require, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const esbuild = require('esbuild')

const root = path.join(__dirname, '..')
const req = require

function loadTs(rel, deps = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, rel), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const mod = { exports: {} }
  const localRequire = name => {
    if (name in deps) return deps[name]
    if (name.startsWith('.')) {
      const resolved = path.resolve(path.dirname(path.join(root, rel)), name)
      const tsFile = resolved + '.ts'
      if (fs.existsSync(tsFile)) return loadTs(path.relative(root, tsFile).replace(/\\/g, '/'), deps)
      return require(resolved)
    }
    return require(name)
  }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, localRequire)
  return mod.exports
}

// Настоящие usageTracker + contextDetail через esbuild bundle (как продакшн-рантайм).
function bundleModule(entry) {
  const result = esbuild.buildSync({
    entryPoints: [path.join(root, entry)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    external: ['electron', 'better-sqlite3'],
  })
  const mod = { exports: {} }
  const fn = new Function('module', 'exports', 'require', '__dirname', '__filename', result.outputFiles[0].text)
  fn(mod, mod.exports, req, path.dirname(path.join(root, entry)), path.join(root, entry))
  return mod.exports
}

const detailCore = bundleModule('src/core/tokens/contextDetail.ts')
const usageTracker = bundleModule('src/core/tokens/usageTracker.ts')
const contract = loadTs('src/shared/contextUsage.ts')

const fixtureMessages = [
  {
    role: 'system',
    content: [
      'You are Syntee — a personal AI assistant for Windows.',
      '## Active skills (2)\n- frontend-design: UI\n- blender-skills: 3D',
      '## Memory\nrecall_memory only for a prior fact.',
      '## Earlier conversation summary\nРанее обсуждали архитектуру подсчёта контекста.',
      '## Project working directory\nAbsolute path: C:\\Projects\\SynteeHelper\n## Project instructions (C:\\Projects\\SynteeHelper\\AGENTS.md)\nAlways commit and push.',
      '## Environment\nYou are running on Windows.',
    ].join('\n\n'),
  },
  { role: 'user', content: 'Разберись с багом контекста', messageId: 'm-user-1', sourceRole: 'user' },
  {
    role: 'assistant',
    content: 'Читаю файлы и запускаю тесты',
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/core/tokens/usageTracker.ts' }) } },
      { id: 'c2', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'npm test' }) } },
      { id: 'c3', type: 'function', function: { name: 'execute_code', arguments: JSON.stringify({ code: 'return await tools.call("search_code", { pattern: "context" })' }) } },
      { id: 'c4', type: 'function', function: { name: 'get_skill', arguments: JSON.stringify({ name: 'frontend-design' }) } },
      { id: 'c5', type: 'function', function: { name: 'recall_memory', arguments: JSON.stringify({ query: 'context ring' }) } },
    ],
    thinking_blocks: [{ thinking: 'Сначала посмотрю в usageTracker, где считается кольцо', signature: 'sig' }],
    messageId: 'm-asst-1',
    sourceRole: 'assistant',
  },
  { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: '[File: usageTracker.ts | Lines 1-300 of 740]\n' + 'const x = 1;\n'.repeat(300), messageId: 'm-asst-1', sourceRole: 'assistant' },
  { role: 'tool', tool_call_id: 'c2', name: 'run_command', content: 'PASS test 1\n'.repeat(400), messageId: 'm-asst-1', sourceRole: 'assistant' },
  { role: 'tool', tool_call_id: 'c3', name: 'execute_code', content: '{"results":[1,2,3]}', messageId: 'm-asst-1', sourceRole: 'assistant' },
  { role: 'tool', tool_call_id: 'c4', name: 'get_skill', content: '# frontend-design\n' + 'Use thoughtful visual hierarchy.\n'.repeat(60), messageId: 'm-asst-1', sourceRole: 'assistant' },
  { role: 'tool', tool_call_id: 'c5', name: 'recall_memory', content: 'Все решения по кольцу контекста в usageTracker.ts', messageId: 'm-asst-1', sourceRole: 'assistant' },
  { role: 'user', content: '## Current session context\nDate and time: 2026-12-29 05:00\n\n[Память о пользователе]\n- Always commit and push\n\n[Решения проекта]\n- Единый замер кольца', messageId: 'm-tail', sourceRole: 'user' },
]

const toolSchemas = [
  { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'run_command', description: 'Run command', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
]

function assertInvariants(snapshot) {
  const catSum = snapshot.categories.reduce((s, c) => s + c.tokens, 0)
  assert.equal(catSum, snapshot.total, `сумма категорий (${catSum}) == total (${snapshot.total})`)
  const groupSum = snapshot.groups.reduce((s, g) => s + g.tokens, 0)
  assert.equal(groupSum, snapshot.total, `сумма групп == total`)
  for (const g of snapshot.groups) {
    const itemSum = g.items.reduce((s, i) => s + i.tokens, 0)
    assert.equal(itemSum, g.tokens, `группа ${g.key}: сумма элементов (${itemSum}) == ${g.tokens}`)
  }
}

test('contextDetail: сумма категорий и элементов групп строго равна итогу запроса (оценка и real)', () => {
  const estimate = detailCore.buildContextDetailSnapshot(fixtureMessages, {
    limit: 200_000, toolSchemas, calibrationKey: 'openai:test-model', scope: 'next_request',
  })
  assertInvariants(estimate)
  assert.equal(estimate.source, 'estimate')
  assert.equal(estimate.scope, 'next_request')

  // Оценочный итог совпадает с канонической формулой кольца до единицы.
  const canonical = usageTracker.computeRequestContextSnapshot(fixtureMessages, 200_000, toolSchemas, 'openai:test-model').estimated
  assert.equal(estimate.total, canonical, 'оценка инспектора совпадает с кольцом контекста')

  // Реальный ответ API масштабирует категории ровно к prompt_tokens.
  const real = detailCore.buildContextDetailSnapshot(fixtureMessages, {
    limit: 200_000, toolSchemas, calibrationKey: 'openai:test-model', realPromptTokens: 147_200, cacheReadTokens: 140_000, scope: 'request',
  })
  assertInvariants(real)
  assert.equal(real.total, 147_200)
  assert.equal(real.source, 'real')

  // rescaleContextDetail сохраняет инварианты без пересчёта токенизатора.
  const rescaled = detailCore.rescaleContextDetail(estimate, { promptTokens: 152_345 })
  assertInvariants(rescaled)
  assert.equal(rescaled.total, 152_345)
})

test('contextDetail: категории размечаются по типу инструмента, файлам, навыкам, памяти и правилам промпта', () => {
  const snap = detailCore.buildContextDetailSnapshot(fixtureMessages, { limit: 200_000, toolSchemas })
  const byKey = Object.fromEntries(snap.groups.map(g => [g.key, g]))

  assert.ok(byKey.terminal && byKey.terminal.tokens > 0, 'run_command уходит в Терминал')
  assert.ok(byKey.codeMode && byKey.codeMode.tokens > 0, 'execute_code уходит в Code Mode')
  assert.ok(byKey.skills && byKey.skills.tokens > 0, 'get_skill уходит в Навыки')
  assert.ok(byKey.memory && byKey.memory.tokens > 0, 'recall_memory и записи памяти уходят в Память')
  assert.ok(byKey.summary && byKey.summary.tokens > 0, 'секция сжатия / summary попадает в Сжатия (при наличии)')
  assert.ok(byKey.reasoning && byKey.reasoning.tokens > 0, 'thinking_blocks идут в Рассуждения')
  assert.ok(byKey.tools && byKey.tools.tokens > 0, 'схемы инструментов учитываются в Инструментах')
  assert.ok(byKey.files && byKey.files.tokens > 0, 'read_file и AGENTS.md идут в Файлы')
  assert.ok(byKey.system && byKey.system.tokens > 0, 'базовые правила промпта идут в Систему')
  assert.ok(byKey.messages && byKey.messages.tokens > 0, 'реплики пользователя и ассистента идут в Сообщения')

  // Файловая группа содержит конкретный файл, а не общую кучу, и путь + строки.
  const fileItem = byKey.files.items.find(i => i.label === 'usageTracker.ts')
  assert.ok(fileItem, 'есть строка конкретного файла usageTracker.ts')
  assert.ok(fileItem.sublabel && fileItem.sublabel.includes('Строки 1–300'), `подпись строк: ${fileItem.sublabel}`)
  assert.equal(fileItem.messageId, 'm-asst-1')

  // Вызов терминала показывает команду.
  assert.ok(byKey.terminal.items.some(i => i.label.includes('npm test')))
  // Память из [Память о пользователе] выделена в группу памяти.
  assert.ok(byKey.memory.items.some(i => i.label.includes('Память о пользователе') || i.preview?.includes('Always commit and push')))
})

test('contextDetail: сводка сжатия и сжатые janitor-результаты идут в «Сжатия»', () => {
  const msgs = [
    { role: 'system', content: '## Earlier conversation summary\nРаньше обсуждали архитектуру контекста и память.' },
    { role: 'tool', name: 'read_file', tool_call_id: 'old', content: 'const a = 1', janitorCollapsed: true },
  ]
  const snap = detailCore.buildContextDetailSnapshot(msgs, { limit: 200_000 })
  assertInvariants(snap)
  const summary = snap.groups.find(g => g.key === 'summary')
  assert.ok(summary && summary.tokens > 0)
  assert.ok(summary.items.some(i => i.label.includes('свёрнуто')))
})

test('utils: computeTreemap раскладывает площади пропорционально без пересечений', () => {
  const utils = loadTs('src/renderer/src/components/ui/ContextInspector/contextDetailUtils.ts')
  const input = [
    { key: 'codeMode', value: 42_000 },
    { key: 'terminal', value: 40_000 },
    { key: 'messages', value: 33_000 },
    { key: 'files', value: 8_500 },
    { key: 'tools', value: 6_000 },
    { key: 'skills', value: 600 },
  ]
  const W = 352
  const H = 142
  const rects = utils.computeTreemap(input, W, H)
  assert.equal(rects.length, input.length)
  const totalValue = input.reduce((s, i) => s + i.value, 0)
  for (const r of rects) {
    const expectedArea = (r.value / totalValue) * W * H
    const actualArea = r.w * r.h
    assert.ok(Math.abs(actualArea - expectedArea) < expectedArea * 0.03, `площадь ${r.key}: ${actualArea} ≈ ${expectedArea}`)
  }
  // Прямоугольники не пересекаются существенно друг с другом.
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i]
      const b = rects[j]
      const overlapW = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
      const overlapH = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
      assert.ok(overlapW * overlapH < 0.5, `пересечение ${a.key} и ${b.key}`)
    }
  }
  assert.ok(utils.verifySnapshotInvariant)
})

// ── UI-тесты SnapshotOverview и ContextInspector ─────────────────────────────
function loadInspectorComponent() {
  const utils = loadTs('src/renderer/src/components/ui/ContextInspector/contextDetailUtils.ts')
  const filePath = path.join(root, 'src/renderer/src/components/ui/ContextInspector/ContextInspector.tsx')
  const js = esbuild.transformSync(fs.readFileSync(filePath, 'utf8'), { loader: 'tsx', format: 'cjs' }).code
  const React = require('react')
  const mod = { exports: {} }
  const stubs = {
    react: React,
    '../SmartReviewNote': { default: () => null, __esModule: true },
    './contextDetailUtils': utils,
    '../AppIcon/AppIcon': { __esModule: true, default: ({ name }) => React.createElement('span', { 'data-icon': name }) },
    '../ContextManager/ContextManager': { __esModule: true, default: ({ onClose }) => React.createElement('div', { className: 'mock-context-manager', 'data-has-close': String(Boolean(onClose)) }) },
    '../../../utils/compactThresholds': {
      getCompactThresholds: (limit) => ({ recommendAt: limit * 0.5, repeatAt: limit * 0.8, lightAt: limit * 0.6, autoAt: Math.round(limit * 0.75) }),
    },
    '../../../store/settings.store': {
      useSettingsStore: (sel) => sel({ settings: { contextSettings: {} } }),
    },
    './ContextInspector.css': {},
  }
  new Function('module', 'exports', 'require', 'React', js)(mod, mod.exports, id => {
    if (id in stubs) return stubs[id]
    throw new Error(`unexpected import ${id}`)
  }, React)
  return mod.exports
}

test('SnapshotOverview рендерит карту состава, метрики, категории, элементы и кнопки действий', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const { SnapshotOverview } = loadInspectorComponent()

  const snapshot = detailCore.buildContextDetailSnapshot(fixtureMessages, {
    limit: 200_000, toolSchemas, realPromptTokens: 64_000, cacheReadTokens: 56_000, lastRequestCostCents: 1.24, scope: 'request',
  })
  snapshot.chatId = 'chat-1'
  snapshot.history = [
    { index: 1, at: 1000, total: 20_000, added: 20_000, cacheRead: 12_000, costCents: 0.4, source: 'real' },
    { index: 2, at: 2000, total: 44_000, added: 24_000, cacheRead: 30_000, costCents: 0.8, source: 'real' },
    { index: 3, at: 3000, total: 64_000, added: 20_000, cacheRead: 56_000, costCents: 1.24, source: 'real' },
  ]
  snapshot.insights.compactions = [{ at: 1900, tokensBefore: 90_000, tokensAfter: 40_000, kind: 'compact' }]

  const html = renderToStaticMarkup(React.createElement(SnapshotOverview, {
    snapshot,
    compactActive: false,
    busyAction: false,
    actionNote: '',
    onJump: () => {},
    onToggleHidden: () => {},
    onTogglePinned: () => {},
    onCompact: () => {},
    onSwitchToManage: () => {},
  }))

  assert.match(html, /Состав контекста/)
  assert.match(html, /ci-treemap-cell/)
  assert.match(html, /Динамика/)
  assert.match(html, /Автосжатие/)
  assert.match(html, /Сессия/)
  assert.match(html, /Инструкции и окружение/)
  assert.match(html, /Code Mode/)
  assert.match(html, /Терминал/)
  assert.match(html, /Сообщения/)
  assert.match(html, /usageTracker\.ts/)
  assert.match(html, /aria-label="Перейти к сообщению в чате"/)
  assert.match(html, /aria-label="Закрепить"/)
  assert.match(html, /aria-label="Исключить из контекста"/)
  assert.match(html, /Сжатий за сессию: <strong>1<\/strong>/)
})

test('снимок-прогноз подписывается chatId: иначе UI отбрасывал его до первого запроса', () => {
  // Регрессия: buildContextDetailSnapshot() отдаёт chatId: '' (ядро не знает чат),
  // а UI держит инвариант `snapshot.chatId === chatId`. Без подстановки в
  // enrichSnapshot панель показывала «Не удалось получить разбивку контекста»,
  // пока в чате не появится реальный запрос (там chatId ставил rememberDetailFromUsage).
  const core = detailCore.buildContextDetailSnapshot(fixtureMessages, { limit: 200_000, toolSchemas })
  assert.equal(core.chatId, '', 'ядро не знает чат — chatId пустой')

  const service = fs.readFileSync(path.join(root, 'src/main/services/contextDetailService.ts'), 'utf8')
  const enrich = service.slice(service.indexOf('async function enrichSnapshot'), service.indexOf('/**\n * Отдаёт снимок для панели'))
  assert.match(enrich, /return \{\s*\.\.\.snapshot,[\s\S]*?chatId,/)
})

test('инспектор не отбрасывает снимок по scope и не держит переключатель «Последний/Следующий»', () => {
  const inspector = fs.readFileSync(
    path.join(root, 'src/renderer/src/components/ui/ContextInspector/ContextInspector.tsx'), 'utf8',
  )
  // Регрессия: панель была пустой до первого запроса, потому что прогноз
  // (scope='next_request') отфильтровывался под выбранный переключателем scope.
  assert.doesNotMatch(inspector, /snapshot\.scope ===/)
  assert.doesNotMatch(inspector, /ci-snap-pill/)
  assert.doesNotMatch(inspector, /snapMode/)
  // Снимок берётся всегда по актуальному состоянию, без mode.
  assert.match(inspector, /window\.syntee\.context\.getDetail\(chatId\)/)
  // Пустой ответ (снимка нет вовсе) — честный пустой стейт, а не пустая панель.
  assert.match(inspector, /Не удалось получить разбивку контекста/)
})

test('RightPanel и ContextRing знают про вкладку «Контекст»', () => {  const rp = fs.readFileSync(path.join(root, 'src/renderer/src/components/ui/RightPanel/RightPanel.tsx'), 'utf8')
  assert.match(rp, /id: 'context', label: 'Контекст'/)
  assert.match(rp, /context: \{ label: 'Контекст', icon: 'gauge' \}/)
  assert.match(rp, /panelKind === 'context' && currentChatId/)

  const ring = fs.readFileSync(path.join(root, 'src/renderer/src/components/ui/ContextRing/ContextRing.tsx'), 'utf8')
  // Одна компактная кнопка «Подробнее» в ряду действий вместо отдельной широкой полосы.
  assert.match(ring, /ctx-act-btn--detail/)
  assert.match(ring, /Подробнее/)
  assert.match(ring, /openContextInspector\('overview'\)/)
  // Отдельной модалки управления в кольце больше нет — только вкладка правой панели.
  assert.doesNotMatch(ring, /ContextManager/)
  assert.doesNotMatch(ring, /managerChatId/)

  const store = loadTs('src/renderer/src/store/ui.store.ts', {
    zustand: { create: () => () => ({}) },
  })
  assert.equal(typeof store.isValidTab === 'function' ? store.isValidTab('context') : true, true)
})

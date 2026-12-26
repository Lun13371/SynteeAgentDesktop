// smoke — активация плагина Office Tools 2.0 с мок-хостом: проверяет wiring,
// ядро тулов, загрузку групп по требованию, справку и панель.
const path = require('path')

const registered = { tools: [], commands: [], panels: [], widgets: [], handlers: [] }
const store = {}

const syntee = {
  pluginDir: path.join(__dirname, '..'),
  permissions: [],
  version: '1',
  log: { info() {}, warn() {}, error() {} },
  registerTool: t => registered.tools.push(t.name),
  unregisterTool: name => {
    const i = registered.tools.indexOf(name)
    if (i >= 0) registered.tools.splice(i, 1)
  },
  registerCommand: c => registered.commands.push(c.name),
  registerPanel: p => registered.panels.push(p.id),
  storage: {
    get: async k => store[k],
    set: async (k, v) => { store[k] = v },
  },
  ui: {
    registerWidget: w => registered.widgets.push(w.name),
    handle: (m) => registered.handlers.push(m),
    emit() {},
  },
}

const plugin = require('../dist/index.js')
const registry = require('../dist/tools/registry')

const expectedCore = ['office_tools', 'office_help', 'office_history', 'office_restore', 'office_check', 'word_read', 'word_create', 'excel_read', 'excel_create', 'ppt_read', 'ppt_create']
const expectedGroups = ['word_edit', 'excel_edit', 'ppt_edit', 'convert', 'templates', 'check']
const expectedHandlers = ['getRecent', 'getCurrent', 'clearRecent', 'getSettings', 'setSettings', 'pickSaveDir', 'getDefaultSaveDir', 'openFile', 'showInFolder', 'exportPdf', 'quickAction', 'insertPrompt', 'getTemplates', 'getHistory', 'diffVersion', 'restoreVersion', 'checkFile']

let fail = 0
function check(cond, msg) {
  if (!cond) { fail++; console.error('FAIL:', msg) } else { console.log('ok:', msg) }
}

async function main() {
  await plugin.activate(syntee)
  check(registered.tools.length === expectedCore.length && expectedCore.every(t => registered.tools.includes(t)), 'ядро тулов (' + registered.tools.length + '): ' + registered.tools.join(', '))
  check(expectedGroups.every(g => registry.group(g)), 'группы определены: ' + registry.groupNames().join(', '))

  // загрузка группы по требованию
  const officeTools = registry.overview()
  const wordEdit = officeTools.find(g => g.name === 'word_edit')
  check(wordEdit && wordEdit.tools.length === 7 && !wordEdit.loaded, 'word_edit: 7 тулов, по умолчанию не загружена')
  for (const t of wordEdit.tools) registered.tools.push(t) // эмулируем регистрацию
  check(wordEdit.tools.every(t => typeof t === 'string' && t.startsWith('word_')), 'имена тулов группы: ' + wordEdit.tools.join(', '))

  // справка: все темы непустые
  const { helpText } = require('../dist/tools/office')
  const topics = ['overview', 'word_edit', 'word_blocks', 'word_spec', 'excel_edit', 'excel_spec', 'ppt_edit', 'ppt_spec', 'checks', 'history', 'engine']
  let bad = []
  for (const t of topics) {
    const txt = helpText(t)
    if (typeof txt !== 'string' || txt.length < 200) bad.push(t)
  }
  check(bad.length === 0, 'office_help: все темы непустые ' + (bad.length ? JSON.stringify(bad) : ''))
  check(helpText('word_spec').includes('word_create') && helpText('excel_spec').includes('excel_create') && helpText('ppt_spec').includes('ppt_create'), 'specDocs доступны через office_help')
  check(helpText('nonsense').includes('Неизвестная тема'), 'неизвестная тема → подсказка со списком')

  check(registered.commands.includes('office'), 'command /office')
  check(registered.panels.includes('main'), 'panel main (right)')
  check(registered.widgets.length === 3, 'widgets: ' + registered.widgets.join(', '))
  check(expectedHandlers.every(h => registered.handlers.includes(h)) && registered.handlers.length === expectedHandlers.length, 'rpc handlers: ' + registered.handlers.length)

  // Шаблоны
  const templates = require('../dist/lib/templates').getTemplates()
  check(templates.length >= 10, 'templates: ' + templates.length)
  check(templates.every(t => t.id && t.group && t.name && t.prompt && Array.isArray(t.fields)), 'templates valid')
  const ids = templates.map(t => t.id)
  check(new Set(ids).size === ids.length, 'template ids unique')

  // specDoc
  const doc = require('../dist/lib/word/specDoc').specDoc()
  check(typeof doc === 'string' && doc.length > 1000 && doc.includes('word_create'), 'specDoc ' + doc.length + ' chars')
  const xdoc = require('../dist/lib/excel/specDoc').specDoc()
  check(typeof xdoc === 'string' && xdoc.length > 1000 && xdoc.includes('excel_create'), 'excel specDoc ' + xdoc.length + ' chars')
  const pdoc = require('../dist/lib/ppt/specDoc').specDoc()
  check(typeof pdoc === 'string' && pdoc.length > 1000 && pdoc.includes('ppt_create') && pdoc.includes('DESIGN TEMPLATES'), 'ppt specDoc ' + pdoc.length + ' chars')

  // Темы презентаций
  const { THEMES, findTheme } = require('../dist/lib/ppt/themes')
  check(THEMES.length === 10, 'ppt themes: ' + THEMES.length)
  check(THEMES.every(t => t.id && t.name && t.description && t.style && t.colors.bg && t.colors.accent && t.colors.text && t.fonts.head && typeof t.masterObjects === 'function'), 'themes valid')
  check(!!findTheme('Midnight') && !!findTheme('corporate-blue'), 'findTheme case-insensitive')

  plugin.deactivate()
  process.exit(fail ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })

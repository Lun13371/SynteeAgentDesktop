// tools.test.js — сквозная проверка тулов Office Tools 2.0 через мок-хост:
// ядро → загрузка групп → правка docx/xlsx/pptx → история → откат → проверки.
// Запуск: node test/tools.test.js (cwd = папка плагина)

const fs = require('fs')
const os = require('os')
const path = require('path')

const TMP = path.join(os.tmpdir(), 'office-tools-tools-test')
fs.rmSync(TMP, { recursive: true, force: true })
fs.mkdirSync(TMP, { recursive: true })
// история версий должна писаться в тестовую папку, а не в профиль пользователя
process.env.LOCALAPPDATA = path.join(TMP, 'localappdata')

const store = {}
const tools = new Map()
const syntee = {
  pluginDir: path.join(__dirname, '..'),
  permissions: [],
  version: '1',
  log: { info() {}, warn() {}, error() {} },
  registerTool: d => tools.set(d.name, d),
  unregisterTool: n => tools.delete(n),
  registerCommand() {},
  registerPanel() {},
  storage: { get: async k => store[k], set: async (k, v) => { store[k] = v } },
  fs: {
    stat: async p => ({ exists: fs.existsSync(p), size: fs.existsSync(p) ? fs.statSync(p).size : 0 }),
    readFile: async (p, o) => {
      const b = fs.readFileSync(p)
      return o && o.encoding === 'base64' ? b.toString('base64') : b.toString('utf8')
    },
    writeFile: async (p, data, o) => {
      fs.writeFileSync(p, o && o.encoding === 'base64' ? Buffer.from(data, 'base64') : Buffer.from(String(data)))
    },
    pickDir: async () => null,
  },
  ui: { emit() {}, handle() {}, registerWidget() {} },
  chat: { send: async () => {} },
}

let failures = 0
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name)
  else { failures++; console.error('  FAIL ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra).slice(0, 400) : '')) }
}

async function call(name, args) {
  const t = tools.get(name)
  if (!t) throw new Error('Тул не зарегистрирован: ' + name)
  return t.handler(args || {})
}

function jsonOf(str) {
  const i = str.indexOf('\n\nДальше:')
  return JSON.parse(i >= 0 ? str.slice(0, i) : str)
}

async function main() {
  const plugin = require('../dist/index.js')
  await plugin.activate(syntee)
  const { buildDocument } = require('../dist/lib/word/spec')

  console.log('[1] ядро и загрузка групп по требованию')
  check('ядро: office_tools + чтение/создание', ['office_tools', 'office_help', 'word_read', 'word_create', 'excel_read', 'ppt_read'].every(t => tools.has(t)), [...tools.keys()])
  check('word_edit по умолчанию не загружена', !tools.has('word_replace'))
  const list = JSON.parse(await call('office_tools', {}))
  check('office_tools { } перечисляет группы', list.groups.length === 6 && list.groups.some(g => g.name === 'word_edit' && g.loaded === false), list.groups.map(g => g.name))
  const loaded = JSON.parse(await call('office_tools', { load: ['word_edit'] }))
  check('office_tools {load:["word_edit"]} добавил 7 тулов', loaded.added_tools.length === 7 && tools.has('word_replace'), loaded.added_tools)
  check('загрузка запомнена в storage', Array.isArray(store.loadedGroups) && store.loadedGroups.includes('word_edit'), store.loadedGroups)
  await call('office_tools', { load: ['excel_edit', 'ppt_edit'] })
  check('excel_edit и ppt_edit загружены', tools.has('excel_cells') && tools.has('ppt_text'))

  console.log('[2] Word: чтение → правки → проверка')
  const docPath = path.join(TMP, 'tool-word.docx')
  const built = await buildDocument({
    page: { margins: { top: 2, right: 1.5, bottom: 2, left: 3 } },
    content: [
      { type: 'heading', level: 1, text: 'Введение' },
      { type: 'paragraph', indent: { firstLine: 0 }, text: 'Первый абзац. В нём есть слово яблоко и ещё текст для проверки длины абзаца без красной строки, чтобы сработала проверка оформления.' },
      { type: 'paragraph', runs: [{ text: 'Студент ' }, { text: 'Иванов', bold: true }] },
      {
        type: 'table', header: true,
        rows: [[{ text: 'Показатель' }, { text: 'Значение' }], [{ text: 'Выручка' }, { text: '15000' }]],
      },
      { type: 'paragraph', text: 'Текст после таблицы.' },
      { type: 'paragraph', text: '' },
      { type: 'paragraph', text: '' },
    ],
  }, {})
  fs.writeFileSync(docPath, built.buffer)

  const outline = jsonOf(await call('word_read', { path: docPath }))
  check('word_read outline: заголовок с id + версия', outline.outline.length === 1 && /^p0-[0-9a-f]{4}$/.test(outline.outline[0].id) && /^[0-9a-f]{12}$/.test(outline.version), outline.outline)
  const blocks = jsonOf(await call('word_read', { path: docPath, mode: 'blocks', count: 50 }))
  check('word_read blocks: 7 блоков, таблица на месте', blocks.total === 7 && blocks.blocks.some(b => b.type === 'table'), blocks.blocks.map(b => b.type))
  const para = blocks.blocks.find(b => /яблоко/.test(b.text))
  const tbl = blocks.blocks.find(b => b.type === 'table')
  const head = blocks.blocks.find(b => b.type === 'heading')

  const rep = await call('word_replace', { path: docPath, edits: [{ find: 'яблоко', replace: 'апельсин', expected: 1 }] })
  check('word_replace: замена выполнена', /заменено 1/.test(rep) && /Версия документа: [0-9a-f]{12}/.test(rep), rep)
  const search = jsonOf(await call('word_read', { path: docPath, mode: 'search', query: 'апельсин' }))
  check('word_read search: находит новый текст', search.total === 1 && /^p1-/.test(search.matches[0].id), search.matches)

  // защита от массовой порчи: expected не совпал → правки не применены
  let err = null
  try { await call('word_replace', { path: docPath, edits: [{ find: 'абзац', replace: 'X', expected: 99 }] }) } catch (e) { err = e.message }
  check('word_replace: expected не совпал → ошибка, файл не тронут', !!err && /ожидалось 99/.test(err), err)
  const afterBad = jsonOf(await call('word_read', { path: docPath, mode: 'search', query: 'Первый абзац' }))
  check('неудачная правка ничего не изменила', afterBad.total === 1)

  const ins = await call('word_insert', { path: docPath, after: para.id, blocks: [{ type: 'paragraph', text: 'Вставленный абзац.' }, { type: 'math', latex: 'E = mc^2' }] })
  check('word_insert: 2 блока вставлены', /insert_blocks: 2 блок/.test(ins), ins)
  const blocks2 = jsonOf(await call('word_read', { path: docPath, mode: 'blocks', count: 50 }))
  check('после вставки блоков 9', blocks2.total === 9, blocks2.total)

  const fmt = await call('word_format', { path: docPath, targets: [head.id], alignment: 'center', textStyle: { bold: true, color: 'C00000' } })
  check('word_format применён', /изменено 1 блок/.test(fmt), fmt)
  const headBlock = jsonOf(await call('word_read', { path: docPath, mode: 'block', id: head.id }))
  check('заголовок стал жирным и красным', headBlock.runs && headBlock.runs[0].props.bold === true && headBlock.runs[0].props.color === 'C00000', headBlock.runs)

  const st = await call('word_style_text', { path: docPath, target: para.id, find: 'Первый', style: { italic: true } })
  check('word_style_text применён', /применено к 1/.test(st), st)

  const tab = await call('word_table', { path: docPath, target: tbl.id, action: 'add_row', cells: ['Итого', '15000'] })
  check('word_table add_row', /table_add_row/.test(tab), tab)
  const tab2 = await call('word_table', { path: docPath, target: tbl.id, action: 'set_cell', row: 0, col: 0, text: 'Наименование' })
  check('word_table set_cell по старому id таблицы (псевдоним)', /table_set_cell/.test(tab2), tab2)

  const lay = await call('word_layout', { path: docPath, footer: { text: 'Отчёт', pageNumber: 'center' }, watermark: { text: 'ЧЕРНОВИК' } })
  check('word_layout: колонтитул + водяной знак', /watermark/.test(lay) && /footer/.test(lay), lay)

  const del = await call('word_delete', { path: docPath, targets: [blocks2.blocks[blocks2.blocks.length - 1].id] })
  check('word_delete удалил блок', /удалено 1 блок/.test(del), del)

  console.log('[3] история версий и откат')
  const hist = JSON.parse(await call('office_history', { path: docPath }))
  check('история: версий накопилось ≥4', hist.versions.length >= 4, hist.versions.length)
  const oldest = hist.versions[hist.versions.length - 1]
  const diff = await call('office_history', { path: docPath, action: 'diff', version: oldest.id })
  check('diff с первой версией показывает изменения', typeof diff === 'string' && diff.length > 0 && /изменен|добавлен|удал/i.test(diff), diff.slice(0, 200))
  const rest = await call('office_restore', { path: docPath, version: oldest.id })
  check('office_restore вернул исходную версию', /восстановлен из версии/.test(rest), rest)
  const restored = jsonOf(await call('word_read', { path: docPath, mode: 'search', query: 'яблоко' }))
  check('после отката снова «яблоко», а не «апельсин»', restored.total === 1, restored)
  const histAfter = JSON.parse(await call('office_history', { path: docPath }))
  check('откат тоже попал в историю', histAfter.versions.length >= hist.versions.length, histAfter.versions.length)

  console.log('[4] office_check')
  const chk = JSON.parse(await call('office_check', { path: docPath }))
  check('найдены пустые абзацы подряд', chk.findings.some(f => f.id === 'empty_paragraphs'), chk.findings.map(f => f.id))
  check('найдены абзацы без красной строки', chk.findings.some(f => f.id === 'first_line_indent'), chk.findings.map(f => f.id))
  check('fixable-находки помечены для автоисправления', chk.findings.filter(f => f.id === 'empty_paragraphs' || f.id === 'first_line_indent').every(f => f.fixable === true))
  const fixed = JSON.parse(await call('office_check', { path: docPath, fix: true }))
  check('fix применил автоисправления', fixed.fixed && fixed.fixed.applied.length >= 1, fixed.fixed)
  const chkAfter = JSON.parse(await call('office_check', { path: docPath }))
  check('после fix пустых абзацев подряд нет', !chkAfter.findings.some(f => f.id === 'empty_paragraphs'), chkAfter.findings.map(f => f.id))

  console.log('[5] Excel: чтение → ячейки → формат')
  const xlsxPath = path.join(TMP, 'tool-book.xlsx')
  const { buildWorkbook } = require('../dist/lib/excel/spec')
  const book = await buildWorkbook({
    sheets: [{
      name: 'Продажи',
      rows: [
        [{ value: 'Товар', style: { font: { bold: true } } }, { value: 'Сумма', style: { font: { bold: true } } }],
        [{ value: 'Яблоки' }, { value: 15000, numFmt: '#,##0' }],
        [{ value: 'Груши' }, { value: 9000, numFmt: '#,##0' }],
        [{ value: 'Итого' }, { formula: 'SUM(B2:B3)', numFmt: '#,##0' }],
      ],
    }],
  })
  fs.writeFileSync(xlsxPath, book.buffer)

  const xmeta = jsonOf(await call('excel_read', { path: xlsxPath, mode: 'meta' }))
  check('excel_read meta: лист «Продажи» + версия', xmeta.sheets[0].name === 'Продажи' && /^[0-9a-f]{12}$/.test(xmeta.version), xmeta.sheets.map(s => s.name))
  const xset = await call('excel_cells', { path: xlsxPath, sheet: 'Продажи', set: [{ ref: 'B2', value: 18000 }] })
  check('excel_cells: значение изменено', /set_cells: 1 яч/.test(xset) && /Версия книги: [0-9a-f]{12}/.test(xset), xset)
  const xraw = await call('excel_read', { path: xlsxPath, sheet: 'Продажи', mode: 'values', range: 'A2:B2' })
  const xvals = JSON.parse(xraw.split('\n').pop())
  check('excel_read values: новое значение в диапазоне', xvals.values[0][1] === 18000, xvals)
  const xfmt = await call('excel_format', { path: xlsxPath, sheet: 'Продажи', cells: [{ range: 'A1:B1', style: { font: { bold: true, color: 'FFFFFF' }, fill: '2F5597' } }] })
  check('excel_format: стиль применён', /set_cell_style/.test(xfmt), xfmt)
  const xfull = jsonOf(await call('excel_read', { path: xlsxPath, sheet: 'Продажи', mode: 'full' }))
  check('формат числа сохранился после правки значения', JSON.stringify(xfull).includes('#,##0') || JSON.stringify(xfull).includes('#,##0'), 'numFmt')
  const xchk = JSON.parse(await call('office_check', { path: xlsxPath }))
  check('office_check по xlsx отработал', Array.isArray(xchk.findings) && xchk.kind === 'xlsx', xchk.kind)

  console.log('[6] PowerPoint: чтение → текст → слайды → объекты')
  const pptxPath = path.join(TMP, 'tool-deck.pptx')
  const { buildPresentation } = require('../dist/lib/ppt/spec')
  const pres = await buildPresentation({
    template: 'corporate-blue',
    slides: [
      { objects: [{ type: 'text', text: 'Отчёт за 2024 год', x: 0.8, y: 0.5, w: 10, h: 1.2, fontSize: 32, bold: true }, { type: 'text', text: 'Итоги квартала', x: 0.8, y: 2, w: 8, h: 3, fontSize: 18 }] },
      { objects: [{ type: 'text', text: 'Второй слайд', x: 1, y: 1, w: 8, h: 2, fontSize: 24 }] },
    ],
  }, {})
  fs.writeFileSync(pptxPath, pres.buffer)

  const ps = jsonOf(await call('ppt_read', { path: pptxPath, mode: 'slides' }))
  check('ppt_read slides: слайды с id объектов', ps.slideCount === 2 && ps.slides[0].shapes.every(s => /^s\d+-\d+-[0-9a-f]{4}$/.test(s.id)), ps.slides[0].shapes.map(s => s.id))
  check('ppt_read: версия файла', /^[0-9a-f]{8,12}$/.test(ps.version), ps.version)
  const pr = await call('ppt_text', { path: pptxPath, ops: [{ action: 'findReplace', find: '2024', replace: '2025' }] })
  check('ppt_text findReplace', /2024/.test(pr) && /2025|замен/i.test(pr), pr)
  const ptxt = jsonOf(await call('ppt_read', { path: pptxPath, mode: 'slides' }))
  check('текст на слайде обновлён', JSON.stringify(ptxt.slides[0]).includes('2025'), JSON.stringify(ptxt.slides[0]).slice(0, 200))
  const pslide = await call('ppt_slide', { path: pptxPath, ops: [{ action: 'duplicate', slide: 1 }, { action: 'move', slide: 2, to: 3 }] })
  check('ppt_slide: дублирование + перемещение', /duplicate|move/.test(pslide), pslide)
  const pmove = await call('ppt_object', { path: pptxPath, ops: [{ action: 'background', slide: 2, color: '1A1A2E' }] })
  check('ppt_object: фон изменён', /set_background/.test(pmove), pmove)
  const pmeta = jsonOf(await call('ppt_read', { path: pptxPath, mode: 'meta' }))
  check('после дублирования 3 слайда', pmeta.slideCount === 3, pmeta.slideCount)
  const pchk = JSON.parse(await call('office_check', { path: pptxPath }))
  check('office_check по pptx отработал', pchk.kind === 'pptx' && Array.isArray(pchk.findings), pchk.kind)

  console.log(failures ? '\nFAILED: ' + failures + ' проверок не прошло' : '\nPASSED: все проверки tools.test.js прошли')
  process.exit(failures ? 1 : 0)
}

main().catch(e => { console.error('TEST ERROR:', e); process.exit(1) })

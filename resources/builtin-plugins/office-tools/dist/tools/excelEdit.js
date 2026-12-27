// excelEdit — группа excel_edit: правка существующего .xlsx по ячейкам, формату и структуре.
// Ячейки и оформление правятся прямо в XML листа (стили, комментарии, диаграммы,
// именованные диапазоны и кэш формул сохраняются). Структурные операции идут
// через пересборку exceljs и отказываются работать, если книга содержит то,
// что пересборка потеряет (диаграммы, рисунки, сводные таблицы).

const state = require('../state')
const recent = require('../lib/recent')
const registry = require('./registry')

/** Имя листа по умолчанию — первый лист книги. */
async function resolveSheet(p, sheet) {
  if (sheet) return sheet
  const { readWorkbook } = require('../lib/excel/read')
  const meta = await readWorkbook(p, { mode: 'meta' })
  const first = (meta.sheets || [])[0]
  if (!first) throw new Error('В книге нет листов')
  return first.name
}

async function runExcel(p, ops, opts) {
  if (!p) throw new Error('path обязателен')
  const api = state.api
  const st = await api.fs.stat(p)
  if (!st.exists) throw new Error('Файл не найден: ' + p)
  const settings = require('../lib/settings')
  const s = await settings.get()
  const editor = require('../lib/excel/edit')
  const res = await editor.applyOps(p, ops, { keepVersions: s.historyKeep, ...(opts || {}) })

  const st2 = await api.fs.stat(p)
  await recent.add({
    path: p,
    kind: 'excel',
    op: 'edit',
    name: p.split(/[\\/]/).pop(),
    size: st2.size,
    stats: res.stats || null,
    preview: res.preview || null,
  })
  return res
}

function formatReport(res) {
  const lines = []
  if (!res.changed) lines.push('Изменений нет — файл не перезаписан.')
  for (const a of res.applied || []) lines.push('• ' + a)
  for (const w of res.warnings || []) lines.push('⚠ ' + w)
  if (res.stats) lines.push('Книга: ' + JSON.stringify(res.stats))
  if (res.version) lines.push('Версия книги: ' + res.version + (res.backup ? ' (предыдущая — в истории: ' + res.backup.id + ')' : ''))
  return lines.join('\n')
}

// ── excel_cells ───────────────────────────────────────────────────────────

async function excelCells(args) {
  const p = args && args.path
  if (!p) throw new Error('path обязателен')
  const sheet = await resolveSheet(p, args.sheet)
  const ops = []

  if (Array.isArray(args.set) && args.set.length) {
    const cells = args.set.map(c => {
      if (!c || !c.ref) throw new Error('set: у каждой ячейки нужен ref (например "B5")')
      const out = { ref: String(c.ref) }
      if (c.value !== undefined) out.value = c.value
      if (c.formula !== undefined) out.formula = String(c.formula).replace(/^=/, '')
      if (c.numFmt !== undefined) out.numFmt = c.numFmt
      if (c.style && typeof c.style === 'object') out.style = c.style
      if (c.hyperlink !== undefined) out.hyperlink = c.hyperlink
      if (out.value === undefined && out.formula === undefined && !out.style && !out.numFmt && !out.hyperlink) {
        throw new Error('set: для ' + c.ref + ' нужно value, formula, style или numFmt')
      }
      return out
    })
    ops.push({ op: 'set_cells', sheet, cells })
  }

  if (args.clear) {
    const clear = typeof args.clear === 'string' ? { range: args.clear } : args.clear
    if (!clear.range) throw new Error('clear: нужен range, например "A2:C10"')
    ops.push({ op: 'clear_cells', sheet, range: String(clear.range), clearStyle: clear.style === true })
  }

  if (args.findReplace) {
    const fr = args.findReplace
    if (!fr.find) throw new Error('findReplace.find обязателен')
    ops.push({ op: 'find_replace', sheet, find: String(fr.find), replace: fr.replace == null ? '' : String(fr.replace), matchCase: !!fr.matchCase, formulas: fr.formulas })
  }

  if (args.comment) {
    if (!args.comment.ref || args.comment.text == null) throw new Error('comment: нужны ref и text')
    ops.push({ op: 'add_comment', sheet, ref: args.comment.ref, text: String(args.comment.text) })
  }
  if (args.removeComment) {
    ops.push({ op: 'remove_comment', sheet, ref: typeof args.removeComment === 'string' ? args.removeComment : args.removeComment.ref })
  }

  if (!ops.length) throw new Error('excel_cells: укажи set, clear, findReplace, comment или removeComment')
  const res = await runExcel(p, ops)
  return formatReport(res)
}

// ── excel_format ──────────────────────────────────────────────────────────

async function excelFormat(args) {
  const p = args && args.path
  if (!p) throw new Error('path обязателен')
  const sheet = await resolveSheet(p, args.sheet)
  const ops = []

  for (const c of Array.isArray(args.cells) ? args.cells : []) {
    const range = c.range || c.ref
    if (!range) throw new Error('cells: у каждого элемента нужен range или ref')
    const op = { op: 'set_cell_style', sheet, range: String(range) }
    if (c.numFmt !== undefined) op.numFmt = c.numFmt
    if (c.style && typeof c.style === 'object') op.style = c.style
    else {
      const st = {}
      for (const k of ['font', 'fill', 'border', 'alignment']) if (c[k] !== undefined) st[k] = c[k]
      if (Object.keys(st).length) op.style = st
    }
    if (!op.style && !op.numFmt) throw new Error('cells: для ' + range + ' нужен style (font/fill/border/alignment) или numFmt')
    ops.push(op)
  }
  for (const r of Array.isArray(args.merge) ? args.merge : (args.merge ? [args.merge] : [])) ops.push({ op: 'merge', sheet, range: String(r) })
  for (const r of Array.isArray(args.unmerge) ? args.unmerge : (args.unmerge ? [args.unmerge] : [])) ops.push({ op: 'unmerge', sheet, range: String(r) })
  if (args.freeze === false) ops.push({ op: 'freeze', sheet, ref: 'A1' })
  else if (args.freeze) ops.push({ op: 'freeze', sheet, ref: String(args.freeze) })

  for (const cw of Array.isArray(args.columnWidth) ? args.columnWidth : []) {
    ops.push({ op: 'set_column_width', sheet, column: cw.col != null ? cw.col : cw.column, width: Number(cw.width) })
  }
  for (const rh of Array.isArray(args.rowHeight) ? args.rowHeight : []) {
    ops.push({ op: 'set_row_height', sheet, row: Number(rh.row), height: Number(rh.height) })
  }
  if (args.hide) {
    if (args.hide.rows != null) ops.push({ op: 'hide_rows', sheet, at: args.hide.rows.at || args.hide.rows, count: args.hide.rows.count || 1 })
    if (args.hide.cols != null) ops.push({ op: 'hide_columns', sheet, at: args.hide.cols.at || args.hide.cols, count: args.hide.cols.count || 1 })
  }
  if (args.show) {
    if (args.show.rows != null) ops.push({ op: 'unhide_rows', sheet, at: args.show.rows.at || args.show.rows, count: args.show.rows.count || 1 })
    if (args.show.cols != null) ops.push({ op: 'unhide_columns', sheet, at: args.show.cols.at || args.show.cols, count: args.show.cols.count || 1 })
  }
  if (args.tabColor) {
    const tc = typeof args.tabColor === 'string' ? { sheet, color: args.tabColor } : args.tabColor
    ops.push({ op: 'set_tab_color', name: tc.sheet || sheet, color: tc.color })
  }

  if (!ops.length) throw new Error('excel_format: укажи cells, merge, unmerge, freeze, columnWidth, rowHeight, hide/show или tabColor')
  const res = await runExcel(p, ops)
  return formatReport(res)
}

// ── excel_structure ───────────────────────────────────────────────────────

async function excelStructure(args) {
  const p = args && args.path
  if (!p) throw new Error('path обязателен')
  const ops = []
  const sh = args.sheet

  if (args.addSheet) ops.push({ op: 'add_sheet', name: args.addSheet.name, ...(args.addSheet.columns ? { columns: args.addSheet.columns } : {}) })
  if (args.deleteSheet) ops.push({ op: 'delete_sheet', name: typeof args.deleteSheet === 'string' ? args.deleteSheet : args.deleteSheet.name })
  if (args.renameSheet) ops.push({ op: 'rename_sheet', name: args.renameSheet.name || args.renameSheet.from, to: args.renameSheet.to })
  if (args.insertRows) ops.push({ op: 'insert_rows', sheet: args.insertRows.sheet || sh, at: Number(args.insertRows.at), count: Number(args.insertRows.count || 1) })
  if (args.deleteRows) ops.push({ op: 'delete_rows', sheet: args.deleteRows.sheet || sh, at: Number(args.deleteRows.at), count: Number(args.deleteRows.count || 1) })
  if (args.insertColumns) ops.push({ op: 'insert_columns', sheet: args.insertColumns.sheet || sh, at: args.insertColumns.at, count: Number(args.insertColumns.count || 1) })
  if (args.deleteColumns) ops.push({ op: 'delete_columns', sheet: args.deleteColumns.sheet || sh, at: args.deleteColumns.at, count: Number(args.deleteColumns.count || 1) })
  if (args.sort) ops.push({ op: 'sort', sheet: args.sort.sheet || sh, range: args.sort.range, byColumn: args.sort.byColumn, ascending: args.sort.ascending !== false })
  if (args.autoFilter) ops.push({ op: 'auto_filter', sheet: args.autoFilter.sheet || sh, range: args.autoFilter.range })
  if (args.copyRange) ops.push({ op: 'copy_range', sheet: args.copyRange.sheet || sh, from: args.copyRange.from, to: args.copyRange.to })
  if (args.protect) ops.push({ op: 'protect', sheet: args.protect.sheet || sh, ...(args.protect.password ? { password: args.protect.password } : {}), ...(args.protect.options ? { options: args.protect.options } : {}) })
  if (args.hideSheet) ops.push({ op: 'hide_sheet', name: typeof args.hideSheet === 'string' ? args.hideSheet : args.hideSheet.name, veryHidden: !!args.hideSheet.veryHidden })
  if (args.unhideSheet) ops.push({ op: 'unhide_sheet', name: typeof args.unhideSheet === 'string' ? args.unhideSheet : args.unhideSheet.name })

  const structural = new Set(['insert_rows', 'delete_rows', 'insert_columns', 'delete_columns', 'sort', 'add_sheet', 'delete_sheet', 'rename_sheet', 'copy_range', 'add_comment', 'remove_comment', 'protect'])
  const hasStructural = ops.some(o => structural.has(o.op))

  let res = null
  if (ops.length) {
    res = await runExcel(p, ops, hasStructural && args.allowLossy ? { strict: false } : {})
  }

  // пересчёт формул через установленный Excel
  if (args.recalc) {
    const com = await recalcViaCom(p)
    if (res) res.applied.push(com)
    else return com
  }
  if (!ops.length && !args.recalc) throw new Error('excel_structure: укажи операцию (addSheet, deleteSheet, renameSheet, insertRows, deleteRows, insertColumns, deleteColumns, sort, autoFilter, copyRange, protect, hideSheet, unhideSheet) или recalc:true')
  return formatReport(res)
}

/** Пересчёт всех формул реальным Excel (COM): кэш значений обновляется. */
async function recalcViaCom(p) {
  const fs = require('fs')
  const history = require('../lib/core/history')
  const safefile = require('../lib/core/safefile')
  const settings = require('../lib/settings')
  const s = await settings.get()
  history.saveVersion(p, { keep: s.historyKeep })
  const com = require('../lib/com/excel')
  await com.recalcBook(p)
  const buf = fs.readFileSync(p)
  const check = safefile.verify(buf, 'xlsx')
  if (!check.ok) throw new Error('После пересчёта в Excel файл не прошёл проверку: ' + check.error)
  return 'recalc (Excel COM): формулы пересчитаны, версия ' + safefile.versionOf(buf)
}

// ── Регистрация ───────────────────────────────────────────────────────────

function registerExcelEditTools(syntee) {
  registry.defineGroup('excel_edit', 'Правка существующего .xlsx: ячейки, оформление, структура (оформление и формулы сохраняются)', [
    {
      name: 'excel_cells',
      description: 'Edit cell contents of an existing .xlsx in place (lossless: cell style, number format, comments, neighbours, charts, images, defined names stay intact). set:[{ref, value?, formula?, numFmt?, style?}] — ref is "B5" or a range "B5:B7"; formula without leading "="; NumFmt e.g. "0.00", "#,##0", "dd.mm.yyyy". clear:{range, style?} clears content (style:true also formatting). findReplace:{find, replace, matchCase?, formulas?}. comment/removeComment for cell notes. Only changed cells are written; if nothing matched, the file is not rewritten.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .xlsx' },
          sheet: { type: 'string', description: 'Sheet name (default: first sheet)' },
          set: {
            type: 'array',
            description: 'Cells to write: [{ref:"B5", value:100}, {ref:"C5", formula:"B5*0.2", numFmt:"0.00"}, {ref:"D2", value:"Итого", style:{font:{bold:true}}}]',
            items: {
              type: 'object',
              properties: {
                ref: { type: 'string', description: 'Cell or range reference ("B5", "B5:B8")' },
                value: { description: 'New value (number, string, boolean)' },
                formula: { type: 'string', description: 'Formula without "=" (e.g. "SUM(B2:B8)")' },
                numFmt: { type: 'string', description: 'Number format code' },
                style: { type: 'object', description: 'Style patch: {font:{bold,italic,size,name,color,underline}, fill, border, alignment}' },
                hyperlink: { type: 'string', description: 'Turn the cell into a hyperlink to this URL' },
              },
              required: ['ref'],
            },
          },
          clear: { type: 'object', description: '{range:"A2:C10", style?:true} — clear cell content; style:true also clears formatting' },
          findReplace: {
            type: 'object',
            description: '{find, replace, matchCase?, formulas?} — replace text in cell values of this sheet',
            properties: { find: { type: 'string' }, replace: { type: 'string' }, matchCase: { type: 'boolean' }, formulas: { type: 'boolean' } },
            required: ['find', 'replace'],
          },
          comment: { type: 'object', description: '{ref, text} — add a cell note/comment', properties: { ref: { type: 'string' }, text: { type: 'string' } }, required: ['ref', 'text'] },
          removeComment: { type: 'object', description: '{ref} — remove a cell comment', properties: { ref: { type: 'string' } }, required: ['ref'] },
        },
        required: ['path'],
      },
      handler: excelCells,
      requiresApproval: true,
    },
    {
      name: 'excel_format',
      description: 'Format an existing .xlsx without touching values (style index is patched in xl/styles.xml, charts/defined names/comments survive). cells:[{range|ref, style:{font:{bold,italic,size,name,color,underline}, fill:"FFF2CC", border:{left|right|top|bottom:{style,color}}, alignment:{horizontal,vertical,wrapText}}, numFmt}]. Also: merge/unmerge [ranges], freeze ("A2" or false), columnWidth [{col,width}], rowHeight [{row,height}], hide/show {rows|cols}, tabColor {sheet,color}.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .xlsx' },
          sheet: { type: 'string', description: 'Sheet name (default: first sheet)' },
          cells: {
            type: 'array',
            description: 'Style patches: [{range:"A1:D1", style:{font:{bold:true,color:"FFFFFF"}, fill:"2F5597", alignment:{horizontal:"center",wrapText:true}}}]',
            items: {
              type: 'object',
              properties: {
                range: { type: 'string' }, ref: { type: 'string' },
                numFmt: { type: 'string' },
                style: {
                  type: 'object',
                  properties: {
                    font: { type: 'object', description: '{bold, italic, underline, strike, size, name, color}' },
                    fill: { description: 'Fill colour "FFF2CC" or {color}' },
                    border: { type: 'object', description: '{left|right|top|bottom: {style:"thin"|"medium"|"double"|"dashed"|"thick", color}}' },
                    alignment: { type: 'object', description: '{horizontal:"left"|"center"|"right", vertical:"top"|"middle"|"bottom", wrapText:true}' },
                  },
                },
              },
            },
          },
          merge: { type: 'array', items: { type: 'string' }, description: 'Ranges to merge, e.g. ["A1:B1"]' },
          unmerge: { type: 'array', items: { type: 'string' }, description: 'Ranges to unmerge' },
          freeze: { description: '"A2" (freeze first row) or false to unfreeze' },
          columnWidth: { type: 'array', items: { type: 'object', properties: { col: { description: 'Column letter or 1-based number' }, width: { type: 'number' } } }, description: '[{col:"A", width:20}]' },
          rowHeight: { type: 'array', items: { type: 'object', properties: { row: { type: 'integer' }, height: { type: 'number' } } }, description: '[{row:1, height:30}]' },
          hide: { type: 'object', description: '{rows:{at,count} | cols:{at,count}} — hide rows/columns' },
          show: { type: 'object', description: '{rows:{at,count} | cols:{at,count}} — unhide rows/columns' },
          tabColor: { type: 'object', description: '{sheet, color:"RRGGBB"}' },
        },
        required: ['path'],
      },
      handler: excelFormat,
      requiresApproval: true,
    },
    {
      name: 'excel_structure',
      description: 'Structural changes of an .xlsx: addSheet {name}, deleteSheet, renameSheet {name,to}, insertRows/deleteRows/insertColumns/deleteColumns {sheet, at, count} (1-based), sort {sheet,range,byColumn,ascending}, autoFilter {sheet,range}, copyRange {sheet,from,to}, protect {sheet,password?,options?}, hideSheet/unhideSheet, recalc:true (recalculate formulas via installed Excel — COM). These ops rebuild the workbook through exceljs: if the file contains charts/drawings/pivot tables/tables that the rebuild would drop, the tool refuses and lists them (pass allowLossy:true to accept the loss). Formula references shift correctly for cross-sheet references.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .xlsx' },
          sheet: { type: 'string', description: 'Default sheet for row/column ops' },
          addSheet: { type: 'object', properties: { name: { type: 'string' }, columns: { type: 'array' } }, required: ['name'] },
          deleteSheet: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
          renameSheet: { type: 'object', properties: { name: { type: 'string' }, to: { type: 'string' } }, required: ['name', 'to'] },
          insertRows: { type: 'object', properties: { sheet: { type: 'string' }, at: { type: 'integer' }, count: { type: 'integer' } }, required: ['at'] },
          deleteRows: { type: 'object', properties: { sheet: { type: 'string' }, at: { type: 'integer' }, count: { type: 'integer' } }, required: ['at'] },
          insertColumns: { type: 'object', properties: { sheet: { type: 'string' }, at: { description: 'column letter or 1-based number' }, count: { type: 'integer' } }, required: ['at'] },
          deleteColumns: { type: 'object', properties: { sheet: { type: 'string' }, at: { description: 'column letter or 1-based number' }, count: { type: 'integer' } }, required: ['at'] },
          sort: { type: 'object', properties: { sheet: { type: 'string' }, range: { type: 'string' }, byColumn: { description: 'column letter or 1-based index within the range' }, ascending: { type: 'boolean' } }, required: ['range', 'byColumn'] },
          autoFilter: { type: 'object', properties: { sheet: { type: 'string' }, range: { type: 'string' } }, required: ['range'] },
          copyRange: { type: 'object', properties: { sheet: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
          protect: { type: 'object', properties: { sheet: { type: 'string' }, password: { type: 'string' }, options: { type: 'object' } } },
          hideSheet: { type: 'object', properties: { name: { type: 'string' }, veryHidden: { type: 'boolean' } }, required: ['name'] },
          unhideSheet: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
          recalc: { type: 'boolean', description: 'Recalculate all formulas via installed Excel (COM) after the ops' },
          allowLossy: { type: 'boolean', description: 'Accept the loss of charts/drawings/pivot tables that the exceljs rebuild cannot keep' },
        },
        required: ['path'],
      },
      handler: excelStructure,
      requiresApproval: true,
    },
  ])
}

module.exports = { registerExcelEditTools, excelCells, excelFormat, excelStructure }

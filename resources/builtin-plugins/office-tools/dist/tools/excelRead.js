// excelRead — тул excel_read: чтение .xlsx (meta | values | formulas | full)
const state = require('../state')
const settings = require('../lib/settings')
const recent = require('../lib/recent')
const widgets = require('../ui/widgets')
const registry = require('./registry')

async function readExcel({ path: p, sheet, range, mode }) {
  if (!p) throw new Error('path обязателен')
  const api = state.api
  const st = await api.fs.stat(p)
  if (!st.exists) throw new Error('Файл не найден: ' + p)

  const reader = require('../lib/excel/read')
  const m = mode || 'values'
  const res = await reader.readWorkbook(p, { sheet, range, mode: m })

  // Журнал + превью панели
  if (res.meta) {
    await recent.add({
      path: p,
      kind: 'excel',
      op: 'read',
      name: p.split(/[\\/]/).pop(),
      size: st.size,
      stats: res.meta.stats || null,
      preview: res.meta.preview || null,
    })
  }

  // Виджет-превью таблицы для values-режима + сами значения для AI
  const s = await settings.get()
  if (m === 'values' && s.showPreview && res.preview) {
    return (
      widgets.tablePreview({
        path: p,
        name: p.split(/[\\/]/).pop(),
        sheet: res.preview.name,
        rows: res.preview.rows,
        totalRows: res.preview.totalRows,
        totalCols: res.preview.totalCols,
      }) + '\n' + JSON.stringify({ version: res.version, sheet: res.preview.name, values: res.values })
    )
  }
  return typeof res === 'string' ? res : JSON.stringify(res, null, 1)
}

function registerExcelReadTools(syntee) {
  registry.defineCore([{
    name: 'excel_read',
    description: 'Read an .xlsx workbook. Modes: "meta" (sheets: names, row/col counts, merges, hasFormulas, hidden rows/cols, protection, defined names), "values" (cell values of a sheet/range, default), "formulas" (values + formula strings and cached results), "full" (full JSON spec with styles, merges, validation, conditional formatting, comments, defined names — for rebuilding via excel_create). Each answer carries the file version. Cell-based editing (excel_cells/excel_format) works on ranges from this read.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to .xlsx' },
        sheet: { type: 'string', description: 'Sheet name (default: first sheet)' },
        range: { type: 'string', description: 'Range like "A1:C20" (default: used range)' },
        mode: { type: 'string', enum: ['meta', 'values', 'formulas', 'full'] },
      },
      required: ['path'],
    },
    handler: readExcel,
  }])
}

module.exports = { registerExcelReadTools, readExcel }

// excelCreate — тул excel_create: .xlsx из JSON-спеки
const state = require('../state')
const paths = require('../lib/paths')
const settings = require('../lib/settings')
const recent = require('../lib/recent')
const widgets = require('../ui/widgets')
const registry = require('./registry')

async function createExcelFile({ path: p, name, spec, open }) {
  const api = state.api
  if (!spec || !Array.isArray(spec.sheets) || !spec.sheets.length) {
    throw new Error('spec.sheets (массив листов) обязателен. Формат спеки: office_help {topic:"excel_spec"}')
  }
  const builder = require('../lib/excel/spec')
  const target = await paths.resolveTarget({ path: p, name, ext: '.xlsx' })

  const built = await builder.buildWorkbook(spec)
  await api.fs.writeFile(target, Buffer.from(built.buffer).toString('base64'), { encoding: 'base64' })

  const st = await api.fs.stat(target)
  await recent.add({
    path: target,
    kind: 'excel',
    op: 'create',
    name: target.split(/[\\/]/).pop(),
    size: st.size,
    stats: built.stats,
    preview: built.preview,
  })

  let extra = ''
  if (open) {
    try {
      const com = require('../lib/com/excel')
      await com.openBook(target)
    } catch (e) {
      extra = '\n(Excel не открылся: ' + e.message + ')'
    }
  }

  const s = await settings.get()
  if (!s.showPreview) {
    return 'Создан файл: ' + target + '\n' + JSON.stringify(built.stats) + extra
  }
  return widgets.fileCard({
    entry: {
      path: target,
      kind: 'excel',
      op: 'create',
      name: target.split(/[\\/]/).pop(),
      size: st.size,
      stats: built.stats,
      outline: null,
    },
  }) + extra
}

function registerExcelTools(syntee) {
  registry.defineCore([{
    name: 'excel_create',
    description: 'Create a NEW Excel .xlsx workbook from a JSON spec (for existing files use excel_read + excel_cells/excel_format, which keep styles, charts and formulas). Supports multiple sheets, values/formulas/numFmt, fonts/fills/borders/alignment, merges, widths/heights, freeze, autofilter, data validation, conditional formatting, named ranges, protection. Spec format: office_help {topic:"excel_spec"}. Returns a file card.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute output .xlsx path. Omit to auto-save into the configured save dir' },
        name: { type: 'string', description: 'File name without extension (used when path omitted)' },
        spec: {
          type: 'object',
          description: 'Workbook spec: { sheets: [sheet, ...], definedNames? }. See office_help {topic:"excel_spec"}',
        },
        open: { type: 'boolean', description: 'Open the file in MS Excel after creation (default false)' },
      },
      required: ['spec'],
    },
    handler: createExcelFile,
  }])
}

module.exports = { registerExcelTools, createExcelFile }

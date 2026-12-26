// excel.ooxml.test.js — точечные XML-правки .xlsx (dist/lib/excel/ooxml.js + edit.js):
// значение меняется без потери стиля/формата, формулы и кэш результатов,
// definedNames, сдвиг формул при вставке/удалении строк, обрезание объединений,
// нулевые операции не перезаписывают файл, preview уважает range.
// Запуск: node test/excel.ooxml.test.js (cwd = папка плагина)

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { buildWorkbook } = require('../dist/lib/excel/spec')
const { readWorkbook } = require('../dist/lib/excel/read')
const { applyOps } = require('../dist/lib/excel/edit')
const { Package } = require('../dist/lib/core/ooxml')
const XO = require('../dist/lib/excel/ooxml')

const TMP = path.join(__dirname, '.tmp')
if (!fs.existsSync(TMP)) fs.mkdirSync(TMP, { recursive: true })
const F1 = path.join(TMP, 'excel-ooxml.xlsx')
const F2 = path.join(TMP, 'excel-ooxml-noop.xlsx')
const F3 = path.join(TMP, 'excel-ooxml-chart.xlsx')
const F4 = path.join(TMP, 'excel-ooxml-prot.xlsx')

let failed = 0
function check(name, cond, extra) {
  if (cond) console.log('  ok: ' + name)
  else { failed++; console.log('  FAIL: ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')) }
}
function sha(buf) { return crypto.createHash('sha1').update(buf).digest('hex') }
function part(file, name) { return Package.fromFile(file).text(name) }

function baseSpec() {
  return {
    definedNames: [{ name: 'ЦенаСтула', range: 'Данные!$B$2' }],
    sheets: [
      {
        name: 'Данные',
        columns: [18, 14, 14],
        rows: [
          [{ value: 'Товар', style: { font: { bold: true, color: '1F4E78' }, fill: 'DEEBF7', alignment: { horizontal: 'center' } } }, { value: 'Цена' }, { value: 'Сумма' }],
          [{ value: 'Стул' }, { value: 4, numFmt: '#,##0.00 ₽' }, { formula: '=B2*2', value: 8 }],
          [{ value: 'Стол' }, { value: 2, numFmt: '#,##0.00 ₽' }, { formula: '=B3*2' }],
          [{ value: 'Итого' }, { formula: '=SUM(B2:B3)' }],
        ],
        dataValidation: [{ range: 'B2:B10', type: 'list', formulae: ['"1,2"'] }],
        conditionalFormatting: [{ range: 'B2:B4', rules: [{ type: 'cellIs', operator: 'greaterThan', formulae: ['0'], style: { fill: 'FFC7CE' } }] }],
      },
      {
        name: 'Сводка',
        rows: [
          [{ value: 'Итого' }, { formula: '=Данные!B2' }],
          [{ value: 'Литерал' }, { formula: 'IF(Данные!B2>0,"Данные!B2","x")' }],
        ],
      },
    ],
  }
}

async function main() {
  const built = await buildWorkbook(baseSpec())
  fs.writeFileSync(F1, built.buffer)
  // exceljs-спека ставит dataValidation только на левую верхнюю ячейку —
  // расширяем правило на B2:B10, чтобы проверить обрезание диапазона
  {
    const p0 = Package.fromFile(F1)
    const sx = p0.text('xl/worksheets/sheet1.xml').replace('sqref="B2"', 'sqref="B2:B10"')
    p0.set('xl/worksheets/sheet1.xml', sx)
    fs.writeFileSync(F1, p0.toBuffer())
  }

  console.log('[1] read full / values / meta')
  const full0 = await readWorkbook(F1, { mode: 'full' })
  check('definedNames в full', JSON.stringify(full0.spec.definedNames).includes('ЦенаСтула') && JSON.stringify(full0.spec.definedNames).includes('Данные!$B$2'), full0.spec.definedNames)
  const rows0 = full0.spec.sheets[0].rows
  check('кэш результата формулы в full (C2: формула + value 8)', rows0[1][2] && rows0[1][2].formula === '=B2*2' && rows0[1][2].value === 8, rows0[1][2])
  check('версия файла в full', typeof full0.version === 'string' && full0.version.length === 12, full0.version)

  const vals0 = await readWorkbook(F1, { mode: 'values' })
  check('кэш результата формулы в values (C2 = 8)', vals0.values[1][2] === 8, vals0.values[1][2])
  check('версия файла в values', vals0.version === full0.version)

  const meta0 = await readWorkbook(F1, { mode: 'meta' })
  check('meta: definedNames список', Array.isArray(meta0.meta.definedNames) && meta0.meta.definedNames.includes('ЦенаСтула'), meta0.meta.definedNames)
  check('meta: dataValidation count >= 1', meta0.sheets[0].dataValidations >= 1, meta0.sheets[0].dataValidations)
  check('meta: conditionalFormatting count = 1', meta0.sheets[0].conditionalFormattings === 1, meta0.sheets[0].conditionalFormattings)
  check('meta: protected=false, hidden=false', meta0.sheets[0].protected === false && meta0.sheets[0].hidden === false)
  check('meta: version', meta0.version === full0.version)

  console.log('[2] preview уважает range')
  const ranged = await readWorkbook(F1, { mode: 'values', range: 'A2:B3' })
  check('range: 2 строки значений', ranged.values.length === 2 && ranged.values[0][0] === 'Стул', ranged.values)
  check('preview из запрошенного range (не с A1)', ranged.preview.rows.length === 2 && ranged.preview.rows[0][0] === 'Стул' && ranged.preview.rows[1][0] === 'Стол', ranged.preview.rows)
  check('preview.totalRows/totalCols по range', ranged.preview.totalRows === 2 && ranged.preview.totalCols === 2, ranged.preview)

  console.log('[3] set_cells: значение меняется, стиль/формат сохраняются')
  const pkgBefore = Package.fromFile(F1)
  const sheetBefore = pkgBefore.text('xl/worksheets/sheet1.xml')
  const sBefore = (new RegExp('<c r="B2"[^>]*>')).exec(sheetBefore)[0]
  const sIdxBefore = (/\bs="(\d+)"/.exec(sBefore) || [])[1]
  const stylesBefore = sha(pkgBefore.bytes('xl/styles.xml'))

  const res1 = await applyOps(F1, [{
    op: 'set_cells', sheet: 'Данные', cells: [
      { ref: 'A1', value: 'Наименование' },      // текст + fill/bold/alignment
      { ref: 'B2', value: 5 },                   // число + numFmt + стиль
      { ref: 'C2', formula: '=B2*3' },           // формула
      { ref: 'D2', value: true },
      { ref: 'E2', value: '#N/A' },
      { ref: 'F2', value: 'простая строка' },
      { ref: 'G2', value: 'ссылка', hyperlink: 'https://example.com' },
    ],
  }])
  check('changed=true, version/backup есть', res1.changed === true && typeof res1.version === 'string' && !!res1.backup, res1)
  const pkgAfter = Package.fromFile(F1)
  const sheetAfter = pkgAfter.text('xl/worksheets/sheet1.xml')
  const sAfter = (new RegExp('<c r="B2"[^>]*>')).exec(sheetAfter)[0]
  check('B2: индекс стиля s не изменился', (/\bs="(\d+)"/.exec(sAfter) || [])[1] === sIdxBefore, [sIdxBefore, sAfter])
  check('styles.xml не переписан (значение меняется без новых стилей)', sha(pkgAfter.bytes('xl/styles.xml')) === stylesBefore)

  const full1 = await readWorkbook(F1, { mode: 'full' })
  const r1 = full1.spec.sheets[0].rows
  check('A1: значение новое, fill DEEBF7/bold/центр сохранились', r1[0][0] && r1[0][0].value === 'Наименование' && r1[0][0].style.fill === 'DEEBF7' && r1[0][0].style.font.bold === true && r1[0][0].style.alignment.horizontal === 'center', r1[0][0])
  check('B2: value=5, numFmt сохранён', r1[1][1] && r1[1][1].value === 5 && r1[1][1].numFmt === '#,##0.00 ₽', r1[1][1])
  check('C2: формула записана', r1[1][2] && r1[1][2].formula === '=B2*3', r1[1][2])
  check('D2: boolean', r1[1][3] && r1[1][3].value === true, r1[1][3])
  check('E2: ошибка #N/A', r1[1][4] && r1[1][4].value === '#N/A', r1[1][4])
  check('F2: строка', r1[1][5] && r1[1][5].value === 'простая строка', r1[1][5])
  check('G2: hyperlink', r1[1][6] && r1[1][6].value === 'ссылка' && r1[1][6].hyperlink === 'https://example.com', r1[1][6])
  check('definedNames пережили правку', JSON.stringify(full1.spec.definedNames).includes('ЦенаСтула'), full1.spec.definedNames)

  const f1 = await readWorkbook(F1, { mode: 'formulas' })
  check('формула читается обратно (=B2*3)', f1.values[1][2] === '=B2*3', f1.values[1][2])
  check('calcPr fullCalcOnLoad в workbook.xml', /<calcPr[^>]*fullCalcOnLoad="1"/.test(part(F1, 'xl/workbook.xml')))
  check('соседние ячейки не тронуты (C1=Сумма)', r1[0][2] && r1[0][2].value === 'Сумма', r1[0][2])

  console.log('[4] set_cell_style: шрифт/заливка/рамка/выравнивание/numFmt')
  const res2 = await applyOps(F1, [{
    op: 'set_cell_style', sheet: 'Данные', range: 'A2:A3',
    style: {
      font: { bold: true, italic: true, size: 14, color: 'C00000' },
      fill: 'FFF2CC',
      alignment: { horizontal: 'right', wrapText: true },
      border: { top: { style: 'thin', color: '000000' }, bottom: { style: 'medium' } },
    },
    numFmt: '0.00',
  }])
  check('set_cell_style changed', res2.changed === true)
  const full2 = await readWorkbook(F1, { mode: 'full' })
  const a2 = full2.spec.sheets[0].rows[1][0]
  const st2 = (a2 && a2.style) || {}
  check('A2: font bold/italic/size/color', st2.font && st2.font.bold === true && st2.font.italic === true && st2.font.size === 14 && st2.font.color === 'C00000', st2.font)
  check('A2: fill FFF2CC', st2.fill === 'FFF2CC', st2.fill)
  check('A2: alignment right + wrapText', st2.alignment && st2.alignment.horizontal === 'right' && st2.alignment.wrapText === true, st2.alignment)
  check('A2: border top thin / bottom medium', st2.border && st2.border.top && st2.border.top.style === 'thin' && st2.border.bottom && st2.border.bottom.style === 'medium', st2.border)
  check('A2: numFmt 0.00', a2 && a2.numFmt === '0.00', a2 && a2.numFmt)
  const a3 = full2.spec.sheets[0].rows[2][0]
  check('A3: тот же стиль', a3 && a3.style && a3.style.fill === 'FFF2CC' && a3.numFmt === '0.00', a3)
  const b2 = full2.spec.sheets[0].rows[1][1]
  check('B2 не затронут стилем диапазона', b2 && b2.numFmt === '#,##0.00 ₽', b2)

  console.log('[5] find_replace по листу/книге и в формулах')
  const res3 = await applyOps(F1, [
    { op: 'find_replace', sheet: 'Данные', find: 'Стул', replace: 'Кресло' },
    { op: 'find_replace', find: 'Наименование', replace: 'Позиция' },
    { op: 'find_replace', sheet: 'Данные', find: 'B2*3', replace: 'B2*4' },
  ])
  check('find_replace применён', res3.changed === true)
  const full3 = await readWorkbook(F1, { mode: 'full' })
  check('замена значения (A2=Кресло)', full3.spec.sheets[0].rows[1][0].value === 'Кресло', full3.spec.sheets[0].rows[1][0])
  check('замена по всей книге (A1=Позиция)', full3.spec.sheets[0].rows[0][0].value === 'Позиция')
  check('замена в формуле (C2 =B2*4)', full3.spec.sheets[0].rows[1][2].formula === '=B2*4', full3.spec.sheets[0].rows[1][2])

  console.log('[6] структурные операции: сдвиг формул только на своём листе')
  const res4 = await applyOps(F1, [{ op: 'insert_rows', sheet: 'Данные', at: 2, count: 1, values: [['Новое', 1, 2]] }])
  check('insert_rows changed', res4.changed === true)
  const f4 = await readWorkbook(F1, { mode: 'formulas', sheet: 'Сводка' })
  check('на Сводке: =Данные!B2 → =Данные!B3', f4.values.some((r) => r.includes('=Данные!B3')), f4.values)
  check('строка-литерал в формуле не сдвинута', f4.values.some((r) => r.includes('=IF(Данные!B3>0,"Данные!B2","x")')), f4.values)
  const f4d = await readWorkbook(F1, { mode: 'formulas', sheet: 'Данные' })
  check('на Данные: =B2*4 сдвинулась в строку 3 → =B3*4', f4d.values[2] && f4d.values[2][2] === '=B3*4', f4d.values[2])
  const full4 = await readWorkbook(F1, { mode: 'full' })
  const dn4 = (full4.spec.definedNames || []).find((d) => d.name === 'ЦенаСтула')
  check('definedName сдвинулся ($B$2 → $B$3)', dn4 && /^'?Данные'?!\$B\$3$/.test(dn4.range), full4.spec.definedNames)
  const dv4 = full4.spec.sheets[0].dataValidation
  check('dataValidation сдвинулся (B2:B10 → B3:B11)', JSON.stringify(dv4).includes('B3:B11'), dv4)
  const cf4 = full4.spec.sheets[0].conditionalFormatting
  check('conditionalFormatting сдвинулся (B2:B4 → B3:B5)', JSON.stringify(cf4).includes('B3:B5'), cf4)

  const res5 = await applyOps(F1, [{ op: 'delete_rows', sheet: 'Данные', at: 2, count: 1 }])
  check('delete_rows changed', res5.changed === true)
  const f5 = await readWorkbook(F1, { mode: 'formulas', sheet: 'Сводка' })
  check('после delete_rows: обратно =Данные!B2', f5.values.some((r) => r.includes('=Данные!B2')), f5.values)
  const full5 = await readWorkbook(F1, { mode: 'full' })
  check('definedName обратно $B$2', /^'?Данные'?!\$B\$2$/.test((full5.spec.definedNames.find((d) => d.name === 'ЦенаСтула') || {}).range || ''), full5.spec.definedNames)
  check('dataValidation обратно B2:B10', JSON.stringify(full5.spec.sheets[0].dataValidation).includes('B2:B10'), full5.spec.sheets[0].dataValidation)
  check('строка Новое удалена', !JSON.stringify(full5.spec.sheets[0].rows).includes('Новое'))

  console.log('[7] объединения: частичное перекрытие обрезается, а не выбрасывается')
  await applyOps(F1, [{ op: 'merge', sheet: 'Данные', range: 'A5:B6' }])
  let m7 = await readWorkbook(F1, { mode: 'meta' })
  check('merge A5:B6 добавлен', JSON.stringify(m7.sheets[0].merged).includes('A5:B6'), m7.sheets[0].merged)
  await applyOps(F1, [{ op: 'delete_rows', sheet: 'Данные', at: 6, count: 1 }])
  m7 = await readWorkbook(F1, { mode: 'meta' })
  check('delete_rows 6: merge обрезан до A5:B5', JSON.stringify(m7.sheets[0].merged).includes('A5:B5') && !JSON.stringify(m7.sheets[0].merged).includes('A5:B6'), m7.sheets[0].merged)
  await applyOps(F1, [{ op: 'delete_rows', sheet: 'Данные', at: 5, count: 1 }])
  m7 = await readWorkbook(F1, { mode: 'meta' })
  check('delete_rows 5: полностью удалённый merge убран', !JSON.stringify(m7.sheets[0].merged).includes('A5:B5'), m7.sheets[0].merged)

  console.log('[8] XML-операции: merge/unmerge/freeze/autoFilter/размеры/скрытие/ярлык/лист')
  const res8 = await applyOps(F1, [
    { op: 'merge', sheet: 'Данные', range: 'A1:B1' },
    { op: 'freeze', sheet: 'Данные', ref: 'C2' },
    { op: 'auto_filter', sheet: 'Данные', range: 'A1:C4' },
    { op: 'set_column_width', sheet: 'Данные', column: 'B', width: 25 },
    { op: 'set_row_height', sheet: 'Данные', row: 3, height: 33 },
    { op: 'hide_rows', sheet: 'Данные', at: 4, count: 1 },
    { op: 'hide_columns', sheet: 'Данные', at: 3, count: 1 },
    { op: 'set_tab_color', sheet: 'Данные', color: '00B050' },
    { op: 'hide_sheet', name: 'Сводка' },
  ])
  check('XML-операции применены (9)', res8.applied.length === 9 && res8.changed === true)
  const full8 = await readWorkbook(F1, { mode: 'full' })
  const s8 = full8.spec.sheets[0]
  check('merged A1:B1', JSON.stringify(s8.merged).includes('A1:B1'), s8.merged)
  check('freeze C2', s8.freeze === 'C2', s8.freeze)
  check('autoFilter A1:C4', s8.autoFilter === 'A1:C4', s8.autoFilter)
  check('ширина B=25', Math.abs((s8.columns || [])[1] - 25) < 1, s8.columns)
  check('высота строки 3 = 33', Number(s8.rowHeights['3']) === 33, s8.rowHeights)
  check('скрыта строка 4', Array.isArray(s8.hiddenRows) && s8.hiddenRows.includes(4), s8.hiddenRows)
  check('скрыта колонка 3', Array.isArray(s8.hiddenColumns) && s8.hiddenColumns.includes(3), s8.hiddenColumns)
  check('tabColor 00B050', String(s8.tabColor || '').toUpperCase().endsWith('00B050'), s8.tabColor)
  check('лист Сводка скрыт', full8.spec.sheets[1].hidden === true, full8.spec.sheets[1].hidden)
  const meta8 = await readWorkbook(F1, { mode: 'meta' })
  check('meta: hiddenRows/hiddenColumns/hiddenSheets', meta8.sheets[0].hiddenRows === 1 && meta8.sheets[0].hiddenColumns === 1 && meta8.meta.hiddenSheets === 1, meta8)

  const res9 = await applyOps(F1, [
    { op: 'unmerge', sheet: 'Данные', range: 'A1:B1' },
    { op: 'unhide_rows', sheet: 'Данные', at: 4, count: 1 },
    { op: 'unhide_columns', sheet: 'Данные', at: 3, count: 1 },
    { op: 'unhide_sheet', name: 'Сводка' },
  ])
  check('unmerge/unhide применены', res9.changed === true)
  const full9 = await readWorkbook(F1, { mode: 'full' })
  check('unmerge A1:B1', !JSON.stringify(full9.spec.sheets[0].merged || []).includes('A1:B1'), full9.spec.sheets[0].merged)
  check('unhide_rows', !(full9.spec.sheets[0].hiddenRows || []).includes(4), full9.spec.sheets[0].hiddenRows)
  check('unhide_columns', !(full9.spec.sheets[0].hiddenColumns || []).includes(3), full9.spec.sheets[0].hiddenColumns)
  check('unhide_sheet', !full9.spec.sheets[1].hidden, full9.spec.sheets[1].hidden)

  console.log('[9] clear_cells: содержимое без стиля и полная очистка')
  await applyOps(F1, [{ op: 'clear_cells', sheet: 'Данные', range: 'A2:B2' }])
  const full10 = await readWorkbook(F1, { mode: 'full' })
  const cA2 = full10.spec.sheets[0].rows[1][0]
  check('clear_cells: значение убрано, стиль остался', (!cA2 || cA2.value === undefined) && cA2 && cA2.style && cA2.style.fill === 'FFF2CC', cA2)
  const xml10 = part(F1, 'xl/worksheets/sheet1.xml')
  check('clear_cells: ячейка A2 осталась пустой <c> со стилем', /<c r="A2" s="\d+"\/>/.test(xml10), xml10.slice(xml10.indexOf('r="A2"') - 3, xml10.indexOf('r="A2"') + 40))
  await applyOps(F1, [{ op: 'clear_cells', sheet: 'Данные', range: 'A2:B2', clearStyle: true }])
  const xml11 = part(F1, 'xl/worksheets/sheet1.xml')
  check('clear_cells clearStyle: ячейки удалены', !/<c r="A2"/.test(xml11) && !/<c r="B2"/.test(xml11))

  console.log('[10] нулевые операции не перезаписывают файл')
  fs.writeFileSync(F2, (await buildWorkbook(baseSpec())).buffer)
  const before = fs.readFileSync(F2)
  const stBefore = fs.statSync(F2)
  const res12 = await applyOps(F2, [
    { op: 'set_cells', sheet: 'Данные', cells: [{ ref: 'A2', value: 'Стул' }] },
    { op: 'set_cells', sheet: 'Данные', cells: [{ ref: 'B2', value: 4 }] },
    { op: 'find_replace', sheet: 'Данные', find: 'нет такого', replace: 'x' },
    { op: 'set_column_width', sheet: 'Данные', column: 'B', width: 14 },
    { op: 'unmerge', sheet: 'Данные', range: 'C1:D1' },
    { op: 'freeze', sheet: 'Данные', ref: 'A1' },
    { op: 'hide_rows', sheet: 'Данные', at: 3, count: 1 },
    { op: 'unhide_rows', sheet: 'Данные', at: 3, count: 1 },
    { op: 'sort', sheet: 'Данные', range: 'A2:A2', byColumn: 'A', ascending: true },
  ])
  const after = fs.readFileSync(F2)
  const stAfter = fs.statSync(F2)
  check('changed=false', res12.changed === false, res12)
  check('байты файла не изменились', sha(before) === sha(after))
  check('mtime не изменился', stBefore.mtimeMs === stAfter.mtimeMs, [stBefore.mtimeMs, stAfter.mtimeMs])

  console.log('[11] части, которые exceljs теряет: strict-ошибка / strict:false + warning')
  const chartPkg = Package.fromFile(F2)
  chartPkg.set('xl/charts/chart1.xml', '<?xml version="1.0" encoding="UTF-8"?><chartSpace xmlns="http://schemas.openxmlformats.org/drawingml/2006/chart"/>')
  fs.writeFileSync(F3, chartPkg.toBuffer())
  const res13 = await applyOps(F3, [{ op: 'set_cells', sheet: 'Данные', cells: [{ ref: 'A2', value: 'Точечная' }] }])
  check('точечная XML-операция на книге с диаграммой проходит', res13.changed === true && res13.warnings.length === 0, res13)
  let threw = null
  try { await applyOps(F3, [{ op: 'insert_rows', sheet: 'Данные', at: 2, count: 1 }]) } catch (e) { threw = e }
  check('структурная операция при strict по умолчанию — понятная ошибка', !!threw && /диаграмм/i.test(threw.message), threw && threw.message)
  const res14 = await applyOps(F3, [{ op: 'insert_rows', sheet: 'Данные', at: 2, count: 1 }], { strict: false })
  check('strict:false — применено + warning о потерянных частях', res14.changed === true && res14.warnings.some((w) => /диаграмм/i.test(w)), res14.warnings)

  console.log('[12] пароль защиты листа переживает структурный раунд-трип')
  const protSpec = baseSpec()
  protSpec.sheets[0].protection = { password: 'ABCD', passwordIsHash: true, selectLockedCells: true }
  fs.writeFileSync(F4, (await buildWorkbook(protSpec)).buffer)
  const pf0 = await readWorkbook(F4, { mode: 'full' })
  check('read full: protection.password + passwordIsHash', pf0.spec.sheets[0].protection && pf0.spec.sheets[0].protection.password === 'ABCD' && pf0.spec.sheets[0].protection.passwordIsHash === true, pf0.spec.sheets[0].protection)
  await applyOps(F4, [{ op: 'add_comment', sheet: 'Данные', ref: 'A2', text: 'заметка' }])
  const pf1 = await readWorkbook(F4, { mode: 'full' })
  check('после exceljs-раунд-трипа пароль сохранён', pf1.spec.sheets[0].protection && pf1.spec.sheets[0].protection.password === 'ABCD', pf1.spec.sheets[0].protection)
  check('комментарий добавлен', JSON.stringify(pf1.spec.sheets[0].rows).includes('заметка'))
  const metaProt = await readWorkbook(F4, { mode: 'meta' })
  check('meta: protected=true', metaProt.sheets[0].protected === true, metaProt.sheets[0])

  console.log('[13] защита листа через exceljs (protect)')
  const res15 = await applyOps(F2, [{ op: 'protect', sheet: 'Данные', password: 'secret', options: { insertRows: true, sort: true } }])
  check('protect применён', res15.changed === true)
  const full16 = await readWorkbook(F2, { mode: 'full' })
  const pr16 = full16.spec.sheets[0].protection
  check('protection: modern hash + insertRows/sort', pr16 && pr16.algorithmName === 'SHA-512' && !!pr16.hashValue && pr16.insertRows === true && pr16.sort === true, pr16)

  if (failed) {
    console.log('\nFAILED: ' + failed + ' проверок')
    process.exit(1)
  }
  console.log('\nPASSED: все проверки excel.ooxml.test.js')
}

main().catch((e) => { console.error('ERROR:', e); process.exit(1) })

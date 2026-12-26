// edit — гранулярные правки .xlsx.
//
// Точечные операции (значения/формулы/стили ячеек, clear_cells, find_replace,
// объединения, закрепление, автофильтр, ширины/высоты, скрытие строк/колонок,
// ярлык и скрытие листа) правят XML напрямую (./ooxml.js): нетронутые части
// книги (комментарии, диаграммы, картинки, definedNames, кэш формул) остаются
// байт-в-байт.
//
// Структурные операции (вставка/удаление строк и колонок, add/delete/rename
// листа, sort, copy_range, protect, add/remove_comment) идут через
// exceljs-раунд-трип. exceljs не сохраняет диаграммы, рисунки, сводные
// таблицы, таблицы и вложения: если такие части в книге есть, по умолчанию
// ОТКАЗЫВАЕМ с понятной ошибкой (opts.strict !== false). При opts.strict ===
// false операция применяется, а в warnings попадает список потерянных частей.
// Формулы при вставке/удалении сдвигаются только у ссылок на редактируемый
// лист; частично перекрытые диапазоны (merged, dv, cf, autoFilter) обрезаются,
// а не выбрасываются.

const fs = require('fs')
const ExcelJS = require('exceljs')
const { Package } = require('../core/ooxml')
const safefile = require('../core/safefile')
// docstate может быть недоступен вне плагина (нет state) — тогда просто не
// запоминаем версию прочитанного файла
let docstate = null
try { docstate = require('../core/docstate') } catch { docstate = null }
const XO = require('./ooxml')
const { parseRef, parseRange, rangeToString, lettersToNum, numToLetters, specValueToCell } = require('./cells')
const { mapCellStyle } = require('./styles')
const { summarize, loadWorkbookBuffer } = require('./read')

const XML_OPS = new Set([
  'set_cells', 'clear_cells', 'set_cell_style', 'find_replace', 'merge', 'unmerge', 'freeze',
  'auto_filter', 'set_column_width', 'set_row_height', 'hide_rows', 'unhide_rows',
  'hide_columns', 'unhide_columns', 'set_tab_color', 'hide_sheet', 'unhide_sheet',
])

const STRUCT_OPS = new Set([
  'insert_rows', 'delete_rows', 'insert_columns', 'delete_columns', 'add_sheet', 'delete_sheet',
  'rename_sheet', 'sort', 'protect', 'copy_range', 'add_comment', 'remove_comment',
])

const OP_NAMES = Array.from(XML_OPS).concat(Array.from(STRUCT_OPS))

// Части, которые exceljs не сохраняет при пересборке книги.
// vmlDrawing* исключены: их exceljs пересоздаёт для примечаний.
const DROP_PATTERNS = [
  { re: /^xl\/charts\//i, what: 'диаграммы (xl/charts/)' },
  { re: /^xl\/drawings\/(?!vmlDrawing[^/]*\.vml$)/i, what: 'рисунки (xl/drawings/)' },
  { re: /^xl\/pivotTables\//i, what: 'сводные таблицы (xl/pivotTables/)' },
  { re: /^xl\/pivotCache\//i, what: 'кэш сводных таблиц (xl/pivotCache/)' },
  { re: /^xl\/tables\//i, what: 'таблицы (xl/tables/)' },
  { re: /^xl\/embeddings\//i, what: 'вложения (xl/embeddings/)' },
  { re: /^xl\/media\//i, what: 'изображения (xl/media/)' },
  { re: /^xl\/slicers\//i, what: 'срезы (xl/slicers/)' },
  { re: /^xl\/timelines\//i, what: 'временные шкалы (xl/timelines/)' },
  { re: /^xl\/activeX\//i, what: 'элементы ActiveX (xl/activeX/)' },
  { re: /^xl\/ctrlProps\//i, what: 'элементы управления (xl/ctrlProps/)' },
  { re: /^xl\/externalLinks\//i, what: 'внешние связи (xl/externalLinks/)' },
]

function detectDroppedParts(buffer) {
  let pkg
  try { pkg = Package.fromBuffer(buffer) } catch { return [] }
  const names = pkg.names().filter((n) => n && !n.endsWith('/'))
  const found = []
  for (const p of DROP_PATTERNS) {
    const hits = names.filter((n) => p.re.test(n))
    if (hits.length) found.push({ what: p.what, parts: hits })
  }
  return found
}

/** Отличаются ли части двух пакетов (XML-правки могли сойтись в ноль). */
function partsDiffer(a, b) {
  let pa, pb
  try { pa = Package.fromBuffer(a); pb = Package.fromBuffer(b) } catch { return true }
  const na = pa.names().filter((n) => n && !n.endsWith('/'))
  const nb = pb.names().filter((n) => n && !n.endsWith('/'))
  if (na.length !== nb.length) return true
  const setB = new Set(nb)
  for (const n of na) {
    if (!setB.has(n)) return true
    const ba = pa.bytes(n)
    const bb = pb.bytes(n)
    if (!ba || !bb || Buffer.compare(ba, bb) !== 0) return true
  }
  return false
}

function droppedList(found) {
  return found.map((f) => f.what + (f.parts.length ? ' [' + f.parts.slice(0, 3).join(', ') + (f.parts.length > 3 ? ', …' : '') + ']' : '')).join('; ')
}

function droppedMessage(found) {
  return 'В книге есть части, которые exceljs не умеет сохранять при пересборке, — структурные операции '
    + '(insert/delete строк и колонок, add/delete/rename листа, sort, copy_range, protect, add/remove_comment) '
    + 'их бы потеряли: ' + droppedList(found) + '. '
    + 'Точечные операции (set_cells, set_cell_style, clear_cells, find_replace, merge/unmerge, freeze, auto_filter, '
    + 'set_column_width, set_row_height, hide_*/unhide_*, set_tab_color, hide_sheet/unhide_sheet) сохраняют всё — '
    + 'используйте их. Либо передайте opts.strict = false, чтобы применить правку с потерей перечисленных частей.'
}

// ── exceljs-модель: общие помощники ────────────────────────────────────────

function wsByName(wb, name) {
  if (name == null || name === '') return wb.worksheets[0]
  const ws = wb.getWorksheet(name)
  if (!ws) {
    const names = wb.worksheets.map((w) => '"' + w.name + '"').join(', ')
    throw new Error('Лист не найден: ' + name + '. Листы в файле: ' + names)
  }
  return ws
}

function cloneStyle(style) {
  return style ? JSON.parse(JSON.stringify(style)) : {}
}

function plainValue(v) {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return v.getTime()
  if (typeof v === 'object') {
    if (v.formula != null || v.sharedFormula != null) return v.result !== undefined && v.result !== null ? v.result : null
    if (v.richText) return v.richText.map((t) => t.text).join('')
    if (v.text != null) return v.text
    if (v.error) return '#' + v.error
    return null
  }
  return v
}

function noteText(note) {
  if (!note) return ''
  if (typeof note === 'string') return note
  return Array.isArray(note.texts) ? note.texts.map((t) => (t && t.text) || '').join('') : ''
}

function getMerges(ws) {
  if (ws._merges) return Object.values(ws._merges).map((m) => m.range).filter(Boolean)
  return ws.model && ws.model.merges ? ws.model.merges.slice() : []
}

/** Снять все объединения, запомнив стили всех их ячеек (exceljs при unmerge их сбрасывает). */
function detachMerges(ws) {
  const merges = getMerges(ws)
  const info = []
  for (const m of merges) {
    let rng
    try { rng = parseRange(m) } catch { continue }
    const styles = []
    for (let r = rng.r1; r <= rng.r2; r++) {
      for (let c = rng.c1; c <= rng.c2; c++) {
        const cell = ws.findCell(r, c)
        styles.push(cell ? cloneStyle(cell.style) : null)
      }
    }
    info.push({ rng, styles })
  }
  for (const it of info) {
    try { ws.unMergeCells(rangeToString(it.rng)) } catch { /* уже снято */ }
  }
  return info
}

/** Вернуть объединения со сдвигом (shiftFn(rng) → rng | null) и стилями ячеек. */
function reapplyMerges(ws, info, shiftFn) {
  for (const it of info) {
    const next = shiftFn(it.rng)
    if (!next) continue
    if (next.r1 === next.r2 && next.c1 === next.c2) continue // от диапазона осталась одна ячейка
    const ref = rangeToString(next)
    try { ws.mergeCellsWithoutStyle(ref) } catch { continue }
    const w = it.rng.c2 - it.rng.c1 + 1
    for (let r = next.r1; r <= next.r2; r++) {
      for (let c = next.c1; c <= next.c2; c++) {
        const sr = Math.min(it.rng.r2, it.rng.r1 + (r - next.r1))
        const sc = Math.min(it.rng.c2, it.rng.c1 + (c - next.c1))
        const st = it.styles[(sr - it.rng.r1) * w + (sc - it.rng.c1)]
        if (st && Object.keys(st).length) {
          const cell = ws.findCell(r, c)
          if (cell) cell.style = cloneStyle(st)
        }
      }
    }
  }
}

function snapshotRows(ws) {
  const meta = new Map()
  ws.eachRow({ includeEmpty: true }, (row) => {
    if (row.height != null || row.hidden) meta.set(row.number, { height: row.height, hidden: !!row.hidden })
  })
  return meta
}

function restoreRows(ws, meta, shiftRow) {
  ws.eachRow({ includeEmpty: true }, (row) => {
    if (row.height != null) row.height = undefined
    if (row.hidden) row.hidden = false
  })
  for (const [r, m] of meta) {
    const nr = shiftRow(r)
    if (nr == null) continue
    const row = ws.getRow(nr)
    if (m.height != null) row.height = m.height
    if (m.hidden) row.hidden = true
  }
}

/** Номер строки/колонки после вставки/удаления; null — удалена. */
function shiftNum(n, at, count, insert) {
  if (insert) return n >= at ? n + count : n
  if (n < at) return n
  if (n >= at + count) return n - count
  return null
}

/** Адрес/диапазон с обрезанием (для dv, cf, autoFilter); null — удалён. */
function shiftAddrClamp(addr, axis, at, count, insert) {
  const s = String(addr).trim()
  if (s.includes(':')) {
    let rng
    try { rng = parseRange(s) } catch { return addr }
    const next = XO.shiftRange(rng, axis, at, count, insert)
    return next ? rangeToString(next) : null
  }
  let ref
  try { ref = parseRef(s) } catch { return addr }
  if (axis === 'row') {
    const n = shiftNum(ref.row, at, count, insert)
    return n == null ? null : numToLetters(ref.col) + n
  }
  const c = shiftNum(ref.col, at, count, insert)
  return c == null ? null : numToLetters(c) + ref.row
}

function shiftSplit(n, at, count, insert) {
  if (!n) return n
  if (insert) return n >= at ? n + count : n
  if (n < at) return n
  if (n >= at + count) return n - count
  return Math.max(0, at - 1)
}

/** Сдвиг формул листа (ссылки только на editedSheet; строковые литералы не трогаются). */
function shiftFormulas(ws, editedSheetName, axis, at, count, insert) {
  const ctx = { currentSheet: ws.name, editedSheet: editedSheetName, axis, at, count, insert }
  ws.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      const v = cell.value
      if (!v || typeof v !== 'object') return
      if (typeof v.formula === 'string') {
        const f = XO.shiftFormula(v.formula, ctx)
        const next = Object.assign({}, v)
        let changed = false
        if (f !== v.formula) { next.formula = f; changed = true }
        if (typeof v.ref === 'string') {
          const r = XO.shiftFormula(v.ref, ctx)
          if (r !== v.ref) { next.ref = r; changed = true }
        }
        if (changed) cell.value = next
      } else if (typeof v.sharedFormula === 'string') {
        const next = XO.shiftFormula(v.sharedFormula, ctx)
        if (next !== v.sharedFormula) cell.value = Object.assign({}, v, { sharedFormula: next })
      }
    })
  })
}

function shiftViews(ws, axis, at, count, insert) {
  if (!Array.isArray(ws.views)) return
  for (const view of ws.views) {
    if (!view || view.state !== 'frozen') continue
    if (axis === 'row') {
      if (view.ySplit != null) {
        const n = shiftSplit(view.ySplit, at, count, insert)
        if (n) view.ySplit = n
        else delete view.ySplit
      }
    } else if (view.xSplit != null) {
      const n = shiftSplit(view.xSplit, at, count, insert)
      if (n) view.xSplit = n
      else delete view.xSplit
    }
  }
}

function shiftAutoFilter(ws, axis, at, count, insert) {
  const af = ws.autoFilter
  if (!af) return
  if (typeof af === 'string') {
    const next = shiftAddrClamp(af, axis, at, count, insert)
    if (!next) ws.autoFilter = undefined
    else if (next !== af) ws.autoFilter = next
    return
  }
  if (af.from && af.to) {
    const rng = { c1: af.from.col, r1: af.from.row, c2: af.to.col, r2: af.to.row }
    const next = XO.shiftRange(rng, axis, at, count, insert)
    if (!next) { ws.autoFilter = undefined; return }
    ws.autoFilter = { from: { row: next.r1, col: next.c1 }, to: { row: next.r2, col: next.c2 } }
  }
}

function shiftDataValidations(ws, axis, at, count, insert) {
  const dv = ws.dataValidations
  if (!dv || !dv.model) return
  const model = dv.model
  const keys = Object.keys(model)
  if (!keys.length) return
  const next = {}
  for (const k of keys) {
    if (!model[k]) continue
    const nk = shiftAddrClamp(k, axis, at, count, insert)
    if (nk) next[nk] = model[k]
  }
  dv.model = next
}

function shiftConditionalFormatting(ws, axis, at, count, insert) {
  if (!Array.isArray(ws.conditionalFormattings)) return
  const out = []
  for (const cf of ws.conditionalFormattings) {
    if (!cf || !cf.ref) continue
    // Формулы правил CF относительны к левому верхнему углу sqref — их не
    // сдвигаем (сложно и редко нужно); сдвигаем/обрезаем сам диапазон.
    const refs = String(cf.ref).split(/\s+/).map((r) => shiftAddrClamp(r, axis, at, count, insert)).filter(Boolean)
    if (!refs.length) continue
    cf.ref = refs.join(' ')
    out.push(cf)
  }
  ws.conditionalFormattings = out
}

/** Сдвиг всех ссылок листа после вставки/удаления строк/колонок. */
function shiftSheetStructure(wb, ws, axis, at, count, insert, merges, rowMeta) {
  reapplyMerges(ws, merges, (rng) => XO.shiftRange(rng, axis, at, count, insert))
  if (axis === 'row' && rowMeta) restoreRows(ws, rowMeta, (r) => shiftNum(r, at, count, insert))
  for (const w of wb.worksheets) shiftFormulas(w, ws.name, axis, at, count, insert)
  shiftViews(ws, axis, at, count, insert)
  shiftAutoFilter(ws, axis, at, count, insert)
  shiftDataValidations(ws, axis, at, count, insert)
  shiftConditionalFormatting(ws, axis, at, count, insert)
}

/** Заполнить строку листа значениями/объектами { value, formula, numFmt, style, comment, hyperlink }. */
function fillRowValues(ws, r, arr) {
  for (let c = 0; c < arr.length; c++) {
    const v = arr[c]
    if (v === null || v === undefined) continue
    const cs = typeof v === 'object' && !Array.isArray(v) ? v : { value: v }
    const cell = ws.getCell(r, c + 1)
    cell.value = specValueToCell(cs)
    if (cs.numFmt) cell.numFmt = String(cs.numFmt)
    const st = mapCellStyle(cs.style)
    if (st) cell.style = Object.assign({}, cell.style, st)
    if (cs.comment) {
      const text = typeof cs.comment === 'string' ? cs.comment : cs.comment && cs.comment.text
      if (text) cell.note = { texts: [{ text: String(text) }] }
    }
    if (cs.hyperlink && typeof cs.hyperlink === 'string') {
      cell.value = { text: String(cs.value != null ? cs.value : cs.hyperlink), hyperlink: cs.hyperlink }
    }
  }
}

// ── Структурные операции (exceljs-модель) ──────────────────────────────────

function structInsertRows(wb, op) {
  const ws = wsByName(wb, op.sheet)
  const at = Number(op.at)
  const count = Math.max(1, Number(op.count || 1))
  if (!(at >= 1)) throw new Error('insert_rows: at (1-based) обязателен')
  const merges = detachMerges(ws)
  const rowMeta = snapshotRows(ws)
  const inserts = []
  for (let i = 0; i < count; i++) inserts.push([])
  ws.spliceRows(at, 0, ...inserts)
  if (Array.isArray(op.values)) {
    for (let i = 0; i < count; i++) {
      const v = op.values[i]
      if (Array.isArray(v)) fillRowValues(ws, at + i, v)
    }
  }
  shiftSheetStructure(wb, ws, 'row', at, count, true, merges, rowMeta)
  return true
}

function structDeleteRows(wb, op) {
  const ws = wsByName(wb, op.sheet)
  const at = Number(op.at)
  const count = Math.max(1, Number(op.count || 1))
  if (!(at >= 1)) throw new Error('delete_rows: at (1-based) обязателен')
  const merges = detachMerges(ws)
  const rowMeta = snapshotRows(ws)
  ws.spliceRows(at, count)
  shiftSheetStructure(wb, ws, 'row', at, count, false, merges, rowMeta)
  return true
}

function structInsertColumns(wb, op) {
  const ws = wsByName(wb, op.sheet)
  const at = Number(op.at)
  const count = Math.max(1, Number(op.count || 1))
  if (!(at >= 1)) throw new Error('insert_columns: at (1-based) обязателен')
  const merges = detachMerges(ws)
  const inserts = []
  for (let i = 0; i < count; i++) inserts.push([])
  ws.spliceColumns(at, 0, ...inserts)
  shiftSheetStructure(wb, ws, 'col', at, count, true, merges, null)
  return true
}

function structDeleteColumns(wb, op) {
  const ws = wsByName(wb, op.sheet)
  const at = Number(op.at)
  const count = Math.max(1, Number(op.count || 1))
  if (!(at >= 1)) throw new Error('delete_columns: at (1-based) обязателен')
  const merges = detachMerges(ws)
  ws.spliceColumns(at, count)
  shiftSheetStructure(wb, ws, 'col', at, count, false, merges, null)
  return true
}

function structAddSheet(wb, op) {
  if (!op.name) throw new Error('add_sheet: name обязателен')
  if (wb.getWorksheet(op.name)) throw new Error('Лист уже существует: ' + op.name)
  const ws = wb.addWorksheet(op.name)
  if (Array.isArray(op.columns)) {
    op.columns.forEach((c, i) => {
      const w = typeof c === 'object' && c ? c.width : c
      if (w != null) ws.getColumn(i + 1).width = Number(w)
    })
  }
  if (Array.isArray(op.rows)) {
    op.rows.forEach((row, i) => {
      if (Array.isArray(row)) fillRowValues(ws, i + 1, row)
      else if (row && Array.isArray(row.cells)) {
        fillRowValues(ws, i + 1, row.cells)
        if (row.height != null) ws.getRow(i + 1).height = Number(row.height)
      }
    })
  }
  return true
}

function structDeleteSheet(wb, op) {
  const ws = wsByName(wb, op.name)
  if (wb.worksheets.length <= 1) throw new Error('Нельзя удалить единственный лист')
  wb.removeWorksheet(ws.id)
  return true
}

function structRenameSheet(wb, op) {
  const ws = wsByName(wb, op.name)
  if (!op.to) throw new Error('rename_sheet: to обязателен')
  if (ws.name === op.to) return false
  if (wb.getWorksheet(op.to)) throw new Error('Лист уже существует: ' + op.to)
  ws.name = op.to
  return true
}

function structSort(wb, op) {
  const ws = wsByName(wb, op.sheet)
  if (!op.range) throw new Error('sort: range обязателен')
  const rng = parseRange(op.range)
  let colIdx
  if (typeof op.byColumn === 'string') {
    colIdx = /^[A-Za-z]+\d+$/.test(op.byColumn) ? parseRef(op.byColumn).col : lettersToNum(op.byColumn)
  } else colIdx = Number(op.byColumn || rng.c1)
  if (!(colIdx >= rng.c1 && colIdx <= rng.c2)) throw new Error('sort: byColumn вне диапазона')
  const asc = op.ascending !== false
  const rows = []
  for (let r = rng.r1; r <= rng.r2; r++) {
    const cells = []
    for (let c = rng.c1; c <= rng.c2; c++) {
      const cell = ws.findCell(r, c)
      cells.push(cell ? { value: cell.value, style: cloneStyle(cell.style), note: cell.note || null } : null)
    }
    rows.push(cells)
  }
  const keyOf = (cells) => {
    const c = cells[colIdx - rng.c1]
    return c ? plainValue(c.value) : null
  }
  const cmp = (a, b) => {
    const ka = keyOf(a.cells)
    const kb = keyOf(b.cells)
    if (ka == null && kb == null) return 0
    if (ka == null) return 1
    if (kb == null) return -1
    if (typeof ka === 'number' && typeof kb === 'number') return ka - kb
    return String(ka).localeCompare(String(kb), 'ru')
  }
  const order = rows.map((cells, i) => ({ cells, i }))
  order.sort((a, b) => {
    const d = cmp(a, b)
    return d === 0 ? a.i - b.i : (asc ? d : -d)
  })
  if (order.every((it, i) => it.i === i)) return false
  for (let i = 0; i < order.length; i++) {
    for (let c = 0; c < order[i].cells.length; c++) {
      const src = order[i].cells[c]
      const cell = ws.getCell(rng.r1 + i, rng.c1 + c)
      if (src) {
        cell.value = src.value
        cell.style = cloneStyle(src.style)
        if (src.note) cell.note = src.note
        else cell._comment = undefined
      } else {
        cell.value = null
        cell.style = {}
        cell._comment = undefined
      }
    }
  }
  return true
}

function structCopyRange(wb, op) {
  const ws = wsByName(wb, op.sheet)
  if (!op.from || !op.to) throw new Error('copy_range: from и to обязательны')
  const src = parseRange(op.from)
  const dst = parseRef(op.to)
  const h = src.r2 - src.r1 + 1
  const w = src.c2 - src.c1 + 1
  const grid = []
  let same = true
  for (let r = 0; r < h; r++) {
    const rowArr = []
    for (let c = 0; c < w; c++) {
      const cell = ws.findCell(src.r1 + r, src.c1 + c)
      const target = ws.findCell(dst.row + r, dst.col + c)
      const snap = cell ? { value: cell.value, style: cloneStyle(cell.style), note: cell.note || null } : null
      const cur = target ? { value: target.value, style: cloneStyle(target.style), note: target.note || null } : null
      if (JSON.stringify(snap) !== JSON.stringify(cur)) same = false
      rowArr.push(snap)
    }
    grid.push(rowArr)
  }
  if (same) return false
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const s = grid[r][c]
      const cell = ws.getCell(dst.row + r, dst.col + c)
      if (s) {
        cell.value = s.value
        cell.style = cloneStyle(s.style)
        if (s.note) cell.note = s.note
        else cell._comment = undefined
      } else {
        cell.value = null
        cell.style = {}
        cell._comment = undefined
      }
    }
  }
  return true
}

function structAddComment(wb, op) {
  const ws = wsByName(wb, op.sheet)
  if (!op.ref) throw new Error('add_comment: ref обязателен')
  if (op.text == null) throw new Error('add_comment: text обязателен')
  const { col, row } = parseRef(op.ref)
  const cell = ws.getCell(row, col)
  const text = String(op.text)
  if (cell.note && noteText(cell.note) === text) return false
  cell.note = { texts: [{ text }] }
  return true
}

function structRemoveComment(wb, op) {
  const ws = wsByName(wb, op.sheet)
  if (!op.ref) throw new Error('remove_comment: ref обязателен')
  const { col, row } = parseRef(op.ref)
  const cell = ws.findCell(row, col)
  if (!cell || !cell.note) return false
  cell._comment = undefined
  return true
}

async function structProtect(wb, op) {
  const ws = wsByName(wb, op.sheet)
  const prot = {}
  if (op.password) prot.password = op.password
  if (op.options && typeof op.options === 'object') Object.assign(prot, op.options)
  const opts = {}
  for (const k of ['selectLockedCells', 'selectUnlockedCells', 'formatCells', 'formatColumns', 'formatRows', 'insertRows', 'insertColumns', 'insertHyperlinks', 'deleteRows', 'deleteColumns', 'sort', 'autoFilter', 'pivotTables', 'objects', 'scenarios']) {
    if (prot[k] != null) opts[k] = !!prot[k]
  }
  await ws.protect(prot.password || undefined, Object.keys(opts).length ? opts : undefined)
  return true
}

async function applyStructOp(wb, op) {
  switch (op.op) {
    case 'insert_rows': return structInsertRows(wb, op)
    case 'delete_rows': return structDeleteRows(wb, op)
    case 'insert_columns': return structInsertColumns(wb, op)
    case 'delete_columns': return structDeleteColumns(wb, op)
    case 'add_sheet': return structAddSheet(wb, op)
    case 'delete_sheet': return structDeleteSheet(wb, op)
    case 'rename_sheet': return structRenameSheet(wb, op)
    case 'sort': return structSort(wb, op)
    case 'copy_range': return structCopyRange(wb, op)
    case 'add_comment': return structAddComment(wb, op)
    case 'remove_comment': return structRemoveComment(wb, op)
    case 'protect': return structProtect(wb, op)
    default: throw new Error('Неизвестная операция: ' + op.op)
  }
}

// ── XML-операции ───────────────────────────────────────────────────────────

function atRow(op) {
  const v = op.at != null ? op.at : op.row
  const n = Number(v == null ? 1 : v)
  return n >= 1 ? n : 1
}

function atCol(op) {
  const v = op.at != null ? op.at : op.column
  let n
  if (typeof v === 'string' && /^[A-Za-z]+$/.test(v)) n = lettersToNum(v)
  else n = Number(v == null ? 1 : v)
  return n >= 1 ? n : 1
}

function countOf(op) {
  const n = Number(op.count == null ? 1 : op.count)
  return n >= 1 ? n : 1
}

function applyXmlOp(book, op) {
  switch (op.op) {
    case 'set_cells': {
      if (!Array.isArray(op.cells)) throw new Error('set_cells: cells (массив) обязателен')
      let changed = false
      for (const c of op.cells) {
        if (!c || !c.ref) throw new Error('set_cells: у каждой ячейки нужен ref')
        if (book.setCell(op.sheet, c)) changed = true
      }
      return changed
    }
    case 'clear_cells':
      if (!op.range) throw new Error('clear_cells: range обязателен')
      return book.clearCells(op.sheet, op.range, op.clearStyle)
    case 'set_cell_style':
      if (!op.range) throw new Error('set_cell_style: range обязателен')
      return book.setCellStyle(op.sheet, op.range, op)
    case 'find_replace': {
      const n = book.findReplace(op.sheet, op.find, op.replace, { matchCase: !!op.matchCase, formulas: op.formulas })
      op._replaced = n
      return n > 0
    }
    case 'merge':
      if (!op.range) throw new Error('merge: range обязателен')
      return book.merge(op.sheet, op.range)
    case 'unmerge':
      if (!op.range) throw new Error('unmerge: range обязателен')
      return book.unmerge(op.sheet, op.range)
    case 'freeze':
      if (!op.ref) throw new Error('freeze: ref обязателен')
      parseRef(op.ref)
      return book.freeze(op.sheet, op.ref)
    case 'auto_filter':
      if (!op.range) throw new Error('auto_filter: range обязателен')
      parseRange(op.range)
      return book.autoFilter(op.sheet, op.range)
    case 'set_column_width':
      return book.setColumnWidth(op.sheet, op.column, op.width)
    case 'set_row_height':
      return book.setRowHeight(op.sheet, op.row, op.height)
    case 'hide_rows': return book.hideRows(op.sheet, atRow(op), countOf(op), true)
    case 'unhide_rows': return book.hideRows(op.sheet, atRow(op), countOf(op), false)
    case 'hide_columns': return book.hideColumns(op.sheet, atCol(op), countOf(op), true)
    case 'unhide_columns': return book.hideColumns(op.sheet, atCol(op), countOf(op), false)
    case 'set_tab_color':
      return book.setTabColor(op.name || op.sheet, op.color)
    case 'hide_sheet': return book.hideSheet(op.name, true, !!op.veryHidden)
    case 'unhide_sheet': return book.hideSheet(op.name, false)
    default: throw new Error('Неизвестная операция: ' + op.op)
  }
}

// ── Точка входа ────────────────────────────────────────────────────────────

/**
 * applyOps(path, ops, opts) → { changed, applied, warnings, stats, preview, version, backup }
 * opts: { keepVersions, historyRoot, dryRun, strict }
 */
async function applyOps(path, ops, opts) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops (массив операций) обязателен')
  opts = opts || {}
  for (const op of ops) {
    if (!op || !op.op) throw new Error('У операции не указан op. Доступно: ' + OP_NAMES.join(', '))
    if (!XML_OPS.has(op.op) && !STRUCT_OPS.has(op.op)) {
      throw new Error('Неизвестная операция: ' + op.op + '. Доступно: ' + OP_NAMES.join(', '))
    }
  }
  if (!fs.existsSync(path)) throw new Error('Файл не найден: ' + path)

  const original = fs.readFileSync(path)
  const version = safefile.versionOf(original)
  let buffer = original
  const warnings = []
  const applied = []
  let structChanged = false
  let wbDirty = false
  let book = null
  let wb = null
  let legacyPasswords = null

  const getBook = () => {
    if (!book) book = XO.Book.fromBuffer(buffer)
    return book
  }
  const flushBook = () => {
    if (!book) return
    if (book.dirty) buffer = book.toBuffer()
    book = null
  }
  const getWb = async () => {
    flushBook()
    if (!wb) {
      const dropped = detectDroppedParts(buffer)
      if (dropped.length) {
        if (opts.strict !== false) throw new Error(droppedMessage(dropped))
        warnings.push('exceljs-пересборка теряет части книги: ' + droppedList(dropped))
      }
      legacyPasswords = XO.collectLegacyPasswords(buffer)
      wb = new ExcelJS.Workbook()
      await wb.xlsx.load(buffer)
    }
    return wb
  }
  const writeWb = async () => {
    if (!wb) return
    if (!wbDirty) { wb = null; return }
    // Excel пересчитает формулы при открытии (exceljs теряет fullCalcOnLoad)
    wb.calcProperties = Object.assign({}, wb.calcProperties, { fullCalcOnLoad: true })
    let out = Buffer.from(await wb.xlsx.writeBuffer())
    if (legacyPasswords && Object.keys(legacyPasswords).length) out = XO.restoreLegacyPasswords(out, legacyPasswords)
    buffer = out
    wb = null
    wbDirty = false
  }

  for (const op of ops) {
    if (XML_OPS.has(op.op)) {
      await writeWb()
      applyXmlOp(getBook(), op)
    } else {
      const w = await getWb()
      if (await applyStructOp(w, op)) { wbDirty = true; structChanged = true }
    }
    applied.push(describeOp(op))
  }
  await writeWb()
  flushBook()

  const changed = structChanged || partsDiffer(original, buffer)
  const summary = summarize(await loadWorkbookBuffer(buffer))
  if (!changed) {
    // Ничего не изменилось — файл не перезаписываем (mtime/байты прежние)
    return { changed: false, applied, warnings, stats: summary.stats, preview: summary.preview, version, backup: null }
  }
  if (opts.dryRun) {
    return { changed: true, dryRun: true, applied, warnings, stats: summary.stats, preview: summary.preview, version: safefile.versionOf(buffer), backup: null }
  }
  const committed = safefile.commit(path, buffer, { keepVersions: opts.keepVersions, historyRoot: opts.historyRoot })
  if (docstate && docstate.record) await docstate.record(path, committed.version, { kind: 'excel' })
  for (const w of committed.warnings || []) warnings.push(w)
  return {
    changed: true,
    applied,
    warnings,
    stats: summary.stats,
    preview: summary.preview,
    version: committed.version,
    backup: committed.backup,
  }
}

function describeOp(op) {
  switch (op.op) {
    case 'set_cells': return 'set_cells: ' + (op.cells ? op.cells.length : 0) + ' яч. на "' + op.sheet + '"'
    case 'insert_rows': return 'insert_rows: ' + (op.count || 1) + ' стр. на ' + op.at + ' "' + op.sheet + '"'
    case 'delete_rows': return 'delete_rows: ' + (op.count || 1) + ' стр. с ' + op.at + ' "' + op.sheet + '"'
    case 'insert_columns': return 'insert_columns: ' + (op.count || 1) + ' кол. на ' + op.at + ' "' + op.sheet + '"'
    case 'delete_columns': return 'delete_columns: ' + (op.count || 1) + ' кол. с ' + op.at + ' "' + op.sheet + '"'
    case 'add_sheet': return 'add_sheet: "' + op.name + '"'
    case 'delete_sheet': return 'delete_sheet: "' + op.name + '"'
    case 'rename_sheet': return 'rename_sheet: "' + op.name + '" → "' + op.to + '"'
    case 'set_column_width': return 'set_column_width: ' + op.column + ' = ' + op.width + ' "' + op.sheet + '"'
    case 'merge': return 'merge: ' + op.range + ' "' + op.sheet + '"'
    case 'unmerge': return 'unmerge: ' + op.range + ' "' + op.sheet + '"'
    case 'freeze': return 'freeze: ' + op.ref + ' "' + op.sheet + '"'
    case 'auto_filter': return 'auto_filter: ' + op.range + ' "' + op.sheet + '"'
    case 'protect': return 'protect: "' + op.sheet + '"' + (op.password ? ' (с паролем)' : '')
    case 'sort': return 'sort: ' + op.range + ' по ' + op.byColumn + (op.ascending !== false ? ' ↑' : ' ↓')
    case 'set_row_height': return 'set_row_height: строка ' + op.row + ' = ' + op.height + ' "' + op.sheet + '"'
    case 'hide_rows': return 'hide_rows: ' + (op.count || 1) + ' стр. с ' + (op.at || 1) + ' "' + op.sheet + '"'
    case 'unhide_rows': return 'unhide_rows: ' + (op.count || 1) + ' стр. с ' + (op.at || 1) + ' "' + op.sheet + '"'
    case 'hide_columns': return 'hide_columns: ' + (op.count || 1) + ' кол. с ' + (op.at || 1) + ' "' + op.sheet + '"'
    case 'unhide_columns': return 'unhide_columns: ' + (op.count || 1) + ' кол. с ' + (op.at || 1) + ' "' + op.sheet + '"'
    case 'clear_cells': return 'clear_cells: ' + op.range + ' "' + op.sheet + '"'
    case 'find_replace': return 'find_replace: "' + op.find + '" → "' + (op.replace == null ? '' : op.replace) + '" (' + (op._replaced || 0) + ' яч.) "' + op.sheet + '"'
    case 'copy_range': return 'copy_range: ' + op.from + ' → ' + op.to + ' "' + op.sheet + '"'
    case 'set_cell_style': return 'set_cell_style: ' + op.range + ' "' + op.sheet + '"'
    case 'set_tab_color': return 'set_tab_color: "' + (op.name || op.sheet) + '" = ' + op.color
    case 'hide_sheet': return 'hide_sheet: "' + op.name + '"' + (op.veryHidden ? ' (veryHidden)' : '')
    case 'unhide_sheet': return 'unhide_sheet: "' + op.name + '"'
    case 'add_comment': return 'add_comment: ' + op.ref + ' "' + op.sheet + '"'
    case 'remove_comment': return 'remove_comment: ' + op.ref + ' "' + op.sheet + '"'
    default: return op.op
  }
}

module.exports = { applyOps, OP_NAMES, XML_OPS, STRUCT_OPS }


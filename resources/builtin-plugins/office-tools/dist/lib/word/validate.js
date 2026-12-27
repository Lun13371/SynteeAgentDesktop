// word/validate — проверка спеки и собранного .docx до записи на диск.
//
// Что ловим:
//  • недопустимые значения спеки (highlight HEX в w:highlight, цвет не HEX,
//    уровень заголовка, пустая таблица, битый LaTeX);
//  • невалидные enum-значения в готовом XML (ST_HighlightColor — только
//    именованные цвета; HEX там = «Файл повреждён» в Word);
//  • дубли wp:docPr id (DrawingML требует уникальных);
//  • битый пакет: незакрытые теги XML, связи в никуда, части без
//    [Content_Types].xml — это тоже «Файл повреждён».
//
// Всё это работает без установленного Office; проверка реальным Word —
// отдельная, опциональная (office_check / COM).

const { xmlWellFormed, validatePackage } = require('../core/validate')
const { HIGHLIGHT_ENUM, parseHighlight, parseTextColor } = require('./textcol')

const HIGHLIGHT_SET = new Set(HIGHLIGHT_ENUM)
const JC_VALUES = new Set(['start', 'center', 'end', 'both', 'left', 'right', 'medium', 'distribute', 'numTab', 'highKashida', 'lowKashida', 'thaiDistribute', 'leftKashida'])
const MATRIX_ENV_RE = /\\(?:begin|end)\{(matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|cases|aligned|array)\}/
const MATH_BLOCK_TYPES = new Set(['paragraph', 'heading', 'list', 'table', 'cover', 'toc', 'hr', 'pageBreak', 'bookmark', 'ref', 'image', 'math', 'hyperlink'])
const LINE_ATTRS_RE = /<w:highlight\b[^>]*w:val="([^"]*)"/g

/** Проверка LaTeX формулы: скобки, окружения, потерянные «\\» матриц. */
function checkLatex(latex, path, errors, warnings) {
  const s = String(latex == null ? '' : latex)
  if (!s.trim()) { errors.push({ path, message: 'пустой latex' }); return }
  const begins = (s.match(/\\begin\{/g) || []).length
  const ends = (s.match(/\\end\{/g) || []).length
  if (begins !== ends) {
    errors.push({ path, message: 'несбалансированные \\begin/\\end (' + begins + '/' + ends + ') — формула соберётся мусором' })
  }
  let depth = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') { i++; continue }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth < 0) { errors.push({ path, message: 'лишняя закрывающая скобка }' }); break }
    }
  }
  if (depth > 0) errors.push({ path, message: 'незакрытая фигурная скобка {' })
  if (MATRIX_ENV_RE.test(s) && s.includes('&') && !/\\\\/.test(s)) {
    warnings.push({ path, message: 'в матрице есть &, но нет разделителей строк \\\\ — проверьте, не потерялся ли бэкслэш' })
  }
}

/** Валидация JSON-спеки документа ДО сборки (понятные пути ошибок). */
function validateWordSpec(spec) {
  const errors = []
  const warnings = []
  if (!spec || typeof spec !== 'object') {
    return { errors: [{ path: 'spec', message: 'нужен объект документа' }], warnings }
  }
  if (!Array.isArray(spec.content)) errors.push({ path: 'spec.content', message: 'нужен массив блоков' })

  const checkStyle = (st, where) => {
    if (!st || typeof st !== 'object') return
    if (st.highlight !== undefined && st.highlight !== null && st.highlight !== '') {
      try { parseHighlight(st.highlight) } catch (e) { errors.push({ path: where + '.highlight', message: e.message }) }
    }
    if (st.color !== undefined && st.color !== null && String(st.color).toLowerCase() !== 'auto') {
      try { parseTextColor(st.color) } catch (e) { errors.push({ path: where + '.color', message: e.message }) }
    }
    if (st.size !== undefined) {
      const n = Number(st.size)
      if (!Number.isFinite(n) || n <= 0) errors.push({ path: where + '.size', message: 'size — положительное число (half-points, 22 = 11pt)' })
    }
    if (st.underline !== undefined && st.underline !== false && st.underline !== true) {
      const allowed = ['single', 'double', 'wave', 'dashed', 'dotted', 'thick']
      const v = String((st.underline && st.underline.type) || st.underline).toLowerCase()
      if (!allowed.includes(v)) errors.push({ path: where + '.underline', message: 'underline: ' + v + ' — допустимо ' + allowed.join(', ') })
    }
  }

  const walk = (blocks, base) => {
    if (!Array.isArray(blocks)) return
    blocks.forEach((b, i) => {
      const p = base + '[' + i + ']'
      if (!b || typeof b !== 'object') { errors.push({ path: p, message: 'блок должен быть объектом' }); return }
      const t = String(b.type || '')
      if (!MATH_BLOCK_TYPES.has(t)) errors.push({ path: p + '.type', message: 'неизвестный тип блока "' + t + '"' })
      checkStyle(b.style, p + '.style')
      if (b.highlight !== undefined) checkStyle({ highlight: b.highlight }, p)
      if (Array.isArray(b.runs)) {
        b.runs.forEach((r, j) => {
          const rp = p + '.runs[' + j + ']'
          if (!r || typeof r !== 'object') { errors.push({ path: rp, message: 'run должен быть объектом' }); return }
          checkStyle(r.style, rp + '.style')
          if (r.highlight !== undefined) checkStyle({ highlight: r.highlight }, rp)
          if (r.color !== undefined) checkStyle({ color: r.color }, rp)
          if (r.math !== undefined) checkLatex(r.math, rp + '.math', errors, warnings)
        })
      }
      if (t === 'heading') {
        const lvl = Number(b.level === undefined ? 1 : b.level)
        if (!(lvl >= 1 && lvl <= 6)) errors.push({ path: p + '.level', message: 'уровень заголовка 1..6' })
      }
      if (t === 'math') checkLatex(b.latex, p + '.latex', errors, warnings)
      if (t === 'table') {
        if (!Array.isArray(b.rows) || !b.rows.length) errors.push({ path: p + '.rows', message: 'таблица без строк' })
        else b.rows.forEach((row, ri) => {
          if (!Array.isArray(row) || !row.length) errors.push({ path: p + '.rows[' + ri + ']', message: 'строка таблицы без ячеек' })
          else row.forEach((cell, ci) => {
            const cp = p + '.rows[' + ri + '][' + ci + ']'
            if (cell && typeof cell === 'object') {
              checkStyle(cell.style, cp + '.style')
              if (cell.runs) walkInlineRuns(cell.runs, cp + '.runs', errors, warnings, checkStyle)
            }
          })
        })
      }
      if (t === 'image') {
        if (!b.path && !b.data) errors.push({ path: p, message: 'image: нужен path или data' })
      }
      if (t === 'list' && b.items !== undefined && !Array.isArray(b.items)) errors.push({ path: p + '.items', message: 'items должен быть массивом' })
    })
  }
  walk(spec.content, 'content')
  if (spec.header && Array.isArray(spec.header.blocks)) walk(spec.header.blocks, 'header.blocks')
  else if (spec.header && !Array.isArray(spec.header.blocks)) {
    for (const k of ['default', 'first', 'even']) {
      if (spec.header[k] && Array.isArray(spec.header[k].blocks)) walk(spec.header[k].blocks, 'header.' + k + '.blocks')
    }
  }
  if (spec.footer && Array.isArray(spec.footer.blocks)) walk(spec.footer.blocks, 'footer.blocks')
  if (spec.page && spec.page.watermark && spec.page.watermark.text !== undefined && !String(spec.page.watermark.text).trim()) {
    errors.push({ path: 'page.watermark.text', message: 'пустой текст водяного знака' })
  }
  return { errors, warnings }
}

function walkInlineRuns(runs, base, errors, warnings, checkStyle) {
  runs.forEach((r, j) => {
    if (r && typeof r === 'object') {
      checkStyle(r.style, base + '[' + j + '].style')
      if (r.math !== undefined) checkLatex(r.math, base + '[' + j + '].math', errors, warnings)
    }
  })
}

/**
 * Проверка готового .docx.
 * @param {Buffer} buffer
 * @param {{mode?: 'create'|'edit'}} [opts] edit — мягче к тому, что уже было
 *        в документе пользователя (только предупреждения)
 * @returns {{errors: Array, warnings: Array}}
 */
function validateWordBuffer(buffer, opts) {
  const mode = (opts && opts.mode) === 'edit' ? 'edit' : 'create'
  const errors = []
  const warnings = []
  let pkg
  try { pkg = require('../core/ooxml').Package.fromBuffer(buffer) } catch (e) {
    return { errors: [{ code: 'BAD_PACKAGE', message: e.message }], warnings }
  }
  const docXml = pkg.text('word/document.xml')
  if (!docXml) {
    errors.push({ code: 'NO_DOCUMENT', message: 'в пакете нет word/document.xml' })
    return { errors, warnings }
  }

  // 1. Пакет: XML-части, связи, Content_Types
  for (const e of validatePackage(pkg).errors) {
    // В правке документа пользователя уже существующие огрехи пакета не
    // должны блокировать наши точечные изменения — предупреждаем.
    if (mode === 'edit') warnings.push(e)
    else errors.push(e)
  }

  // 2. Enum-значения ST_HighlightColor в любых XML-частях (document/headers)
  const xmlParts = pkg.names().filter(n => /^word\/[^/]+\.xml$/.test(n))
  const badHighlight = []
  for (const part of xmlParts) {
    const xml = pkg.text(part) || ''
    let m
    LINE_ATTRS_RE.lastIndex = 0
    while ((m = LINE_ATTRS_RE.exec(xml))) {
      const val = m[1]
      if (!HIGHLIGHT_SET.has(val)) badHighlight.push({ part, value: val })
    }
  }
  for (const h of badHighlight) {
    const entry = {
      code: 'BAD_HIGHLIGHT',
      part: h.part,
      message: 'w:highlight w:val="' + h.value + '" — не из ST_HighlightColor; Word не откроет документ. Для произвольного цвета нужен w:shd fill',
    }
    if (mode === 'edit') warnings.push(entry)
    else errors.push(entry)
  }

  // 3. Уникальность wp:docPr id по всему пакету (document + колонтитулы)
  const ids = new Map()
  for (const part of xmlParts) {
    const xml = pkg.text(part) || ''
    const re = /<wp:docPr\b[^>]*\sid="([^"]*)"/g
    let m
    while ((m = re.exec(xml))) {
      const id = m[1]
      if (ids.has(id)) {
        const entry = { code: 'DUPLICATE_DOCPR', part, id, message: 'wp:docPr id="' + id + '" повторяется (' + ids.get(id) + ' и ' + part + ')' }
        if (mode === 'edit') warnings.push(entry)
        else errors.push(entry)
      } else ids.set(id, part)
    }
  }

  // 4. Порядок rPr/pPr — только для создаваемых документов. В существующих
  //    документах пользователя может быть что угодно, ломать это нельзя.
  if (mode === 'create') {
    const O = require('./ooxml')
    const orderCheck = (xml, tag, order, label) => {
      const re = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'g')
      let m
      while ((m = re.exec(xml))) {
        const inner = m[1]
        let lastIdx = -1
        for (const t of order) {
          const re2 = new RegExp('<' + t + '(?:\\s[^>]*)?/?>', 'g')
          let m2
          while ((m2 = re2.exec(inner))) {
            const idx = order.indexOf(t)
            if (idx < lastIdx) {
              errors.push({ code: 'BAD_ORDER', message: 'нарушен порядок ' + label + ': <' + t + '> после более позднего элемента' })
              return
            }
            lastIdx = idx
          }
        }
      }
    }
    orderCheck(docXml, 'w:rPr', O.RPR_ORDER, 'w:rPr')
    orderCheck(docXml, 'w:pPr', O.PPR_ORDER, 'w:pPr')
    // w:jc — только допустимые значения
    const re = /<w:jc\b[^>]*w:val="([^"]*)"/g
    let m
    while ((m = re.exec(docXml))) {
      if (!JC_VALUES.has(m[1])) errors.push({ code: 'BAD_JC', message: 'w:jc w:val="' + m[1] + '" — недопустимое выравнивание' })
    }
    // xmlWellFormed уже прогнан в validatePackage; отдельно ничего не нужно
  }

  return { errors, warnings }
}

module.exports = { validateWordSpec, validateWordBuffer, checkLatex, xmlWellFormed }

// ooxml — точечная правка .xlsx на уровне XML (xl/workbook.xml,
// xl/worksheets/sheetN.xml, xl/sharedStrings.xml, xl/styles.xml). Пакет не
// пересобирается: нетронутые части (комментарии, диаграммы, картинки,
// имена, кэш формул) остаются байт-в-байт.

const X = require('../core/xml')
const { Package } = require('../core/ooxml')
const { parseRef, parseRange, rangeToString, numToLetters, lettersToNum } = require('./cells')
const { toArgb, BORDER_STYLES } = require('./styles')

const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const CT = {
  sharedStrings: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml',
  styles: 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml',
}
const REL = {
  sharedStrings: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings',
  styles: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
  hyperlink: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
}

// Порядок дочерних элементов CT_Worksheet (Excel строго проверяет схему).
const SHEET_ORDER = [
  'sheetPr', 'dimension', 'sheetViews', 'sheetFormatPr', 'cols', 'sheetData', 'sheetCalcPr',
  'sheetProtection', 'protectedRanges', 'scenarios', 'autoFilter', 'sortState', 'dataConsolidate',
  'customSheetViews', 'mergeCells', 'phoneticPr', 'conditionalFormatting', 'dataValidations',
  'hyperlinks', 'printOptions', 'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks',
  'customProperties', 'cellWatches', 'ignoredErrors', 'smartTags', 'drawing', 'legacyDrawing',
  'legacyDrawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst',
]

const WB_ORDER = [
  'fileVersion', 'fileSharing', 'workbookPr', 'workbookProtection', 'bookViews', 'sheets',
  'functionGroups', 'externalReferences', 'definedNames', 'calcPr', 'oleSize', 'customWorkbookViews',
  'pivotCaches', 'smartTagPr', 'smartTagTypes', 'webPublishing', 'fileRecoveryPr', 'webPublishObjects', 'extLst',
]

const STYLE_ORDER = ['numFmts', 'fonts', 'fills', 'borders', 'cellStyleXfs', 'cellXfs', 'cellStyles', 'dxfs', 'tableStyles', 'colors', 'extLst']

const BUILTIN_NUMFMT = {
  General: 0, '0': 1, '0.00': 2, '#,##0': 3, '#,##0.00': 4, '0%': 9, '0.00%': 10, '0.00E+00': 11,
  '# ?/?': 12, '# ??/??': 13, 'mm-dd-yy': 14, 'd-mmm-yy': 15, 'd-mmm': 16, 'mmm-yy': 17,
  'h:mm AM/PM': 18, 'h:mm:ss AM/PM': 19, 'h:mm': 20, 'h:mm:ss': 21, 'm/d/yy h:mm': 22,
  'mm:ss': 45, '[h]:mm:ss': 46, 'mmss.0': 47, '##0.0E+0': 48, '@': 49,
}

/** Атрибуты открывающего тега → объект (порядок сохраняется). */
function attrsOf(tag) {
  const out = {}
  const re = /([A-Za-z_][\w:.-]*)="([^"]*)"/g
  let m
  while ((m = re.exec(String(tag)))) out[m[1]] = X.unesc(m[2])
  return out
}

/** Вставить элемент в нужное место по порядку схемы (или перед </корень>). */
function insertOrdered(xml, tag, str, order) {
  const idx = order.indexOf(tag)
  const after = idx >= 0 ? order.slice(idx + 1) : []
  let pos = -1
  for (const name of after) {
    const el = X.elements(xml, name)[0]
    if (el && (pos < 0 || el.start < pos)) pos = el.start
  }
  if (pos >= 0) return xml.slice(0, pos) + str + xml.slice(pos)
  const close = xml.lastIndexOf('</')
  if (close >= 0) return xml.slice(0, close) + str + xml.slice(close)
  return xml + str
}

/** Заменить/добавить блок <tag count="N">inner</tag> в порядке order. */
function setBlock(xml, tag, innerXml, order, attrs) {
  const el = X.elements(xml, tag)[0]
  const attrStr = attrs ? Object.entries(attrs).map(([k, v]) => ' ' + k + '="' + X.escAttr(v) + '"').join('') : ''
  const block = '<' + tag + attrStr + '>' + innerXml + '</' + tag + '>'
  if (el) return X.splice(xml, el.start, el.end, block)
  return insertOrdered(xml, tag, block, order)
}

/** Внутреннее содержимое элемента без открывающего/закрывающего тегов. */
function bodyOf(elXml) {
  if (!elXml) return ''
  const openEnd = elXml.indexOf('>') + 1
  if (/\/>\s*$/.test(elXml)) return ''
  return elXml.slice(openEnd, elXml.lastIndexOf('</'))
}

function openTagOf(elXml) {
  return elXml.slice(0, elXml.indexOf('>') + 1)
}

// ── Стили (xl/styles.xml) ──────────────────────────────────────────────────

const XF_ATTR_ORDER = ['numFmtId', 'fontId', 'fillId', 'borderId', 'xfId', 'applyNumberFormat', 'applyFont', 'applyFill', 'applyBorder', 'applyAlignment', 'applyProtection', 'quotePrefix', 'pivotButton']
const ALIGN_ATTRS = ['horizontal', 'vertical', 'textRotation', 'wrapText', 'shrinkToFit', 'indent', 'justifyLastLine', 'readingOrder', 'relativeIndent']
const BORDER_SIDES = ['left', 'right', 'top', 'bottom', 'diagonal']

const DEFAULT_FONT_XML = '<font><sz val="11"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>'
const DEFAULT_BORDER_XML = '<border><left/><right/><top/><bottom/><diagonal/></border>'
const DEFAULT_XF_XML = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'

function parseFontXml(xml) {
  const f = { bold: false, italic: false, strike: false, underline: null, size: null, color: null, colorTheme: null, colorTint: null, name: null, family: null, charset: null, scheme: null }
  if (!xml) return f
  const get = (tag) => X.elements(xml, tag)[0]
  const off = (el) => /val="(0|false)"/.test(el.xml)
  const b = get('b'); if (b) f.bold = !off(b)
  const it = get('i'); if (it) f.italic = !off(it)
  const st = get('strike'); if (st) f.strike = !off(st)
  const u = get('u'); if (u) { const v = X.getAttr(u.xml, 'val'); f.underline = v && v !== 'single' ? v : true }
  const sz = get('sz'); if (sz) f.size = Number(X.getAttr(sz.xml, 'val'))
  const c = get('color')
  if (c) {
    const rgb = X.getAttr(c.xml, 'rgb')
    if (rgb) f.color = String(rgb).toUpperCase()
    const th = X.getAttr(c.xml, 'theme')
    if (th != null) f.colorTheme = Number(th)
    const tn = X.getAttr(c.xml, 'tint')
    if (tn != null) f.colorTint = Number(tn)
  }
  const n = get('name'); if (n) f.name = X.getAttr(n.xml, 'val')
  const fam = get('family'); if (fam) f.family = Number(X.getAttr(fam.xml, 'val'))
  const ch = get('charset'); if (ch) f.charset = Number(X.getAttr(ch.xml, 'val'))
  const sc = get('scheme'); if (sc) f.scheme = X.getAttr(sc.xml, 'val')
  return f
}

function fontXml(f) {
  let s = '<font>'
  if (f.bold) s += '<b/>'
  if (f.italic) s += '<i/>'
  if (f.strike) s += '<strike/>'
  if (f.underline) s += f.underline === true ? '<u/>' : '<u val="' + X.escAttr(f.underline) + '"/>'
  if (f.size != null) s += '<sz val="' + f.size + '"/>'
  if (f.color) s += '<color rgb="' + X.escAttr(f.color) + '"/>'
  else if (f.colorTheme != null) s += '<color theme="' + f.colorTheme + '"' + (f.colorTint != null ? ' tint="' + f.colorTint + '"' : '') + '/>'
  if (f.name) s += '<name val="' + X.escAttr(f.name) + '"/>'
  if (f.family != null) s += '<family val="' + f.family + '"/>'
  if (f.charset != null) s += '<charset val="' + f.charset + '"/>'
  if (f.scheme) s += '<scheme val="' + X.escAttr(f.scheme) + '"/>'
  return s + '</font>'
}

function fontKey(f) {
  return JSON.stringify([f.bold, f.italic, f.strike, f.underline, f.size, f.color, f.colorTheme, f.colorTint, f.name, f.family, f.charset, f.scheme])
}

function applyFontPatch(f, p) {
  if (p.name != null) f.name = String(p.name)
  if (p.size != null) f.size = Number(p.size)
  if (p.bold != null) f.bold = !!p.bold
  if (p.italic != null) f.italic = !!p.italic
  if (p.strike != null) f.strike = !!p.strike
  if (p.underline !== undefined) {
    if (p.underline === false || p.underline == null) f.underline = null
    else f.underline = p.underline === true ? true : String(p.underline)
  }
  if (p.color !== undefined) {
    if (p.color == null) { f.color = null; f.colorTheme = null; f.colorTint = null }
    else if (typeof p.color === 'string') { f.color = toArgb(p.color); f.colorTheme = null; f.colorTint = null }
    else if (typeof p.color === 'object' && p.color.argb) { f.color = toArgb(p.color.argb); f.colorTheme = null; f.colorTint = null }
  }
}

function parseBorderXml(xml) {
  const b = {}
  if (!xml) return b
  for (const side of BORDER_SIDES) {
    const el = X.elements(xml, side)[0]
    if (!el) continue
    const style = X.getAttr(el.xml, 'style')
    if (!style) continue
    const c = X.elements(el.xml, 'color')[0]
    let color = null
    if (c) {
      const rgb = X.getAttr(c.xml, 'rgb')
      if (rgb) color = String(rgb).toUpperCase()
      else {
        const th = X.getAttr(c.xml, 'theme')
        if (th != null) color = 'theme:' + th
      }
    }
    b[side] = { style, color }
  }
  return b
}

function borderXml(b) {
  let s = '<border>'
  for (const side of ['left', 'right', 'top', 'bottom']) {
    const v = b[side]
    if (v) s += '<' + side + ' style="' + X.escAttr(v.style) + '">' + (v.color ? '<color rgb="' + X.escAttr(v.color) + '"/>' : '<color auto="1"/>') + '</' + side + '>'
    else s += '<' + side + '/>'
  }
  const d = b.diagonal
  s += d ? '<diagonal style="' + X.escAttr(d.style) + '">' + (d.color ? '<color rgb="' + X.escAttr(d.color) + '"/>' : '') + '</diagonal>' : '<diagonal/>'
  return s + '</border>'
}

function applyBorderPatch(b, patch) {
  for (const side of ['left', 'right', 'top', 'bottom']) {
    if (patch[side] === undefined) continue
    const v = patch[side]
    if (v === null || v === false) { delete b[side]; continue }
    if (typeof v === 'string') { b[side] = { style: v, color: 'FF000000' }; continue }
    if (v && typeof v === 'object') {
      const style = v.style || 'thin'
      if (!BORDER_STYLES.includes(style)) continue
      b[side] = { style, color: toArgb(v.color || '000000') }
    }
  }
}

function parseXf(xml) {
  const open = openTagOf(xml)
  const selfClosed = /\/>\s*$/.test(xml)
  const body = selfClosed ? '' : bodyOf(xml)
  const al = X.elements(body, 'alignment')[0]
  const prot = X.elements(body, 'protection')[0]
  return { attrs: attrsOf(open), alignment: al ? attrsOf(al.xml) : null, protection: prot ? prot.xml : null }
}

function alignmentXml(al) {
  let s = '<alignment'
  for (const k of ALIGN_ATTRS) {
    const v = al[k]
    if (v === undefined || v === null || v === false || v === '') continue
    s += ' ' + k + '="' + X.escAttr(v === true ? '1' : v) + '"'
  }
  return s + '/>'
}

function xfXml(xf) {
  const a = xf.attrs
  const ordered = {}
  for (const k of XF_ATTR_ORDER) if (a[k] !== undefined) ordered[k] = a[k]
  for (const k of Object.keys(a)) if (ordered[k] === undefined) ordered[k] = a[k]
  let s = '<xf'
  for (const [k, v] of Object.entries(ordered)) s += ' ' + k + '="' + X.escAttr(v) + '"'
  let inner = ''
  if (xf.alignment && Object.keys(xf.alignment).length) inner += alignmentXml(xf.alignment)
  if (xf.protection) inner += xf.protection
  return inner ? s + '>' + inner + '</xf>' : s + '/>'
}

function xfKey(xml) {
  const xf = parseXf(xml)
  const a = xf.attrs
  const align = xf.alignment ? Object.keys(xf.alignment).sort().map((k) => k + '=' + xf.alignment[k]).join(';') : ''
  return [
    a.numFmtId || '0', a.fontId || '0', a.fillId || '0', a.borderId || '0', a.xfId || '0',
    a.applyFont || '', a.applyFill || '', a.applyBorder || '', a.applyNumberFormat || '',
    a.applyAlignment || '', a.quotePrefix || '', a.pivotButton || '', align, xf.protection || '',
  ].join('|')
}

function cleanAlignment(al) {
  const out = {}
  for (const k of ['horizontal', 'vertical', 'textRotation', 'wrapText', 'shrinkToFit', 'indent', 'justifyLastLine', 'readingOrder']) {
    if (al[k] === undefined) continue
    if (al[k] === null || al[k] === false || al[k] === '') { if (k === 'wrapText' || k === 'shrinkToFit') out[k] = false; continue }
    out[k] = al[k] === true ? '1' : al[k]
  }
  return out
}

function defaultStylesXml() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<styleSheet xmlns="' + NS_MAIN + '">'
    + '<fonts count="1">' + DEFAULT_FONT_XML + '</fonts>'
    + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
    + '<borders count="1">' + DEFAULT_BORDER_XML + '</borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="1">' + DEFAULT_XF_XML + '</cellXfs>'
    + '</styleSheet>'
}

function listOf(xml, block, child) {
  const b = X.elements(xml, block)[0]
  if (!b) return []
  return X.elements(b.xml, child).map((e) => e.xml)
}

class Styles {
  constructor(xml) {
    this.xml = xml || defaultStylesXml()
    this.dirty = false
    this.numFmts = []
    this.fonts = []
    this.fills = []
    this.borders = []
    this.cellXfs = []
    this._parsed = false
    this._memo = new Map()
    this._fontKeys = []
    this._fillKeys = []
    this._borderKeys = []
  }

  parse() {
    if (this._parsed) return
    this._parsed = true
    const xml = this.xml
    const nfEl = X.elements(xml, 'numFmts')[0]
    if (nfEl) {
      for (const nf of X.elements(nfEl.xml, 'numFmt')) {
        this.numFmts.push({ id: Number(X.getAttr(nf.xml, 'numFmtId')), code: X.getAttr(nf.xml, 'formatCode') || '' })
      }
    }
    this.fonts = listOf(xml, 'fonts', 'font')
    this.fills = listOf(xml, 'fills', 'fill')
    this.borders = listOf(xml, 'borders', 'border')
    this.cellXfs = listOf(xml, 'cellXfs', 'xf')
  }

  _internFont(font) {
    const key = fontKey(font)
    for (let i = 0; i < this.fonts.length; i++) {
      if (!this._fontKeys[i]) this._fontKeys[i] = fontKey(parseFontXml(this.fonts[i]))
      if (this._fontKeys[i] === key) return i
    }
    this.fonts.push(fontXml(font))
    this._fontKeys.push(key)
    this._fontsDirty = true
    this.dirty = true
    return this.fonts.length - 1
  }

  _fillKey(xml) {
    const fg = X.elements(xml, 'fgColor')[0]
    if (!fg) return null
    const rgb = X.getAttr(fg.xml, 'rgb')
    if (!rgb) return null
    const pf = X.elements(xml, 'patternFill')[0]
    const pt = pf ? X.getAttr(pf.xml, 'patternType') : null
    return pt === 'solid' ? String(rgb).toUpperCase() : null
  }

  _internFill(argb) {
    for (let i = 0; i < this.fills.length; i++) {
      if (!(i in this._fillKeys)) this._fillKeys[i] = this._fillKey(this.fills[i])
      if (this._fillKeys[i] === argb) return i
    }
    this.fills.push('<fill><patternFill patternType="solid"><fgColor rgb="' + argb + '"/><bgColor indexed="64"/></patternFill></fill>')
    this._fillKeys.push(argb)
    this._fillsDirty = true
    this.dirty = true
    return this.fills.length - 1
  }

  _internBorder(border) {
    const xml = borderXml(border)
    const key = xml.replace(/\s+/g, ' ')
    for (let i = 0; i < this.borders.length; i++) {
      if (!this._borderKeys[i]) this._borderKeys[i] = borderXml(parseBorderXml(this.borders[i])).replace(/\s+/g, ' ')
      if (this._borderKeys[i] === key) return i
    }
    this.borders.push(xml)
    this._borderKeys.push(key)
    this._bordersDirty = true
    this.dirty = true
    return this.borders.length - 1
  }

  _numFmtId(code) {
    if (BUILTIN_NUMFMT[code] !== undefined) return BUILTIN_NUMFMT[code]
    for (const nf of this.numFmts) if (nf.code === code) return nf.id
    let max = 163
    for (const nf of this.numFmts) if (nf.id > max) max = nf.id
    const id = max + 1
    this.numFmts.push({ id, code })
    this._numFmtsDirty = true
    this.dirty = true
    return id
  }

  /**
   * Стиль ячейки: baseIdx — текущий индекс cellXfs, patch — { font, fill, border, alignment, numFmt }.
   * Возвращает индекс cellXfs (создаёт/переиспользует записи).
   */
  applyStyle(baseIdx, patch) {
    this.parse()
    const key = baseIdx + '|' + JSON.stringify(patch)
    if (this._memo.has(key)) return this._memo.get(key)
    const base = parseXf(this.cellXfs[baseIdx] || DEFAULT_XF_XML)
    const xf = { attrs: Object.assign({}, base.attrs), alignment: base.alignment ? Object.assign({}, base.alignment) : null, protection: base.protection }
    const setAttr = (k, v) => { xf.attrs[k] = String(v) }

    if (patch.font && typeof patch.font === 'object') {
      const font = parseFontXml(this.fonts[Number(xf.attrs.fontId || 0)] || DEFAULT_FONT_XML)
      applyFontPatch(font, patch.font)
      setAttr('fontId', this._internFont(font))
      setAttr('applyFont', '1')
    }
    if (patch.fill !== undefined) {
      if (patch.fill === null || patch.fill === false) {
        setAttr('fillId', 0)
        setAttr('applyFill', '1')
      } else {
        const hex = typeof patch.fill === 'string' ? patch.fill : (patch.fill && (patch.fill.color || patch.fill.argb || patch.fill.fgColor))
        if (hex) {
          setAttr('fillId', this._internFill(toArgb(hex)))
          setAttr('applyFill', '1')
        }
      }
    }
    if (patch.border && typeof patch.border === 'object') {
      const border = parseBorderXml(this.borders[Number(xf.attrs.borderId || 0)] || DEFAULT_BORDER_XML)
      applyBorderPatch(border, patch.border)
      setAttr('borderId', this._internBorder(border))
      setAttr('applyBorder', '1')
    }
    if (patch.numFmt !== undefined && patch.numFmt !== null) {
      const code = String(patch.numFmt)
      setAttr('numFmtId', code === 'General' || code === '' ? 0 : this._numFmtId(code))
      setAttr('applyNumberFormat', '1')
    }
    if (patch.alignment && typeof patch.alignment === 'object') {
      xf.alignment = Object.assign({}, xf.alignment || {}, cleanAlignment(patch.alignment))
      setAttr('applyAlignment', '1')
    }

    const xml = xfXml(xf)
    const k = xfKey(xml)
    let idx = -1
    for (let i = 0; i < this.cellXfs.length; i++) {
      if (xfKey(this.cellXfs[i]) === k) { idx = i; break }
    }
    if (idx < 0) {
      this.cellXfs.push(xml)
      this._xfsDirty = true
      this.dirty = true
      idx = this.cellXfs.length - 1
    }
    this._memo.set(key, idx)
    return idx
  }

  flush() {
    if (!this.dirty) return null
    let xml = this.xml
    const set = (tag, items) => {
      const block = '<' + tag + ' count="' + items.length + '">' + items.join('') + '</' + tag + '>'
      const el = X.elements(xml, tag)[0]
      xml = el ? X.splice(xml, el.start, el.end, block) : insertOrdered(xml, tag, block, STYLE_ORDER)
    }
    if (this._numFmtsDirty) set('numFmts', this.numFmts.map((n) => '<numFmt numFmtId="' + n.id + '" formatCode="' + X.escAttr(n.code) + '"/>'))
    if (this._fontsDirty) set('fonts', this.fonts)
    if (this._fillsDirty) set('fills', this.fills)
    if (this._bordersDirty) set('borders', this.borders)
    if (this._xfsDirty) set('cellXfs', this.cellXfs)
    this.xml = xml
    this.dirty = false
    return xml
  }
}

// ── Общие строки (xl/sharedStrings.xml) ────────────────────────────────────

function needsPreserve(s) {
  return /^\s|\s$|\n|\t| {2}/.test(s)
}

class SharedStrings {
  constructor(xml) {
    this.items = []
    this.texts = []
    this.refs = 0
    this.added = false
    this.openTag = '<sst xmlns="' + NS_MAIN + '" count="0" uniqueCount="0">'
    if (xml) {
      const el = X.elements(xml, 'sst')[0]
      if (el) {
        this.openTag = openTagOf(el.xml)
        this.refs = Number(X.getAttr(this.openTag, 'count') || 0)
        for (const si of X.elements(el.xml, 'si')) {
          this.items.push(si.xml)
          this.texts.push(X.textOf(si.xml, 't'))
        }
      }
    }
  }

  textAt(idx) {
    return this.texts[idx]
  }

  /**
   * Найти/добавить строку; вернуть индекс. count/uniqueCount в <sst>
   * правим только при добавлении новой строки — переиспользование
   * существующей не должно переписывать xl/sharedStrings.xml (иначе
   * нулевая правка ячейки меняла бы файл).
   */
  add(text) {
    const s = String(text == null ? '' : text)
    const idx = this.texts.indexOf(s)
    if (idx >= 0) return idx
    const xml = '<si><t' + (needsPreserve(s) ? ' xml:space="preserve"' : '') + '>' + X.esc(s) + '</t></si>'
    this.items.push(xml)
    this.texts.push(s)
    this.refs++
    this.added = true
    return this.items.length - 1
  }

  flush() {
    if (!this.added) return null
    const open = X.setAttr(X.setAttr(this.openTag, 'count', String(this.refs)), 'uniqueCount', String(this.items.length))
    return open + this.items.join('') + '</sst>'
  }
}

// ── Ссылки формул: сдвиг при вставке/удалении строк и колонок ──────────────

const REF_RE = /(?:(?:'((?:[^']|'')+)'|([A-Za-z_\u0410-\u044F][A-Za-z0-9_.\u0410-\u044F]*))!)?(\$?[A-Za-z]{1,3}\$?\d+:\$?[A-Za-z]{1,3}\$?\d+|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+|\$?[A-Za-z]{1,3}\$?\d+)/y

function isRefBoundary(prev) {
  return !prev || !/[A-Za-z0-9_.$\u0410-\u044F]/.test(prev)
}

function isRefStart(ch, prev) {
  if (!isRefBoundary(prev)) return false
  return /['$A-Za-z0-9_\u0410-\u044F]/.test(ch)
}

function boundaryAfter(s, pos, len) {
  const next = s[pos + len]
  if (!next) return true
  return !/[A-Za-z0-9_.$\u0410-\u044F(]/.test(next)
}

/** Сдвиг интервала [n1, n2] (1-based, включительно). null — интервал удалён целиком. */
function shiftSpan(n1, n2, at, count, insert) {
  if (insert) return [n1 >= at ? n1 + count : n1, n2 >= at ? n2 + count : n2]
  if (n2 < at) return [n1, n2]
  if (n1 >= at + count) return [n1 - count, n2 - count]
  const a = n1 < at ? n1 : at
  const b = n2 >= at + count ? n2 - count : at - 1
  if (a > b || b < 1) return null
  return [a, b]
}

/** Сдвиг диапазона {c1,r1,c2,r2}; null — диапазон удалён. */
function shiftRange(rng, axis, at, count, insert) {
  const k1 = axis === 'row' ? 'r1' : 'c1'
  const k2 = axis === 'row' ? 'r2' : 'c2'
  const res = shiftSpan(rng[k1], rng[k2], at, count, insert)
  if (!res) return null
  const out = Object.assign({}, rng)
  out[k1] = res[0]
  out[k2] = res[1]
  return out
}

function shiftCellPart(part, axis, at, count, insert) {
  // одиночная ссылка вида $A$1 / $A / $1
  let m = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/.exec(part)
  if (m) {
    if (axis === 'row') {
      const n = Number(m[4])
      if (insert) return m[1] + m[2] + m[3] + (n >= at ? n + count : n)
      if (n < at) return part
      if (n >= at + count) return m[1] + m[2] + m[3] + (n - count)
      return '#REF!' // строка удалена
    }
    const c = lettersToNum(m[2])
    if (insert) return m[1] + (c >= at ? numToLetters(c + count) : m[2]) + m[3] + m[4]
    if (c < at) return part
    if (c >= at + count) return m[1] + numToLetters(c - count) + m[3] + m[4]
    return '#REF!' // колонка удалена
  }
  m = /^(\$?)([A-Za-z]{1,3})$/.exec(part)
  if (m) {
    if (axis === 'row') return part // целая колонка от строк не зависит
    const c = lettersToNum(m[2])
    if (insert) return m[1] + (c >= at ? numToLetters(c + count) : m[2])
    if (c < at) return part
    if (c >= at + count) return m[1] + numToLetters(c - count)
    return m[1] + numToLetters(Math.max(1, at - 1))
  }
  m = /^(\$?)(\d+)$/.exec(part)
  if (m) {
    if (axis === 'col') return part // целая строка от колонок не зависит
    const n = Number(m[2])
    if (insert) return m[1] + (n >= at ? n + count : n)
    if (n < at) return part
    if (n >= at + count) return m[1] + (n - count)
    return m[1] + Math.max(1, at - 1)
  }
  return part
}

function shiftRefToken(ref, axis, at, count, insert) {
  const parts = ref.split(':')
  if (parts.length === 1) return shiftCellPart(parts[0], axis, at, count, insert)
  const isRowRange = /^\$?\d+$/.test(parts[0]) && /^\$?\d+$/.test(parts[1])
  const isColRange = /^\$?[A-Za-z]{1,3}$/.test(parts[0]) && /^\$?[A-Za-z]{1,3}$/.test(parts[1])
  if (isRowRange) {
    if (axis !== 'row') return ref
    const res = shiftSpan(Number(parts[0].replace('$', '')), Number(parts[1].replace('$', '')), at, count, insert)
    if (!res) return '#REF!'
    return (parts[0].startsWith('$') ? '$' : '') + res[0] + ':' + (parts[1].startsWith('$') ? '$' : '') + res[1]
  }
  if (isColRange) {
    if (axis !== 'col') return ref
    const res = shiftSpan(lettersToNum(parts[0].replace('$', '')), lettersToNum(parts[1].replace('$', '')), at, count, insert)
    if (!res) return '#REF!'
    return (parts[0].startsWith('$') ? '$' : '') + numToLetters(res[0]) + ':' + (parts[1].startsWith('$') ? '$' : '') + numToLetters(res[1])
  }
  const a = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/.exec(parts[0])
  const b = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/.exec(parts[1])
  if (!a || !b) return ref
  let n1 = axis === 'row' ? Number(a[4]) : lettersToNum(a[2])
  let n2 = axis === 'row' ? Number(b[4]) : lettersToNum(b[2])
  const res = shiftSpan(n1, n2, at, count, insert)
  if (!res) return '#REF!'
  const fa = axis === 'row' ? a[1] + a[2] + a[3] + res[0] : a[1] + numToLetters(res[0]) + a[3] + a[4]
  const fb = axis === 'row' ? b[1] + b[2] + b[3] + res[1] : b[1] + numToLetters(res[1]) + b[3] + b[4]
  return fa + ':' + fb
}

/**
 * Сдвиг ссылок в формуле. Сдвигаются только ссылки, указывающие на
 * редактируемый лист: "Лист!B6" — если Лист === editedSheet; ссылки без
 * префикса — только на самом editedSheet. Строковые литералы не трогаются.
 * ctx: { currentSheet, editedSheet, axis: 'row'|'col', at, count, insert }
 */
function shiftFormula(formula, ctx) {
  const s = String(formula || '')
  let out = ''
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === '"') {
      let j = i + 1
      while (j < s.length) {
        if (s[j] === '"') {
          if (s[j + 1] === '"') { j += 2; continue }
          j++
          break
        }
        j++
      }
      out += s.slice(i, j)
      i = j
      continue
    }
    if (isRefStart(ch, s[i - 1])) {
      REF_RE.lastIndex = i
      const m = REF_RE.exec(s)
      if (m && boundaryAfter(s, i, m[0].length)) {
        const quoted = m[1]
        const plain = m[2]
        const ref = m[3]
        let sheet = null
        if (quoted != null) sheet = quoted.replace(/''/g, "'")
        else if (plain != null) sheet = plain
        const targetSheet = sheet == null ? ctx.currentSheet : sheet
        if (targetSheet === ctx.editedSheet) {
          out += (m[0].slice(0, m[0].length - ref.length)) + shiftRefToken(ref, ctx.axis, ctx.at, ctx.count, ctx.insert)
        } else {
          out += m[0]
        }
        i += m[0].length
        continue
      }
    }
    out += ch
    i++
  }
  return out
}

// ── definedNames / пароль защиты ───────────────────────────────────────────

/** <definedNames> из xl/workbook.xml → [{ name, range, localSheetId?, hidden? }]. */
function parseDefinedNames(workbookXml) {
  const el = X.elements(workbookXml, 'definedNames')[0]
  if (!el) return []
  const out = []
  for (const dn of X.elements(el.xml, 'definedName')) {
    const name = X.getAttr(dn.xml, 'name')
    if (!name) continue
    const item = { name, range: X.unesc(bodyOf(dn.xml)) }
    const local = X.getAttr(dn.xml, 'localSheetId')
    if (local != null) item.localSheetId = Number(local)
    if (X.getAttr(dn.xml, 'hidden') === '1') item.hidden = true
    out.push(item)
  }
  return out
}

/** Записать definedNames в готовый буфер (xl/workbook.xml), не трогая exceljs. */
function injectDefinedNames(buffer, list) {
  if (!Array.isArray(list) || !list.length) return buffer
  const pkg = Package.fromBuffer(buffer)
  let xml = pkg.text('xl/workbook.xml')
  if (!xml) return buffer
  const existing = X.elements(xml, 'definedNames')[0]
  const existingXml = existing ? existing.xml : ''
  const entries = []
  for (const dn of list) {
    if (!dn || !dn.name) continue
    const text = dn.range != null ? String(dn.range) : (Array.isArray(dn.ranges) ? dn.ranges.join(',') : '')
    if (!text) continue
    const localAttr = dn.localSheetId != null ? ' localSheetId="' + Number(dn.localSheetId) + '"' : ''
    if (existingXml && new RegExp('name="' + X.reEsc(X.escAttr(dn.name)) + '"' + (dn.localSheetId != null ? ' localSheetId="' + Number(dn.localSheetId) + '"' : '')).test(existingXml)) continue
    entries.push('<definedName name="' + X.escAttr(dn.name) + '"' + localAttr + (dn.hidden ? ' hidden="1"' : '') + '>' + X.esc(text) + '</definedName>')
  }
  if (!entries.length) return buffer
  if (existing) {
    const body = bodyOf(existing.xml)
    const next = '<definedNames>' + body + entries.join('') + '</definedNames>'
    xml = X.splice(xml, existing.start, existing.end, next)
  } else {
    xml = insertOrdered(xml, 'definedNames', '<definedNames>' + entries.join('') + '</definedNames>', WB_ORDER)
  }
  pkg.set('xl/workbook.xml', xml)
  return pkg.toBuffer()
}

/** Законный пароль защиты листа (атрибут password="XXXX") из XML листа. */
function rawSheetProtection(sheetXml) {
  const sp = X.elements(sheetXml, 'sheetProtection')[0]
  if (!sp) return null
  const open = openTagOf(sp.xml)
  const out = {}
  const password = X.getAttr(open, 'password')
  if (password) out.password = password
  const alg = X.getAttr(open, 'algorithmName')
  if (alg) {
    out.algorithmName = alg
    const hv = X.getAttr(open, 'hashValue'); if (hv) out.hashValue = hv
    const sv = X.getAttr(open, 'saltValue'); if (sv) out.saltValue = sv
    const sc = X.getAttr(open, 'spinCount'); if (sc != null) out.spinCount = Number(sc)
  }
  return Object.keys(out).length ? out : null
}

// ── Ячейки и листы: чистые функции правки XML ──────────────────────────────

function findCellInRow(rowXml, ref) {
  for (const c of X.elements(rowXml, 'c')) {
    if (X.getAttr(c.xml, 'r') === ref) return c
  }
  return null
}

function findRowEl(rowsXml, r) {
  for (const row of X.elements(rowsXml, 'row')) {
    if (X.getAttr(row.xml, 'r') === String(r)) return row
  }
  return null
}

/** Вставить/заменить ячейку в rowsXml (внутренность <sheetData>). */
function setCellInRows(rowsXml, row, col, ref, cellXml) {
  const rowEl = findRowEl(rowsXml, row)
  if (!rowEl) {
    let pos = -1
    for (const el of X.elements(rowsXml, 'row')) {
      const n = Number(X.getAttr(el.xml, 'r'))
      if (n > row) { pos = el.start; break }
    }
    const rowStr = '<row r="' + row + '">' + cellXml + '</row>'
    return pos < 0 ? rowsXml + rowStr : rowsXml.slice(0, pos) + rowStr + rowsXml.slice(pos)
  }
  let rowXml = rowEl.xml
  const openTag = openTagOf(rowXml)
  const selfClosed = /\/>\s*$/.test(rowXml)
  let body = selfClosed ? '' : bodyOf(rowXml)
  const cellEl = findCellInRow(rowXml, ref)
  if (cellEl) {
    // смещения ячейки внутри rowXml
    const off = rowXml.indexOf(cellEl.xml, openTag.length)
    body = body.slice(0, off - openTag.length) + cellXml + body.slice(off - openTag.length + cellEl.xml.length)
  } else {
    let pos = -1
    for (const el of X.elements(body, 'c')) {
      const addr = X.getAttr(el.xml, 'r')
      if (addr && lettersToNum(addr.replace(/\d+$/, '')) > col) { pos = el.start; break }
    }
    body = pos < 0 ? body + cellXml : body.slice(0, pos) + cellXml + body.slice(pos)
  }
  const nextRow = openTag.replace(/\/>$/, '>') + body + '</row>'
  return X.splice(rowsXml, rowEl.start, rowEl.end, nextRow)
}

/** Обновить внутренность <sheetData> функцией fn(innerXml) → newInnerXml. */
function updateSheetData(sheetXml, fn) {
  const sd = X.elements(sheetXml, 'sheetData')[0]
  if (!sd) {
    const inner = fn('')
    const block = '<sheetData>' + inner + '</sheetData>'
    return insertOrdered(sheetXml, 'sheetData', block, SHEET_ORDER)
  }
  const openTag = openTagOf(sd.xml)
  const selfClosed = /\/>\s*$/.test(sd.xml)
  const inner = fn(selfClosed ? '' : bodyOf(sd.xml))
  const next = openTag.replace(/\/>$/, '>') + inner + '</sheetData>'
  return X.splice(sheetXml, sd.start, sd.end, next)
}

/** Текущий индекс стиля ячейки (s) или 0. */
function cellStyleIndex(sheetXml, row, ref) {
  const sd = X.elements(sheetXml, 'sheetData')[0]
  if (!sd) return 0
  const rowEl = findRowEl(bodyOf(sd.xml), row)
  if (!rowEl) return 0
  const cell = findCellInRow(rowEl.xml, ref)
  if (!cell) return 0
  const s = X.getAttr(openTagOf(cell.xml), 's')
  return s != null ? Number(s) : 0
}

function buildCellXml(ref, sIdx, content) {
  let s = '<c r="' + ref + '"'
  if (sIdx) s += ' s="' + sIdx + '"'
  if (content.t) s += ' t="' + content.t + '"'
  if (content.inner) s += '>' + content.inner + '</c>'
  else s += '/>'
  return s
}

function findRowAny(sheetXml, r) {
  const sd = X.elements(sheetXml, 'sheetData')[0]
  if (!sd) return null
  return findRowEl(bodyOf(sd.xml), r)
}

/** Изменить атрибуты строки (создать строку при отсутствии). */
function patchRowAttrs(sheetXml, r, mutate) {
  const rowEl = findRowAny(sheetXml, r)
  if (!rowEl) {
    const attrs = mutate({ r: String(r) })
    if (!attrs) return sheetXml
    const attrStr = Object.entries(attrs).map(([k, v]) => ' ' + k + '="' + X.escAttr(v) + '"').join('')
    return updateSheetData(sheetXml, (rows) => {
      let pos = -1
      for (const el of X.elements(rows, 'row')) {
        if (Number(X.getAttr(el.xml, 'r')) > r) { pos = el.start; break }
      }
      const rowStr = '<row' + attrStr + '/>'
      return pos < 0 ? rows + rowStr : rows.slice(0, pos) + rowStr + rows.slice(pos)
    })
  }
  const openTag = openTagOf(rowEl.xml)
  const selfClosed = /\/>\s*$/.test(rowEl.xml)
  const attrs = attrsOf(openTag)
  const nextAttrs = mutate(attrs)
  if (!nextAttrs) return sheetXml
  // пустую строку без атрибутов (кроме r) удаляем
  const keys = Object.keys(nextAttrs).filter((k) => k !== 'r')
  if (!keys.length && selfClosed) {
    const sd = X.elements(sheetXml, 'sheetData')[0]
    return X.splice(sheetXml, sd.start, sd.end, (() => {
      const rows = bodyOf(sd.xml)
      const off = rows.indexOf(rowEl.xml)
      return openTagOf(sd.xml).replace(/\/>$/, '>') + rows.slice(0, off) + rows.slice(off + rowEl.xml.length) + '</sheetData>'
    })())
  }
  let newOpen = '<row'
  for (const [k, v] of Object.entries(nextAttrs)) newOpen += ' ' + k + '="' + X.escAttr(v) + '"'
  const newRow = selfClosed ? newOpen + '/>' : newOpen + '>' + bodyOf(rowEl.xml) + '</row>'
  return updateSheetData(sheetXml, (rows) => {
    const off = rows.indexOf(rowEl.xml)
    return rows.slice(0, off) + newRow + rows.slice(off + rowEl.xml.length)
  })
}

// ── Колонки (<cols>) ───────────────────────────────────────────────────────

function readCols(sheetXml) {
  const el = X.elements(sheetXml, 'cols')[0]
  if (!el) return []
  const out = []
  for (const c of X.elements(el.xml, 'col')) {
    const a = attrsOf(openTagOf(c.xml))
    const min = Number(a.min)
    const max = Number(a.max != null ? a.max : a.min)
    if (!(min >= 1)) continue
    delete a.min
    delete a.max
    out.push({ min, max, attrs: a })
  }
  return out
}

function writeCols(sheetXml, segs) {
  // сортируем и склеиваем соседние сегменты с одинаковыми атрибутами
  const sorted = segs.filter((s) => s.max >= s.min).sort((a, b) => a.min - b.min)
  const merged = []
  for (const s of sorted) {
    const last = merged[merged.length - 1]
    const sameAttrs = last && JSON.stringify(last.attrs) === JSON.stringify(s.attrs)
    if (last && last.max + 1 >= s.min && sameAttrs) { last.max = Math.max(last.max, s.max); continue }
    merged.push({ min: s.min, max: s.max, attrs: Object.assign({}, s.attrs) })
  }
  if (!merged.length) {
    const el = X.elements(sheetXml, 'cols')[0]
    return el ? X.splice(sheetXml, el.start, el.end, '') : sheetXml
  }
  const inner = merged.map((s) => {
    let str = '<col min="' + s.min + '" max="' + s.max + '"'
    for (const [k, v] of Object.entries(s.attrs)) str += ' ' + k + '="' + X.escAttr(v) + '"'
    return str + '/>'
  }).join('')
  const block = '<cols>' + inner + '</cols>'
  const el = X.elements(sheetXml, 'cols')[0]
  return el ? X.splice(sheetXml, el.start, el.end, block) : insertOrdered(sheetXml, 'cols', block, SHEET_ORDER)
}

/** Применить mutate(attrs) к колонке idx (1-based); null — удалить сегмент. */
function patchCol(sheetXml, idx, mutate) {
  const segs = readCols(sheetXml)
  let changed = false
  let found = false
  const out = []
  for (const s of segs) {
    if (idx < s.min || idx > s.max) { out.push(s); continue }
    found = true
    const next = mutate(Object.assign({}, s.attrs))
    if (!next) { out.push(s); continue } // без изменений
    changed = true
    if (s.min < idx) out.push({ min: s.min, max: idx - 1, attrs: Object.assign({}, s.attrs) })
    out.push({ min: idx, max: idx, attrs: next })
    if (s.max > idx) out.push({ min: idx + 1, max: s.max, attrs: Object.assign({}, s.attrs) })
  }
  if (!changed) {
    if (found) return sheetXml
    // колонки не было в <cols> — создаём сегмент, только если есть что записать
    const probe = mutate({})
    if (!probe || !Object.keys(probe).length) return sheetXml
    out.push({ min: idx, max: idx, attrs: probe })
  }
  return writeCols(sheetXml, out)
}

// ── Объединения, закрепление, фильтр ───────────────────────────────────────

function getMerges(sheetXml) {
  const el = X.elements(sheetXml, 'mergeCells')[0]
  if (!el) return []
  return X.elements(el.xml, 'mergeCell').map((m) => X.getAttr(m.xml, 'ref')).filter(Boolean)
}

function writeMerges(sheetXml, list) {
  const el = X.elements(sheetXml, 'mergeCells')[0]
  if (!list.length) return el ? X.splice(sheetXml, el.start, el.end, '') : sheetXml
  const inner = list.map((r) => '<mergeCell ref="' + X.escAttr(r) + '"/>').join('')
  const block = '<mergeCells count="' + list.length + '">' + inner + '</mergeCells>'
  return el ? X.splice(sheetXml, el.start, el.end, block) : insertOrdered(sheetXml, 'mergeCells', block, SHEET_ORDER)
}

function addMerge(sheetXml, range) {
  const ref = rangeToString(parseRange(range))
  const list = getMerges(sheetXml)
  if (list.includes(ref)) return sheetXml
  return writeMerges(sheetXml, list.concat(ref))
}

function removeMerge(sheetXml, range) {
  const ref = rangeToString(parseRange(range))
  const list = getMerges(sheetXml)
  if (!list.includes(ref)) return sheetXml
  return writeMerges(sheetXml, list.filter((r) => r !== ref))
}

function setFreeze(sheetXml, ref) {
  const { col, row } = parseRef(ref)
  const xSplit = col - 1
  const ySplit = row - 1
  const frozen = xSplit > 0 || ySplit > 0
  const activePane = xSplit > 0 && ySplit > 0 ? 'bottomRight' : (xSplit > 0 ? 'topRight' : 'bottomLeft')

  let xml = sheetXml
  let svEl = X.elements(xml, 'sheetViews')[0]
  if (!svEl) {
    if (!frozen) return sheetXml
    const pane = '<pane xSplit="' + xSplit + '" ySplit="' + ySplit + '" topLeftCell="' + numToLetters(col) + row + '" activePane="' + activePane + '" state="frozen"/>'
    return insertOrdered(xml, 'sheetViews', '<sheetViews><sheetView workbookViewId="0">' + pane + '</sheetView></sheetViews>', SHEET_ORDER)
  }
  const svOpen = openTagOf(svEl.xml)
  const svSelf = /\/>\s*$/.test(svEl.xml)
  let svBody = svSelf ? '' : bodyOf(svEl.xml)
  const viewEl = X.elements(svBody, 'sheetView')[0]
  if (!viewEl) {
    if (!frozen) return sheetXml
    svBody = '<sheetView workbookViewId="0"><pane xSplit="' + xSplit + '" ySplit="' + ySplit + '" topLeftCell="' + numToLetters(col) + row + '" activePane="' + activePane + '" state="frozen"/></sheetView>'
  } else {
    const vOpen = openTagOf(viewEl.xml)
    const vSelf = /\/>\s*$/.test(viewEl.xml)
    let vBody = vSelf ? '' : bodyOf(viewEl.xml)
    const paneEl = X.elements(vBody, 'pane')[0]
    if (paneEl) {
      const pa = attrsOf(openTagOf(paneEl.xml))
      const same = frozen
        && Number(pa.xSplit || 0) === xSplit && Number(pa.ySplit || 0) === ySplit
        && pa.topLeftCell === numToLetters(col) + row && pa.activePane === activePane && pa.state === 'frozen'
      if (same) return sheetXml
      vBody = vBody.slice(0, paneEl.start) + vBody.slice(paneEl.end)
    } else if (!frozen) {
      return sheetXml
    }
    if (frozen) {
      const pane = '<pane xSplit="' + xSplit + '" ySplit="' + ySplit + '" topLeftCell="' + numToLetters(col) + row + '" activePane="' + activePane + '" state="frozen"/>'
      vBody = pane + vBody
    }
    const nextView = vOpen.replace(/\/>$/, '>') + vBody + '</sheetView>'
    svBody = svBody.slice(0, viewEl.start) + nextView + svBody.slice(viewEl.end)
  }
  const nextSv = svOpen.replace(/\/>$/, '>') + svBody + '</sheetViews>'
  return X.splice(xml, svEl.start, svEl.end, nextSv)
}

function setAutoFilter(sheetXml, range) {
  const ref = rangeToString(parseRange(range))
  const el = X.elements(sheetXml, 'autoFilter')[0]
  if (el) {
    const open = openTagOf(el.xml)
    if (X.getAttr(open, 'ref') === ref) return sheetXml
    const next = X.setAttr(open, 'ref', ref) + el.xml.slice(open.length)
    return X.splice(sheetXml, el.start, el.end, next)
  }
  return insertOrdered(sheetXml, 'autoFilter', '<autoFilter ref="' + X.escAttr(ref) + '"/>', SHEET_ORDER)
}

function setTabColorXml(sheetXml, color) {
  const argb = toArgb(color)
  const el = X.elements(sheetXml, 'sheetPr')[0]
  if (!el) {
    const m = /<worksheet\b[^>]*>/.exec(sheetXml)
    if (!m) return sheetXml
    const at = m.index + m[0].length
    return sheetXml.slice(0, at) + '<sheetPr><tabColor rgb="' + argb + '"/></sheetPr>' + sheetXml.slice(at)
  }
  const open = openTagOf(el.xml)
  let body = bodyOf(el.xml)
  const cur = X.elements(body, 'tabColor')[0]
  if (cur && X.getAttr(openTagOf(cur.xml), 'rgb') === argb) return sheetXml
  body = cur ? body.slice(0, cur.start) + body.slice(cur.end) : body
  body = '<tabColor rgb="' + argb + '"/>' + body
  const next = open.replace(/\/>$/, '>') + body + '</sheetPr>'
  return X.splice(sheetXml, el.start, el.end, next)
}

function clearCellsInSheet(sheetXml, rng, clearStyle) {
  return updateSheetData(sheetXml, (rows) => {
    for (let r = rng.r1; r <= rng.r2; r++) {
      const rowEl = findRowEl(rows, r)
      if (!rowEl) continue
      let rowXml = rowEl.xml
      const cells = X.elements(rowXml, 'c')
      let next = rowXml
      for (const c of cells) {
        const addr = X.getAttr(openTagOf(c.xml), 'r')
        if (!addr) continue
        const { col } = parseRef(addr)
        if (col < rng.c1 || col > rng.c2) continue
        const s = X.getAttr(openTagOf(c.xml), 's')
        const replacement = clearStyle ? '' : '<c r="' + addr + '"' + (s != null ? ' s="' + s + '"' : '') + '/>'
        const off = next.indexOf(c.xml)
        if (off < 0) continue
        next = next.slice(0, off) + replacement + next.slice(off + c.xml.length)
      }
      if (next !== rowXml) rows = rows.slice(0, rowEl.start) + next + rows.slice(rowEl.end)
    }
    return rows
  })
}

function setStyleInSheet(sheetXml, row, col, ref, sIdx) {
  return updateSheetData(sheetXml, (rows) => {
    const rowEl = findRowEl(rows, row)
    if (rowEl) {
      const cell = findCellInRow(rowEl.xml, ref)
      if (cell) {
        const open = openTagOf(cell.xml)
        const cur = X.getAttr(open, 's')
        if ((cur == null ? 0 : Number(cur)) === sIdx) return rows
        const nextOpen = sIdx ? X.setAttr(open, 's', String(sIdx)) : X.delAttr(open, 's')
        const nextCell = nextOpen + cell.xml.slice(open.length)
        const rowOff = rows.indexOf(rowEl.xml)
        const cellOff = rowEl.xml.indexOf(cell.xml)
        const nextRow = rowEl.xml.slice(0, cellOff) + nextCell + rowEl.xml.slice(cellOff + cell.xml.length)
        return rows.slice(0, rowOff) + nextRow + rows.slice(rowOff + rowEl.xml.length)
      }
      return setCellInRows(rows, row, col, ref, buildCellXml(ref, sIdx, { t: null, inner: '' }))
    }
    return setCellInRows(rows, row, col, ref, buildCellXml(ref, sIdx, { t: null, inner: '' }))
  })
}

function setRowHeightXml(sheetXml, row, height) {
  return patchRowAttrs(sheetXml, row, (attrs) => {
    const curHt = attrs.ht
    const curCustom = attrs.customHeight
    if (curHt != null && Number(curHt) === Number(height) && curCustom === '1') return null
    attrs.ht = String(height)
    attrs.customHeight = '1'
    return attrs
  })
}

function hideRowsXml(sheetXml, at, count, hidden) {
  let xml = sheetXml
  for (let i = 0; i < count; i++) {
    const r = at + i
    xml = patchRowAttrs(xml, r, (attrs) => {
      if (hidden) {
        if (attrs.hidden === '1') return null
        attrs.hidden = '1'
        return attrs
      }
      if (attrs.hidden === undefined) return null
      delete attrs.hidden
      return attrs
    })
  }
  return xml
}

function hideColsXml(sheetXml, at, count, hidden) {
  let xml = sheetXml
  for (let i = 0; i < count; i++) {
    xml = patchCol(xml, at + i, (attrs) => {
      if (hidden) {
        if (attrs.hidden === '1') return null
        attrs.hidden = '1'
        return attrs
      }
      if (attrs.hidden === undefined) return null
      delete attrs.hidden
      return attrs
    })
  }
  return xml
}

function setColWidthXml(sheetXml, idx, width) {
  return patchCol(sheetXml, idx, (attrs) => {
    if (attrs.width != null && Number(attrs.width) === Number(width) && attrs.customWidth === '1') return null
    attrs.width = String(Math.round(Number(width) * 100) / 100)
    attrs.customWidth = '1'
    return attrs
  })
}

/** Поиск/замена по значениям (shared/inline/str) и формулам листа. */
function findReplaceInSheet(sheetXml, find, replace, opts, sst) {
  const caseSensitive = !!(opts && opts.matchCase)
  const withFormulas = !opts || opts.formulas !== false
  const hit = (text) => (caseSensitive ? text.includes(find) : new RegExp(X.reEsc(find), 'i').test(text))
  const repl = (text) => (caseSensitive ? text.split(find).join(replace) : text.replace(new RegExp(X.reEsc(find), 'gi'), () => replace))
  let count = 0
  const next = updateSheetData(sheetXml, (rows) => {
    const rowEls = X.elements(rows, 'row')
    let out = rows
    for (let ri = rowEls.length - 1; ri >= 0; ri--) {
      const rowEl = rowEls[ri]
      const cellEls = X.elements(rowEl.xml, 'c')
      let rowXml = rowEl.xml
      let rowChanged = false
      for (let ci = cellEls.length - 1; ci >= 0; ci--) {
        const cellEl = cellEls[ci]
        const open = openTagOf(cellEl.xml)
        const t = X.getAttr(open, 't')
        const body = bodyOf(cellEl.xml)
        let nextBody = body
        let cellChanged = false
        if (t === 's' && sst) {
          const vEl = X.elements(body, 'v')[0]
          if (vEl) {
            const text = sst.textAt(Number(X.textOf(body, 'v')))
            if (text != null && hit(text)) {
              nextBody = body.slice(0, vEl.start) + '<v>' + sst.add(repl(text)) + '</v>' + body.slice(vEl.end)
              cellChanged = true
            }
          }
        } else if (t === 'inlineStr') {
          const text = X.textOf(body, 't')
          if (hit(text)) {
            const newText = repl(text)
            nextBody = '<is><t' + (needsPreserve(newText) ? ' xml:space="preserve"' : '') + '>' + X.esc(newText) + '</t></is>'
            cellChanged = true
          }
        } else if (t === 'str') {
          const vEl = X.elements(body, 'v')[0]
          if (vEl) {
            const text = X.textOf(body, 'v')
            if (hit(text)) {
              nextBody = body.slice(0, vEl.start) + '<v>' + X.esc(repl(text)) + '</v>' + body.slice(vEl.end)
              cellChanged = true
            }
          }
        }
        if (withFormulas) {
          const fEl = X.elements(nextBody, 'f')[0]
          if (fEl) {
            const fText = X.unesc(bodyOf(fEl.xml))
            if (hit(fText)) {
              nextBody = nextBody.slice(0, fEl.start) + '<f>' + X.esc(repl(fText)) + '</f>' + nextBody.slice(fEl.end)
              cellChanged = true
            }
          }
        }
        if (cellChanged) {
          const openFixed = /\/>\s*$/.test(open) ? open.replace(/\/>$/, '>') : open
          const nextCell = openFixed + nextBody + '</c>'
          const off = rowXml.indexOf(cellEl.xml)
          if (off >= 0) {
            rowXml = rowXml.slice(0, off) + nextCell + rowXml.slice(off + cellEl.xml.length)
            rowChanged = true
            count++
          }
        }
      }
      if (rowChanged) out = out.slice(0, rowEl.start) + rowXml + out.slice(rowEl.end)
    }
    return out
  })
  return { xml: next, count }
}

// ── Книга: обёртка над пакетом .xlsx ───────────────────────────────────────

class Book {
  constructor(pkg) {
    this.pkg = pkg
    this.dirty = false
    this.workbookXml = pkg.text('xl/workbook.xml')
    if (!this.workbookXml) throw new Error('В файле нет xl/workbook.xml — это не .xlsx')
    this.rels = pkg.rels('xl/workbook.xml')
    const relById = new Map(this.rels.map((r) => [r.id, r]))
    const sheetsEl = X.elements(this.workbookXml, 'sheets')[0]
    this.sheets = []
    if (sheetsEl) {
      for (const el of X.elements(sheetsEl.xml, 'sheet')) {
        const name = X.getAttr(el.xml, 'name')
        const rId = X.getAttr(el.xml, 'r:id')
        const rel = relById.get(rId)
        if (!name || !rel) continue
        this.sheets.push({
          name,
          sheetId: X.getAttr(el.xml, 'sheetId'),
          rId,
          part: Package.resolveTarget('xl/workbook.xml', rel.target),
          state: X.getAttr(el.xml, 'state') || 'visible',
          editable: /\/worksheet$/.test(rel.type || ''),
        })
      }
    }
  }

  static fromBuffer(buffer) { return new Book(Package.fromBuffer(buffer)) }
  static fromFile(path) { return new Book(Package.fromFile(path)) }

  /** Лист по имени/индексу (по умолчанию — первый). */
  sheet(nameOrIndex) {
    let sh
    if (nameOrIndex == null || nameOrIndex === '') sh = this.sheets[0]
    else if (typeof nameOrIndex === 'number') sh = this.sheets[nameOrIndex]
    else {
      sh = this.sheets.find((s) => s.name === nameOrIndex)
      if (!sh) sh = this.sheets.find((s) => s.name.toLowerCase() === String(nameOrIndex).toLowerCase())
    }
    if (!sh) {
      const names = this.sheets.map((s) => '"' + s.name + '"').join(', ')
      throw new Error('Лист не найден: ' + nameOrIndex + '. Листы в файле: ' + names)
    }
    if (sh.editable === false) throw new Error('Лист "' + sh.name + '" — не рабочий лист (chartsheet/dialogsheet), правка не поддерживается')
    return sh
  }

  sheetXml(sh) {
    const xml = this.pkg.text(sh.part)
    if (!xml) throw new Error('В пакете нет части листа ' + sh.part)
    return xml
  }

  setSheetXml(sh, xml) {
    if (xml === this.sheetXml(sh)) return false
    this.pkg.set(sh.part, xml)
    this.dirty = true
    return true
  }

  setWorkbookXml(xml) {
    if (xml === this.workbookXml) return false
    this.workbookXml = xml
    this.pkg.set('xl/workbook.xml', xml)
    this.dirty = true
    return true
  }

  getSst() {
    if (!this._sst) {
      const rel = this.rels.find((r) => /\/sharedStrings$/.test(r.type || ''))
      const part = rel ? Package.resolveTarget('xl/workbook.xml', rel.target) : (this.pkg.has('xl/sharedStrings.xml') ? 'xl/sharedStrings.xml' : null)
      this._sstPart = part || 'xl/sharedStrings.xml'
      this._sst = new SharedStrings(part ? this.pkg.text(part) : null)
    }
    return this._sst
  }

  getStyles() {
    if (!this._styles) {
      const rel = this.rels.find((r) => /\/styles$/.test(r.type || ''))
      const part = rel ? Package.resolveTarget('xl/workbook.xml', rel.target) : (this.pkg.has('xl/styles.xml') ? 'xl/styles.xml' : null)
      this._stylesPart = part || 'xl/styles.xml'
      this._styles = new Styles(part ? this.pkg.text(part) : null)
    }
    return this._styles
  }

  ensurePart(part, relType, ct) {
    const target = part.startsWith('xl/') ? part.slice(3) : part
    this.pkg.addRel('xl/workbook.xml', { type: relType, target })
    this.pkg.ensureOverride(part, ct)
  }

  /** Excel должен пересчитать формулы при открытии. */
  needFullCalc() {
    const el = X.elements(this.workbookXml, 'calcPr')[0]
    if (el) {
      const open = openTagOf(el.xml)
      const nextOpen = X.setAttr(X.setAttr(open, 'calcId', '124519'), 'fullCalcOnLoad', '1')
      if (nextOpen === open) return
      this.setWorkbookXml(X.splice(this.workbookXml, el.start, el.end, nextOpen + el.xml.slice(open.length)))
    } else {
      this.setWorkbookXml(insertOrdered(this.workbookXml, 'calcPr', '<calcPr calcId="124519" fullCalcOnLoad="1"/>', WB_ORDER))
    }
  }

  /** Содержимое <c>: тип t и внутренность (v/f/is). */
  cellContent(spec) {
    if (spec.formula != null && spec.formula !== '') {
      let f = String(spec.formula).trim()
      if (f.startsWith('=')) f = f.slice(1)
      let inner = '<f>' + X.esc(f) + '</f>'
      if (spec.value !== undefined && spec.value !== null && spec.value !== '') {
        inner += '<v>' + X.esc(typeof spec.value === 'boolean' ? (spec.value ? '1' : '0') : String(spec.value)) + '</v>'
      }
      return { t: null, inner }
    }
    const v = spec.value
    if (v === null || v === undefined) return { t: null, inner: '' }
    if (typeof v === 'number' && isFinite(v)) return { t: null, inner: '<v>' + v + '</v>' }
    if (typeof v === 'boolean') return { t: 'b', inner: '<v>' + (v ? 1 : 0) + '</v>' }
    if (typeof v === 'string') {
      if (spec.type === 'error' || /^#(N\/A|VALUE!|REF!|DIV\/0!|NUM!|NAME\?|NULL!)$/.test(v)) return { t: 'e', inner: '<v>' + X.esc(v) + '</v>' }
      return { t: 's', inner: '<v>' + this.getSst().add(v) + '</v>' }
    }
    return { t: 's', inner: '<v>' + this.getSst().add(String(v)) + '</v>' }
  }

  addHyperlink(sh, sheetXml, ref, url) {
    const rels = this.pkg.rels(sh.part)
    let rel = rels.find((r) => r.type === REL.hyperlink && r.target === url)
    const rId = rel ? rel.id : this.pkg.addRel(sh.part, { type: REL.hyperlink, target: url, mode: 'External' })
    const el = X.elements(sheetXml, 'hyperlinks')[0]
    if (el) {
      const body = bodyOf(el.xml)
      const cur = X.elements(body, 'hyperlink').find((h) => X.getAttr(openTagOf(h.xml), 'ref') === ref)
      if (cur) {
        const open = openTagOf(cur.xml)
        if (X.getAttr(open, 'r:id') === rId) return sheetXml
        const nextBody = body.slice(0, cur.start) + X.setAttr(open, 'r:id', rId) + body.slice(cur.end)
        return X.splice(sheetXml, el.start, el.end, '<hyperlinks>' + nextBody + '</hyperlinks>')
      }
      return X.splice(sheetXml, el.start, el.end, '<hyperlinks>' + body + '<hyperlink ref="' + ref + '" r:id="' + rId + '"/></hyperlinks>')
    }
    return insertOrdered(sheetXml, 'hyperlinks', '<hyperlinks><hyperlink ref="' + ref + '" r:id="' + rId + '"/></hyperlinks>', SHEET_ORDER)
  }

  /** set_cells: значение/формула/стиль одной ячейки; стиль соседей не трогается. */
  setCell(sheetName, c) {
    const sh = this.sheet(sheetName)
    const xml = this.sheetXml(sh)
    const { col, row } = parseRef(c.ref)
    const ref = numToLetters(col) + row
    const baseIdx = cellStyleIndex(xml, row, ref)
    const patch = {}
    if (c.numFmt) patch.numFmt = c.numFmt
    if (c.style && typeof c.style === 'object') Object.assign(patch, c.style)
    const hasStyle = Object.keys(patch).length > 0
    const sIdx = hasStyle ? this.getStyles().applyStyle(baseIdx, patch) : baseIdx
    let next = xml
    if (c.value !== undefined || c.formula !== undefined) {
      const spec = c.hyperlink && c.value === undefined ? Object.assign({}, c, { value: c.hyperlink }) : c
      const content = this.cellContent(spec)
      next = updateSheetData(next, (rows) => setCellInRows(rows, row, col, ref, buildCellXml(ref, sIdx, content)))
      if (c.formula != null && c.formula !== '') this.needFullCalc()
      if (c.hyperlink) next = this.addHyperlink(sh, next, ref, String(c.hyperlink))
    } else if (hasStyle) {
      next = setStyleInSheet(next, row, col, ref, sIdx)
    }
    return this.setSheetXml(sh, next)
  }

  clearCells(sheetName, range, clearStyle) {
    const sh = this.sheet(sheetName)
    const rng = parseRange(range)
    const xml = this.sheetXml(sh)
    const next = clearCellsInSheet(xml, rng, !!clearStyle)
    return this.setSheetXml(sh, next)
  }

  setCellStyle(sheetName, range, op) {
    if (!op.style && !op.numFmt) throw new Error('set_cell_style: нужен style и/или numFmt')
    const sh = this.sheet(sheetName)
    const rng = parseRange(range)
    const patch = {}
    if (op.numFmt) patch.numFmt = op.numFmt
    if (op.style && typeof op.style === 'object') Object.assign(patch, op.style)
    const xml = this.sheetXml(sh)
    let next = xml
    for (let r = rng.r1; r <= rng.r2; r++) {
      for (let c = rng.c1; c <= rng.c2; c++) {
        const ref = numToLetters(c) + r
        const baseIdx = cellStyleIndex(next, r, ref)
        const sIdx = this.getStyles().applyStyle(baseIdx, patch)
        if (sIdx !== baseIdx) next = setStyleInSheet(next, r, c, ref, sIdx)
      }
    }
    return this.setSheetXml(sh, next)
  }

  /** find_replace по листу (sheetName) или по всей книге; → число заменённых ячеек. */
  findReplace(sheetName, find, replace, opts) {
    if (find == null || find === '') throw new Error('find_replace: find обязателен')
    const targets = sheetName ? [this.sheet(sheetName)] : this.sheets.filter((s) => s.editable !== false)
    let total = 0
    for (const sh of targets) {
      const xml = this.sheetXml(sh)
      const res = findReplaceInSheet(xml, String(find), replace == null ? '' : String(replace), opts || {}, this.getSst())
      if (res.count && this.setSheetXml(sh, res.xml)) total += res.count
    }
    return total
  }

  merge(sheetName, range) {
    const sh = this.sheet(sheetName)
    return this.setSheetXml(sh, addMerge(this.sheetXml(sh), range))
  }

  unmerge(sheetName, range) {
    const sh = this.sheet(sheetName)
    return this.setSheetXml(sh, removeMerge(this.sheetXml(sh), range))
  }

  freeze(sheetName, ref) {
    const sh = this.sheet(sheetName)
    return this.setSheetXml(sh, setFreeze(this.sheetXml(sh), ref))
  }

  autoFilter(sheetName, range) {
    const sh = this.sheet(sheetName)
    return this.setSheetXml(sh, setAutoFilter(this.sheetXml(sh), range))
  }

  setColumnWidth(sheetName, column, width) {
    let idx
    if (typeof column === 'string') {
      if (/^[A-Za-z]+$/.test(column)) idx = lettersToNum(column)
      else idx = parseRef(column).col
    } else idx = Number(column)
    if (!(idx >= 1)) throw new Error('set_column_width: column обязателен')
    if (width == null) throw new Error('set_column_width: width обязателен')
    const sh = this.sheet(sheetName)
    return this.setSheetXml(sh, setColWidthXml(this.sheetXml(sh), idx, width))
  }

  setRowHeight(sheetName, row, height) {
    const r = Number(row)
    if (!(r >= 1)) throw new Error('set_row_height: row (1-based) обязателен')
    if (height == null) throw new Error('set_row_height: height обязателен')
    const sh = this.sheet(sheetName)
    return this.setSheetXml(sh, setRowHeightXml(this.sheetXml(sh), r, height))
  }

  hideRows(sheetName, at, count, hidden) {
    const sh = this.sheet(sheetName)
    return this.setSheetXml(sh, hideRowsXml(this.sheetXml(sh), at, count, hidden))
  }

  hideColumns(sheetName, at, count, hidden) {
    const sh = this.sheet(sheetName)
    return this.setSheetXml(sh, hideColsXml(this.sheetXml(sh), at, count, hidden))
  }

  setTabColor(sheetName, color) {
    if (!color) throw new Error('set_tab_color: color обязателен (hex, напр. "FF0000")')
    const sh = this.sheet(sheetName)
    return this.setSheetXml(sh, setTabColorXml(this.sheetXml(sh), String(color)))
  }

  hideSheet(name, hidden, veryHidden) {
    const sh = this.sheet(name)
    const el = X.elements(this.workbookXml, 'sheets')[0]
    if (!el) throw new Error('В книге нет списка листов')
    const body = bodyOf(el.xml)
    const sheetEl = X.elements(body, 'sheet').find((s) => X.getAttr(openTagOf(s.xml), 'name') === sh.name)
    if (!sheetEl) throw new Error('В xl/workbook.xml нет листа "' + sh.name + '"')
    const open = openTagOf(sheetEl.xml)
    let nextOpen
    if (hidden) nextOpen = X.setAttr(open, 'state', veryHidden ? 'veryHidden' : 'hidden')
    else nextOpen = X.getAttr(open, 'state') != null ? X.delAttr(open, 'state') : open
    if (nextOpen === open) return false
    const nextBody = body.slice(0, sheetEl.start) + nextOpen + sheetEl.xml.slice(open.length) + body.slice(sheetEl.end)
    const nextWb = X.splice(this.workbookXml, el.start, el.end, openTagOf(el.xml) + nextBody + '</sheets>')
    sh.state = hidden ? (veryHidden ? 'veryHidden' : 'hidden') : 'visible'
    return this.setWorkbookXml(nextWb)
  }

  toBuffer() {
    if (this._sst && this._sst.added) {
      const xml = this._sst.flush()
      if (xml) {
        if (!this.pkg.has(this._sstPart)) this.ensurePart(this._sstPart, REL.sharedStrings, CT.sharedStrings)
        this.pkg.set(this._sstPart, xml)
      }
    }
    if (this._styles && this._styles.dirty) {
      const xml = this._styles.flush()
      if (xml) {
        if (!this.pkg.has(this._stylesPart)) this.ensurePart(this._stylesPart, REL.styles, CT.styles)
        this.pkg.set(this._stylesPart, xml)
      }
    }
    return this.pkg.toBuffer()
  }
}

// ── Сохранение пароля защиты листа при раунд-трипе exceljs ─────────────────

/** { имя листа: password="XXXX" } из текущего пакета. */
function collectLegacyPasswords(buffer) {
  const out = {}
  let book
  try { book = Book.fromBuffer(buffer) } catch { return out }
  for (const sh of book.sheets) {
    if (sh.editable === false) continue
    const xml = book.pkg.text(sh.part)
    const prot = xml ? rawSheetProtection(xml) : null
    if (prot && prot.password) out[sh.name] = prot.password
  }
  return out
}

/** Вернуть атрибут password="XXXX" в sheetProtection после пересборки exceljs. */
function restoreLegacyPasswords(buffer, map) {
  if (!map || !Object.keys(map).length) return buffer
  let book
  try { book = Book.fromBuffer(buffer) } catch { return buffer }
  let touched = false
  for (const sh of book.sheets) {
    if (sh.editable === false) continue
    const hash = map[sh.name]
    if (!hash) continue
    let xml = book.pkg.text(sh.part)
    if (!xml) continue
    const sp = X.elements(xml, 'sheetProtection')[0]
    if (!sp) continue
    const open = openTagOf(sp.xml)
    if (X.getAttr(open, 'password')) continue
    xml = X.splice(xml, sp.start, sp.end, X.setAttr(open, 'password', hash) + sp.xml.slice(open.length))
    book.pkg.set(sh.part, xml)
    touched = true
  }
  return touched ? book.pkg.toBuffer() : buffer
}

module.exports = {
  Book, Styles, SharedStrings, shiftFormula, shiftSpan, shiftRange,
  parseDefinedNames, injectDefinedNames, rawSheetProtection,
  collectLegacyPasswords, restoreLegacyPasswords,
  insertOrdered, setBlock, WB_ORDER, SHEET_ORDER, STYLE_ORDER,
}

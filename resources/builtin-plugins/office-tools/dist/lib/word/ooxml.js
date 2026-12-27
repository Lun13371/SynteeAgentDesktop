// word/ooxml — точечные правки .docx на уровне WordprocessingML.
//
// Документ не пересобирается: находим нужный абзац/таблицу по id и меняем
// только его XML. Всё остальное (стили, шрифты, колонтитулы, формулы,
// рисунки, содержание, сноски) остаётся ровно таким, каким было.
//
// Абзац Word может быть разбит на несколько <w:t> (смена оформления внутри
// строки), поэтому замена текста идёт по склеенному тексту абзаца с обратным
// распределением результата по исходным узлам.

const X = require('../core/xml')
const ids = require('../core/ids')

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

// Порядок дочерних элементов по схеме ECMA-376 (Word требует его при правке)
const PPR_ORDER = ['w:pStyle', 'w:keepNext', 'w:keepLines', 'w:pageBreakBefore', 'w:framePr', 'w:widowControl', 'w:numPr', 'w:suppressLineNumbers', 'w:pBdr', 'w:shd', 'w:tabs', 'w:suppressAutoHyphens', 'w:kinsoku', 'w:wordWrap', 'w:overflowPunct', 'w:topLinePunct', 'w:autoSpaceDE', 'w:autoSpaceDN', 'w:bidi', 'w:adjustRightInd', 'w:snapToGrid', 'w:spacing', 'w:ind', 'w:contextualSpacing', 'w:mirrorIndents', 'w:suppressOverlap', 'w:jc', 'w:textDirection', 'w:textAlignment', 'w:textboxTightWrap', 'w:outlineLvl', 'w:divId', 'w:cnfStyle', 'w:rPr', 'w:sectPr', 'w:pPrChange']
const RPR_ORDER = ['w:rStyle', 'w:rFonts', 'w:b', 'w:bCs', 'w:i', 'w:iCs', 'w:caps', 'w:smallCaps', 'w:strike', 'w:dstrike', 'w:outline', 'w:shadow', 'w:emboss', 'w:imprint', 'w:noProof', 'w:snapToGrid', 'w:vanish', 'w:webHidden', 'w:color', 'w:spacing', 'w:w', 'w:kern', 'w:position', 'w:sz', 'w:szCs', 'w:highlight', 'w:u', 'w:effect', 'w:bdr', 'w:shd', 'w:fitText', 'w:vertAlign', 'w:rtl', 'w:cs', 'w:em', 'w:lang', 'w:eastAsianLayout', 'w:specVanish', 'w:oMath']
const TCPR_ORDER = ['w:cnfStyle', 'w:tcW', 'w:gridSpan', 'w:hMerge', 'w:vMerge', 'w:tcBorders', 'w:shd', 'w:noWrap', 'w:tcMar', 'w:textDirection', 'w:tcFitText', 'w:vAlign', 'w:hideMark']
const SECTPR_ORDER = ['w:headerReference', 'w:footerReference', 'w:footnotePr', 'w:endnotePr', 'w:type', 'w:pgSz', 'w:pgMar', 'w:paperSrc', 'w:pgBorders', 'w:lnNumType', 'w:pgNumType', 'w:cols', 'w:formProt', 'w:vAlign', 'w:noEndnote', 'w:titlePg', 'w:textDirection', 'w:bidi', 'w:rtlGutter', 'w:docGrid', 'w:printerSettings']

const PAGE_SIZES = { a4: [11906, 16838], a3: [16838, 23811], a5: [8391, 11906], letter: [12240, 15840], legal: [12240, 20160] }
const SIZE_NAMES = {}
for (const [k, v] of Object.entries(PAGE_SIZES)) SIZE_NAMES[[Math.min(v[0], v[1]), Math.max(v[0], v[1])].join('x')] = k
const cmToTwips = cm => Math.round(Number(cm) * 567)
const twipsToCm = t => Math.round(Number(t) / 567 * 100) / 100

// ── Разбор тела документа ─────────────────────────────────────────────────

/** Текстовые узлы абзаца (<w:t> и <m:t>) со смещениями в XML абзаца. */
function textNodes(pXml) {
  const out = []
  const re = /<(\/?)(w:t|m:t)(?=[\s/>])([^>]*?)(\/?)>/g
  let m
  while ((m = re.exec(pXml))) {
    if (m[1] === '/') continue
    const start = m.index
    const openEnd = re.lastIndex
    if (m[4] === '/') {
      out.push({ start, end: openEnd, name: m[2], open: m[0], selfClosing: true, text: '' })
      continue
    }
    const closeRe = new RegExp('</' + m[2] + '\\s*>', 'g')
    closeRe.lastIndex = openEnd
    const close = closeRe.exec(pXml)
    if (!close) continue
    const raw = pXml.slice(openEnd, close.index)
    out.push({ start, end: closeRe.lastIndex, name: m[2], open: m[0], selfClosing: false, text: X.unesc(raw) })
    re.lastIndex = closeRe.lastIndex
  }
  return out
}

/** Видимый текст абзаца: w:t, m:t, табуляции и разрывы строк. */
function paragraphText(pXml) {
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<m:t(?:\s[^>]*)?>([\s\S]*?)<\/m:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>/g
  let out = ''
  let m
  while ((m = re.exec(String(pXml || '')))) {
    if (m[1] !== undefined) out += X.unesc(m[1])
    else if (m[2] !== undefined) out += X.unesc(m[2])
    else if (m[0].startsWith('<w:tab')) out += '\t'
    else out += '\n'
  }
  return out
}

function paragraphStyleId(pXml) {
  const pPr = X.elements(pXml, 'w:pPr')[0]
  if (!pPr) return null
  const ps = X.elements(pPr.xml, 'w:pStyle')[0]
  return ps ? X.getAttr(ps.xml, 'w:val') : null
}

function headingLevelOf(styleId) {
  const m = /^Heading(\d)$/.exec(String(styleId || ''))
  return m ? Number(m[1]) : 0
}

/** Таблица → { rows: [{cells: [{text}]}], cols }. */
function tableGrid(tblXml) {
  const rows = X.elements(tblXml, 'w:tr').map(tr => ({
    cells: X.elements(tr.xml, 'w:tc').map(tc => ({ text: paragraphText(X.elements(tc.xml, 'w:p')[0] ? X.elements(tc.xml, 'w:p')[0].xml : tc.xml).trim() })),
  }))
  const cols = rows.reduce((max, r) => Math.max(max, r.cells.length), 0)
  return { rows, cols }
}

/**
 * Разбор тела документа в адресуемые блоки.
 * @returns {{ blocks: object[], sectPr: object|null, bodyStart: number, bodyEnd: number }}
 */
function scanBody(docXml) {
  const open = /<w:body(?=[\s>])[^>]*>/.exec(docXml)
  const closeIdx = docXml.lastIndexOf('</w:body>')
  if (!open || closeIdx < 0) throw new Error('В word/document.xml нет тела документа (w:body) — файл повреждён или не .docx')
  const bodyStart = open.index + open[0].length
  const bodyEnd = closeIdx
  const bodyXml = docXml.slice(bodyStart, bodyEnd)
  const els = X.elementsAny(bodyXml, ['w:p', 'w:tbl'])
  const blocks = els.map((el, index) => {
    const isTable = el.name === 'w:tbl'
    const text = isTable
      ? tableGrid(el.xml).rows.map(r => r.cells.map(c => c.text).join(' | ')).join(' / ')
      : paragraphText(el.xml)
    const fp = ids.fp(text)
    const base = {
      kind: isTable ? 'tbl' : 'p',
      index,
      id: ids.makeId(isTable ? 'tbl' : 'p', index, text),
      fp,
      text,
      start: bodyStart + el.start,
      end: bodyStart + el.end,
      images: (el.xml.match(/<w:drawing\b|<w:pict\b/g) || []).length,
      hasMath: /<m:oMath\b/.test(el.xml),
    }
    if (isTable) {
      const grid = tableGrid(el.xml)
      return { ...base, type: 'table', rows: grid.rows.length, cols: grid.cols, style: null, heading: 0 }
    }
    const style = paragraphStyleId(el.xml)
    const heading = headingLevelOf(style)
    return { ...base, type: heading ? 'heading' : 'paragraph', style, heading }
  })
  const sects = X.elements(bodyXml, 'w:sectPr')
  const last = sects[sects.length - 1]
  return {
    blocks,
    bodyStart,
    bodyEnd,
    sectPr: last ? { start: bodyStart + last.start, end: bodyStart + last.end, xml: last.xml } : null,
  }
}

/** Найти блок по id (с восстановлением после сдвига по хешу). */
function findBlock(scan, id) {
  const r = ids.resolve(scan.blocks, id)
  if (!r) {
    throw new Error('Блок "' + id + '" не найден в документе. Возможно, документ изменился — перечитай его (word_read) и используй актуальные id.')
  }
  return r
}

// ── Вставка дочерних элементов с соблюдением порядка схемы ────────────────

function insertOrdered(xml, tag, tagXml, order) {
  const myIdx = order.indexOf(tag)
  const rootClose = xml.lastIndexOf('</')
  let at = rootClose >= 0 ? rootClose : xml.length
  if (myIdx >= 0) {
    let minLater = Infinity
    for (let i = myIdx + 1; i < order.length; i++) {
      const e = X.elements(xml, order[i])[0]
      if (e) minLater = Math.min(minLater, e.start)
    }
    if (minLater !== Infinity) at = minLater
    else {
      let maxEarlier = -1
      for (let i = myIdx - 1; i >= 0; i--) {
        const e = X.elements(xml, order[i])[0]
        if (e) maxEarlier = Math.max(maxEarlier, e.end)
      }
      if (maxEarlier >= 0) at = maxEarlier
    }
  }
  return X.splice(xml, at, at, tagXml)
}

/**
 * Вставить/обновить дочерний элемент контейнера.
 * spec: строка-XML элемента или объект атрибутов (значение null — удалить атрибут).
 */
function upsertElement(container, tag, spec, order) {
  let xml = container
  if (/^<[a-zA-Z:]+[^>]*\/>$/.test(xml)) xml = xml.replace(/\s*\/>$/, '></' + tagOf(xml) + '>')
  const found = X.elements(xml, tag)[0]
  if (spec === null) return found ? X.splice(xml, found.start, found.end, '') : xml
  if (found) {
    if (typeof spec === 'string') return X.splice(xml, found.start, found.end, spec)
    let el = found.xml
    for (const [k, v] of Object.entries(spec)) el = v === null ? X.delAttr(el, k) : X.setAttr(el, k, v)
    return X.splice(xml, found.start, found.end, el)
  }
  const elXml = typeof spec === 'string'
    ? spec
    : '<' + tag + Object.entries(spec).filter(([, v]) => v !== null).map(([k, v]) => ' ' + k + '="' + X.escAttr(v) + '"').join('') + '/>'
  return insertOrdered(xml, tag, elXml, order)
}

function tagOf(elXml) {
  const m = /^<([a-zA-Z:]+)/.exec(elXml)
  return m ? m[1] : ''
}

// ── Текст абзаца ──────────────────────────────────────────────────────────

function renderTextNode(node, text) {
  const tag = node.name
  const open = node.selfClosing ? node.open.replace(/\/>$/, '>') : node.open
  const withSpace = /^\s|\s$/.test(text) ? X.setAttr(open, 'xml:space', 'preserve') : open
  return withSpace + X.esc(text) + '</' + tag + '>'
}

/**
 * Заменить текст внутри абзаца, не трогая оформление остальных фрагментов.
 * @returns {{xml: string, count: number}}
 */
function replaceInParagraph(pXml, find, replace, all) {
  if (!find) throw new Error('find обязателен')
  const nodes = textNodes(pXml)
  if (!nodes.length) return { xml: pXml, count: 0 }
  const full = nodes.map(n => n.text).join('')
  const occ = []
  let from = 0
  for (;;) {
    const i = full.indexOf(find, from)
    if (i < 0) break
    occ.push(i)
    from = i + find.length
    if (!all) break
  }
  if (!occ.length) return { xml: pXml, count: 0 }

  const ends = []
  let acc = 0
  for (const n of nodes) { acc += n.text.length; ends.push(acc) }
  const nodeOf = (idx) => { let n = 0; while (n < ends.length - 1 && ends[n] <= idx) n++; return n }

  const next = nodes.map(() => '')
  let k = 0
  let idx = 0
  while (idx < full.length) {
    if (k < occ.length && idx === occ[k]) {
      next[nodeOf(idx)] += replace
      idx += find.length
      k++
    } else {
      next[nodeOf(idx)] += full[idx]
      idx++
    }
  }
  let xml = pXml
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (next[i] === nodes[i].text) continue
    xml = X.splice(xml, nodes[i].start, nodes[i].end, renderTextNode(nodes[i], next[i]))
  }
  return { xml, count: occ.length }
}

/** Заменить весь текст абзаца, сохранив оформление первого фрагмента. */
function setParagraphText(pXml, text) {
  const nodes = textNodes(pXml)
  const value = String(text == null ? '' : text)
  if (!nodes.length) {
    const close = pXml.lastIndexOf('</w:p>')
    if (close < 0) throw new Error('Абзац без закрывающего тега — правка невозможна')
    const run = '<w:r><w:t xml:space="preserve">' + X.esc(value) + '</w:t></w:r>'
    return X.splice(pXml, close, close, run)
  }
  let xml = pXml
  for (let i = nodes.length - 1; i >= 0; i--) {
    const t = i === 0 ? value : ''
    if (t === nodes[i].text) continue
    xml = X.splice(xml, nodes[i].start, nodes[i].end, renderTextNode(nodes[i], t))
  }
  return xml
}

// ── Свойства абзаца и фрагментов ──────────────────────────────────────────

function ensurePPr(pXml) {
  const found = X.elements(pXml, 'w:pPr')[0]
  if (found) {
    return { xml: pXml, pPr: found.xml, start: found.start, end: found.end }
  }
  const openEnd = pXml.indexOf('>') + 1
  const pPr = '<w:pPr></w:pPr>'
  return { xml: X.splice(pXml, openEnd, openEnd, pPr), pPr, start: openEnd, end: openEnd + pPr.length }
}

const ALIGN_MAP = { left: 'left', start: 'left', center: 'center', right: 'right', end: 'right', justify: 'both', both: 'both' }

/**
 * Свойства абзаца в терминах спеки word_create:
 * { alignment, spacing:{before,after,line,lineHeight}, indent:{firstLine,left,right,hanging},
 *   keepNext, pageBreakBefore, pStyle }
 */
function applyParagraphProps(pXml, props) {
  props = props || {}
  let { xml, pPr, start, end } = ensurePPr(pXml)
  if (props.pStyle !== undefined) pPr = upsertElement(pPr, 'w:pStyle', props.pStyle === null ? null : { 'w:val': props.pStyle }, PPR_ORDER)
  if (props.keepNext !== undefined) pPr = upsertElement(pPr, 'w:keepNext', props.keepNext ? '<w:keepNext/>' : '<w:keepNext w:val="0"/>', PPR_ORDER)
  if (props.pageBreakBefore !== undefined) pPr = upsertElement(pPr, 'w:pageBreakBefore', props.pageBreakBefore ? '<w:pageBreakBefore/>' : '<w:pageBreakBefore w:val="0"/>', PPR_ORDER)

  if (props.spacing && typeof props.spacing === 'object') {
    const attrs = {}
    const s = props.spacing
    if (s.before !== undefined) attrs['w:before'] = String(Math.round(Number(s.before)))
    if (s.after !== undefined) attrs['w:after'] = String(Math.round(Number(s.after)))
    if (s.line !== undefined) { attrs['w:line'] = String(Math.round(Number(s.line))); attrs['w:lineRule'] = 'auto' }
    else if (s.lineHeight !== undefined) { attrs['w:line'] = String(Math.round(Number(s.lineHeight) * 240)); attrs['w:lineRule'] = 'auto' }
    if (Object.keys(attrs).length) pPr = upsertElement(pPr, 'w:spacing', attrs, PPR_ORDER)
  }
  if (props.indent && typeof props.indent === 'object') {
    const attrs = {}
    const i = props.indent
    for (const k of ['firstLine', 'left', 'right', 'hanging', 'start', 'end']) {
      if (i[k] !== undefined) attrs['w:' + k] = i[k] === null ? null : String(Math.round(Number(i[k])))
    }
    if (Object.keys(attrs).length) pPr = upsertElement(pPr, 'w:ind', attrs, PPR_ORDER)
  }
  if (props.alignment) {
    const val = ALIGN_MAP[String(props.alignment).toLowerCase()]
    if (!val) throw new Error('Неизвестное выравнивание: ' + props.alignment + ' (left|center|right|justify)')
    pPr = upsertElement(pPr, 'w:jc', { 'w:val': val }, PPR_ORDER)
  }
  xml = X.splice(xml, start, end, pPr)
  return xml
}

/** Run-стиль спеки → дочерние элементы <w:rPr>. */
function runPropChildren(style) {
  const out = []
  if (!style || typeof style !== 'object') return out
  const { parseTextColor, highlightProps } = require('./textcol')
  const onOff = (tag, v) => out.push([tag, v ? '<' + tag + '/>' : '<' + tag + ' w:val="0"/>'])
  if (style.bold !== undefined) onOff('w:b', !!style.bold)
  if (style.italic !== undefined) onOff('w:i', !!style.italic)
  if (style.underline !== undefined) {
    const u = style.underline
    const val = u === true ? 'single' : (u === false ? 'none' : String((u && u.type) || u).toLowerCase())
    out.push(['w:u', '<w:u w:val="' + X.escAttr(val === 'true' ? 'single' : val) + '"/>'])
  }
  if (style.strike !== undefined) onOff('w:strike', !!style.strike)
  if (style.superscript) out.push(['w:vertAlign', '<w:vertAlign w:val="superscript"/>'])
  else if (style.subscript) out.push(['w:vertAlign', '<w:vertAlign w:val="subscript"/>'])
  if (style.font) {
    const f = X.escAttr(style.font)
    out.push(['w:rFonts', '<w:rFonts w:ascii="' + f + '" w:hAnsi="' + f + '" w:cs="' + f + '"/>'])
  }
  if (style.size !== undefined) {
    const half = Math.round(Number(style.size))
    out.push(['w:sz', '<w:sz w:val="' + half + '"/>'])
    out.push(['w:szCs', '<w:szCs w:val="' + half + '"/>'])
  }
  if (style.color && style.color !== 'auto') {
    out.push(['w:color', '<w:color w:val="' + X.escAttr(parseTextColor(style.color)) + '"/>'])
  }
  if (style.highlight) {
    // именованный цвет → w:highlight(+Cs), HEX → w:shd (ST_Highlight не
    // принимает HEX — Word считал документ повреждённым)
    for (const pair of highlightProps(style.highlight)) out.push(pair)
  }
  if (style.allCaps) out.push(['w:caps', '<w:caps/>'])
  if (style.caps) out.push(['w:smallCaps', '<w:smallCaps/>'])
  return out
}

/** Применить run-стиль к <w:rPr> (создаёт его при отсутствии). */
function applyRunProps(rPrXml, style) {
  let xml = rPrXml || '<w:rPr></w:rPr>'
  for (const [tag, tagXml] of runPropChildren(style)) xml = upsertElement(xml, tag, tagXml, RPR_ORDER)
  return xml
}

/** Изменить <w:rPr> внутри XML одного <w:r>. */
function setRunRPr(runXml, style) {
  const openEnd = runXml.indexOf('>') + 1
  if (openEnd <= 0) return runXml
  if (/\/>$/.test(runXml.slice(0, openEnd))) return runXml
  const head = runXml.slice(0, openEnd)
  const closeIdx = runXml.lastIndexOf('</w:r>')
  const body = runXml.slice(openEnd, closeIdx)
  const rPrEl = X.elements(body, 'w:rPr')[0]
  if (rPrEl) return head + X.splice(body, rPrEl.start, rPrEl.end, applyRunProps(rPrEl.xml, style)) + '</w:r>'
  return head + applyRunProps('', style) + body + '</w:r>'
}

/** Применить run-стиль ко всем фрагментам абзаца. */
function styleAllRuns(pXml, style) {
  let xml = pXml
  const runs = X.elements(xml, 'w:r')
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i]
    xml = X.splice(xml, r.start, r.end, setRunRPr(r.xml, style))
  }
  return xml
}

/** Информация о фрагменте <w:r>: содержит ли только rPr + один w:t. */
function runStructure(runXml) {
  const openEnd = runXml.indexOf('>') + 1
  const closeIdx = runXml.lastIndexOf('</w:r>')
  const body = runXml.slice(openEnd, closeIdx)
  const rPrEl = X.elements(body, 'w:rPr')[0]
  const rest = rPrEl ? X.cut(body, rPrEl.start, rPrEl.end) : body
  const only = /^\s*<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>\s*$/.test(rest) || /^\s*<w:t\s*\/>\s*$/.test(rest)
  return { head: runXml.slice(0, openEnd), rPr: rPrEl ? rPrEl.xml : '', rPrStart: rPrEl ? openEnd + rPrEl.start : -1, rPrEnd: rPrEl ? openEnd + rPrEl.end : -1, onlyText: only }
}

function buildRun(head, rPrXml, text) {
  const open = /\/>$/.test(head) ? head.replace(/\/>$/, '>') : head
  return open + (rPrXml || '') + '<w:t xml:space="preserve">' + X.esc(text) + '</w:t></w:r>'
}

/**
 * Применить run-стиль к найденному фрагменту текста в абзаце.
 * Точное форматирование возможно, когда фрагмент лежит внутри run с
 * единственным <w:t> — обычный случай. Иначе стиль применяется к покрытым
 * run целиком (precise=false).
 * @returns {{xml: string, count: number, precise: boolean}}
 */
function styleRuns(pXml, find, style, all) {
  if (!find) throw new Error('find обязателен')
  let xml = pXml
  let count = 0
  let precise = true

  const first = textNodes(xml).map(n => n.text).join('')
  const occAll = []
  let pos = 0
  for (;;) {
    const i = first.indexOf(find, pos)
    if (i < 0) break
    occAll.push(i)
    pos = i + find.length
  }
  if (!occAll.length) return { xml, count: 0, precise: true }
  const targets = all ? occAll.slice().reverse() : [occAll[0]]

  for (const occStart of targets) {
    const occEnd = occStart + find.length
    // текст абзаца не меняется → координаты вхождений стабильны; заново
    // снимаем смещения XML, потому что предыдущая правка их сдвинула
    const nodes = textNodes(xml)
    let acc = 0
    const ranges = nodes.map(n => { const r = { start: acc, end: acc + n.text.length }; acc = r.end; return r })

    for (let i = nodes.length - 1; i >= 0; i--) {
      const r = ranges[i]
      const node = nodes[i]
      if (!node.text || r.end <= occStart || r.start >= occEnd) continue
      const runs = X.elements(xml, 'w:r')
      const run = runs.find(x => x.start <= node.start && x.end > node.start)
      if (!run) continue
      const st = runStructure(run.xml)
      if (!st.onlyText) {
        precise = false
        xml = X.splice(xml, run.start, run.end, setRunRPr(run.xml, style))
        continue
      }
      const from = Math.max(occStart, r.start) - r.start
      const to = Math.min(occEnd, r.end) - r.start
      const pre = node.text.slice(0, from)
      const mid = node.text.slice(from, to)
      const post = node.text.slice(to)
      const styledRPr = applyRunProps(st.rPr, style)
      let runsXml = ''
      if (pre) runsXml += buildRun(st.head, st.rPr, pre)
      runsXml += buildRun(st.head, styledRPr, mid)
      if (post) runsXml += buildRun(st.head, st.rPr, post)
      xml = X.splice(xml, run.start, run.end, runsXml)
    }
    count++
  }
  return { xml, count, precise }
}

// ── Таблицы ───────────────────────────────────────────────────────────────

function cellTextAt(tblXml, row, col, text) {
  const rows = X.elements(tblXml, 'w:tr')
  if (row < 0 || row >= rows.length) throw new Error('Строка таблицы ' + row + ' вне диапазона 0..' + (rows.length - 1))
  const r = rows[row]
  const cells = X.elements(r.xml, 'w:tc')
  if (col < 0 || col >= cells.length) throw new Error('Ячейка ' + col + ' вне диапазона 0..' + (cells.length - 1) + ' (в строке ' + row + ')')
  const c = cells[col]
  const paras = X.elements(c.xml, 'w:p')
  if (!paras.length) {
    return X.splice(tblXml, r.start + c.start, r.end, '') // невозможно, но не падаем
  }
  const newPara = setParagraphText(paras[0].xml, text)
  const cellXml = X.splice(c.xml, paras[0].start, paras[0].end, newPara)
  const rowXml = X.splice(r.xml, c.start, c.end, cellXml)
  return X.splice(tblXml, r.start, r.end, rowXml)
}

function addTableRow(tblXml, cells, at) {
  const rows = X.elements(tblXml, 'w:tr')
  if (!rows.length) throw new Error('В таблице нет строк — добавление строки невозможно')
  const pos = at == null ? rows.length : Number(at)
  if (!Number.isInteger(pos) || pos < 0 || pos > rows.length) throw new Error('at ' + at + ' вне диапазона 0..' + rows.length)
  const baseRow = pos > 0 ? rows[pos - 1] : rows[0]
  let newRow = baseRow.xml
  // текст ячеек — в клоне; лишние ячейки убираем, недостающие добавляем копией последней
  const baseCells = X.elements(newRow, 'w:tc')
  if (!baseCells.length) throw new Error('В строке таблицы нет ячеек')
  const want = Array.isArray(cells) ? cells : []
  const target = Math.max(want.length, baseCells.length)
  for (let i = baseCells.length; i < target; i++) {
    const last = X.elements(newRow, 'w:tc')
    const sample = last[last.length - 1]
    newRow = X.splice(newRow, sample.end, sample.end, sample.xml)
  }
  while (X.elements(newRow, 'w:tc').length > Math.max(1, want.length)) {
    const tc = X.elements(newRow, 'w:tc')
    const lastTc = tc[tc.length - 1]
    newRow = X.cut(newRow, lastTc.start, lastTc.end)
  }
  for (let i = 0; i < want.length; i++) {
    const value = want[i] && typeof want[i] === 'object' ? (want[i].text != null ? want[i].text : '') : String(want[i] == null ? '' : want[i])
    newRow = cellTextAt(newRow, 0, i, value)
  }
  const insertAt = pos > 0 ? rows[pos - 1].end : rows[0].start
  return { xml: X.splice(tblXml, insertAt, insertAt, newRow), at: pos }
}

function deleteTableRow(tblXml, row) {
  const rows = X.elements(tblXml, 'w:tr')
  const idx = Number(row)
  if (!Number.isInteger(idx) || idx < 0 || idx >= rows.length) throw new Error('Строка ' + row + ' вне диапазона 0..' + (rows.length - 1))
  if (rows.length === 1) throw new Error('Нельзя удалить единственную строку таблицы — удали таблицу целиком')
  return X.cut(tblXml, rows[idx].start, rows[idx].end)
}

/** Прямоугольное объединение ячеек (gridSpan по горизонтали, vMerge по вертикали). */
function mergeCells(tblXml, r1, c1, r2, c2) {
  let xml = tblXml
  for (let r = r2; r >= r1; r--) {
    const rows = X.elements(xml, 'w:tr')
    if (r < 0 || r >= rows.length) throw new Error('Строка ' + r + ' вне диапазона')
    const row = rows[r]
    let cells = X.elements(row.xml, 'w:tc')
    if (c2 >= cells.length) throw new Error('Столбец ' + c2 + ' вне диапазона строки ' + r)
    // горизонтальное объединение: span у первой ячейки, остальные удаляем
    const span = c2 - c1 + 1
    let first = cells[c1]
    let firstXml = first.xml
    let tcPr = X.elements(firstXml, 'w:tcPr')[0] ? X.elements(firstXml, 'w:tcPr')[0].xml : '<w:tcPr></w:tcPr>'
    const tcPrRange = X.elements(firstXml, 'w:tcPr')[0]
    if (tcPrRange) tcPr = tcPrRange.xml
    if (span > 1) tcPr = upsertElement(tcPr, 'w:gridSpan', { 'w:val': String(span) }, TCPR_ORDER)
    if (r2 > r1) tcPr = upsertElement(tcPr, 'w:vMerge', r === r1 ? { 'w:val': 'restart' } : {}, TCPR_ORDER)
    firstXml = tcPrRange
      ? X.splice(firstXml, tcPrRange.start, tcPrRange.end, tcPr)
      : X.splice(firstXml, firstXml.indexOf('>') + 1, firstXml.indexOf('>') + 1, tcPr)
    if (r > r1) firstXml = setFirstParagraphText(firstXml, '')
    let rowXml = X.splice(row.xml, first.start, first.end, firstXml)
    // удаляем поглощённые ячейки (справа налево)
    const nowCells = X.elements(rowXml, 'w:tc')
    for (let c = Math.min(c2, nowCells.length - 1); c > c1; c--) {
      rowXml = X.cut(rowXml, nowCells[c].start, nowCells[c].end)
    }
    xml = X.splice(xml, row.start, row.end, rowXml)
  }
  return xml
}

function setFirstParagraphText(cellXml, text) {
  const p = X.elements(cellXml, 'w:p')[0]
  if (!p) return cellXml
  return X.splice(cellXml, p.start, p.end, setParagraphText(p.xml, text))
}

// ── Страница, колонтитулы, водяной знак ───────────────────────────────────

/** Прочитать свойства последнего sectPr (размер/поля/ориентация/колонки). */
function readPageProps(sectXml) {
  if (!sectXml) return {}
  const page = {}
  const pgSz = X.elements(sectXml, 'w:pgSz')[0]
  if (pgSz) {
    const w = Number(X.getAttr(pgSz.xml, 'w:w'))
    const h = Number(X.getAttr(pgSz.xml, 'w:h'))
    if (w > 0 && h > 0) {
      const size = SIZE_NAMES[[Math.min(w, h), Math.max(w, h)].join('x')]
      if (size) page.size = size
      if (X.getAttr(pgSz.xml, 'w:orient') === 'landscape' || w > h) page.orientation = 'landscape'
    }
  }
  const pgMar = X.elements(sectXml, 'w:pgMar')[0]
  if (pgMar) {
    const margins = {}
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const t = Number(X.getAttr(pgMar.xml, 'w:' + side))
      if (t > 0) margins[side] = twipsToCm(t)
    }
    if (Object.keys(margins).length) page.margins = margins
  }
  const cols = X.elements(sectXml, 'w:cols')[0]
  if (cols && Number(X.getAttr(cols.xml, 'w:num')) > 1) page.columns = Number(X.getAttr(cols.xml, 'w:num'))
  if (X.elements(sectXml, 'w:titlePg')[0]) page.differentFirstPage = true
  return page
}

/**
 * Применить свойства страницы к sectPr.
 * page: { size:'a4', orientation:'landscape'|'portrait', margins:{top,right,bottom,left} (см), columns, differentFirstPage }
 */
function applyPageProps(sectXml, page) {
  let xml = sectXml
  page = page || {}
  const pgSz = X.elements(xml, 'w:pgSz')[0]
  const cur = pgSz ? pgSz.xml : ''
  const sizeKey = String(page.size || '').toLowerCase()
  const dims = PAGE_SIZES[sizeKey] || null
  const landscape = page.orientation ? String(page.orientation).toLowerCase() === 'landscape' : X.getAttr(cur, 'w:orient') === 'landscape'
  let w = dims ? dims[0] : Number(X.getAttr(cur, 'w:w'))
  let h = dims ? dims[1] : Number(X.getAttr(cur, 'w:h'))
  if (w > 0 && h > 0) {
    const [shortSide, longSide] = [Math.min(w, h), Math.max(w, h)]
    const attrs = {
      'w:w': String(landscape ? longSide : shortSide),
      'w:h': String(landscape ? shortSide : longSide),
      'w:orient': landscape ? 'landscape' : null,
    }
    xml = upsertElement(xml, 'w:pgSz', attrs, SECTPR_ORDER)
  }
  if (page.margins && typeof page.margins === 'object') {
    const attrs = {}
    for (const side of ['top', 'right', 'bottom', 'left']) {
      if (page.margins[side] !== undefined) attrs['w:' + side] = String(cmToTwips(page.margins[side]))
    }
    if (Object.keys(attrs).length) {
      const existing = X.elements(xml, 'w:pgMar')[0]
      if (existing && !attrs['w:header']) {
        attrs['w:header'] = X.getAttr(existing.xml, 'w:header') || '720'
        attrs['w:footer'] = X.getAttr(existing.xml, 'w:footer') || '720'
        attrs['w:gutter'] = X.getAttr(existing.xml, 'w:gutter') || '0'
      }
      xml = upsertElement(xml, 'w:pgMar', attrs, SECTPR_ORDER)
    }
  }
  if (page.columns !== undefined) {
    const num = Math.max(1, Math.round(Number(page.columns)))
    xml = upsertElement(xml, 'w:cols', { 'w:num': String(num) }, SECTPR_ORDER)
  }
  if (page.differentFirstPage !== undefined) {
    if (page.differentFirstPage) xml = upsertElement(xml, 'w:titlePg', '<w:titlePg/>', SECTPR_ORDER)
    else {
      const tp = X.elements(xml, 'w:titlePg')[0]
      if (tp) xml = X.cut(xml, tp.start, tp.end)
    }
  }
  return xml
}

const HEADER_CT = 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml'
const FOOTER_CT = 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml'

/** Вставить ссылку на колонтитул в sectPr с соблюдением порядка схемы. */
function insertSectRef(sectXml, refXml, kind) {
  let body = sectXml && sectXml.length ? sectXml : '<w:sectPr></w:sectPr>'
  const openEnd = body.indexOf('>') + 1
  let at = openEnd
  if (kind === 'header') {
    const hrefs = X.elements(body, 'w:headerReference')
    if (hrefs.length) at = hrefs[hrefs.length - 1].end
  } else {
    const frefs = X.elements(body, 'w:footerReference')
    const hrefs = X.elements(body, 'w:headerReference')
    if (frefs.length) at = frefs[frefs.length - 1].end
    else if (hrefs.length) at = hrefs[hrefs.length - 1].end
  }
  return X.splice(body, at, at, refXml)
}

/**
 * Часть колонтитула (header/footer) для секции; создаёт её при отсутствии.
 * type: 'default' (по умолчанию) | 'first' | 'even'.
 * @returns {{ part: string, xml: string, created: boolean, newSectXml: string|null }}
 */
function ensureHeaderFooterPart(pkg, sectXml, kind, type) {
  const refTag = kind === 'header' ? 'w:headerReference' : 'w:footerReference'
  const refs = X.elements(sectXml || '', refTag)
  const wanted = type || 'default'
  const pick = wanted === 'default'
    ? (refs.find(r => (X.getAttr(r.xml, 'w:type') || 'default') === 'default') || refs[0])
    : refs.find(r => X.getAttr(r.xml, 'w:type') === wanted)
  if (pick) {
    const rId = X.getAttr(pick.xml, 'r:id')
    const rel = pkg.rels('word/document.xml').find(r => r.id === rId)
    if (rel) {
      const part = require('../core/ooxml').Package.resolveTarget('word/document.xml', rel.target)
      const xml = pkg.text(part)
      if (xml) return { part, xml, created: false, newSectXml: null }
    }
  }
  // создаём новую часть
  const part = kind === 'header' ? pkg.nextName('word/header', 'xml') : pkg.nextName('word/footer', 'xml')
  const root = kind === 'header' ? 'w:hdr' : 'w:ftr'
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
    + '<' + root + ' xmlns:w="' + W + '" xmlns:r="' + R + '"><w:p></w:p></' + root + '>'
  pkg.set(part, xml)
  pkg.ensureOverride(part, kind === 'header' ? HEADER_CT : FOOTER_CT)
  const rId = pkg.addRel('word/document.xml', {
    type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/' + kind,
    target: part.replace(/^word\//, ''),
  })
  const refXml = '<' + refTag + ' w:type="' + wanted + '" r:id="' + rId + '"/>'
  return { part, xml, created: true, newSectXml: insertSectRef(sectXml || '', refXml, kind) }
}

/** Все части колонтитулов, на которые ссылается секция: [{ type, part, xml }]. */
function headerPartsOfSection(pkg, sectXml, kind) {
  const refTag = kind === 'footer' ? 'w:footerReference' : 'w:headerReference'
  const out = []
  const seen = new Set()
  for (const r of X.elements(sectXml || '', refTag)) {
    const type = X.getAttr(r.xml, 'w:type') || 'default'
    const rId = X.getAttr(r.xml, 'r:id')
    const rel = pkg.rels('word/document.xml').find(x => x.id === rId)
    if (!rel) continue
    const part = require('../core/ooxml').Package.resolveTarget('word/document.xml', rel.target)
    if (seen.has(part)) continue
    const xml = pkg.text(part)
    if (!xml) continue
    seen.add(part)
    out.push({ type, part, xml })
  }
  return out
}

// Служебный абзац-разделитель таблиц (Word склеивает стоящие вплотную w:tbl).
// Пробел невидимый (w:vanish), строка 1pt — визуально ничего не меняется.
const TABLE_SEPARATOR_XML = '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr>'
  + '<w:r><w:rPr><w:vanish/></w:rPr><w:t xml:space="preserve"> </w:t></w:r></w:p>'

/** Разлепить идущие вплотную </w:tbl><w:tbl>: вставить абзац-разделитель. */
function separateTables(docXml) {
  return String(docXml || '').replace(/(<\/w:tbl>)(\s*)(<w:tbl[\s>])/g, (m, close, ws, open) => {
    return close + TABLE_SEPARATOR_XML + ws + open
  })
}

const PAGE_FIELD = '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
  + '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>'
  + '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
  + '<w:r><w:t>1</w:t></w:r>'
  + '<w:r><w:fldChar w:fldCharType="end"/></w:r>'

/** Установить текст первой строки колонтитула (остальные абзацы остаются). */
function setPartText(rootXml, text) {
  const paras = X.elements(rootXml, 'w:p')
  if (!paras.length) {
    const close = rootXml.lastIndexOf('</')
    const p = '<w:p><w:r><w:t xml:space="preserve">' + X.esc(String(text)) + '</w:t></w:r></w:p>'
    return X.splice(rootXml, close, close, p)
  }
  let xml = X.splice(rootXml, paras[0].start, paras[0].end, setParagraphText(paras[0].xml, String(text)))
  // остальные абзацы: чистим текст, чтобы не осталось старого содержимого
  const rest = X.elements(xml, 'w:p')
  for (let i = rest.length - 1; i >= 1; i--) {
    xml = X.splice(xml, rest[i].start, rest[i].end, setParagraphText(rest[i].xml, ''))
  }
  return xml
}

/** Добавить поле номера страницы отдельным абзацем. */
function addPageNumberField(rootXml, align) {
  const jc = align ? '<w:pPr><w:jc w:val="' + X.escAttr(ALIGN_MAP[String(align).toLowerCase()] || 'center') + '"/></w:pPr>' : '<w:pPr><w:jc w:val="center"/></w:pPr>'
  const close = rootXml.lastIndexOf('</')
  return X.splice(rootXml, close, close, '<w:p>' + jc + PAGE_FIELD + '</w:p>')
}

module.exports = {
  W, R,
  scanBody, findBlock, textNodes, paragraphText, paragraphStyleId, headingLevelOf, tableGrid,
  replaceInParagraph, setParagraphText,
  applyParagraphProps, applyRunProps, styleAllRuns, styleRuns, runPropChildren,
  cellTextAt, addTableRow, deleteTableRow, mergeCells,
  readPageProps, applyPageProps, ensureHeaderFooterPart, headerPartsOfSection, insertSectRef,
  setPartText, addPageNumberField, separateTables, TABLE_SEPARATOR_XML,
  PAGE_SIZES, cmToTwips, twipsToCm, PPR_ORDER, RPR_ORDER, ALIGN_MAP,
}

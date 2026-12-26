// docxfrag — генерация WordprocessingML-фрагмента из спек-блоков и его
// вклейка в существующий .docx без пересборки документа.
//
// Идея: новые абзацы/таблицы/формулы собираются привычным buildDocument
// (docx-библиотека, весь набор оформления), затем из полученного пакета
// берётся только тело, а всё, на что оно ссылается (картинки, нумерация,
// стили, сноски), переносится в целевой документ с перенумерацией id.
// Остальные части целевого документа не меняются вовсе.

const X = require('./xml')
const { Package } = require('./ooxml')

const REL_IMAGE = /\/image$/
const REL_HYPERLINK = /\/hyperlink$/
const NS = {
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  numberType: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering',
  footnotesType: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes',
  numberingCt: 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml',
  footnotesCt: 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml',
}

/** Все r:id / r:embed в разметке. */
function usedRelIds(xml) {
  const out = new Set()
  const re = /\sr:(id|embed|link|pict|dm|lo|qs|cs)="(rId\d+)"/g
  let m
  while ((m = re.exec(xml))) out.add(m[2])
  return out
}

/**
 * Собрать фрагмент из блоков спеки.
 * @param {object[]} blocks блоки в формате word_create (spec.content)
 * @param {object} ctx { readImage, defaults }
 * @returns {Promise<{bodyXml: string, pkg: Package}>}
 */
async function buildFragment(blocks, ctx) {
  const { buildDocument } = require('../word/spec')
  const built = await buildDocument({ content: blocks }, ctx || {})
  const pkg = Package.fromBuffer(built.buffer)
  const docXml = pkg.text('word/document.xml')
  const body = X.inner(docXml, 'w:body')
  // Финальный sectPr фрагмента (свойства страницы/колонтитулы) не нужен:
  // свойства страницы принадлежат целевому документу.
  let bodyXml = body
  const sects = X.elements(bodyXml, 'w:sectPr')
  if (sects.length) {
    const last = sects[sects.length - 1]
    bodyXml = X.cut(bodyXml, last.start, last.end)
  }
  return { bodyXml, pkg }
}

/** Разбор word/numbering.xml → { abstractNums: Map, nums: Map }. */
function parseNumbering(xml) {
  const abstractNums = new Map()
  const nums = new Map()
  if (!xml) return { abstractNums, nums }
  for (const e of X.elements(xml, 'w:abstractNum')) {
    const id = X.getAttr(e.xml.slice(0, e.xml.indexOf('>') + 1), 'w:abstractNumId')
    if (id != null) abstractNums.set(id, e.xml)
  }
  for (const e of X.elements(xml, 'w:num')) {
    const id = X.getAttr(e.xml.slice(0, e.xml.indexOf('>') + 1), 'w:numId')
    const absEl = X.elements(e.xml, 'w:abstractNumId')[0]
    const abs = absEl ? X.getAttr(absEl.xml, 'w:val') : null
    if (id != null) nums.set(id, { xml: e.xml, abstractNumId: abs })
  }
  return { abstractNums, nums }
}

/** Разбор word/styles.xml → Map(styleId → xml). */
function parseStyles(xml) {
  const map = new Map()
  if (!xml) return map
  for (const e of X.elements(xml, 'w:style')) {
    const id = X.getAttr(e.xml.slice(0, e.xml.indexOf('>') + 1), 'w:styleId')
    if (id) map.set(id, e.xml)
  }
  return map
}

function mimeOf(ext) {
  const map = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp',
    tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml', emf: 'image/x-emf', wmf: 'image/x-wmf',
  }
  return map[String(ext).toLowerCase()] || null
}

// ── Перенос зависимостей ───────────────────────────────────────────────────

/** Найти/создать word/numbering.xml в целевом пакете. */
function ensureNumberingPart(targetPkg) {
  if (targetPkg.has('word/numbering.xml')) return targetPkg.text('word/numbering.xml')
  const rel = targetPkg.rels('word/document.xml').find(r => /\/numbering$/.test(r.type))
  if (rel) {
    const xml = targetPkg.text(Package.resolveTarget('word/document.xml', rel.target))
    if (xml) return xml
  }
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
    + '<w:numbering xmlns:w="' + NS.w + '"></w:numbering>'
  targetPkg.set('word/numbering.xml', xml)
  targetPkg.ensureOverride('word/numbering.xml', NS.numberingCt)
  targetPkg.addRel('word/document.xml', { type: NS.numberType, target: 'numbering.xml' })
  return xml
}

/** Перенести нумерацию фрагмента; вернуть карту старый numId → новый. */
function mergeNumbering(targetPkg, fragNumXml, usedNumIds) {
  const map = new Map()
  if (!fragNumXml || !usedNumIds.length) return map
  const fragNum = parseNumbering(fragNumXml)
  let targetXml = ensureNumberingPart(targetPkg)
  const targetNums = parseNumbering(targetXml)

  let maxNum = 0
  for (const id of targetNums.nums.keys()) maxNum = Math.max(maxNum, Number(id) || 0)
  let maxAbs = 0
  for (const id of targetNums.abstractNums.keys()) maxAbs = Math.max(maxAbs, Number(id) || 0)

  const absMap = new Map()
  const newNumXml = []
  const newAbsXml = []
  for (const oldNumId of usedNumIds) {
    const num = fragNum.nums.get(oldNumId)
    if (!num) continue
    if (num.abstractNumId != null && !absMap.has(num.abstractNumId)) {
      const absXml = fragNum.abstractNums.get(num.abstractNumId)
      if (absXml) {
        const newAbsId = String(++maxAbs)
        absMap.set(num.abstractNumId, newAbsId)
        newAbsXml.push(X.setAttr(absXml, 'w:abstractNumId', newAbsId))
      }
    }
    const newNumId = String(++maxNum)
    map.set(oldNumId, newNumId)
    let numXml = X.setAttr(num.xml, 'w:numId', newNumId)
    const absId = absMap.get(num.abstractNumId)
    if (absId) numXml = numXml.replace(/(<w:abstractNumId w:val=")\d+(")/, '$1' + absId + '$2')
    newNumXml.push(numXml)
  }
  if (!newNumXml.length) return map

  // abstractNum должны идти до num (порядок в схеме CT_Numbering)
  const firstNum = targetXml.search(/<w:num\s/)
  const numAnchor = firstNum >= 0 ? firstNum : targetXml.lastIndexOf('</w:numbering>')
  targetXml = targetXml.slice(0, numAnchor) + newAbsXml.join('') + targetXml.slice(numAnchor)
  targetXml = targetXml.replace('</w:numbering>', newNumXml.join('') + '</w:numbering>')
  targetPkg.set('word/numbering.xml', targetXml)
  targetPkg.ensureOverride('word/numbering.xml', NS.numberingCt)
  if (!targetPkg.rels('word/document.xml').some(r => /\/numbering$/.test(r.type))) {
    targetPkg.addRel('word/document.xml', { type: NS.numberType, target: 'numbering.xml' })
  }
  return map
}

/** Перенести недостающие стили фрагмента (Heading1, ListParagraph и т.п.). */
function mergeStyles(targetPkg, fragStylesXml) {
  if (!fragStylesXml) return 0
  const targetXml = targetPkg.text('word/styles.xml')
  if (!targetXml) return 0
  const have = parseStyles(targetXml)
  const want = parseStyles(fragStylesXml)
  const missing = []
  for (const [id, xml] of want) if (!have.has(id)) missing.push(xml)
  if (!missing.length) return 0
  targetPkg.set('word/styles.xml', targetXml.replace('</w:styles>', missing.join('') + '</w:styles>'))
  return missing.length
}

/** Перенести сноски фрагмента с новыми id; вернуть карту старый id → новый. */
function mergeFootnotes(targetPkg, fragPkg, fragXml, warnings) {
  const map = new Map()
  const usedIds = [...new Set([...fragXml.matchAll(/<w:footnoteReference[^>]*w:id="(\d+)"/g)].map(m => m[1]))]
  if (!usedIds.length) return map
  const fragFootnotes = fragPkg.text('word/footnotes.xml')
  if (!fragFootnotes) { warnings.push('сноски фрагмента не найдены в его пакете'); return map }
  const fragList = X.elements(fragFootnotes, 'w:footnote')
  const fragById = new Map(fragList.map(e => [X.getAttr(e.xml.slice(0, e.xml.indexOf('>') + 1), 'w:id'), e.xml]))

  let targetXml = targetPkg.text('word/footnotes.xml')
  let created = false
  if (!targetXml) {
    created = true
    targetXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
      + '<w:footnotes xmlns:w="' + NS.w + '" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>'
      + '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
      + '</w:footnotes>'
    targetPkg.set('word/footnotes.xml', targetXml)
    targetPkg.ensureOverride('word/footnotes.xml', NS.footnotesCt)
    targetPkg.addRel('word/document.xml', { type: NS.footnotesType, target: 'footnotes.xml' })
  }
  let max = 0
  for (const e of X.elements(targetXml, 'w:footnote')) {
    const v = Number(X.getAttr(e.xml.slice(0, e.xml.indexOf('>') + 1), 'w:id'))
    if (Number.isFinite(v) && v > max) max = v
  }
  const copies = []
  for (const oldId of usedIds) {
    const xml = fragById.get(oldId)
    if (!xml) continue
    const newId = String(++max)
    map.set(oldId, newId)
    copies.push(X.setAttr(xml, 'w:id', newId))
  }
  if (!copies.length) return map
  targetXml = targetXml.replace('</w:footnotes>', copies.join('') + '</w:footnotes>')
  targetPkg.set('word/footnotes.xml', targetXml)
  if (created) warnings.push('создана часть сносок word/footnotes.xml')
  return map
}

/**
 * Вклеить фрагмент в целевой пакет: перенести зависимости и переписать id.
 * @param {Package} target пакет целевого документа (мутируется)
 * @param {object} frag { bodyXml, pkg }
 * @returns {{ xml: string, added: { media: number, rels: number, numbering: number, styles: number, footnotes: number }, warnings: string[] }}
 */
function splicePackage(target, frag) {
  const warnings = []
  const added = { media: 0, rels: 0, numbering: 0, styles: 0, footnotes: 0 }
  const fragPkg = frag.pkg
  let xml = frag.bodyXml

  // ── 1. Связи: картинки копируем, гиперссылки добавляем ──────────────────
  const fragRelById = new Map(fragPkg.rels('word/document.xml').map(r => [r.id, r]))
  const relMap = new Map()
  for (const oldId of usedRelIds(xml)) {
    const rel = fragRelById.get(oldId)
    if (!rel) { warnings.push('ссылка ' + oldId + ' не найдена во фрагменте'); continue }
    if (REL_IMAGE.test(rel.type) && rel.mode !== 'External') {
      const srcPart = Package.resolveTarget('word/document.xml', rel.target)
      const data = fragPkg.bytes(srcPart)
      if (!data) { warnings.push('картинка ' + srcPart + ' отсутствует во фрагменте'); continue }
      const ext = (srcPart.split('.').pop() || 'png').toLowerCase()
      const newPart = target.nextName('word/media/image', ext)
      target.set(newPart, data)
      const mime = mimeOf(ext)
      if (mime) target.ensureDefault(ext, mime)
      relMap.set(oldId, target.addRel('word/document.xml', { type: rel.type, target: newPart.replace(/^word\//, '') }))
      added.media++
      added.rels++
    } else if (REL_HYPERLINK.test(rel.type) || rel.mode === 'External') {
      relMap.set(oldId, target.addRel('word/document.xml', { type: rel.type, target: rel.target, mode: rel.mode || 'External' }))
      added.rels++
    } else {
      warnings.push('связь типа ' + rel.type.split('/').pop() + ' не переносится (пропущена)')
    }
  }
  for (const [oldId, newId] of relMap) {
    xml = xml.replace(new RegExp('\\sr:(id|embed|link|pict|dm|lo|qs|cs)="' + oldId + '"', 'g'), ' r:$1="' + newId + '"')
  }

  // ── 2. Нумерация ─────────────────────────────────────────────────────────
  const usedNumIds = [...new Set([...xml.matchAll(/<w:numId w:val="(\d+)"/g)].map(m => m[1]))]
  const numMap = mergeNumbering(target, fragPkg.text('word/numbering.xml'), usedNumIds)
  for (const [oldId, newId] of numMap) {
    xml = xml.replace(new RegExp('<w:numId w:val="' + oldId + '"/>', 'g'), '<w:numId w:val="' + newId + '"/>')
    added.numbering++
  }

  // ── 3. Стили ─────────────────────────────────────────────────────────────
  added.styles = mergeStyles(target, fragPkg.text('word/styles.xml'))

  // ── 4. Сноски ────────────────────────────────────────────────────────────
  const noteMap = mergeFootnotes(target, fragPkg, xml, warnings)
  for (const [oldId, newId] of noteMap) {
    xml = xml.replace(new RegExp('(<w:footnoteReference[^>]*w:id=")' + oldId + '(")', 'g'), '$1' + newId + '$2')
    added.footnotes++
  }

  // ── 5. Уникальные id рисунков и закладок ────────────────────────────────
  const docXml = target.text('word/document.xml') || ''
  let maxDocPr = 0
  for (const m of docXml.matchAll(/<wp:docPr[^>]*\sid="(\d+)"/g)) maxDocPr = Math.max(maxDocPr, Number(m[1]))
  xml = xml.replace(/(<wp:docPr[^>]*\sid=")(\d+)(")/g, (_, a, n, c) => a + (++maxDocPr) + c)

  let maxBm = 0
  for (const m of docXml.matchAll(/<w:bookmarkStart[^>]*\sw:id="(\d+)"/g)) maxBm = Math.max(maxBm, Number(m[1]))
  xml = xml.replace(/(<w:bookmarkStart[^>]*\sw:id=")(\d+)(")/g, (_, a, n, c) => a + (++maxBm) + c)

  return { xml, added, warnings }
}

module.exports = {
  buildFragment, splicePackage, parseNumbering, parseStyles, mergeNumbering, mergeStyles,
  mergeFootnotes, ensureNumberingPart, usedRelIds, mimeOf, NS,
}

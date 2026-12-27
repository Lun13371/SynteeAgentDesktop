// edit — гранулярные правки .pptx на уровне XML (без пересборки презентации):
// find_replace, set_notes, delete_slide, move_slide, hide_slide, set_transition,
// set_text, duplicate_slide, add_slide, set_shape_position, set_background.
// Форматирование НЕ трогаем (кроме заменяемого текста) — lossless для остального.
// Запись — только через safefile.commit (атомарно + версия в истории), без .bak.
// После записи версия запоминается в docstate (id фигур из ppt_read остаются
// валидными: соседние фигуры ищутся по хешу текста/имени).

const fs = require('fs')
const nodePath = require('path')
const { Package } = require('../core/ooxml')
const X = require('../core/xml')
const ids = require('../core/ids')
const safefile = require('../core/safefile')
const R = require('./read')
const { applyTransitionToXml, normalizeTransition } = require('./transition')

// docstate подключается лениво: если core/docstate по какой-то причине не
// загружается (например, путь к state.js), правка всё равно сохраняется,
// а в warnings попадает предупреждение.
let docstateMod
function getDocstate() {
  if (docstateMod !== undefined) return docstateMod
  try { docstateMod = require('../core/docstate') } catch { docstateMod = null }
  return docstateMod
}

const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const CT_NOTES = 'application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml'
const CT_SLIDE = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml'
const EMU_PER_IN = 914400
const PRESENTATION = 'ppt/presentation.xml'

// ── rels / presentation ─────────────────────────────────────────────────────

/** Разбор rels части в Map(rId → { id, type, target (как в XML), resolved (путь части), mode }). */
function readRels(pkg, part) {
  const map = new Map()
  const xml = pkg.text(Package.relsPathOf(part))
  if (!xml) return map
  const dir = part.lastIndexOf('/') >= 0 ? part.slice(0, part.lastIndexOf('/') + 1) : ''
  const re = /<Relationship\b[^>]*>/g
  let m
  while ((m = re.exec(xml))) {
    const tag = m[0]
    const id = X.getAttr(tag, 'Id') || ''
    const type = X.getAttr(tag, 'Type') || ''
    const target = X.getAttr(tag, 'Target') || ''
    const mode = X.getAttr(tag, 'TargetMode') || undefined
    map.set(id, { id, type, target, resolved: mode === 'External' ? target : resolveTarget(dir, target), mode })
  }
  return map
}

function resolveTarget(dir, target) {
  if (target.startsWith('/')) return target.slice(1)
  return nodePath.posix.normalize(nodePath.posix.join(dir, target))
}

function writeRels(pkg, part, map) {
  pkg.setRels(part, [...map.values()].map((r) => ({ id: r.id, type: r.type, target: r.target, mode: r.mode })))
}

/** Относительный Target из части-источника к части-цели. */
function relTargetFrom(fromPart, toPart) {
  return nodePath.posix.relative(nodePath.posix.dirname(fromPart), toPart)
}

function nextRid(map) {
  let n = 1
  for (const id of map.keys()) {
    const m = /^rId(\d+)$/.exec(id)
    if (m) n = Math.max(n, Number(m[1]) + 1)
  }
  return 'rId' + n
}

function relOfType(map, suffix) {
  for (const r of map.values()) if (r.type.endsWith(suffix)) return r
  return null
}

/** Сырые теги <p:sldId …/> из presentation.xml (в порядке sldIdLst). */
function sldIdTags(pres) {
  return pres.match(/<p:sldId\b[^>]*\/>/g) || []
}

/** Порядок слайдов: sldIdLst → r:id → rels → путь части. */
function slidePathsOf(pres, presRels) {
  const out = []
  for (const tag of sldIdTags(pres)) {
    const rid = X.getAttr(tag, 'r:id')
    const rel = rid && presRels.get(rid)
    if (rel && rel.type.endsWith('/slide')) out.push(rel.resolved)
  }
  return out
}

// ── текст абзацев ───────────────────────────────────────────────────────────

/** Тег <a:t> с xml:space для текста с ведущими/хвостовыми пробелами. */
function tTag(text) {
  const open = /^\s|\s$/.test(text) ? '<a:t xml:space="preserve">' : '<a:t>'
  return open + X.esc(text) + '</a:t>'
}

/**
 * Заменить текст внутри одного абзаца <a:p>, не трогая оформление фрагментов.
 * Текст абзаца склеивается из всех <a:t> (в т.ч. разбитых на несколько <a:r>),
 * замена вписывается в run, где она началась — rPr этого run сохраняется.
 * @returns {{xml: string, count: number}}
 */
function replaceInParagraphXml(pXml, find, replace) {
  const nodes = []
  const re = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g
  let m
  while ((m = re.exec(pXml))) {
    nodes.push({
      start: m.index,
      end: re.lastIndex,
      open: pXml.slice(m.index, m.index + m[0].indexOf('>') + 1),
      text: R.decodeEntities(m[1]),
    })
  }
  if (!nodes.length) return { xml: pXml, count: 0 }
  const full = nodes.map((n) => n.text).join('')
  const occ = []
  let from = 0
  for (;;) {
    const i = full.indexOf(find, from)
    if (i < 0) break
    occ.push(i)
    from = i + find.length
  }
  if (!occ.length) return { xml: pXml, count: 0 }

  const ends = []
  let acc = 0
  for (const n of nodes) { acc += n.text.length; ends.push(acc) }
  const nodeOf = (idx) => { let k = 0; while (k < ends.length - 1 && ends[k] <= idx) k++; return k }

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
    let open = nodes[i].open
    if (/^\s|\s$/.test(next[i]) && !/xml:space=/.test(open)) open = X.setAttr(open, 'xml:space', 'preserve')
    xml = X.splice(xml, nodes[i].start, nodes[i].end, open + X.esc(next[i]) + '</a:t>')
  }
  return { xml, count: occ.length }
}

/** Замены во всех абзацах XML части (слайд, заметки, таблицы). */
function replaceInXml(xml, find, replace) {
  let count = 0
  const out = xml.replace(/<a:p(?:\s[^>]*)?>[\s\S]*?<\/a:p>/g, (p) => {
    const r = replaceInParagraphXml(p, find, replace)
    if (!r.count) return p
    count += r.count
    return r.xml
  })
  return { xml: out, count }
}

/** Совместимость: прежнее имя функции (замена по всем абзацам части). */
function replaceInTextNodes(xml, find, replace) {
  return replaceInXml(xml, find, replace)
}

/** Шаблон txBody: bodyPr/lstStyle/pPr/rPr первого абзаца — чтобы сохранить оформление. */
function txBodyTemplate(txBodyInner) {
  const bodyPr = /<a:bodyPr\b[^>]*\/>|<a:bodyPr\b[^>]*>[\s\S]*?<\/a:bodyPr>/.exec(txBodyInner)
  const lstStyle = /<a:lstStyle\b[^>]*\/>|<a:lstStyle\b[^>]*>[\s\S]*?<\/a:lstStyle>/.exec(txBodyInner)
  const firstP = /<a:p\b[^>]*>[\s\S]*?<\/a:p>/.exec(txBodyInner)
  let pPr = ''
  let rPr = ''
  if (firstP) {
    const p = firstP[0]
    const ppr = /<a:pPr\b[^>]*\/>|<a:pPr\b[^>]*>[\s\S]*?<\/a:pPr>/.exec(p)
    if (ppr) pPr = ppr[0]
    const r = /<a:r>([\s\S]*?)<\/a:r>/.exec(p)
    if (r) {
      const rpr = /<a:rPr\b[^>]*\/>|<a:rPr\b[^>]*>[\s\S]*?<\/a:rPr>/.exec(r[1])
      if (rpr) rPr = rpr[0]
    }
    if (!rPr) {
      const epr = /<a:endParaRPr\b[^>]*\/>|<a:endParaRPr\b[^>]*>[\s\S]*?<\/a:endParaRPr>/.exec(p)
      if (epr) rPr = epr[0].replace(/^<a:endParaRPr/, '<a:rPr').replace(/<\/a:endParaRPr>$/, '</a:rPr>')
    }
  }
  if (!rPr) rPr = '<a:rPr lang="ru-RU" dirty="0"/>'
  return { bodyPr: bodyPr ? bodyPr[0] : '<a:bodyPr/>', lstStyle: lstStyle ? lstStyle[0] : '<a:lstStyle/>', pPr, rPr }
}

/** Текст → последовательность <a:p> по строкам (оформление из шаблона). */
function paragraphsXml(text, tpl) {
  const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n')
  return lines.map((line) => {
    if (!line) return '<a:p>' + tpl.pPr + '</a:p>'
    return '<a:p>' + tpl.pPr + '<a:r>' + tpl.rPr + tTag(line) + '</a:r></a:p>'
  }).join('')
}

/** Заменить весь текст фигуры <p:sp>, сохранив оформление первого run (rPr) и абзаца (pPr). */
function setShapeText(shapeXml, value) {
  const tx = /<p:txBody>([\s\S]*?)<\/p:txBody>/.exec(shapeXml)
  const tpl = tx ? txBodyTemplate(tx[1]) : { bodyPr: '<a:bodyPr/>', lstStyle: '<a:lstStyle/>', pPr: '', rPr: '<a:rPr lang="ru-RU" dirty="0"/>' }
  const newTx = '<p:txBody>' + tpl.bodyPr + tpl.lstStyle + paragraphsXml(value, tpl) + '</p:txBody>'
  if (tx) return shapeXml.replace(tx[0], newTx)
  return shapeXml.replace(/<\/p:sp>$/, newTx + '</p:sp>')
}

// ── заметки ─────────────────────────────────────────────────────────────────

/** Записать текст в body-плейсхолдер notesSlide (многострочный → отдельные <a:p>). */
function setNotesText(notesXml, notesText) {
  const shapes = R.listShapes(notesXml)
  const body = shapes.find((sh) => sh.kind === 'sp' && sh.phType === 'body')
  const value = String(notesText == null ? '' : notesText)
  if (body) {
    let sp = body.xml
    const tx = /<p:txBody>([\s\S]*?)<\/p:txBody>/.exec(sp)
    if (tx) sp = setShapeText(sp, value)
    else sp = sp.replace(/<\/p:sp>$/, '<p:txBody><a:bodyPr/><a:lstStyle/>' + paragraphsXml(value, { pPr: '', rPr: '<a:rPr lang="ru-RU" dirty="0"/>' }) + '</p:txBody></p:sp>')
    return X.splice(notesXml, body.start, body.end, sp)
  }
  // Нет body-плейсхолдера — вставляем фигуру перед </p:spTree>
  const sp = '<p:sp><p:nvSpPr><p:cNvPr id="99" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>' +
    '<p:txBody><a:bodyPr/><a:lstStyle/>' + paragraphsXml(value, { pPr: '', rPr: '<a:rPr lang="ru-RU" dirty="0"/>' }) + '</p:txBody></p:sp>'
  return notesXml.replace('</p:spTree>', sp + '</p:spTree>')
}

/** Максимальный номер части в папке (notesSlideN.xml / chartN.xml …). */
function maxPartNum(pkg, re) {
  let max = 0
  for (const name of pkg.names()) {
    const m = re.exec(name)
    if (m) max = Math.max(max, parseInt(m[1], 10))
  }
  return max
}

/** XML нового notesSlide с body-плейсхолдером. */
function buildNotesXml(text) {
  const paras = paragraphsXml(text, { pPr: '', rPr: '<a:rPr lang="ru-RU" dirty="0"/>' })
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr>' +
    '<p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>' +
    '<p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>' +
    '<p:txBody><a:bodyPr/><a:lstStyle/>' + paras + '</p:txBody></p:sp>' +
    '</p:spTree></p:cSld>' +
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>' +
    '</p:notes>'
}

/** Создать notesSlideN.xml + rels + Override + связь со слайда. Возвращает путь части. */
function createNotesSlide(pkg, slidePath, notesText, notesMasterPart) {
  const num = maxPartNum(pkg, /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/) + 1
  const part = 'ppt/notesSlides/notesSlide' + num + '.xml'
  pkg.set(part, buildNotesXml(notesText))
  pkg.ensureOverride(part, CT_NOTES)
  pkg.setRels(part, [
    { id: 'rId1', type: REL_NS + '/notesMaster', target: relTargetFrom(part, notesMasterPart) },
    { id: 'rId2', type: REL_NS + '/slide', target: relTargetFrom(part, slidePath) },
  ])
  // связь со слайда на notesSlide
  const map = readRels(pkg, slidePath)
  const rid = nextRid(map)
  map.set(rid, { id: rid, type: REL_NS + '/notesSlide', target: relTargetFrom(slidePath, part), resolved: part })
  writeRels(pkg, slidePath, map)
  return part
}

// ── части пакета: удаление и клонирование ───────────────────────────────────

function removePart(ctx, part) {
  ctx.pkg.remove(part)
  ctx.pkg.remove(Package.relsPathOf(part))
  ctx.pkg.removeOverride(part)
}

/** Владелец rels-файла: '_rels/.rels' → '' (корень), 'ppt/slides/_rels/slide1.xml.rels' → 'ppt/slides/slide1.xml'. */
function ownerOfRels(name) {
  const base = name.slice(0, -'.rels'.length)
  const i = base.lastIndexOf('/_rels/')
  if (i >= 0) return base.slice(0, i + 1) + base.slice(i + '/_rels/'.length)
  if (base === '_rels/') return ''
  return base
}

/** Все части, на которые есть ссылки из живых rels (владелец части существует). */
function collectReferenced(pkg) {
  const ref = new Set()
  for (const name of pkg.names()) {
    if (!name.endsWith('.rels')) continue
    const owner = ownerOfRels(name)
    if (owner && !pkg.has(owner)) continue // владелец удалён — его связи не считаем
    for (const r of pkg.rels(owner)) {
      if (r.mode === 'External') continue
      ref.add(Package.resolveTarget(owner, r.target))
    }
  }
  return ref
}

const ORPHAN_RE = /^ppt\/(notesSlides\/notesSlide\d+\.xml|charts\/chart\d+\.xml|embeddings\/[^/]+|media\/[^/]+)$/

/** Удалить части, на которые больше никто не ссылается (заметки, диаграммы, media, вложения). */
function sweepOrphans(ctx) {
  const removed = []
  for (;;) {
    const ref = collectReferenced(ctx.pkg)
    const victims = ctx.pkg.names().filter((n) => ORPHAN_RE.test(n) && !ref.has(n))
    if (!victims.length) break
    for (const v of victims) { removePart(ctx, v); removed.push(v) }
  }
  return removed
}

/** Убрать связи, ведущие в несуществующие части (например на удалённый слайд). */
function removeDanglingRels(ctx) {
  const pkg = ctx.pkg
  for (const name of pkg.names().filter((n) => n.endsWith('.rels'))) {
    const owner = ownerOfRels(name)
    if (owner && !pkg.has(owner)) { pkg.remove(name); continue }
    const list = pkg.rels(owner)
    const kept = list.filter((r) => r.mode === 'External' || pkg.has(Package.resolveTarget(owner, r.target)))
    if (kept.length !== list.length) pkg.setRels(owner, kept)
  }
}

/** ContentType части: из Override, иначе из Default по расширению. */
function contentTypeOf(pkg, part) {
  const ct = pkg.text('[Content_Types].xml') || ''
  const ov = new RegExp('<Override\\b[^>]*PartName="/' + X.reEsc(X.escAttr(part)) + '"[^>]*ContentType="([^"]*)"').exec(ct)
  if (ov) return ov[1]
  const ext = nodePath.posix.extname(part).slice(1).toLowerCase()
  const def = new RegExp('<Default\\b[^>]*Extension="' + X.reEsc(ext) + '"[^>]*ContentType="([^"]*)"', 'i').exec(ct)
  return def ? def[1] : null
}

/** Новое свободное имя части рядом с исходной: chart1.xml → chart2.xml. */
function nextPartName(pkg, part) {
  const m = /^(.*?)(\d*)(\.[a-z0-9]+)$/i.exec(part)
  if (!m) return part + '.copy'
  const prefix = m[1]
  const ext = m[3]
  let n = 1
  const used = new Set(pkg.names().map((x) => x.toLowerCase()))
  while (used.has((prefix + n + ext).toLowerCase())) n++
  return prefix + n + ext
}

/**
 * Клонировать часть со связями: сама часть + её rels; общие части (тема, мастер,
 * макет, notesMaster) переиспользуются, вложенные (embeddings, media) — копируются.
 */
function clonePart(pkg, part) {
  if (!pkg.has(part)) return part
  const copy = nextPartName(pkg, part)
  pkg.set(copy, pkg.bytes(part))
  const ct = contentTypeOf(pkg, part)
  if (ct) pkg.ensureOverride(copy, ct)
  const rels = readRels(pkg, part)
  if (rels.size) {
    const next = new Map()
    let n = 1
    for (const r of rels.values()) {
      const id = 'rId' + n
      n++
      if (r.mode === 'External') { next.set(id, { id, type: r.type, target: r.target, resolved: r.resolved, mode: 'External' }); continue }
      const suffix = r.type.replace(/^.*\//, '')
      const shared = ['theme', 'slideMaster', 'slideLayout', 'notesMaster', 'handoutMaster']
      let target = r.resolved
      if (!shared.includes(suffix) && pkg.has(r.resolved)) target = clonePart(pkg, r.resolved)
      next.set(id, { id, type: r.type, target: relTargetFrom(copy, target), resolved: target })
    }
    writeRels(pkg, copy, next)
  }
  return copy
}

/** Копия notesSlide под новый слайд (связь notesSlide → slide переводится на новый слайд). */
function cloneNotesSlide(pkg, notesPart, newSlidePath) {
  const copy = nextPartName(pkg, notesPart)
  pkg.set(copy, pkg.bytes(notesPart))
  pkg.ensureOverride(copy, CT_NOTES)
  const rels = readRels(pkg, notesPart)
  const next = new Map()
  let n = 1
  for (const r of rels.values()) {
    const id = 'rId' + n
    n++
    const suffix = r.type.replace(/^.*\//, '')
    if (suffix === 'slide') { next.set(id, { id, type: r.type, target: relTargetFrom(copy, newSlidePath), resolved: newSlidePath }); continue }
    if (r.mode === 'External') { next.set(id, { id, type: r.type, target: r.target, resolved: r.resolved, mode: 'External' }); continue }
    let target = r.resolved
    if (!['notesMaster', 'theme', 'slideMaster'].includes(suffix) && pkg.has(r.resolved)) target = clonePart(pkg, r.resolved)
    next.set(id, { id, type: r.type, target: relTargetFrom(copy, target), resolved: target })
  }
  writeRels(pkg, copy, next)
  return copy
}

// ── фигуры ──────────────────────────────────────────────────────────────────

/** Найти фигуру по объектному id из ppt_read (s1-2-ab12), XML-id (cNvPr id) или имени. */
function resolveShape(shapes, slideNo, ref, opName, ctx) {
  const s = String(ref).trim()
  const m = /^s(\d+)-(\d+)-([0-9a-f]{4})$/.exec(s)
  if (m) {
    const ord = Number(m[2])
    const sh = shapes.find((x) => x.ordinal === ord)
    const byHash = shapes.find((x) => ids.fp(x.text || x.name || '') === m[3])
    if (sh && ids.fp(sh.text || sh.name || '') === m[3]) return sh
    if (byHash) return byHash
    // Текст фигуры изменился после чтения (например, его же правкой в
    // предыдущем вызове) — фигура на том же месте слайда всё ещё та самая,
    // поэтому работаем по позиции, но предупреждаем: id стоит перечитать.
    if (sh) {
      const text = 'id ' + s + ' устарел по тексту фигуры — применено к фигуре №' + ord + ' на слайде ' + slideNo + ' (обнови id через ppt_read)'
      if (ctx && typeof ctx.warn === 'function') ctx.warn(text)
      else if (ctx && Array.isArray(ctx.warnings)) ctx.warnings.push(text)
      return sh
    }
    throw new Error(opName + ': фигура ' + s + ' не найдена на слайде ' + slideNo + ' (фигур: ' + shapes.length + '). Доступно: ' + shapes.map((x) => R.shapeId(slideNo, x)).join(', '))
  }
  const byId = shapes.find((x) => x.cNvId === s)
  if (byId) return byId
  const byName = shapes.find((x) => x.name === s)
  if (byName) return byName
  throw new Error(opName + ': фигура "' + s + '" не найдена на слайде ' + slideNo + '. Доступно: ' + shapes.map((x) => R.shapeId(slideNo, x)).join(', '))
}

/** EMU-геометрия xfrm фигуры (или null, если xfrm нет). */
function readXfrmEmu(shapeXml) {
  const m = /<(?:p|a):xfrm\b[^>]*>[\s\S]*?<\/(?:p|a):xfrm>/.exec(shapeXml)
  if (!m) return null
  const off = /<a:off\b[^>]*>/.exec(m[0])
  const ext = /<a:ext\b[^>]*\bcx="[^"]*"[^>]*>/.exec(m[0])
  if (!off || !ext) return null
  return {
    xfrm: m[0],
    off: off[0],
    ext: ext[0],
    x: Number(X.getAttr(off[0], 'x')) || 0,
    y: Number(X.getAttr(off[0], 'y')) || 0,
    w: Number(X.getAttr(ext[0], 'cx')) || 0,
    h: Number(X.getAttr(ext[0], 'cy')) || 0,
  }
}

/** Записать позицию/размер фигуры (EMU) в <a:off>/<a:ext>. */
function setShapeXfrm(shapeXml, pos) {
  const cur = readXfrmEmu(shapeXml)
  const off = '<a:off x="' + Math.round(pos.x) + '" y="' + Math.round(pos.y) + '"/>'
  const ext = '<a:ext cx="' + Math.round(pos.w) + '" cy="' + Math.round(pos.h) + '"/>'
  if (cur) {
    let xfrm = cur.xfrm
    xfrm = xfrm.replace(cur.off, off).replace(cur.ext, ext)
    return shapeXml.replace(cur.xfrm, xfrm)
  }
  // xfrm нет (плейсхолдер наследует позицию макета) — создаём в spPr
  const xfrm = '<a:xfrm>' + off + ext + '</a:xfrm>'
  const spPr = /<p:spPr\b[^>]*\/>|<p:spPr\b[^>]*>/.exec(shapeXml)
  if (spPr) {
    if (spPr[0].endsWith('/>')) return shapeXml.replace(spPr[0], spPr[0].slice(0, -2) + '>' + xfrm + '</p:spPr>')
    return shapeXml.replace(spPr[0], spPr[0] + xfrm)
  }
  return null
}

// ── слайды: вставка/клонирование ────────────────────────────────────────────

/** Размер слайда в EMU из presentation.xml. */
function slideSizeEmu(pres) {
  const m = /<p:sldSz[^>]*>/.exec(pres)
  return {
    cx: m ? Number(X.getAttr(m[0], 'cx')) || 9144000 : 9144000,
    cy: m ? Number(X.getAttr(m[0], 'cy')) || 5143500 : 5143500,
  }
}

/** Добавить запись слайда в sldIdLst на позицию after (0-based) + связь в presentation rels. */
function insertSlideAt(ctx, slidePath, after) {
  const rid = nextRid(ctx.presRels)
  const target = relTargetFrom(PRESENTATION, slidePath)
  ctx.presRels.set(rid, { id: rid, type: REL_NS + '/slide', target, resolved: slidePath })
  ctx.presRelsDirty = true
  const tags = sldIdTags(ctx.pres)
  let maxId = 255
  for (const tag of tags) {
    const v = Number(X.getAttr(tag, 'id'))
    if (Number.isFinite(v) && v > maxId) maxId = v
  }
  tags.splice(after, 0, '<p:sldId id="' + (maxId + 1) + '" r:id="' + rid + '"/>')
  const listXml = '<p:sldIdLst>' + tags.join('') + '</p:sldIdLst>'
  if (/<p:sldIdLst>[\s\S]*?<\/p:sldIdLst>/.test(ctx.pres)) ctx.pres = ctx.pres.replace(/<p:sldIdLst>[\s\S]*?<\/p:sldIdLst>/, listXml)
  else if (/<p:sldIdLst\/>/.test(ctx.pres)) ctx.pres = ctx.pres.replace(/<p:sldIdLst\/>/, listXml)
  else if (/<p:sldSz\b/.test(ctx.pres)) ctx.pres = ctx.pres.replace(/<p:sldSz\b/, listXml + '<p:sldSz')
  else ctx.pres = ctx.pres.replace('</p:presentation>', listXml + '</p:presentation>')
  ctx.presDirty = true
  ctx.slidePaths.splice(after, 0, slidePath)
}

// ── макеты для add_slide ────────────────────────────────────────────────────

function layoutInfo(pkg, part) {
  const xml = pkg.text(part) || ''
  const nameM = /<p:cSld\b[^>]*\bname="([^"]*)"/.exec(xml)
  const phs = []
  for (const sh of R.listShapes(xml)) {
    if (sh.kind === 'sp' && sh.phType) phs.push(sh.phType)
  }
  return { part, name: nameM ? R.decodeEntities(nameM[1]) : part.split('/').pop(), xml, phs }
}

function allLayouts(pkg) {
  const out = []
  for (const name of pkg.names()) {
    if (!/^ppt\/slideMasters\/slideMaster\d+\.xml$/.test(name)) continue
    for (const r of readRels(pkg, name).values()) {
      if (r.type.endsWith('/slideLayout') && pkg.has(r.resolved) && !out.includes(r.resolved)) out.push(r.resolved)
    }
  }
  if (!out.length) {
    for (const name of pkg.names()) if (/^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(name)) out.push(name)
  }
  return out.sort((a, b) => {
    const na = Number((/slideLayout(\d+)\.xml$/.exec(a) || [])[1] || 0)
    const nb = Number((/slideLayout(\d+)\.xml$/.exec(b) || [])[1] || 0)
    return na - nb
  })
}

/** Подобрать макет под запрос (title / titleAndContent / sectionHeader / null). */
function pickLayout(ctx, want) {
  const layouts = allLayouts(ctx.pkg).map((p) => layoutInfo(ctx.pkg, p))
  if (!layouts.length) throw new Error('add_slide: в файле нет ни одного slideLayout — слайд создать нельзя (пересобери деку через ppt_create)')
  const has = (l, types) => l.phs.some((t) => types.includes(t))
  let hit = null
  if (want === 'title') {
    hit = layouts.find((l) => /title slide|титульн/i.test(l.name)) || layouts.find((l) => has(l, ['ctrTitle']))
  } else if (want === 'titleAndContent') {
    hit = layouts.find((l) => /title and content|заголовок и объект/i.test(l.name)) || layouts.find((l) => has(l, ['title']) && has(l, ['body', 'obj']))
  } else if (want === 'sectionHeader') {
    hit = layouts.find((l) => /section header|раздел/i.test(l.name))
  }
  if (hit) return hit
  // null или не нашли: макет первого слайда, иначе самый «пустой» (меньше плейсхолдеров)
  let def = null
  if (ctx.slidePaths.length) {
    const rel = relOfType(readRels(ctx.pkg, ctx.slidePaths[0]), '/slideLayout')
    if (rel) def = layouts.find((l) => l.part === rel.resolved) || null
  }
  if (!def) def = layouts.slice().sort((a, b) => a.phs.length - b.phs.length)[0]
  if (want) {
    return {
      ...def,
      warning: 'add_slide: layout "' + want + '" не найден в колоде (есть: ' + layouts.map((l) => l.name).join(', ') +
        ') — использован «' + def.name + '»; заголовок/текст добавлены обычными текстовыми блоками',
    }
  }
  return def
}

/** Текстовый блок (обычная фигура, не плейсхолдер) — когда в макете нет нужного плейсхолдера. */
function textBoxSp(id, name, text, box, sz) {
  const paras = String(text).replace(/\r\n?/g, '\n').split('\n')
    .map((line) => '<a:p><a:r><a:rPr lang="ru-RU" sz="' + sz + '" dirty="0"/>' + tTag(line) + '</a:r></a:p>').join('')
  return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + X.escAttr(name) + ' ' + id + '"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="' + box.x + '" y="' + box.y + '"/><a:ext cx="' + box.w + '" cy="' + box.h + '"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>' +
    '<p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>' + paras + '</p:txBody></p:sp>'
}

/** Фигуры нового слайда: плейсхолдеры из макета (с вписанным текстом) + текстовые блоки, если плейсхолдеров нет. */
function buildSlideShapes(layoutXml, content, size) {
  const out = []
  let nextId = 2
  const phs = R.listShapes(layoutXml).filter((sh) => sh.kind === 'sp' && sh.phType && !['sldNum', 'dt', 'ftr', 'sldImg', 'hdr'].includes(sh.phType))
  const titlePh = phs.find((sh) => sh.phType === 'title' || sh.phType === 'ctrTitle')
  const bodyPh = phs.find((sh) => ['body', 'subTitle', 'obj'].includes(sh.phType))
  const used = new Set()
  const fromLayout = (ph, text) => {
    used.add(ph.ordinal)
    let sp = ph.xml.replace(/<p:cNvPr\b[^>]*>/, (tag) => X.setAttr(tag, 'id', String(nextId++)))
    out.push(setShapeText(sp, text == null ? '' : String(text)))
  }
  const title = content.title == null ? '' : String(content.title)
  const body = content.body == null ? '' : String(content.body)
  if (titlePh) fromLayout(titlePh, title)
  else if (title) out.push(textBoxSp(nextId++, 'Title', title, { x: 457200, y: 320040, w: Math.max(914400, size.cx - 914400), h: 822960 }, 3200))
  if (bodyPh) fromLayout(bodyPh, body)
  else if (body) out.push(textBoxSp(nextId++, 'Content', body, { x: 457200, y: 1234440, w: Math.max(914400, size.cx - 914400), h: Math.max(1371600, size.cy - 1737360) }, 1800))
  for (const ph of phs) {
    if (used.has(ph.ordinal)) continue
    const sp = ph.xml.replace(/<p:cNvPr\b[^>]*>/, (tag) => X.setAttr(tag, 'id', String(nextId++)))
    out.push(setShapeText(sp, ''))
  }
  return out
}

function buildSlideXml(shapesXml) {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    shapesXml.join('') +
    '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>'
}

// ── операции ────────────────────────────────────────────────────────────────

function opFindReplace(ctx, op) {
  if (!op.find) throw new Error('find_replace: find обязателен')
  const find = String(op.find)
  const replace = op.replace == null ? '' : String(op.replace)
  const scope = op.slide === undefined || op.slide === null ? null : slideIndex(op.slide, ctx.slidePaths, 'find_replace')
  const targets = scope ? [scope] : ctx.slidePaths.map((_, i) => i + 1)
  let total = 0
  const slidesHit = new Set()
  const notesSeen = new Set()
  for (const idx of targets) {
    const sp = ctx.slidePaths[idx - 1]
    const xml = ctx.pkg.text(sp) || ''
    const r = replaceInXml(xml, find, replace)
    if (r.count) { ctx.pkg.set(sp, r.xml); ctx.dirty = true; total += r.count; slidesHit.add(idx) }
    const rels = readRels(ctx.pkg, sp)
    const notesRel = relOfType(rels, '/notesSlide')
    if (notesRel && !notesSeen.has(notesRel.resolved)) {
      notesSeen.add(notesRel.resolved)
      const nxml = ctx.pkg.text(notesRel.resolved)
      if (nxml) {
        const nr = replaceInXml(nxml, find, replace)
        if (nr.count) { ctx.pkg.set(notesRel.resolved, nr.xml); ctx.dirty = true; total += nr.count; slidesHit.add(idx) }
      }
    }
  }
  const list = [...slidesHit].sort((a, b) => a - b).join(', ')
  ctx.applied.push('find_replace "' + find + '": ' + total + ' замен' + (total ? ' (слайды ' + list + ')' : ''))
  if (!total) ctx.warnings.push('find_replace: текст "' + find + '" не найден' + (scope ? ' на слайде ' + scope : '') + ' — 0 замен, файл не изменён')
}

function opSetNotes(ctx, op) {
  const idx = slideIndex(op.slide, ctx.slidePaths, 'set_notes')
  const slidePath = ctx.slidePaths[idx - 1]
  const text = op.notes == null ? '' : String(op.notes)
  const rels = readRels(ctx.pkg, slidePath)
  const notesRel = relOfType(rels, '/notesSlide')
  if (notesRel && ctx.pkg.has(notesRel.resolved)) {
    const nxml = ctx.pkg.text(notesRel.resolved) || ''
    const next = setNotesText(nxml, text)
    if (next !== nxml) { ctx.pkg.set(notesRel.resolved, next); ctx.dirty = true }
  } else {
    const nm = relOfType(ctx.presRels, '/notesMaster')
    if (!nm || !ctx.pkg.has(nm.resolved)) {
      throw new Error('set_notes: в файле нет notesMaster — заметки создать нельзя (файл создан не PowerPoint/не нашим плагином; открой его в PowerPoint или пересобери деку через ppt_create)')
    }
    createNotesSlide(ctx.pkg, slidePath, text, nm.resolved)
    ctx.dirty = true
  }
  ctx.applied.push('set_notes: слайд ' + idx)
}

function opDeleteSlide(ctx, op) {
  const idx = slideIndex(op.slide, ctx.slidePaths, 'delete_slide')
  const slidePath = ctx.slidePaths[idx - 1]
  let rid = null
  for (const tag of sldIdTags(ctx.pres)) {
    const r = X.getAttr(tag, 'r:id')
    const rel = r && ctx.presRels.get(r)
    if (rel && rel.resolved === slidePath) { rid = r; break }
  }
  if (!rid) throw new Error('delete_slide: слайд ' + idx + ' не найден в sldIdLst')
  // 1. убираем из sldIdLst
  ctx.pres = ctx.pres.replace(new RegExp('<p:sldId\\b[^>]*r:id="' + X.reEsc(rid) + '"[^>]*/>'), '')
  ctx.presDirty = true
  // 2. убираем связь presentation → слайд
  ctx.presRels.delete(rid)
  ctx.presRelsDirty = true
  // 3. сам слайд + его rels + Override; notesSlide принадлежит только этому слайду
  const rels = readRels(ctx.pkg, slidePath)
  const notes = relOfType(rels, '/notesSlide')
  removePart(ctx, slidePath)
  if (notes) removePart(ctx, notes.resolved)
  ctx.slidePaths.splice(idx - 1, 1)
  // 4. осиротевшие диаграммы/media/вложения (общие с другими слайдами не трогаем) + висячие связи
  const removed = sweepOrphans(ctx)
  removeDanglingRels(ctx)
  ctx.dirty = true
  ctx.applied.push('delete_slide: слайд ' + idx + (removed.length ? ' (удалено частей: ' + removed.length + ')' : ''))
  if (!ctx.slidePaths.length) ctx.warnings.push('delete_slide: в презентации не осталось слайдов')
}

function opMoveSlide(ctx, op) {
  const from = slideIndex(op.slide, ctx.slidePaths, 'move_slide')
  const to = slideIndex(op.to, ctx.slidePaths, 'move_slide')
  if (from === to) { ctx.applied.push('move_slide: слайд ' + from + ' уже на позиции ' + to); return }
  const tags = sldIdTags(ctx.pres)
  if (tags.length !== ctx.slidePaths.length) throw new Error('move_slide: sldIdLst не совпадает со списком слайдов (' + tags.length + ' ≠ ' + ctx.slidePaths.length + ')')
  // to — ИТОГОВАЯ позиция (1-based): вырезаем и вставляем в индекс to-1
  const order = tags.map((_, i) => i)
  const movedIdx = order.splice(from - 1, 1)[0]
  order.splice(to - 1, 0, movedIdx)
  ctx.pres = ctx.pres.replace(/<p:sldIdLst>[\s\S]*?<\/p:sldIdLst>/, '<p:sldIdLst>' + order.map((i) => tags[i]).join('') + '</p:sldIdLst>')
  ctx.presDirty = true
  const movedPath = ctx.slidePaths.splice(from - 1, 1)[0]
  ctx.slidePaths.splice(to - 1, 0, movedPath)
  ctx.dirty = true
  ctx.applied.push('move_slide: ' + from + ' → ' + to)
}

function opHideSlide(ctx, op) {
  const idx = slideIndex(op.slide, ctx.slidePaths, 'hide_slide')
  const slidePath = ctx.slidePaths[idx - 1]
  const hidden = op.hidden === undefined ? true : !!op.hidden
  const xml = ctx.pkg.text(slidePath) || ''
  const root = /<p:sld\b[^>]*>/.exec(xml)
  if (!root) throw new Error('hide_slide: не найден корень <p:sld>')
  let tag = root[0]
  if (hidden) {
    if (/\sshow=/.test(tag)) tag = tag.replace(/\sshow="[^"]*"/, ' show="0"')
    else tag = tag.replace(/^<p:sld\b/, '<p:sld show="0"')
  } else {
    tag = tag.replace(/\sshow="[^"]*"/, '')
  }
  const next = xml.replace(root[0], tag)
  if (next !== xml) { ctx.pkg.set(slidePath, next); ctx.dirty = true }
  ctx.applied.push('hide_slide: слайд ' + idx + (hidden ? ' скрыт' : ' показан'))
}

function opSetTransition(ctx, op) {
  normalizeTransition(op.transition) // валидация
  const targets = op.slide === undefined || op.slide === null
    ? ctx.slidePaths.map((_, i) => i + 1)
    : [slideIndex(op.slide, ctx.slidePaths, 'set_transition')]
  for (const idx of targets) {
    const slidePath = ctx.slidePaths[idx - 1]
    const xml = ctx.pkg.text(slidePath) || ''
    const next = applyTransitionToXml(xml, op.transition)
    if (next !== xml) { ctx.pkg.set(slidePath, next); ctx.dirty = true }
  }
  ctx.applied.push('set_transition ' + op.transition.type + ': ' + (targets.length === 1 ? 'слайд ' + targets[0] : 'все слайды (' + targets.length + ')'))
}

/**
 * set_text { slide, shape?, text }
 * shape — id из ppt_read (s1-2-ab12), XML-id (cNvPr id) или имя фигуры.
 * Без shape правится САМАЯ КРУПНАЯ текстовая фигура слайда (по площади, при равенстве — первая).
 */
function opSetText(ctx, op) {
  const idx = slideIndex(op.slide, ctx.slidePaths, 'set_text')
  const slidePath = ctx.slidePaths[idx - 1]
  const xml = ctx.pkg.text(slidePath) || ''
  const shapes = R.listShapes(xml)
  let target = null
  if (op.shape !== undefined && op.shape !== null && op.shape !== '') {
    target = resolveShape(shapes, idx, op.shape, 'set_text', ctx)
  } else {
    let bestArea = -1
    for (const sh of shapes) {
      if (sh.kind !== 'sp' || !sh.text) continue
      const pos = R.shapePos(sh.xml)
      const area = pos ? pos.w * pos.h : 0
      if (area > bestArea) { bestArea = area; target = sh }
    }
  }
  if (!target) throw new Error('set_text: на слайде ' + idx + ' не найдена фигура с текстом' + (op.shape != null ? ' (shape=' + op.shape + ')' : ''))
  if (target.kind !== 'sp') throw new Error('set_text: фигура ' + R.shapeId(idx, target) + ' (' + target.kind + ') не содержит текста — правка невозможна')
  const value = op.text == null ? '' : String(op.text)
  const nextShape = setShapeText(target.xml, value)
  const nextXml = X.splice(xml, target.start, target.end, nextShape)
  if (nextXml !== xml) { ctx.pkg.set(slidePath, nextXml); ctx.dirty = true }
  ctx.applied.push('set_text: слайд ' + idx + ', фигура ' + R.shapeId(idx, target) + ' → ' + value.length + ' симв.')
}

function opDuplicateSlide(ctx, op) {
  const idx = slideIndex(op.slide, ctx.slidePaths, 'duplicate_slide')
  const srcPath = ctx.slidePaths[idx - 1]
  const srcXml = ctx.pkg.text(srcPath)
  if (!srcXml) throw new Error('duplicate_slide: часть ' + srcPath + ' отсутствует в пакете')
  const newPath = ctx.pkg.nextName('ppt/slides/slide', 'xml')
  ctx.pkg.set(newPath, srcXml)
  ctx.pkg.ensureOverride(newPath, CT_SLIDE)
  // связи слайда: макет/тема/мастер — общие; заметки, диаграммы, media, вложения — копии
  const srcRels = readRels(ctx.pkg, srcPath)
  const newRels = new Map()
  let n = 1
  for (const r of srcRels.values()) {
    const id = 'rId' + n
    n++
    if (r.mode === 'External') { newRels.set(id, { id, type: r.type, target: r.target, resolved: r.resolved, mode: 'External' }); continue }
    const suffix = r.type.replace(/^.*\//, '')
    if (['slideLayout', 'slideMaster', 'theme', 'notesMaster', 'handoutMaster', 'tags'].includes(suffix)) {
      newRels.set(id, { id, type: r.type, target: relTargetFrom(newPath, r.resolved), resolved: r.resolved })
      continue
    }
    if (suffix === 'notesSlide') {
      const notesPath = cloneNotesSlide(ctx.pkg, r.resolved, newPath)
      newRels.set(id, { id, type: r.type, target: relTargetFrom(newPath, notesPath), resolved: notesPath })
      continue
    }
    const copy = ctx.pkg.has(r.resolved) ? clonePart(ctx.pkg, r.resolved) : r.resolved
    newRels.set(id, { id, type: r.type, target: relTargetFrom(newPath, copy), resolved: copy })
  }
  writeRels(ctx.pkg, newPath, newRels)
  insertSlideAt(ctx, newPath, idx) // сразу после оригинала
  ctx.dirty = true
  ctx.applied.push('duplicate_slide: слайд ' + idx + ' → копия на позиции ' + (idx + 1) + ' (' + newPath.split('/').pop() + ')')
}

function opAddSlide(ctx, op) {
  const after = op.after === undefined || op.after === null ? ctx.slidePaths.length : slideIndex(op.after, ctx.slidePaths, 'add_slide')
  const want = op.layout === undefined || op.layout === null ? null : String(op.layout)
  if (want && !['title', 'titleAndContent', 'sectionHeader'].includes(want)) {
    throw new Error('add_slide: layout — "title" | "titleAndContent" | "sectionHeader" | null, получено ' + op.layout)
  }
  const layout = pickLayout(ctx, want)
  const shapes = buildSlideShapes(layout.xml, { title: op.title, body: op.body }, slideSizeEmu(ctx.pres))
  const slidePath = ctx.pkg.nextName('ppt/slides/slide', 'xml')
  ctx.pkg.set(slidePath, buildSlideXml(shapes))
  ctx.pkg.ensureOverride(slidePath, CT_SLIDE)
  ctx.pkg.setRels(slidePath, [{ id: 'rId1', type: REL_NS + '/slideLayout', target: relTargetFrom(slidePath, layout.part) }])
  insertSlideAt(ctx, slidePath, after)
  ctx.dirty = true
  if (layout.warning) ctx.warnings.push(layout.warning)
  ctx.applied.push('add_slide: слайд ' + (after + 1) + ' (layout ' + layout.name + ', ' + slidePath.split('/').pop() + ')')
}

function opSetShapePosition(ctx, op) {
  if (op.shape === undefined || op.shape === null || op.shape === '') {
    throw new Error('set_shape_position: shape обязателен (id фигуры из ppt_read, например s1-2-ab12)')
  }
  let idx = op.slide != null ? slideIndex(op.slide, ctx.slidePaths, 'set_shape_position') : null
  if (idx == null) {
    const m = /^s(\d+)-/.exec(String(op.shape).trim())
    if (!m) throw new Error('set_shape_position: укажи slide (1-based) или id фигуры из ppt_read вида s1-2-ab12')
    idx = slideIndex(m[1], ctx.slidePaths, 'set_shape_position')
  }
  const slidePath = ctx.slidePaths[idx - 1]
  const xml = ctx.pkg.text(slidePath) || ''
  const shapes = R.listShapes(xml)
  const sh = resolveShape(shapes, idx, op.shape, 'set_shape_position', ctx)
  const cur = readXfrmEmu(sh.xml)
  if (!cur) ctx.warnings.push('set_shape_position: у фигуры не было xfrm — создан новый (не указанные координаты/размеры = 0)')
  const pos = { x: cur ? cur.x : 0, y: cur ? cur.y : 0, w: cur ? cur.w : 0, h: cur ? cur.h : 0 }
  for (const k of ['x', 'y', 'w', 'h']) {
    if (op[k] == null) continue
    const v = Number(op[k])
    if (!Number.isFinite(v)) throw new Error('set_shape_position: ' + k + ' должен быть числом (дюймы), получено ' + op[k])
    if ((k === 'w' || k === 'h') && v <= 0) throw new Error('set_shape_position: ' + k + ' должен быть > 0 (дюймы)')
    pos[k] = Math.round(v * EMU_PER_IN)
  }
  const nextShape = setShapeXfrm(sh.xml, pos)
  if (!nextShape) throw new Error('set_shape_position: не найдено место для позиции (<p:spPr>/<p:xfrm>) у фигуры ' + R.shapeId(idx, sh))
  const nextXml = X.splice(xml, sh.start, sh.end, nextShape)
  if (nextXml !== xml) { ctx.pkg.set(slidePath, nextXml); ctx.dirty = true }
  const inches = ['x', 'y', 'w', 'h'].filter((k) => op[k] != null).map((k) => k + '=' + op[k]).join(', ')
  ctx.applied.push('set_shape_position: слайд ' + idx + ', фигура ' + R.shapeId(idx, sh) + ' (' + inches + ')')
}

function opSetBackground(ctx, op) {
  const color = String(op.color == null ? '' : op.color).trim().replace(/^#/, '').toUpperCase()
  if (!/^[0-9A-F]{6}$/.test(color)) throw new Error('set_background: color должен быть в формате RRGGBB (например "1A1A2E"), получено ' + op.color)
  const targets = op.slide === undefined || op.slide === null
    ? ctx.slidePaths.map((_, i) => i + 1)
    : [slideIndex(op.slide, ctx.slidePaths, 'set_background')]
  for (const idx of targets) {
    const sp = ctx.slidePaths[idx - 1]
    const xml = ctx.pkg.text(sp) || ''
    const next = setSlideBackground(xml, color)
    if (next !== xml) { ctx.pkg.set(sp, next); ctx.dirty = true }
  }
  ctx.applied.push('set_background ' + color + ': ' + (targets.length === 1 ? 'слайд ' + targets[0] : 'все слайды (' + targets.length + ')'))
}

/** Фон слайда: <p:bg> первым ребёнком <p:cSld>. */
function setSlideBackground(xml, color) {
  const bg = '<p:bg><p:bgPr><a:solidFill><a:srgbClr val="' + color + '"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>'
  let out = xml.replace(/<p:bg>[\s\S]*?<\/p:bg>|<p:bg\/>/, '')
  const m = /<p:cSld\b[^>]*>/.exec(out)
  if (!m) return xml
  if (m[0].endsWith('/>')) {
    out = out.replace(m[0], m[0].slice(0, -2) + '>' + bg + '</p:cSld>')
    return out
  }
  return out.replace(m[0], m[0] + bg)
}

const OPS = {
  find_replace: opFindReplace,
  set_notes: opSetNotes,
  delete_slide: opDeleteSlide,
  move_slide: opMoveSlide,
  hide_slide: opHideSlide,
  set_transition: opSetTransition,
  set_text: opSetText,
  duplicate_slide: opDuplicateSlide,
  add_slide: opAddSlide,
  set_shape_position: opSetShapePosition,
  set_background: opSetBackground,
}
const OP_NAMES = Object.keys(OPS)

/**
 * Применить операции к .pptx.
 * @param {string} filePath путь до .pptx
 * @param {Array} ops операции
 * @param {object} [opts] { dryRun, keepVersions, historyRoot, requireBackup }
 * @returns {Promise<{applied: string[], warnings: string[], slideCount: number, version: string|null, backup: object|null, changed: boolean}>}
 */
async function applyOps(filePath, ops, opts) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops (массив операций) обязателен')
  opts = opts || {}
  for (const op of ops) {
    if (!op || !op.op) throw new Error('У операции не указан op. Доступно: ' + OP_NAMES.join(', '))
    if (!OPS[op.op]) throw new Error('Неизвестная операция: ' + op.op + '. Доступно: ' + OP_NAMES.join(', '))
  }
  const buffer = fs.readFileSync(filePath)
  const version = safefile.versionOf(buffer)
  const pkg = Package.fromBuffer(buffer)
  const presXml = pkg.text(PRESENTATION)
  if (!presXml) throw new Error('Не похоже на .pptx: нет ppt/presentation.xml (возможно, старый бинарный .ppt — конвертируй через office_save_as в .pptx)')

  const ctx = {
    pkg,
    filePath,
    pres: presXml,
    presDirty: false,
    presRels: readRels(pkg, PRESENTATION),
    presRelsDirty: false,
    slidePaths: [],
    applied: [],
    warnings: [],
    dirty: false,
  }
  ctx.slidePaths = slidePathsOf(ctx.pres, ctx.presRels)
  if (!ctx.slidePaths.length) {
    ctx.slidePaths = pkg.names().filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => R.slideNum(a) - R.slideNum(b))
  }

  for (const op of ops) await OPS[op.op](ctx, op)

  const report = {
    applied: ctx.applied,
    warnings: ctx.warnings,
    slideCount: ctx.slidePaths.length,
    version,
    backup: null,
    changed: ctx.dirty,
  }
  if (!ctx.dirty) return report // нулевые изменения — файл не перезаписываем

  if (ctx.presDirty) pkg.set(PRESENTATION, ctx.pres)
  if (ctx.presRelsDirty) writeRels(pkg, PRESENTATION, ctx.presRels)
  const out = pkg.toBuffer()
  if (opts.dryRun) {
    report.version = safefile.versionOf(out)
    report.dryRun = true
    return report
  }
  const committed = safefile.commit(filePath, out, {
    keepVersions: opts.keepVersions,
    historyRoot: opts.historyRoot,
    requireBackup: opts.requireBackup,
  })
  const ds = getDocstate()
  if (ds) {
    try { await ds.record(filePath, committed.version, { kind: 'ppt' }) }
    catch (e) { ctx.warnings.push('версия не записана в docstate: ' + e.message) }
  } else {
    ctx.warnings.push('docstate недоступен — версия прочитанных id не обновлена')
  }
  report.version = committed.version
  report.backup = committed.backup
  for (const w of committed.warnings) ctx.warnings.push(w)
  return report
}

/** Индекс слайда (1-based) с валидацией. */
function slideIndex(n, slidePaths, opName) {
  const idx = Number(n)
  if (!Number.isInteger(idx) || idx < 1 || idx > slidePaths.length) {
    throw new Error(opName + ': slide — номер от 1 до ' + slidePaths.length + ', получено ' + n)
  }
  return idx
}

module.exports = { applyOps, replaceInTextNodes, replaceInXml, OPS }

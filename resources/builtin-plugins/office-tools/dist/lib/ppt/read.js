// read — чтение .pptx через adm-zip (без MS Office).
// Режимы: meta | slides | full.
// slides: фигуры с устойчивыми id (текст/картинки/диаграммы/таблицы) + заметки.
// full: объекты с позициями (дюймы), таблицы, диаграммы, картинки → в файлы.
// У каждого объекта есть id вида s<слайд>-<номер>-<hash4> — им адресуют фигуру
// операции ppt_edit (set_text / set_shape_position).
//
// Хелперы slideOrder/parseRels/listShapes используются и в edit.js.

const fs = require('fs')
const path = require('path')
const AdmZip = require('adm-zip')
const ids = require('../core/ids')
const X = require('../core/xml')

const EMU_PER_IN = 914400

/** XML-entity decode (&amp; &lt; &gt; &quot; &apos; &#NN;). */
function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** XML-entity encode для текстовых узлов. */
function encodeEntities(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** rels-XML → Map(rId → { type, target }). target — путь внутри zip (от корня). */
function parseRels(relsXml, baseDir) {
  const map = new Map()
  const re = /<Relationship\b[^>]*>/g
  let m
  while ((m = re.exec(relsXml))) {
    const tag = m[0]
    const id = attr(tag, 'Id')
    const type = attr(tag, 'Type') || ''
    let target = attr(tag, 'Target') || ''
    if (target.startsWith('/')) target = target.slice(1)
    else target = path.posix.normalize(path.posix.join(baseDir, target))
    map.set(id, { type, target, targetMode: attr(tag, 'TargetMode') })
  }
  return map
}

/** Атрибут XML-тега: attr('<p:cNvPr id="2" name="X"/>', 'name') → 'X'. */
function attr(tag, name) {
  const m = new RegExp('\\b' + name + '\\s*=\\s*"([^"]*)"').exec(tag)
  return m ? decodeEntities(m[1]) : undefined
}

/** Открыть zip и вернуть { zip, presXml, presRels, slidePaths (по порядку!), core }. */
function loadPptx(filePath) {
  const zip = new AdmZip(filePath)
  const presXml = zip.readAsText('ppt/presentation.xml')
  if (!presXml) throw new Error('Не похоже на .pptx: нет ppt/presentation.xml (возможно, старый бинарный .ppt — конвертируй через office_save_as в .pptx)')
  const presRels = parseRels(zip.readAsText('ppt/_rels/presentation.xml.rels') || '', 'ppt')
  const core = zip.readAsText('docProps/core.xml') || ''

  // Порядок слайдов: p:sldIdLst → r:id → rels → slideN.xml
  const slidePaths = []
  const listRe = /<p:sldId\b[^>]*>/g
  let m
  while ((m = listRe.exec(presXml))) {
    const rid = attr(m[0], 'r:id')
    const rel = rid && presRels.get(rid)
    if (rel && rel.type.endsWith('/slide')) slidePaths.push(rel.target)
  }
  // Fallback: если sldIdLst пуст — берём slideN.xml по номерам
  if (!slidePaths.length) {
    const names = zip.getEntries().map((e) => e.entryName).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    names.sort((a, b) => slideNum(a) - slideNum(b))
    slidePaths.push(...names)
  }
  return { zip, presXml, presRels, slidePaths, core }
}

/** 'ppt/slides/slide7.xml' → 7. */
function slideNum(slidePath) {
  const m = /slide(\d+)\.xml$/.exec(slidePath)
  return m ? parseInt(m[1], 10) : 0
}

/** Размер слайда из presentation.xml → { widthIn, heightIn }. */
function slideSize(presXml) {
  const m = /<p:sldSz[^>]*>/.exec(presXml)
  const cx = m ? Number(attr(m[0], 'cx')) : 0
  const cy = m ? Number(attr(m[0], 'cy')) : 0
  return { widthIn: +(cx / EMU_PER_IN).toFixed(2), heightIn: +(cy / EMU_PER_IN).toFixed(2) }
}

/** Скрыт ли слайд: <p:sld show="0">. */
function isHidden(slideXml) {
  const m = /<p:sld\b[^>]*>/.exec(slideXml)
  return !!(m && attr(m[0], 'show') === '0')
}

/** Тексты txBody: массив абзацев (каждый — склейка a:t внутри a:p). */
function txBodyParagraphs(txBodyXml) {
  const paras = []
  const re = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>|<a:p\b[^>]*\/>/g
  let m
  while ((m = re.exec(txBodyXml))) {
    const inner = m[1] || ''
    const texts = []
    const tre = /<a:t>([\s\S]*?)<\/a:t>/g
    let t
    while ((t = tre.exec(inner))) texts.push(decodeEntities(t[1]))
    paras.push(texts.join(''))
  }
  return paras
}

/** Позиция фигуры: { x, y, w, h } в дюймах (или null). */
function shapePos(spXml) {
  const block = /<(?:p|a):xfrm\b[^>]*>([\s\S]*?)<\/(?:p|a):xfrm>/.exec(spXml)
  if (!block) return null
  const off = /<a:off\b[^>]*>/.exec(block[1])
  const ext = /<a:ext\b[^>]*\bcx="[^"]*"[^>]*>/.exec(block[1])
  if (!off || !ext) return null
  const x = Number(attr(off[0], 'x'))
  const y = Number(attr(off[0], 'y'))
  const w = Number(attr(ext[0], 'cx'))
  const h = Number(attr(ext[0], 'cy'))
  if (![x, y, w, h].every(Number.isFinite)) return null
  return { x: +(x / EMU_PER_IN).toFixed(2), y: +(y / EMU_PER_IN).toFixed(2), w: +(w / EMU_PER_IN).toFixed(2), h: +(h / EMU_PER_IN).toFixed(2) }
}

/** Все <p:sp>…</p:sp> блоки (включая внутри grpSp). */
function shapeBlocks(xml) {
  const out = []
  const re = /<p:sp>([\s\S]*?)<\/p:sp>/g
  let m
  while ((m = re.exec(xml))) out.push(m[0])
  return out
}

/** Тип плейсхолдера спейпа: 'title' | 'body' | … | undefined. */
function placeholderType(spXml) {
  const m = /<p:ph\b[^>]*\/?>/.exec(spXml)
  return m ? (attr(m[0], 'type') || 'body') : undefined
}

/** Имя фигуры из p:cNvPr. */
function shapeName(spXml) {
  const m = /<p:cNvPr\b[^>]*>/.exec(spXml)
  return m ? attr(m[0], 'name') : undefined
}

/** XML-id фигуры из p:cNvPr id. */
function shapeCnvId(spXml) {
  const m = /<p:cNvPr\b[^>]*>/.exec(spXml)
  return m ? attr(m[0], 'id') : undefined
}

/**
 * Фигуры верхнего уровня spTree слайда (в порядке документа):
 * p:sp, p:pic, p:graphicFrame, p:grpSp, p:cxnSp.
 * Одно и то же перечисление используют read (id/ordinal) и edit (адресация фигур),
 * поэтому ordinal и hash4 в id совпадают.
 * @returns {Array<{ordinal:number, kind:string, start:number, end:number, xml:string, name?:string, cNvId?:string, phType?:string, text:string|null, paragraphs:string[]}>}
 */
function listShapes(slideXml) {
  const xml = String(slideXml || '')
  const m = /<p:spTree\b[^>]*>/.exec(xml)
  if (!m) return []
  const start = m.index + m[0].length
  const end = xml.lastIndexOf('</p:spTree>')
  if (end < start) return []
  const inner = xml.slice(start, end)
  const out = []
  let ord = 0
  for (const el of X.elementsAny(inner, ['p:sp', 'p:pic', 'p:graphicFrame', 'p:grpSp', 'p:cxnSp'])) {
    ord++
    const kind = el.name.slice(2)
    const sh = {
      ordinal: ord,
      kind,
      start: start + el.start,
      end: start + el.end,
      xml: el.xml,
      name: shapeName(el.xml),
      cNvId: shapeCnvId(el.xml),
      phType: kind === 'sp' ? placeholderType(el.xml) : undefined,
      text: null,
      paragraphs: [],
    }
    if (kind === 'sp') {
      const tx = /<p:txBody>([\s\S]*?)<\/p:txBody>/.exec(el.xml)
      if (tx) {
        sh.paragraphs = txBodyParagraphs(tx[1])
        sh.text = sh.paragraphs.filter((p) => p !== '').join('\n') || null
      }
    }
    out.push(sh)
  }
  return out
}

/** Устойчивый id фигуры: s<слайд>-<ordinal>-<hash4 текста/имени>. */
function shapeId(slideNo, sh) {
  return 's' + slideNo + '-' + sh.ordinal + '-' + ids.fp(sh.text || sh.name || '')
}

/** rels слайда: Map(rId → {type, target}). */
function slideRels(zip, slidePath) {
  const relsPath = slidePath.replace(/slides\/(slide\d+\.xml)$/, 'slides/_rels/$1.rels')
  return parseRels(zip.readAsText(relsPath) || '', path.posix.dirname(slidePath))
}

/** Заметки слайда: текст body-плейсхолдера notesSlide (или все тексты). */
function readNotes(zip, slidePath, rels) {
  const rel = [...rels.values()].find((r) => r.type.endsWith('/notesSlide'))
  if (!rel) return null
  const xml = zip.readAsText(rel.target)
  if (!xml) return null
  const shapes = shapeBlocks(xml)
  const body = shapes.find((s) => placeholderType(s) === 'body')
  if (body) {
    const tx = /<p:txBody>([\s\S]*?)<\/p:txBody>/.exec(body)
    if (tx) {
      const paras = txBodyParagraphs(tx[1]).filter((p) => p.trim() !== '')
      if (paras.length) return paras.join('\n')
    }
  }
  const texts = []
  const tre = /<a:t>([\s\S]*?)<\/a:t>/g
  let t
  while ((t = tre.exec(xml))) texts.push(decodeEntities(t[1]))
  return texts.length ? texts.join(' ') : null
}

/** Тип и данные chart XML: { chartType, series: [{ name, values }], categories }. */
function readChart(zip, chartPath) {
  const xml = zip.readAsText(chartPath)
  if (!xml) return null
  const typeMap = {
    barChart: 'bar', lineChart: 'line', pieChart: 'pie', doughnutChart: 'doughnut',
    areaChart: 'area', scatterChart: 'scatter', radarChart: 'radar', bubbleChart: 'bubble',
    bar3DChart: 'bar3d', line3DChart: 'line3d', pie3DChart: 'pie3d', ofPieChart: 'pie',
  }
  let chartType = 'unknown'
  for (const [tag, name] of Object.entries(typeMap)) {
    if (xml.includes('<c:' + tag + '>')) { chartType = name; break }
  }
  let barDir
  const bd = /<c:barDir\s+val="([^"]+)"/.exec(xml)
  if (bd) barDir = bd[1]

  const series = []
  let categories = []
  const serRe = /<c:ser>([\s\S]*?)<\/c:ser>/g
  let s
  while ((s = serRe.exec(xml))) {
    const serXml = s[0]
    const name = /<c:tx>[\s\S]*?<c:v>([\s\S]*?)<\/c:v>/.exec(serXml)
    const values = []
    const inner = /<c:val>([\s\S]*?)<\/c:val>/.exec(serXml)
    if (inner) {
      const vr = /<c:v>([\s\S]*?)<\/c:v>/g
      let v
      while ((v = vr.exec(inner[1]))) values.push(Number(v[1]))
    }
    series.push({ name: name ? decodeEntities(name[1]) : 'Series', values })
    // Категории — из первой серии
    if (!categories.length) {
      const cat = /<c:cat>([\s\S]*?)<\/c:cat>/.exec(serXml)
      if (cat) {
        const cr = /<c:v>([\s\S]*?)<\/c:v>/g
        let c
        while ((c = cr.exec(cat[1]))) categories.push(decodeEntities(c[1]))
      }
    }
  }
  return { chartType, ...(barDir ? { barDir } : {}), series, ...(categories.length ? { categories } : {}) }
}

/** Таблица из a:tbl → { rows: [[строка,…]], cols }. */
function readTable(graphicFrameXml) {
  const tbl = /<a:tbl>([\s\S]*?)<\/a:tbl>/.exec(graphicFrameXml)
  if (!tbl) return null
  const rows = []
  const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g
  let r
  while ((r = trRe.exec(tbl[1]))) {
    const cells = []
    const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g
    let c
    while ((c = tcRe.exec(r[1]))) {
      const texts = []
      const tre = /<a:t>([\s\S]*?)<\/a:t>/g
      let t
      while ((t = tre.exec(c[1]))) texts.push(decodeEntities(t[1]))
      cells.push(texts.join(''))
    }
    rows.push(cells)
  }
  const cols = (tbl[1].match(/<a:gridCol\b/g) || []).length
  return { rows, cols }
}

/** Извлечь картинку media в файл → { index, path }. */
function extractImage(zip, mediaPath, imageDir, slideIdx, imgIdx) {
  const data = zip.readFile(mediaPath)
  if (!data) return null
  const ext = path.posix.extname(mediaPath).slice(1) || 'png'
  if (!fs.existsSync(imageDir)) fs.mkdirSync(imageDir, { recursive: true })
  const file = path.join(imageDir, 'slide' + slideIdx + '-img' + imgIdx + '.' + ext)
  fs.writeFileSync(file, data)
  return { index: imgIdx, path: file }
}

/** Заголовок слайда: текст title/ctrTitle-плейсхолдера (или самый верхний крупный текст). */
function slideTitle(slideXml) {
  for (const sp of shapeBlocks(slideXml)) {
    const ph = placeholderType(sp)
    if (ph === 'title' || ph === 'ctrTitle') {
      const tx = /<p:txBody>([\s\S]*?)<\/p:txBody>/.exec(sp)
      if (tx) return txBodyParagraphs(tx[1]).join(' ').trim() || null
    }
  }
  return null
}

/** Декоративные плейсхолдеры (номер слайда, дата, футер, картинка заметок) — в модель не отдаём. */
const DECOR_PH = ['sldImg', 'sldNum', 'ftr', 'dt', 'hdr']

/** Краткое описание фигуры для slides-режима. */
function slideShapeEntry(zip, rels, slideNo, sh, counts, texts) {
  const id = shapeId(slideNo, sh)
  if (sh.kind === 'sp') {
    if (sh.text) {
      texts.push(sh.text)
      return { id, kind: 'text', ...(sh.name ? { name: sh.name } : {}), text: sh.text }
    }
    const pos = shapePos(sh.xml)
    return { id, kind: 'shape', ...(sh.name ? { name: sh.name } : {}), ...(pos ? { preview: pos.w + '×' + pos.h + ' in' } : {}) }
  }
  if (sh.kind === 'pic') {
    counts.images++
    const isVideo = /<a:videoFile\b/.test(sh.xml)
    const isAudio = /<a:audioFile\b/.test(sh.xml)
    if (isVideo || isAudio) counts.videos++
    let preview
    if (isVideo) preview = 'video'
    else if (isAudio) preview = 'audio'
    else {
      const blip = /<a:blip\b[^>]*>/.exec(sh.xml)
      const rid = blip ? attr(blip[0], 'r:embed') : undefined
      const rel = rid && rels.get(rid)
      if (rel) preview = rel.target.split('/').pop()
    }
    return { id, kind: 'image', ...(sh.name ? { name: sh.name } : {}), ...(preview ? { preview } : {}) }
  }
  if (sh.kind === 'graphicFrame') {
    const chartRef = /<c:chart\b[^>]*>/.exec(sh.xml)
    if (chartRef) {
      counts.charts++
      let preview
      const rid = attr(chartRef[0], 'r:id')
      const rel = rid && rels.get(rid)
      if (rel && rel.type.endsWith('/chart')) {
        const ch = readChart(zip, rel.target)
        if (ch) preview = ch.chartType + (ch.series.length ? ', ' + ch.series.length + ' сер.' : '')
      }
      return { id, kind: 'chart', ...(sh.name ? { name: sh.name } : {}), ...(preview ? { preview } : {}) }
    }
    const tbl = readTable(sh.xml)
    if (tbl) {
      counts.tables++
      texts.push('[таблица ' + tbl.rows.length + 'x' + tbl.cols + ']')
      return { id, kind: 'table', ...(sh.name ? { name: sh.name } : {}), preview: tbl.rows.length + '×' + tbl.cols }
    }
    return { id, kind: 'shape', ...(sh.name ? { name: sh.name } : {}) }
  }
  return { id, kind: 'shape', ...(sh.name ? { name: sh.name } : {}) }
}

/**
 * Чтение .pptx.
 * @param {string} filePath абсолютный путь
 * @param {string} mode 'meta' | 'slides' | 'full'
 * @param {object} [opts] { imageDir } — куда извлекать картинки (full)
 */
function readPresentation(filePath, mode, opts) {
  const m = mode || 'slides'
  const buffer = fs.readFileSync(filePath)
  const version = ids.shortHash(buffer)
  const { zip, presXml, slidePaths, core } = loadPptx(filePath)
  const size = slideSize(presXml)

  const coreTitle = /<dc:title>([\s\S]*?)<\/dc:title>/.exec(core)
  const coreAuthor = /<dc:creator>([\s\S]*?)<\/dc:creator>/.exec(core)

  if (m === 'meta') {
    let hidden = 0
    let notes = 0
    const titles = []
    for (const sp of slidePaths) {
      const xml = zip.readAsText(sp)
      if (isHidden(xml)) hidden++
      if (readNotesHas(zip, sp)) notes++
      const t = slideTitle(xml)
      titles.push(t || '')
    }
    return {
      slideCount: slidePaths.length,
      size: size.widthIn + 'x' + size.heightIn + ' in',
      widthIn: size.widthIn,
      heightIn: size.heightIn,
      title: coreTitle ? decodeEntities(coreTitle[1]) : null,
      author: coreAuthor ? decodeEntities(coreAuthor[1]) : null,
      hiddenSlides: hidden,
      slidesWithNotes: notes,
      slideTitles: titles,
      version,
    }
  }

  const images = []
  const slides = []

  for (let i = 0; i < slidePaths.length; i++) {
    const slidePath = slidePaths[i]
    const slideNo = i + 1
    const xml = zip.readAsText(slidePath)
    const rels = slideRels(zip, slidePath)
    const entry = {
      index: slideNo,
      n: slideNo,
      hidden: isHidden(xml) || undefined,
      title: slideTitle(xml) || undefined,
      notes: readNotes(zip, slidePath, rels) || undefined,
    }
    const shapes = listShapes(xml).filter((sh) => !(sh.phType && DECOR_PH.includes(sh.phType)))

    if (m === 'slides') {
      const list = []
      const texts = []
      const counts = { images: 0, charts: 0, tables: 0, videos: 0 }
      for (const sh of shapes) list.push(slideShapeEntry(zip, rels, slideNo, sh, counts, texts))
      entry.shapes = list
      entry.counts = counts
      if (texts.length) entry.texts = texts
      slides.push(entry)
      continue
    }

    // ── full: объекты с позициями ──
    const objects = []
    const counts = { images: 0, charts: 0, tables: 0, videos: 0 }
    let imgIdx = 0

    for (const sh of shapes) {
      const id = shapeId(slideNo, sh)
      if (sh.kind === 'sp') {
        const kind = sh.phType ? 'placeholder:' + sh.phType : 'shape'
        const obj = {
          id,
          kind,
          name: sh.name || undefined,
          ...shapePos(sh.xml),
        }
        if (sh.text) obj.text = sh.text
        if (!obj.text && kind === 'shape') continue // пустые декоративные фигуры без текста пропускаем
        objects.push(obj)
        continue
      }
      if (sh.kind === 'pic') {
        imgIdx++
        const isVideo = /<a:videoFile\b/.test(sh.xml)
        const isAudio = /<a:audioFile\b/.test(sh.xml)
        counts.images++
        if (isVideo || isAudio) {
          counts.videos++
          objects.push({ id, kind: isVideo ? 'video' : 'audio', name: sh.name || undefined, ...shapePos(sh.xml) })
          continue
        }
        const blip = /<a:blip\b[^>]*>/.exec(sh.xml)
        const rid = blip ? attr(blip[0], 'r:embed') : undefined
        const rel = rid && rels.get(rid)
        const obj = { id, kind: 'image', name: sh.name || undefined, ...shapePos(sh.xml) }
        if (rel && rel.type.endsWith('/image')) {
          if (opts && opts.imageDir) {
            const ex = extractImage(zip, rel.target, opts.imageDir, slideNo, imgIdx)
            if (ex) { images.push(ex); obj.path = ex.path }
          }
          obj.media = rel.target.split('/').pop()
        }
        objects.push(obj)
        continue
      }
      if (sh.kind === 'graphicFrame') {
        const pos = shapePos(sh.xml)
        const chartRef = /<c:chart\b[^>]*>/.exec(sh.xml)
        if (chartRef) {
          counts.charts++
          const rid = attr(chartRef[0], 'r:id')
          const rel = rid && rels.get(rid)
          const obj = { id, kind: 'chart', name: sh.name || undefined, ...pos }
          if (rel && rel.type.endsWith('/chart')) {
            const ch = readChart(zip, rel.target)
            if (ch) Object.assign(obj, ch)
          }
          objects.push(obj)
          continue
        }
        const tbl = readTable(sh.xml)
        if (tbl) {
          counts.tables++
          objects.push({ id, kind: 'table', name: sh.name || undefined, ...pos, rows: tbl.rows, cols: tbl.cols })
        }
      }
    }

    entry.objects = objects
    entry.counts = counts
    slides.push(entry)
  }

  const res = { slideCount: slidePaths.length, size, slides, version }
  if (images.length) res.images = images
  return res
}

/** Есть ли заметки у слайда (для meta). */
function readNotesHas(zip, slidePath) {
  const rels = slideRels(zip, slidePath)
  return [...rels.values()].some((r) => r.type.endsWith('/notesSlide'))
}

module.exports = {
  readPresentation,
  loadPptx,
  parseRels,
  slideRels,
  slideNum,
  slideSize,
  isHidden,
  shapeBlocks,
  listShapes,
  shapeId,
  shapePos,
  placeholderType,
  shapeName,
  shapeCnvId,
  txBodyParagraphs,
  readNotes,
  readChart,
  readTable,
  decodeEntities,
  encodeEntities,
  attr,
}

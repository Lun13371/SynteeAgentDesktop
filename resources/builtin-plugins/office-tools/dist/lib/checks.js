// checks — проверки оформления и целостности документов (Office Tools 2.0).
//
// Не заменяет открытие в Word/Excel/PowerPoint, а ловит типовые проблемы,
// которые ИИ реально допускает: пустые абзацы и пропущенные уровни
// заголовков, отсутствие красной строки/полей по ГОСТ, ошибки формул,
// вылезающие за слайд и налезающие друг на друга объекты, текст-заглушки.
//
// Каждая находка: { id, severity: 'error'|'warn'|'info', title, count, items, fixable }.

const fs = require('fs')
const { Package } = require('./core/ooxml')
const safefile = require('./core/safefile')
const X = require('./core/xml')

const GOST_MARGINS = { top: 2, right: 1.5, bottom: 2, left: 3 }
const PLACEHOLDER_RE = /\b(TODO|FIXME|XXX|lorem\s+ipsum)\b|\[\s*\]|_{4,}/i

function finding(id, severity, title, items, fixable) {
  return { id, severity, title, count: items.length, items: items.slice(0, 12), ...(fixable ? { fixable: true } : {}) }
}

// ── Word ──────────────────────────────────────────────────────────────────

/** Стили с красной строкой (унаследованная от стиля абзаца не считается дефектом). */
function stylesWithFirstLine(stylesXml) {
  const out = new Set()
  if (!stylesXml) return out
  for (const st of X.elements(stylesXml, 'w:style')) {
    const id = X.getAttr(st.xml.slice(0, st.xml.indexOf('>') + 1), 'w:styleId')
    const ind = X.elements(st.xml, 'w:ind')[0]
    if (id && ind && Number(X.getAttr(ind.xml, 'w:firstLine') || X.getAttr(ind.xml, 'w:firstLineChars') || 0) > 0) out.add(id)
  }
  const docDefaults = X.elements(stylesXml, 'w:docDefaults')[0]
  if (docDefaults) {
    const ind = X.elements(docDefaults.xml, 'w:ind')[0]
    if (ind && Number(X.getAttr(ind.xml, 'w:firstLine') || 0) > 0) out.add('*')
  }
  return out
}

async function checkWord(path, buffer) {
  const O = require('./word/ooxml')
  const pkg = Package.fromBuffer(buffer)
  const docXml = pkg.text('word/document.xml')
  const scan = O.scanBody(docXml)
  const out = []
  const isEmptyPara = b => b.type === 'paragraph' && !b.text.trim() && !b.images && !b.hasMath

  // пустые абзацы подряд и в конце документа
  const runs = []
  let cur = []
  for (const b of scan.blocks) {
    if (isEmptyPara(b)) cur.push(b)
    else { if (cur.length) runs.push(cur); cur = [] }
  }
  if (cur.length) runs.push(cur)
  const trailing = cur.length ? cur : []
  const longRuns = runs.filter(r => r.length >= 2)
  if (longRuns.length) {
    out.push(finding('empty_paragraphs', 'warn', 'Пустые абзацы подряд (' + longRuns.reduce((n, r) => n + r.length, 0) + ')',
      longRuns.flatMap(r => r.map(b => ({ id: b.id, run: r.length }))), true))
  }
  if (trailing.length > 0 && !longRuns.some(r => r === trailing)) {
    out.push(finding('trailing_empty', 'info', 'Пустые абзацы в конце документа', trailing.map(b => ({ id: b.id })), true))
  }

  // пропуск уровней заголовков
  const skips = []
  let prev = null
  for (const b of scan.blocks) {
    if (b.type !== 'heading') continue
    if (prev && b.heading > prev.level + 1) skips.push({ id: b.id, from: prev.level, to: b.heading, text: b.text.slice(0, 60) })
    prev = { level: b.heading, id: b.id }
  }
  if (skips.length) out.push(finding('heading_skips', 'warn', 'Пропущены уровни заголовков (например H1 → H3)', skips))

  // красная строка у абзацев основного текста
  const styleHasIndent = stylesWithFirstLine(pkg.text('word/styles.xml'))
  const noIndent = []
  for (const b of scan.blocks) {
    if (b.type !== 'paragraph') continue
    if (b.images || b.hasMath || b.text.trim().length < 60) continue
    const slice = docXml.slice(b.start, b.end)
    if (/<w:numPr>/.test(slice)) continue
    const pPr = X.elements(slice, 'w:pPr')[0]
    const ind = pPr ? X.elements(pPr.xml, 'w:ind')[0] : null
    const has = ind && Number(X.getAttr(ind.xml, 'w:firstLine') || X.getAttr(ind.xml, 'w:firstLineChars') || 0) > 0
    const styleId = b.style || 'Normal'
    if (!has && !styleHasIndent.has(styleId) && !styleHasIndent.has('*')) noIndent.push({ id: b.id, preview: b.text.slice(0, 60) })
  }
  if (noIndent.length) out.push(finding('first_line_indent', 'warn', 'Абзацы без красной строки', noIndent, true))

  // поля страницы
  const page = O.readPageProps(scan.sectPr ? scan.sectPr.xml : '')
  if (page.margins) {
    const bad = []
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const v = page.margins[side]
      if (v === undefined || Math.abs(v - GOST_MARGINS[side]) > 0.06) bad.push({ side, value: v, expected: GOST_MARGINS[side] })
    }
    if (bad.length) out.push(finding('margins_gost', 'warn', 'Поля страницы отличаются от ГОСТ (3 / 1.5 / 2 / 2 см)', bad, true))
  }

  // картинки без альтернативного текста
  const noAlt = []
  for (const m of docXml.matchAll(/<wp:docPr\b[^>]*>/g)) {
    const descr = X.getAttr(m[0], 'descr')
    if (!descr || !descr.trim()) {
      const id = X.getAttr(m[0], 'id')
      const name = X.getAttr(m[0], 'name')
      noAlt.push({ docPrId: id, name })
    }
  }
  if (noAlt.length) out.push(finding('images_no_alt', 'info', 'Рисунки без альтернативного текста (descr)', noAlt))

  // текст-заглушки
  const placeholders = scan.blocks.filter(b => PLACEHOLDER_RE.test(b.text)).map(b => ({ id: b.id, preview: b.text.slice(0, 80) }))
  if (placeholders.length) out.push(finding('placeholder_text', 'error', 'В документе остались заглушки (TODO / пустые пропуски / lorem ipsum)', placeholders))

  // оглавление
  const headings = scan.blocks.filter(b => b.type === 'heading')
  if (headings.length >= 5 && !/<w:instrText[^>]*>\s*TOC\b/.test(docXml) && !/TOC \\o/.test(docXml)) {
    out.push(finding('toc_missing', 'info', 'Много заголовков (' + headings.length + '), но нет автоматического оглавления', headings.slice(0, 3).map(b => ({ id: b.id, text: b.text.slice(0, 60) }))))
  }

  return out
}

// ── Excel ─────────────────────────────────────────────────────────────────

async function checkExcel(path, buffer) {
  const { readWorkbook } = require('./excel/read')
  const out = []
  const metaRes = await readWorkbook(path, { mode: 'meta' })
  const sheets = Array.isArray(metaRes.sheets) ? metaRes.sheets : []
  const errors = []
  const emptySheets = []
  for (const sh of sheets) {
    const name = typeof sh === 'string' ? sh : sh.name
    const res = await readWorkbook(path, { mode: 'values', sheet: name })
    const values = res.values || []
    if (!values.length || values.every(r => !r || r.every(v => v == null || v === ''))) emptySheets.push({ sheet: name })
    for (let r = 0; r < values.length; r++) {
      for (let c = 0; c < (values[r] || []).length; c++) {
        const v = values[r][c]
        if (typeof v === 'string' && /^#(REF|DIV\/0|NAME|VALUE|N\/A|NUM|NULL)!?$/.test(v.trim())) {
          errors.push({ sheet: name, cell: require('./excel/cells').numToLetters(c + 1) + (r + 1), error: v.trim() })
        }
      }
    }
  }
  if (errors.length) out.push(finding('formula_errors', 'error', 'Ошибки формул в ячейках', errors))
  if (emptySheets.length && sheets.length > 1) out.push(finding('empty_sheets', 'info', 'Пустые листы', emptySheets))
  const names = (metaRes.meta && metaRes.meta.definedNames) || []
  const brokenNames = (Array.isArray(names) ? names : []).filter(n => /#REF!/.test(typeof n === 'string' ? n : (n.ref || n.range || n.value || '')))
  if (brokenNames.length) out.push(finding('broken_defined_names', 'error', 'Именованные диапазоны ссылаются на #REF!', brokenNames))
  return out
}

// ── PowerPoint ────────────────────────────────────────────────────────────

function overlapArea(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}

function checkPpt(path, buffer) {
  const { readPresentation } = require('./ppt/read')
  const res = readPresentation(path, 'full', {})
  const size = res.size || { widthIn: 13.33, heightIn: 7.5 }
  const W = size.widthIn || 13.33
  const H = size.heightIn || 7.5
  const out = []
  const outOfBounds = []
  const overlaps = []
  const overflow = []
  const empty = []
  for (const s of res.slides || []) {
    const objs = (s.objects || []).filter(o => o && Number.isFinite(o.x) && Number.isFinite(o.w))
    if (!objs.length && !(s.objects || []).some(o => o.kind === 'image' || o.kind === 'chart')) empty.push({ slide: s.n, title: s.title || null })
    for (const o of objs) {
      if (o.x < -0.05 || o.y < -0.05 || o.x + o.w > W + 0.05 || o.y + o.h > H + 0.05) {
        outOfBounds.push({ slide: s.n, id: o.id, kind: o.kind, x: o.x, y: o.y, w: o.w, h: o.h })
      }
    }
    // наложения объектов с содержимым
    const solid = objs.filter(o => o.kind !== 'shape' || o.text)
    for (let i = 0; i < solid.length; i++) {
      for (let j = i + 1; j < solid.length; j++) {
        const a = solid[i]; const b = solid[j]
        const area = overlapArea(a, b)
        const minArea = Math.min(a.w * a.h, b.w * b.h)
        if (minArea > 0.15 && area / minArea > 0.4) overlaps.push({ slide: s.n, a: a.id, b: b.id, ratio: Math.round(area / minArea * 100) / 100 })
      }
    }
    // переполнение текста (оценка при 18pt по умолчанию)
    for (const o of solid) {
      if (o.kind === 'table' || o.kind === 'chart') continue
      const text = String(o.text || '')
      if (text.length < 40) continue
      const fontPt = 18
      const charsPerLine = Math.max(4, Math.floor((o.w * 72) / (fontPt * 0.5)))
      const linesAvailable = Math.max(1, Math.floor((o.h * 72) / (fontPt * 1.18)))
      const paragraphs = text.split('\n')
      const linesNeeded = paragraphs.reduce((n, p) => n + Math.max(1, Math.ceil(p.length / charsPerLine)), 0)
      if (linesNeeded > linesAvailable * 1.25) overflow.push({ slide: s.n, id: o.id, chars: text.length, linesNeeded, linesAvailable })
    }
  }
  if (outOfBounds.length) out.push(finding('ppt_out_of_bounds', 'error', 'Объекты выходят за границы слайда', outOfBounds, true))
  if (overlaps.length) out.push(finding('ppt_overlaps', 'warn', 'Объекты накладываются друг на друга', overlaps))
  if (overflow.length) out.push(finding('ppt_text_overflow', 'warn', 'Текст не помещается в рамку (оценка для 18pt)', overflow))
  if (empty.length) out.push(finding('ppt_empty_slides', 'warn', 'Пустые слайды без содержимого', empty))
  return out
}

// ── Точка входа ───────────────────────────────────────────────────────────

/** Оценка «здоровья» документа: findings + сводка. */
async function checkFile(path, opts) {
  opts = opts || {}
  const kind = safefile.kindOf(path)
  if (!kind) throw new Error('Проверки поддерживаются для .docx, .xlsx, .pptx: ' + path)
  const buffer = fs.readFileSync(path)
  const findings = kind === 'docx' ? await checkWord(path, buffer)
    : kind === 'xlsx' ? await checkExcel(path, buffer)
      : checkPpt(path, buffer)
  const errors = findings.filter(f => f.severity === 'error').reduce((n, f) => n + f.count, 0)
  const warns = findings.filter(f => f.severity === 'warn').reduce((n, f) => n + f.count, 0)
  const result = { path, kind, version: safefile.versionOf(buffer), findings, summary: { errors, warnings: warns, findings: findings.length } }

  if (opts.fix) result.fixed = await applyFixes(path, kind, findings, opts)
  return result
}

/** Безопасные автоисправления (только то, что не меняет смысл документа). */
async function applyFixes(path, kind, findings, opts) {
  const done = []
  if (kind === 'docx') {
    const ids = f => (findings.find(x => x.id === f) || {}).items || []
    const edits = []
    // пустые абзацы подряд: оставляем один
    for (const f of findings) {
      if (f.id === 'empty_paragraphs' || f.id === 'trailing_empty') {
        const extra = f.items.map(i => i.id).slice(1)
        if (extra.length) edits.push({ op: 'delete_blocks', targets: extra })
      }
    }
    if (findings.some(f => f.id === 'first_line_indent')) edits.push({ op: 'typography', firstLineIndent: 1.25 })
    if (findings.some(f => f.id === 'margins_gost')) edits.push({ op: 'page', margins: GOST_MARGINS })
    if (edits.length) {
      const { applyOps } = require('./word/edit')
      const res = await applyOps(path, edits, { ...opts, fragCtx: { readImage: async (p) => ({ base64: fs.readFileSync(p).toString('base64'), ext: (p.split('.').pop() || 'png').toLowerCase() }) } })
      done.push(...res.applied)
      return { applied: done, version: res.version }
    }
    return { applied: done }
  }
  if (kind === 'pptx') {
    const outOfBounds = findings.find(f => f.id === 'ppt_out_of_bounds')
    if (!outOfBounds) return { applied: done }
    const { readPresentation } = require('./ppt/read')
    const res = readPresentation(path, 'full', {})
    const size = res.size || { widthIn: 13.33, heightIn: 7.5 }
    const W = size.widthIn || 13.33
    const H = size.heightIn || 7.5
    const ops = []
    // Берём ВСЕ объекты слайдов, а не только показанные в находке (список
    // обрезан) — иначе часть вылезающих объектов осталась бы неисправленной.
    for (const s of res.slides || []) {
      for (const o of s.objects || []) {
        if (!o || !Number.isFinite(o.x) || !Number.isFinite(o.w)) continue
        const out = o.x < -0.05 || o.y < -0.05 || o.x + o.w > W + 0.05 || o.y + o.h > H + 0.05
        if (!out) continue
        // объект больше слайда — уменьшаем его, а не только сдвигаем
        const w = Math.min(o.w, W)
        const h = Math.min(o.h, H)
        const x = Math.min(Math.max(0, o.x), Math.max(0, W - w))
        const y = Math.min(Math.max(0, o.y), Math.max(0, H - h))
        const moved = Math.abs(x - o.x) > 0.01 || Math.abs(y - o.y) > 0.01
        const resized = Math.abs(w - o.w) > 0.01 || Math.abs(h - o.h) > 0.01
        if (!moved && !resized) continue
        const op = { op: 'set_shape_position', shape: o.id }
        if (moved) { op.x = +x.toFixed(2); op.y = +y.toFixed(2) }
        if (resized) { op.w = +w.toFixed(2); op.h = +h.toFixed(2) }
        ops.push(op)
      }
    }
    if (ops.length) {
      const { applyOps } = require('./ppt/edit')
      const r = await applyOps(path, ops, opts)
      done.push(...r.applied)
      return { applied: done, version: r.version }
    }
    return { applied: done, note: 'автоисправление не потребовалось (объекты уже в границах)' }
  }
  return { applied: done, note: 'для этого типа документа автоисправлений нет — находки носят рекомендательный характер' }
}

module.exports = { checkFile, checkWord, checkExcel, checkPpt, GOST_MARGINS }

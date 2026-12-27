// checks — проверки оформления и целостности документов (Office Tools 2.x).
//
// Не заменяет открытие в Word/Excel/PowerPoint, а ловит типовые проблемы,
// которые ИИ реально допускает: пустые абзацы и пропущенные уровни
// заголовков, отсутствие красной строки/полей по ГОСТ, ошибки формул,
// вылезающие за слайд и налезающие друг на друга объекты, текст-заглушки.
//
// Каждая находка: { id, severity: 'error'|'warn'|'info', title, count, items, fixable }.
//
// Автоисправления ТОЧЕЧНЫЕ и безопасные:
//  • пустые абзацы — только лишние внутри каждой серии (по одному остаётся),
//    поля (TOC/PAGEREF/SEQ), разрывы, рисунки, абзацы раздела (sectPr) и
//    служебные абзацы-разделители таблиц не трогаются;
//  • красная строка — только абзацам из списка находки (не «всем подряд»),
//    с пропуском центрированных/правых, висячего отступа, списков, полей;
//  • dryRun показывает план, «only» ограничивает виды исправлений.

const fs = require('fs')
const { Package } = require('./core/ooxml')
const safefile = require('./core/safefile')
const X = require('./core/xml')

const GOST_MARGINS = { top: 2, right: 1.5, bottom: 2, left: 3 }
const PLACEHOLDER_RE = /\b(TODO|FIXME|XXX|lorem\s+ipsum)\b|\[\s*\]|_{4,}/i

// Служебное содержимое абзаца: разрыв/рисунок/поле/закладка/скрытый текст.
// Такой абзац фактически пустым (мусорным) не считается.
const SERVICE_XML_RE = /<w:(?:br|cr|drawing|pict|fldChar|instrText|fldSimple|bookmarkStart|bookmarkEnd|object|sdt|vanish|sym|commentRangeStart|footnoteReference|endnoteReference)\b/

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

/** Диапазоны полей (fldChar begin…end, fldSimple) в document.xml → [[start,end]]. */
function fieldRanges(docXml) {
  const ranges = []
  const re = /<w:fldChar\b[^>]*w:fldCharType="(begin|end|separate)"[^>]*\/>|<w:fldSimple\b[^>]*\/>|<w:fldSimple\b[^>]*>[\s\S]*?<\/w:fldSimple>/g
  let m
  let depth = 0
  let start = -1
  while ((m = re.exec(String(docXml || '')))) {
    if (m[0].startsWith('<w:fldSimple')) { ranges.push([m.index, m.index + m[0].length]); continue }
    if (m[1] === 'begin') { if (depth === 0) start = m.index; depth++ }
    else if (m[1] === 'end' && depth > 0) {
      depth--
      if (depth === 0) { ranges.push([start, m.index + m[0].length]); start = -1 }
    }
  }
  if (depth > 0 && start >= 0) ranges.push([start, String(docXml).length])
  return ranges
}

const ALIGN_BAD_FOR_INDENT = /^(?:center|right|end|distribute|numTab)$/

/**
 * Разбор проблем Word-документа. Общий для проверки и для автоисправлений
 * (фикс пересчитывает всё заново, а не верит обрезанному списку находок).
 */
function analyzeWord(docXml, stylesXml) {
  const O = require('./word/ooxml')
  const scan = O.scanBody(docXml)
  const fields = fieldRanges(docXml)
  const inField = (b) => fields.some(([s, e]) => b.start < e && b.end > s)
  const slice = (b) => docXml.slice(b.start, b.end)
  const hasSectPr = (b) => /<w:sectPr\b/.test(slice(b))
  const isService = (b) => SERVICE_XML_RE.test(slice(b))
  const isEmptyPara = (b) => b.type === 'paragraph' && !b.text.trim() && !b.images && !b.hasMath
    && !isService(b) && !inField(b)

  // серии пустых абзацев подряд
  const runs = []
  let cur = []
  for (const b of scan.blocks) {
    if (isEmptyPara(b)) {
      if (cur.length && b.index !== cur[cur.length - 1].index + 1) { runs.push(cur); cur = [] }
      cur.push(b)
    } else if (cur.length) { runs.push(cur); cur = [] }
  }
  if (cur.length) runs.push(cur)

  const prevTextOf = (b) => {
    for (let i = b.index - 1; i >= 0; i--) {
      const t = String(scan.blocks[i].text || '').trim()
      if (t) return t.slice(0, 40)
    }
    return ''
  }
  const emptyRuns = runs.filter(r => r.length >= 2)
  const lastBlock = scan.blocks[scan.blocks.length - 1]
  const trailingRun = runs.find(r => r[r.length - 1] === lastBlock) || null
  const trailingSingle = trailingRun && trailingRun.length === 1 ? trailingRun : null

  // заголовки: пропуск уровней
  const skips = []
  let prev = null
  for (const b of scan.blocks) {
    if (b.type !== 'heading') continue
    if (prev && b.heading > prev.level + 1) skips.push({ id: b.id, from: prev.level, to: b.heading, text: b.text.slice(0, 60) })
    prev = { level: b.heading, id: b.id }
  }

  // красная строка у АБЗАЦЕВ ОСНОВНОГО ТЕКСТА
  const styleHasIndent = stylesWithFirstLine(stylesXml)
  const noIndent = []
  for (const b of scan.blocks) {
    if (b.type !== 'paragraph') continue
    if (b.images || b.hasMath) continue
    if (b.text.trim().length < 60) continue
    const x = slice(b)
    if (isService(b)) continue
    if (inField(b)) continue
    if (/<w:numPr>/.test(x)) continue // списки не трогаем
    const pPrEl = X.elements(x, 'w:pPr')[0]
    const pPrXml = pPrEl ? pPrEl.xml : ''
    const jcEl = X.elements(pPrXml, 'w:jc')[0]
    const jc = jcEl ? (X.getAttr(jcEl.xml, 'w:val') || '') : ''
    if (ALIGN_BAD_FOR_INDENT.test(jc)) continue // центр/право и т.п. — не основной текст
    const indEl = X.elements(pPrXml, 'w:ind')[0]
    if (indEl) {
      const hang = Number(X.getAttr(indEl.xml, 'w:hanging') || 0) + Number(X.getAttr(indEl.xml, 'w:hangingChars') || 0)
      if (hang > 0) continue // висячий отступ: firstLine с ним всё равно не работает
    }
    const has = indEl && Number(X.getAttr(indEl.xml, 'w:firstLine') || X.getAttr(indEl.xml, 'w:firstLineChars') || 0) > 0
    const styleId = b.style || 'Normal'
    if (!has && !styleHasIndent.has(styleId) && !styleHasIndent.has('*')) {
      noIndent.push({ id: b.id, index: b.index, preview: b.text.slice(0, 60), style: styleId })
    }
  }

  // поля страницы
  const page = O.readPageProps(scan.sectPr ? scan.sectPr.xml : '')
  const marginsBad = []
  if (page.margins) {
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const v = page.margins[side]
      if (v === undefined || Math.abs(v - GOST_MARGINS[side]) > 0.06) marginsBad.push({ side, value: v, expected: GOST_MARGINS[side] })
    }
  }

  return { scan, emptyRuns, trailingSingle, skips, noIndent, marginsBad, page, hasSectPr, slice, prevText: prevTextOf }
}

async function checkWord(path, buffer) {
  const pkg = Package.fromBuffer(buffer)
  const docXml = pkg.text('word/document.xml')
  const a = analyzeWord(docXml, pkg.text('word/styles.xml'))
  const out = []

  if (a.emptyRuns.length) {
    const items = []
    a.emptyRuns.forEach((run, gi) => {
      run.forEach((b, pi) => items.push({
        id: b.id, index: b.index, group: gi, position: pi, run: run.length,
        ...(pi === 0 ? { keep: true } : {}),
        after: a.prevText(b),
      }))
    })
    out.push(finding('empty_paragraphs', 'warn',
      'Пустые абзацы подряд (' + a.emptyRuns.reduce((n, r) => n + r.length, 0) + ')', items, true))
  }
  if (a.trailingSingle) {
    const b = a.trailingSingle[0]
    out.push(finding('trailing_empty', 'info', 'Пустой абзац в конце документа',
      [{ id: b.id, index: b.index, after: a.prevText(b), ...(a.hasSectPr(b) ? { note: 'содержит sectPr — не удаляется' } : {}) }], true))
  }
  if (a.skips.length) out.push(finding('heading_skips', 'warn', 'Пропущены уровни заголовков (например H1 → H3)', a.skips))
  if (a.noIndent.length) {
    out.push(finding('first_line_indent', 'warn', 'Абзацы без красной строки', a.noIndent, true))
  }
  if (a.marginsBad.length) {
    out.push(finding('margins_gost', 'warn', 'Поля страницы отличаются от ГОСТ (3 / 1.5 / 2 / 2 см)', a.marginsBad, true))
  }

  // картинки без альтернативного текста
  const noAlt = []
  for (const m of docXml.matchAll(/<wp:docPr\b[^>]*>/g)) {
    const descr = X.getAttr(m[0], 'descr')
    if (!descr || !descr.trim()) {
      noAlt.push({ docPrId: X.getAttr(m[0], 'id'), name: X.getAttr(m[0], 'name') })
    }
  }
  if (noAlt.length) out.push(finding('images_no_alt', 'info', 'Рисунки без альтернативного текста (descr)', noAlt))

  // текст-заглушки
  const placeholders = a.scan.blocks.filter(b => PLACEHOLDER_RE.test(b.text)).map(b => ({ id: b.id, preview: b.text.slice(0, 80) }))
  if (placeholders.length) out.push(finding('placeholder_text', 'error', 'В документе остались заглушки (TODO / пустые пропуски / lorem ipsum)', placeholders))

  // оглавление
  const headings = a.scan.blocks.filter(b => b.type === 'heading')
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

/** Все объекты, вылезающие за границы слайда (полный список, не обрезан). */
function pptOutOfBounds(path) {
  const { readPresentation } = require('./ppt/read')
  const res = readPresentation(path, 'full', {})
  const size = res.size || { widthIn: 13.33, heightIn: 7.5 }
  const W = size.widthIn || 13.33
  const H = size.heightIn || 7.5
  const list = []
  for (const s of res.slides || []) {
    for (const o of s.objects || []) {
      if (!o || !Number.isFinite(o.x) || !Number.isFinite(o.w)) continue
      if (o.x < -0.05 || o.y < -0.05 || o.x + o.w > W + 0.05 || o.y + o.h > H + 0.05) {
        list.push({ slide: s.n, id: o.id, kind: o.kind, x: o.x, y: o.y, w: o.w, h: o.h })
      }
    }
  }
  return { list, W, H, res }
}

function checkPpt(path, buffer) {
  const { readPresentation } = require('./ppt/read')
  const res = readPresentation(path, 'full', {})
  const { list: outOfBounds } = pptOutOfBounds(path)
  const size = res.size || { widthIn: 13.33, heightIn: 7.5 }
  const out = []
  const overlaps = []
  const overflow = []
  const empty = []
  for (const s of res.slides || []) {
    const objs = (s.objects || []).filter(o => o && Number.isFinite(o.x) && Number.isFinite(o.w))
    if (!objs.length && !(s.objects || []).some(o => o.kind === 'image' || o.kind === 'chart')) empty.push({ slide: s.n, title: s.title || null })
    const solid = objs.filter(o => o.kind !== 'shape' || o.text)
    for (let i = 0; i < solid.length; i++) {
      for (let j = i + 1; j < solid.length; j++) {
        const a = solid[i]; const b = solid[j]
        const area = overlapArea(a, b)
        const minArea = Math.min(a.w * a.h, b.w * b.h)
        if (minArea > 0.15 && area / minArea > 0.4) overlaps.push({ slide: s.n, a: a.id, b: b.id, ratio: Math.round(area / minArea * 100) / 100 })
      }
    }
    for (const o of solid) {
      if (o.kind === 'table' || o.kind === 'chart') continue
      const text = String(o.text || '')
      if (text.length < 40) continue
      const fontPt = 18
      const charsPerLine = Math.max(4, Math.floor((o.w * 72) / (fontPt * 0.5)))
      const linesAvailable = Math.max(1, Math.floor((o.h * 72) / (fontPt * 1.18)))
      const needs = text.split('\n').reduce((n, p) => n + Math.max(1, Math.ceil(p.length / charsPerLine)), 0)
      if (needs > linesAvailable * 1.25) overflow.push({ slide: s.n, id: o.id, chars: text.length, linesNeeded: needs, linesAvailable })
    }
  }
  if (outOfBounds.length) out.push(finding('ppt_out_of_bounds', 'error', 'Объекты выходят за границы слайда', outOfBounds, true))
  if (overlaps.length) out.push(finding('ppt_overlaps', 'warn', 'Объекты накладываются друг на друга', overlaps))
  if (overflow.length) out.push(finding('ppt_text_overflow', 'warn', 'Текст не помещается в рамку (оценка для 18pt)', overflow))
  if (empty.length) out.push(finding('ppt_empty_slides', 'warn', 'Пустые слайды без содержимого', empty))
  return { findings: out, widthIn: size.widthIn, heightIn: size.heightIn }
}

// ── Точка входа ───────────────────────────────────────────────────────────

async function runChecks(path, kind) {
  const buffer = fs.readFileSync(path)
  const version = safefile.versionOf(buffer)
  let findings
  if (kind === 'docx') findings = await checkWord(path, buffer)
  else if (kind === 'xlsx') findings = await checkExcel(path, buffer)
  else findings = checkPpt(path, buffer).findings
  const errors = findings.filter(f => f.severity === 'error').reduce((n, f) => n + f.count, 0)
  const warns = findings.filter(f => f.severity === 'warn').reduce((n, f) => n + f.count, 0)
  return { findings, version, summary: { errors, warnings: warns, findings: findings.length } }
}

/**
 * Оценка «здоровья» документа: findings + сводка.
 * opts: { fix?: boolean, dryRun?: boolean, only?: string[] (какие находки чинить) }
 * dryRun — только план правок, файл не меняется.
 */
async function checkFile(path, opts) {
  opts = opts || {}
  const kind = safefile.kindOf(path)
  if (!kind) throw new Error('Проверки поддерживаются для .docx, .xlsx, .pptx: ' + path)
  const before = await runChecks(path, kind)
  const result = { path, kind, version: before.version, findings: before.findings, summary: before.summary }

  if (opts.dryRun) {
    const plan = await applyFixes(path, kind, before.findings, { ...opts, dryRun: true })
    result.plan = plan
    result.note = 'dryRun: документ не изменялся, это только план правок'
    return result
  }
  if (!opts.fix) return result

  const fixed = await applyFixes(path, kind, before.findings, opts)
  result.fixed = fixed
  if (fixed && fixed.applied && fixed.applied.length) {
    // Повторная проверка: агент сразу видит, что реально исправилось
    const after = await runChecks(path, kind)
    result.before = { findings: before.findings, summary: before.summary }
    result.findings = after.findings
    result.summary = after.summary
    result.version = after.version
    result.fixed.summary = after.summary
  }
  return result
}

/** Безопасные автоисправления (только то, что не меняет смысл документа). */
async function applyFixes(path, kind, findings, opts) {
  opts = opts || {}
  const only = Array.isArray(opts.only) && opts.only.length ? new Set(opts.only.map(String)) : null
  const want = (id) => !only || only.has(id)
  const done = []

  if (kind === 'docx') {
    const buffer = fs.readFileSync(path)
    const pkg = Package.fromBuffer(buffer)
    const docXml = pkg.text('word/document.xml')
    const a = analyzeWord(docXml, pkg.text('word/styles.xml'))
    const edits = []
    const plan = []

    // 1. лишние пустые абзацы — ПО КАЖДОЙ СЕРИИ отдельно (первый остаётся)
    const deleteIds = []
    const lastBlock = a.scan.blocks[a.scan.blocks.length - 1]
    if (want('empty_paragraphs')) {
      for (const run of a.emptyRuns) {
        const isTrailing = run[run.length - 1] === lastBlock
        // если серия в самом конце документа — одинокой хвостовой абзац
        // тоже лишний (сразу, чтобы не требовался второй проход)
        const dropFirst = isTrailing && want('trailing_empty') && !a.hasSectPr(run[0])
        for (const b of run.slice(1)) if (!a.hasSectPr(b)) deleteIds.push(b.id)
        if (dropFirst) deleteIds.push(run[0].id)
      }
    }
    if (want('trailing_empty') && a.trailingSingle) {
      const b = a.trailingSingle[0]
      if (!a.hasSectPr(b) && a.scan.blocks.length > 1 && !deleteIds.includes(b.id)) deleteIds.push(b.id)
    }
    if (deleteIds.length) {
      // одна операция на все id: псевдонимы/хеши пустых абзацев одинаковы,
      // и разбирать id после первого удаления нельзя
      edits.push({ op: 'delete_blocks', targets: deleteIds })
      plan.push('удалить лишние пустые абзацы: ' + deleteIds.length + ' (по одному остаётся в каждой серии, кроме хвостовой)')
    }
    // 2. красная строка — ТОЛЬКО абзацам из находки (точечно, по id)
    if (want('first_line_indent') && a.noIndent.length) {
      edits.push({ op: 'typography', firstLineIndent: 1.25, targets: a.noIndent.map(x => x.id) })
      plan.push('красная строка 1.25 см: ' + a.noIndent.length + ' абзац(ов) основного текста (центр/право, подписи, списки и поля не тронуты)')
    }
    if (want('margins_gost') && a.marginsBad.length) {
      edits.push({ op: 'page', margins: GOST_MARGINS })
      plan.push('поля страницы по ГОСТ: ' + a.marginsBad.map(m => m.side).join(', '))
    }
    if (!edits.length) {
      return { applied: done, plan, note: plan.length ? 'правок нет' : 'исправлять безопасно нечего: находки требуют ручного решения' }
    }
    const { applyOps } = require('./word/edit')
    const res = await applyOps(path, edits, {
      ...opts,
      fragCtx: { readImage: async (p) => ({ base64: fs.readFileSync(p).toString('base64'), ext: (p.split('.').pop() || 'png').toLowerCase() }) },
    })
    if (res.dryRun) {
      return {
        dryRun: true,
        wouldApply: res.applied,
        plan,
        note: 'план правок (dryRun) — документ не изменён',
        warnings: res.warnings || [],
      }
    }
    return {
      applied: res.applied,
      plan,
      version: res.version,
      warnings: res.warnings || [],
    }
  }

  if (kind === 'pptx') {
    if (!want('ppt_out_of_bounds')) return { applied: done, note: 'исправлений для выбранных находок нет' }
    const { list, W, H } = pptOutOfBounds(path)
    const ops = []
    for (const o of list) {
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
    if (!ops.length) return { applied: done, note: 'автоисправление не потребовалось (объекты уже в границах)' }
    const { applyOps } = require('./ppt/edit')
    const r = await applyOps(path, ops, opts)
    if (r.dryRun) return { dryRun: true, wouldApply: r.applied, note: 'план правок (dryRun) — презентация не изменена' }
    return { applied: r.applied, version: r.version }
  }

  return { applied: done, note: 'для этого типа документа автоисправлений нет — находки носят рекомендательный характер' }
}

module.exports = {
  checkFile, checkWord, checkExcel, checkPpt, analyzeWord, fieldRanges, pptOutOfBounds,
  runChecks, GOST_MARGINS,
}

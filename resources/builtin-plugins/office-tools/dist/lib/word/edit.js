// edit — правки .docx на уровне WordprocessingML по адресуемым блокам.
//
// Документ не пересобирается: каждая операция находит нужный абзац/таблицу
// по id и меняет только его XML. Остальные части пакета не трогаются вовсе.
// Если ни одна операция ничего не изменила (например, replace_text не нашёл
// совпадений), файл не перезаписывается.

const fs = require('fs')
const X = require('../core/xml')
const ids = require('../core/ids')
const { Package } = require('../core/ooxml')
const safefile = require('../core/safefile')
const docstate = require('../core/docstate')
const O = require('./ooxml')
const frag = require('../core/docxfrag')

const PAGE_FIELD_ALIGN = { left: 'left', center: 'center', right: 'right' }

// ── Контекст применения ───────────────────────────────────────────────────

function makeCtx(path, pkg, docXml, opts) {
  return {
    path,
    pkg,
    docXml,
    opts: opts || {},
    dirty: false,
    pkgDirty: false,
    applied: [],
    warnings: [],
    scan: null,
    // Псевдонимы id: блок изменился своей же правкой → хеш в id устарел,
    // но индекс и тип блока те же. Позволяет делать несколько операций над
    // одним блоком в одном пакете (и в следующем вызове).
    aliases: new Map(),
    getScan() {
      if (!this.scan) this.scan = O.scanBody(this.docXml)
      return this.scan
    },
    invalidate() { this.scan = null },
    setDoc(xml) {
      if (xml !== this.docXml) {
        this.docXml = xml
        this.dirty = true
        this.scan = null
      }
    },
    warn(msg) { if (!this.warnings.includes(msg)) this.warnings.push(msg) },
  }
}

/** Все абзацы документа (включая абзацы в ячейках таблиц) — от конца к началу. */
function paragraphsOf(ctx, onlyBlock) {
  const scan = ctx.getScan()
  const out = []
  const addParas = (xml, baseStart) => {
    for (const p of X.elements(xml, 'w:p')) out.push({ start: baseStart + p.start, end: baseStart + p.end })
  }
  for (const b of scan.blocks) {
    if (onlyBlock && b.index !== onlyBlock.index) continue
    if (b.type === 'table') addParas(ctx.docXml.slice(b.start, b.end), b.start)
    else out.push({ start: b.start, end: b.end })
  }
  return out.sort((a, b) => b.start - a.start)
}

function resolveTarget(ctx, id) {
  const scan = ctx.getScan()
  const key = String(id == null ? '' : id).trim()
  const r = ids.resolve(scan.blocks, key)
  if (r) {
    if (r.moved) ctx.warn('Блок ' + key + ' найден по содержимому на позиции ' + r.item.index + ' (нумерация сдвинулась после предыдущих правок)')
    remember(ctx, key, r.item)
    return r.item
  }
  // блок изменён своей же предыдущей правкой — хеш в id устарел
  const alias = ctx.aliases.get(key)
  if (alias) {
    const b = scan.blocks[alias.index]
    if (b && b.type === alias.type) {
      remember(ctx, key, b)
      return b
    }
  }
  throw new Error('Блок "' + key + '" не найден в документе. Возможно, документ изменился — перечитай его (word_read) и используй актуальные id.')
}

function remember(ctx, id, block) {
  if (!block) return
  ctx.aliases.set(String(id), { index: block.index, type: block.type })
  if (ctx.aliases.size > 400) {
    const first = ctx.aliases.keys().next().value
    ctx.aliases.delete(first)
  }
}

/**
 * Сопоставить блоки до/после операции, чтобы старые id оставались рабочими.
 * При неизменном числе блоков работает по индексу, иначе — по содержимому.
 */
function updateAliases(ctx, before, after) {
  if (before.length === after.length) {
    for (let i = 0; i < before.length; i++) {
      if (after[i] && after[i].type === before[i].type) ctx.aliases.set(before[i].id, { index: i, type: after[i].type })
    }
    return
  }
  // есть вставки/удаления: сопоставляем по содержимому, сохраняя порядок
  const used = new Set()
  let cursor = 0
  for (const b of before) {
    for (let j = cursor; j < after.length; j++) {
      if (used.has(j)) continue
      if (after[j].type === b.type && after[j].fp === b.fp) {
        used.add(j)
        cursor = j + 1
        ctx.aliases.set(b.id, { index: j, type: after[j].type })
        break
      }
    }
  }
}

function requireParagraph(ctx, id) {
  const b = resolveTarget(ctx, id)
  if (b.type === 'table') throw new Error('Блок ' + id + ' — таблица. Для таблиц используй операции table_* (add_row/delete_row/set_cell/merge)')
  return b
}

// ── Операции ──────────────────────────────────────────────────────────────

const OPS = {
  replace_text(ctx, op) {
    if (!op.find) throw new Error('replace_text: find обязателен')
    const find = String(op.find)
    const replace = String(op.replace == null ? '' : op.replace)
    const all = op.all !== false
    let targets
    let scope
    if (op.in) {
      const block = resolveTarget(ctx, op.in)
      targets = paragraphsOf(ctx, block)
      scope = op.in
    } else {
      targets = paragraphsOf(ctx, null)
      scope = 'весь документ'
    }
    let total = 0
    let blocksChanged = 0
    const changedBlocks = []
    for (const p of targets) {
      const slice = ctx.docXml.slice(p.start, p.end)
      const r = O.replaceInParagraph(slice, find, replace, all)
      if (r.count) {
        ctx.setDoc(X.splice(ctx.docXml, p.start, p.end, r.xml))
        total += r.count
        blocksChanged++
        if (changedBlocks.length < 8) changedBlocks.push(r.count)
      }
    }
    if (!total) {
      ctx.applied.push('replace_text "' + find + '": 0 совпадений (' + scope + ') — документ не изменён')
      return
    }
    if (op.expected !== undefined && Number(op.expected) !== total) {
      throw new Error('replace_text: ожидалось ' + op.expected + ' совпадений, найдено ' + total + '. Правки не применены — уточни формулировку или прочитай документ (word_read).')
    }
    ctx.setDoc(ctx.docXml)
    ctx.applied.push('replace_text "' + find + '" → "' + replace + '": заменено ' + total + ' в ' + blocksChanged + ' абзац(ах)')
  },

  set_text(ctx, op) {
    const block = requireParagraph(ctx, op.target)
    if (op.text === undefined) throw new Error('set_text: text обязателен')
    const slice = ctx.docXml.slice(block.start, block.end)
    const next = O.setParagraphText(slice, String(op.text))
    if (next !== slice) {
      ctx.setDoc(X.splice(ctx.docXml, block.start, block.end, next))
      ctx.applied.push('set_text: абзац ' + block.id + ' → "' + String(op.text).slice(0, 60) + '"')
    } else {
      ctx.applied.push('set_text: текст абзаца ' + block.id + ' уже совпадает — изменений нет')
    }
  },

  async insert_blocks(ctx, op) {
    if (!Array.isArray(op.blocks) || !op.blocks.length) throw new Error('insert_blocks: blocks (массив блоков спеки) обязателен')
    const scan = ctx.getScan()
    let at
    let where
    if (op.after) {
      const b = resolveTarget(ctx, op.after)
      at = b.end
      where = 'после ' + b.id
    } else if (op.before) {
      const b = resolveTarget(ctx, op.before)
      at = b.start
      where = 'перед ' + b.id
    } else if (op.at === 'start') {
      at = scan.bodyStart
      where = 'в начало документа'
    } else {
      at = scan.sectPr ? scan.sectPr.start : scan.bodyEnd
      where = 'в конец документа'
    }
    const built = await frag.buildFragment(op.blocks, ctx.opts.fragCtx || {})
    const spliced = frag.splicePackage(ctx.pkg, built)
    for (const w of spliced.warnings) ctx.warn(w)
    ctx.setDoc(X.splice(ctx.docXml, at, at, spliced.xml))
    ctx.pkgDirty = ctx.pkgDirty || spliced.added.rels > 0 || spliced.added.numbering > 0 || spliced.added.styles > 0 || spliced.added.footnotes > 0
    ctx.invalidate()
    ctx.applied.push('insert_blocks: ' + op.blocks.length + ' блок(ов) ' + where
      + (spliced.added.media ? ', картинок: ' + spliced.added.media : '')
      + (spliced.added.numbering ? ', нумерация перенесена' : ''))
  },

  delete_blocks(ctx, op) {
    const list = Array.isArray(op.targets) ? op.targets : (op.target ? [op.target] : [])
    if (!list.length) throw new Error('delete_blocks: targets (массив id) обязателен')
    const targets = list.map(id => resolveTarget(ctx, id))
    // проверяем, что удаление не уносит sectPr (разрыв секции)
    for (const t of targets) {
      if (/<w:sectPr\b/.test(ctx.docXml.slice(t.start, t.end))) {
        ctx.warn('Блок ' + t.id + ' содержит свойства раздела (sectPr) — секции документа могут объединиться')
      }
    }
    targets.sort((a, b) => b.start - a.start)
    // через setDoc: он сбрасывает кэш разбора, иначе следующая операция в
    // том же вызове работала бы со старыми смещениями и портила XML
    let next = ctx.docXml
    for (const t of targets) next = X.cut(next, t.start, t.end)
    ctx.setDoc(next)
    // Word не любит документ, заканчивающийся таблицей
    const scan = ctx.getScan()
    const last = scan.blocks[scan.blocks.length - 1]
    if (last && last.type === 'table') {
      const at = scan.sectPr ? scan.sectPr.start : scan.bodyEnd
      ctx.setDoc(X.splice(ctx.docXml, at, at, '<w:p/>'))
      ctx.warn('После удаления документ заканчивался таблицей — добавлен пустой абзац (требование Word)')
    }
    ctx.applied.push('delete_blocks: удалено ' + targets.length + ' блок(ов)')
  },

  format(ctx, op) {
    const props = {}
    for (const k of ['alignment', 'pStyle', 'keepNext', 'pageBreakBefore']) if (op[k] !== undefined) props[k] = op[k]
    if (op.indent) props.indent = op.indent
    if (op.spacing) props.spacing = op.spacing
    const textStyle = op.textStyle || null
    if (!Object.keys(props).length && !textStyle) throw new Error('format: нужен хотя бы один параметр (alignment, indent, spacing, pStyle, textStyle, keepNext, pageBreakBefore)')

    let targets
    if (Array.isArray(op.targets) && op.targets.length) targets = op.targets.map(id => resolveTarget(ctx, id))
    else if (op.target) targets = [resolveTarget(ctx, op.target)]
    else if (op.all) targets = ctx.getScan().blocks.slice()
    else throw new Error('format: укажи targets (id) или all: true')

    let changed = 0
    // от конца к началу: правки не сдвигают смещения ещё не обработанных блоков
    targets.sort((a, b) => b.start - a.start)
    for (const t of targets) {
      const before = ctx.docXml.slice(t.start, t.end)
      let next
      if (t.type === 'table') {
        // свойства абзацев применяем к каждой ячейке
        next = before
        const paras = X.elements(next, 'w:p')
        for (let i = paras.length - 1; i >= 0; i--) {
          let p = paras[i].xml
          p = O.applyParagraphProps(p, props)
          if (textStyle) p = O.styleAllRuns(p, textStyle)
          next = X.splice(next, paras[i].start, paras[i].end, p)
        }
      } else {
        next = O.applyParagraphProps(before, props)
        if (textStyle) next = O.styleAllRuns(next, textStyle)
      }
      if (next !== before) {
        ctx.setDoc(X.splice(ctx.docXml, t.start, t.end, next))
        changed++
      }
    }
    ctx.applied.push('format: изменено ' + changed + ' блок(ов) из ' + targets.length)
  },

  style_text(ctx, op) {
    const block = resolveTarget(ctx, op.target)
    if (!op.find) throw new Error('style_text: find обязателен')
    if (!op.style || typeof op.style !== 'object') throw new Error('style_text: style обязателен (bold, italic, underline, strike, size, font, color, highlight, superscript, subscript)')
    const slices = block.type === 'table'
      ? X.elements(ctx.docXml.slice(block.start, block.end), 'w:p').map(p => ({ start: block.start + p.start, end: block.start + p.end }))
      : [{ start: block.start, end: block.end }]
    let count = 0
    let precise = true
    for (const s of slices.sort((a, b) => b.start - a.start)) {
      const slice = ctx.docXml.slice(s.start, s.end)
      const r = O.styleRuns(slice, String(op.find), op.style, op.all !== false)
      if (r.count) {
        ctx.setDoc(X.splice(ctx.docXml, s.start, s.end, r.xml))
        count += r.count
        precise = precise && r.precise
      }
    }
    if (!count) {
      ctx.applied.push('style_text "' + op.find + '": не найдено в блоке ' + block.id)
      return
    }
    if (!precise) ctx.warn('Фрагмент "' + op.find + '" разбит на несколько элементов оформления — стиль применён к затронутым фрагментам целиком')
    ctx.applied.push('style_text "' + op.find + '" в ' + block.id + ': применено к ' + count + ' вхождению(ям)')
  },

  table_add_row(ctx, op) {
    const block = requireTable(ctx, op.target)
    const slice = ctx.docXml.slice(block.start, block.end)
    const res = O.addTableRow(slice, op.cells || [], op.at)
    ctx.setDoc(X.splice(ctx.docXml, block.start, block.end, res.xml))
    ctx.applied.push('table_add_row: таблица ' + block.id + ', строка вставлена на позицию ' + res.at)
  },

  table_set_cell(ctx, op) {
    const block = requireTable(ctx, op.target)
    if (op.row == null || op.col == null) throw new Error('table_set_cell: row и col обязательны (нумерация с 0)')
    const slice = ctx.docXml.slice(block.start, block.end)
    const next = O.cellTextAt(slice, Number(op.row), Number(op.col), String(op.text == null ? '' : op.text))
    if (next !== slice) {
      ctx.setDoc(X.splice(ctx.docXml, block.start, block.end, next))
      ctx.applied.push('table_set_cell: таблица ' + block.id + ' [' + op.row + ',' + op.col + '] = "' + String(op.text ?? '').slice(0, 40) + '"')
    } else {
      ctx.applied.push('table_set_cell: значение уже совпадает')
    }
  },

  table_delete_row(ctx, op) {
    const block = requireTable(ctx, op.target)
    if (op.row == null) throw new Error('table_delete_row: row обязателен')
    const slice = ctx.docXml.slice(block.start, block.end)
    const next = O.deleteTableRow(slice, Number(op.row))
    ctx.setDoc(X.splice(ctx.docXml, block.start, block.end, next))
    ctx.applied.push('table_delete_row: таблица ' + block.id + ', строка ' + op.row + ' удалена')
  },

  table_merge(ctx, op) {
    const block = requireTable(ctx, op.target)
    const range = parseTableRange(op.range)
    const slice = ctx.docXml.slice(block.start, block.end)
    const next = O.mergeCells(slice, range.r1, range.c1, range.r2, range.c2)
    ctx.setDoc(X.splice(ctx.docXml, block.start, block.end, next))
    ctx.applied.push('table_merge: таблица ' + block.id + ', диапазон ' + op.range)
  },

  page(ctx, op) {
    const scan = ctx.getScan()
    const patch = {}
    for (const k of ['size', 'orientation', 'margins', 'columns', 'differentFirstPage']) if (op[k] !== undefined) patch[k] = op[k]
    if (!Object.keys(patch).length) throw new Error('page: нужен один из параметров size/orientation/margins/columns/differentFirstPage')
    if (scan.sectPr) {
      const next = O.applyPageProps(scan.sectPr.xml, patch)
      ctx.setDoc(X.splice(ctx.docXml, scan.sectPr.start, scan.sectPr.end, next))
    } else {
      const base = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="850" w:bottom="1134" w:left="1701" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>'
      const next = O.applyPageProps(base, patch)
      ctx.setDoc(X.splice(ctx.docXml, scan.bodyEnd, scan.bodyEnd, next))
    }
    ctx.applied.push('page: ' + Object.keys(patch).join(', '))
  },

  header_footer(ctx, op) {
    const kind = op.which === 'footer' ? 'footer' : 'header'
    if (op.text === undefined && op.pageNumber === undefined) throw new Error('header_footer: нужен text или pageNumber')
    const scan = ctx.getScan()
    const sect = scan.sectPr ? scan.sectPr.xml : ''
    const hf = O.ensureHeaderFooterPart(ctx.pkg, sect, kind)
    let partXml = hf.xml
    if (op.text !== undefined) partXml = O.setPartText(partXml, String(op.text))
    if (op.pageNumber) {
      const align = typeof op.pageNumber === 'string' ? (PAGE_FIELD_ALIGN[op.pageNumber] || 'center') : 'center'
      partXml = O.addPageNumberField(partXml, align)
    }
    ctx.pkg.set(hf.part, partXml)
    ctx.pkgDirty = true
    if (hf.newSectXml) {
      const at = scan.sectPr || { start: scan.bodyEnd, end: scan.bodyEnd }
      ctx.setDoc(X.splice(ctx.docXml, at.start, at.end, hf.newSectXml))
    }
    ctx.applied.push(kind + ': ' + (hf.created ? 'создан ' + hf.part : 'обновлён ' + hf.part)
      + (op.text !== undefined ? ', текст задан' : '') + (op.pageNumber ? ', номер страницы добавлен' : ''))
  },

  watermark(ctx, op) {
    if (!op.text) throw new Error('watermark: text обязателен')
    const scan = ctx.getScan()
    const { watermarkXml } = require('./media')
    let sectXml = scan.sectPr ? scan.sectPr.xml : ''
    const wmXml = watermarkXml(String(op.text), { color: op.color, opacity: op.opacity, diagonal: op.diagonal })

    // Водяной знак — во ВСЕ варианты колонтитулов, которые использует секция
    // (default / first / even): иначе титульная страница остаётся без знака.
    const flagOn = (xml, tag) => {
      const m = new RegExp('<' + tag + '\\b[^>]*>').exec(xml || '')
      if (!m) return false
      return !/w:val="(?:false|0|off|none)"/i.test(m[0])
    }
    const titlePg = flagOn(sectXml, 'w:titlePg')
    const evenOdd = (() => {
      try {
        const settings = ctx.pkg.text('word/settings.xml') || ''
        return flagOn(settings, 'w:evenAndOddHeaders')
      } catch { return false }
    })()
    const wantTypes = ['default']
    if (titlePg) wantTypes.push('first')
    if (evenOdd) wantTypes.push('even')
    const targets = O.headerPartsOfSection(ctx.pkg, sectXml, 'header')
    let newSect = null
    for (const type of wantTypes) {
      if (targets.some(t => t.type === type)) continue
      const created = O.ensureHeaderFooterPart(ctx.pkg, sectXml, 'header', type)
      if (created.newSectXml) { sectXml = created.newSectXml; newSect = created.newSectXml }
      targets.push({ type, part: created.part, xml: created.xml })
    }
    const parts = []
    for (const t of targets) {
      // xml берём актуальный (первый watermark мог уже изменить часть)
      const xml = ctx.pkg.text(t.part) || t.xml
      const openEnd = xml.indexOf('>') + 1
      ctx.pkg.set(t.part, X.splice(xml, openEnd, openEnd, wmXml))
      parts.push(t.part)
    }
    ctx.pkgDirty = true
    if (newSect) {
      const at = scan.sectPr || { start: scan.bodyEnd, end: scan.bodyEnd }
      ctx.setDoc(X.splice(ctx.docXml, at.start, at.end, newSect))
    }
    ctx.applied.push('watermark: "' + op.text + '" → ' + parts.join(', '))
  },

  remove_watermark(ctx, op) {
    const docRels = ctx.pkg.rels('word/document.xml')
    let removed = 0
    for (const rel of docRels) {
      if (!/\/header$/.test(rel.type)) continue
      const part = Package.resolveTarget('word/document.xml', rel.target)
      const xml = ctx.pkg.text(part)
      if (!xml || !xml.includes('PowerPlusWaterMarkObject')) continue
      let next = xml
      for (const p of X.elements(next, 'w:p')) {
        if (p.xml.includes('PowerPlusWaterMarkObject')) {
          next = X.cut(next, p.start, p.end)
          removed++
        }
      }
      ctx.pkg.set(part, next)
      ctx.pkgDirty = true
    }
    ctx.applied.push('remove_watermark: ' + (removed ? 'удалено ' + removed : 'водяной знак не найден'))
  },

  typography(ctx, op) {
    const scan = ctx.getScan()
    let changed = 0
    // красная строка для обычных абзацев текста
    if (op.firstLineIndent !== undefined) {
      const v = op.firstLineIndent
      const cm = (v === 'off' || v === false) ? 0 : (v === 'on' || v === true || v === 'auto') ? 1.25 : Number(v)
      if (!Number.isFinite(cm)) throw new Error('typography: firstLineIndent — число (см), "on" (1.25 см) или "off"')
      const twips = Math.round(cm * 567)
      // targets — точечно по id (так делает office_check): иначе операция
      // «красная строка» проходила по ВСЕМ абзацам документа, включая титул
      // и подписи к рисункам.
      const explicit = Array.isArray(op.targets) && op.targets.length
      const byId = new Map(scan.blocks.map(b => [b.id, b]))
      const targets = explicit
        ? op.targets.map(id => {
            const direct = byId.get(String(id))
            if (direct) return direct
            try { return resolveTarget(ctx, id) } catch { return null }
          }).filter(Boolean)
        : scan.blocks.filter(b => b.type === 'paragraph' && !b.hasMath && !b.images)
      let skipped = 0
      for (const b of targets.slice().sort((a, c) => c.start - a.start)) {
        if (b.type !== 'paragraph') { skipped++; continue }
        if (b.hasMath || b.images) { skipped++; continue }
        const slice = ctx.docXml.slice(b.start, b.end)
        if (/<w:numPr>/.test(slice)) { skipped++; continue } // списки не трогаем
        if (/<w:vanish\b/.test(slice)) { skipped++; continue } // служебные абзацы
        if (/<w:(fldChar|instrText|fldSimple)\b/.test(slice)) { skipped++; continue } // внутри поля (TOC и т.п.)
        const pPrEl = X.elements(slice, 'w:pPr')[0]
        const pPrXml = pPrEl ? pPrEl.xml : ''
        const jcEl = X.elements(pPrXml, 'w:jc')[0]
        const jc = jcEl ? (X.getAttr(jcEl.xml, 'w:val') || '') : ''
        if (/^(center|right|end|distribute)$/.test(jc)) { skipped++; continue } // титул/подписи по центру
        const indEl = X.elements(pPrXml, 'w:ind')[0]
        if (indEl) {
          const hang = Number(X.getAttr(indEl.xml, 'w:hanging') || 0) + Number(X.getAttr(indEl.xml, 'w:hangingChars') || 0)
          if (hang > 0) { skipped++; continue } // висячий отступ: firstLine не действует
        }
        const next = O.applyParagraphProps(slice, { indent: { firstLine: twips } })
        if (next !== slice) { ctx.setDoc(X.splice(ctx.docXml, b.start, b.end, next)); changed++ }
      }
      if (explicit && skipped) ctx.warn('typography: пропущено ' + skipped + ' абзац(ев) (центр/право, висячий отступ, список, поле или не абзац)')
    }
    // заголовки не отрываются от текста; строки таблиц не рвутся между страницами
    if (op.smartBreaks !== undefined) {
      const on = !!op.smartBreaks
      const scan2 = O.scanBody(ctx.docXml)
      for (const b of scan2.blocks.slice().sort((a, c) => c.start - a.start)) {
        const slice = ctx.docXml.slice(b.start, b.end)
        let next = slice
        if (b.type === 'heading') {
          next = O.applyParagraphProps(slice, { keepNext: on })
        } else if (b.type === 'table') {
          for (const tr of X.elements(next, 'w:tr')) {
            if (on) {
              if (/<w:cantSplit\b/.test(tr.xml)) continue
              const at = tr.xml.indexOf('>') + 1
              const patched = X.splice(tr.xml, at, at, '<w:trPr><w:cantSplit/></w:trPr>')
              next = X.splice(next, tr.start, tr.end, patched)
            } else {
              const trPr = X.elements(tr.xml, 'w:trPr')[0]
              if (!trPr) continue
              const cs = X.elements(trPr.xml, 'w:cantSplit')[0]
              if (!cs) continue
              next = X.splice(next, tr.start, tr.end, X.splice(tr.xml, trPr.start, trPr.end, X.cut(trPr.xml, cs.start, cs.end)))
            }
          }
        }
        if (next !== slice) { ctx.setDoc(X.splice(ctx.docXml, b.start, b.end, next)); changed++ }
      }
    }
    ctx.applied.push('typography: изменено ' + changed + ' блок(ов)' + (op.compactLists !== undefined ? ' (compactLists влияет только на word_create)' : ''))
  },
}

function requireTable(ctx, id) {
  const b = resolveTarget(ctx, id)
  if (b.type !== 'table') throw new Error('Блок ' + id + ' — не таблица (' + b.type + '). Идентификатор таблицы выглядит как tbl3-1a2b')
  return b
}

/** "A1:B2" → { r1, c1, r2, c2 } (нумерация строк и столбцов с 0). */
function parseTableRange(range) {
  const m = /^([A-Za-z]+)(\d+):([A-Za-z]+)(\d+)$/.exec(String(range || '').trim())
  if (!m) throw new Error('range: ожидается вида "A1:B2"')
  const col = (s) => { let n = 0; for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1 }
  const c1 = col(m[1]); const r1 = Number(m[2]) - 1
  const c2 = col(m[3]); const r2 = Number(m[4]) - 1
  if (c2 < c1 || r2 < r1) throw new Error('range: конец диапазона должен быть правее и ниже начала')
  return { r1, c1, r2, c2 }
}

const OP_NAMES = Object.keys(OPS)

/**
 * Применить операции к .docx.
 * @param {string} path
 * @param {object[]} ops
 * @param {object} [opts] { dryRun, keepVersions, historyRoot, fragCtx, requireBackup }
 * @returns {Promise<object>} отчёт { applied, warnings, changed, version, backup, blockCount }
 */
async function applyOps(path, ops, opts) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops (массив операций) обязателен')
  opts = opts || {}
  for (const op of ops) {
    if (!op || !op.op) throw new Error('У операции не указан op. Доступно: ' + OP_NAMES.join(', '))
    if (!OPS[op.op]) throw new Error('Неизвестная операция: ' + op.op + '. Доступно: ' + OP_NAMES.join(', '))
  }
  const buffer = fs.readFileSync(path)
  const version = safefile.versionOf(buffer)
  const fresh = await docstate.check(path, version)
  if (!fresh.fresh) {
    throw new Error('Документ изменён после последнего чтения (версия ' + fresh.recorded + ' → ' + version + '). Перечитай его через word_read и повтори правки с актуальными id.')
  }

  const pkg = Package.fromBuffer(buffer)
  const docXml = pkg.text('word/document.xml')
  if (!docXml) throw new Error('В файле нет word/document.xml — это не .docx: ' + path)
  const ctx = makeCtx(path, pkg, docXml, opts)
  const recorded = await docstate.current(path)
  if (recorded && recorded.aliases && typeof recorded.aliases === 'object') {
    for (const [k, v] of Object.entries(recorded.aliases)) {
      if (v && Number.isInteger(v.index) && typeof v.type === 'string') ctx.aliases.set(k, v)
    }
  }

  for (const op of ops) {
    const before = ctx.getScan().blocks
    const xmlBefore = ctx.docXml
    await OPS[op.op](ctx, op)
    if (ctx.docXml !== xmlBefore) updateAliases(ctx, before, O.scanBody(ctx.docXml).blocks)
  }

  // Word склеивает две таблицы, стоящие вплотную (например после удаления
  // абзаца между ними) — вставляем служебный невидимый абзац-разделитель.
  const sepXml = O.separateTables(ctx.docXml)
  if (sepXml !== ctx.docXml) ctx.setDoc(sepXml)

  const changed = ctx.dirty || ctx.pkgDirty
  const report = {
    changed,
    applied: ctx.applied,
    warnings: ctx.warnings,
    version: null,
    backup: null,
    blockCount: null,
  }
  if (!changed) {
    // P0: нулевые изменения не перезаписывают файл
    report.version = version
    report.blockCount = ctx.getScan().blocks.length
    return report
  }

  pkg.set('word/document.xml', ctx.docXml)
  const out = pkg.toBuffer()
  if (opts.dryRun) {
    report.version = safefile.versionOf(out)
    report.blockCount = O.scanBody(ctx.docXml).blocks.length
    report.dryRun = true
    return report
  }
  // Гонка с пользователем: пока собирали правку, файл могли сохранить в Word.
  // Пишем только если на диске всё та же версия, что мы прочитали.
  const nowVersion = safefile.versionOf(fs.readFileSync(path))
  if (nowVersion !== version) {
    throw new Error('Файл изменился во время правки (версия ' + version + ' → ' + nowVersion + '). Перечитай документ через word_read и повтори правки.')
  }
  // Проверка результата ДО записи: невалидный enum/битый XML/дубль id —
  // Word такой документ не откроет, значит и писать его нельзя.
  let vWarnings = []
  try {
    const { validateWordBuffer } = require('./validate')
    const bv = validateWordBuffer(out, { mode: 'edit' })
    if (bv.errors.length) {
      const list = bv.errors.slice(0, 10).map(e => '  • ' + (e.part ? e.part + ': ' : '') + e.message).join('\n')
      throw new Error('Результат правки не прошёл проверку, файл не изменён:\n' + list)
    }
    vWarnings = bv.warnings.map(w => (w.part ? w.part + ': ' : '') + w.message)
  } catch (e) {
    if (/не прошёл проверку/.test(e.message)) throw e
    ctx.warn('проверка результата после правки недоступна: ' + e.message)
  }
  const committed = safefile.commit(path, out, { keepVersions: opts.keepVersions, historyRoot: opts.historyRoot, requireBackup: opts.requireBackup })
  for (const w of vWarnings) ctx.warn('проверка результата: ' + w)
  const aliases = {}
  for (const [k, v] of ctx.aliases) aliases[k] = v
  await docstate.record(path, committed.version, { kind: 'word', aliases })
  const scan = O.scanBody(ctx.docXml)
  report.version = committed.version
  report.backup = committed.backup
  report.blockCount = scan.blocks.length
  for (const w of committed.warnings) ctx.warn(w)
  report.warnings = ctx.warnings
  report.outline = scan.blocks.filter(b => b.type === 'heading').map(b => ({ level: b.heading, text: b.text.slice(0, 120), id: b.id }))
  return report
}

module.exports = { applyOps, OP_NAMES, parseTableRange, OPS }

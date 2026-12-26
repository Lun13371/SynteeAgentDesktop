// wordEdit — группа word_edit: точечные правки существующего .docx по id блоков.
// Каждый тул — узкая операция со строгой схемой (никаких 26 операций в одном
// объекте): замена текста, вставка, удаление, формат, таблицы, вёрстка.

const state = require('../state')
const recent = require('../lib/recent')
const registry = require('./registry')

/** ctx для сборки фрагментов: настройки вёрстки + чтение картинок через fs хоста. */
async function fragCtx() {
  const api = state.api
  const settings = require('../lib/settings')
  return {
    defaults: await settings.layoutDefaults(),
    async readImage(p) {
      const b64 = await api.fs.readFile(p, { encoding: 'base64' })
      const ext = (String(p).split('.').pop() || 'png').toLowerCase()
      return { base64: b64, ext }
    },
  }
}

/** Общий раннер правок: проверка файла, применение, журнал для панели, отчёт. */
async function runEdit(p, ops) {
  if (!p) throw new Error('path обязателен')
  const api = state.api
  const st = await api.fs.stat(p)
  if (!st.exists) throw new Error('Файл не найден: ' + p)
  const settings = require('../lib/settings')
  const s = await settings.get()
  const editor = require('../lib/word/edit')
  const res = await editor.applyOps(p, ops, { fragCtx: await fragCtx(), keepVersions: s.historyKeep })

  const st2 = await api.fs.stat(p)
  await recent.add({
    path: p,
    kind: 'word',
    op: 'edit',
    name: p.split(/[\\/]/).pop(),
    size: st2.size,
    outline: res.outline || null,
  })

  const lines = []
  if (!res.changed) lines.push('Изменений нет — файл не перезаписан.')
  for (const a of res.applied) lines.push('• ' + a)
  for (const w of res.warnings) lines.push('⚠ ' + w)
  if (res.version) lines.push('Версия документа: ' + res.version + (res.backup ? ' (предыдущая сохранена в историю: ' + res.backup.id + ')' : ''))
  return lines.join('\n')
}

// ── Обработчики ───────────────────────────────────────────────────────────

async function wordReplace(args) {
  const p = args && args.path
  if (!p) throw new Error('path обязателен')
  const edits = Array.isArray(args.edits) ? args.edits : []
  if (!edits.length) throw new Error('edits обязателен: [{find, replace}]')
  for (const e of edits) if (!e || !e.find) throw new Error('В каждом элементе edits нужен find')

  const settings = require('../lib/settings')
  const s = await settings.get()
  const engine = String(args.engine || s.engine || 'auto')

  if (engine === 'com') return replaceViaCom(p, edits)

  const ops = edits.map(e => ({
    op: 'replace_text',
    find: String(e.find),
    replace: e.replace == null ? '' : String(e.replace),
    ...(e.in ? { in: e.in } : {}),
    ...(e.all === false ? { all: false } : {}),
    ...(e.expected !== undefined ? { expected: e.expected } : {}),
  }))
  const out = await runEdit(p, ops)
  return await hintOtherParts(p, edits, out)
}

/**
 * Подсказка, если замена не нашла текст в теле документа, но он есть в
 * колонтитулах/сносках (туда XML-правка тела не достаёт — нужен COM Word).
 */
async function hintOtherParts(p, edits, resultText) {
  if (!/0 совпадений/.test(resultText)) return resultText
  let pkg
  try { pkg = require('../lib/core/ooxml').Package.fromFile(p) } catch { return resultText }
  const parts = pkg.names().filter(n => /^word\/(header|footer)\d*\.xml$|^word\/(footnotes|endnotes)\.xml$/.test(n))
  if (!parts.length) return resultText
  const hits = []
  for (const e of edits) {
    const needle = String(e.find).toLowerCase()
    const found = parts.some(n => {
      const plain = String(pkg.text(n) || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').toLowerCase()
      return plain.includes(needle)
    })
    if (found) hits.push(e.find)
  }
  if (!hits.length) return resultText
  return resultText + '\nℹ Текст ' + hits.map(h => '"' + h + '"').join(', ')
    + ' найден в колонтитулах или сносках — правка тела документа его не касается.'
    + ' Используй office_find_replace (через установленный Word, группа convert) или word_layout для колонтитулов.'
}

/** Замена через установленный Word (COM): заодно чистит колонтитулы, сноски, надписи. */
async function replaceViaCom(p, edits) {
  const fs = require('fs')
  const history = require('../lib/core/history')
  const safefile = require('../lib/core/safefile')
  const docstate = require('../lib/core/docstate')
  const com = require('../lib/com/word')
  const st = await state.api.fs.stat(p)
  if (!st.exists) throw new Error('Файл не найден: ' + p)
  history.saveVersion(p, { keep: 10 })
  const out = []
  for (const e of edits) {
    const n = await com.findReplace(p, String(e.find), String(e.replace == null ? '' : e.replace), false, false)
    out.push('• replace (Word COM) "' + e.find + '": заменено ' + (typeof n === 'number' ? n : '—'))
  }
  const check = safefile.verify(fs.readFileSync(p), 'docx')
  if (!check.ok) throw new Error('После замены через Word файл не прошёл проверку: ' + check.error)
  await docstate.forget(p)
  out.push('Версия документа: ' + safefile.versionOf(fs.readFileSync(p)))
  return out.join('\n')
}

async function wordInsert(args) {
  if (!args || !Array.isArray(args.blocks) || !args.blocks.length) throw new Error('blocks (массив блоков) обязателен — формат: office_help {topic:"word_blocks"}')
  const op = { op: 'insert_blocks', blocks: args.blocks }
  if (args.after) op.after = args.after
  else if (args.before) op.before = args.before
  else op.at = args.at === 'start' ? 'start' : 'end'
  return runEdit(args.path, [op])
}

async function wordDelete(args) {
  const targets = Array.isArray(args && args.targets) ? args.targets : (args && args.target ? [args.target] : [])
  if (!targets.length) throw new Error('targets (массив id блоков) обязателен')
  return runEdit(args.path, [{ op: 'delete_blocks', targets }])
}

async function wordFormat(args) {
  const op = { op: 'format' }
  if (args.targets) op.targets = args.targets
  else if (args.target) op.target = args.target
  else if (args.all) op.all = true
  for (const k of ['alignment', 'indent', 'spacing', 'pStyle', 'keepNext', 'pageBreakBefore', 'textStyle']) {
    if (args[k] !== undefined) op[k] = args[k]
  }
  return runEdit(args.path, [op])
}

async function wordStyleText(args) {
  if (!args.target) throw new Error('target (id абзаца) обязателен')
  if (!args.find) throw new Error('find обязателен')
  if (!args.style || typeof args.style !== 'object') throw new Error('style обязателен: {bold, italic, underline, strike, size, font, color, highlight, superscript, subscript}')
  return runEdit(args.path, [{ op: 'style_text', target: args.target, find: args.find, style: args.style, all: args.all !== false }])
}

async function wordTable(args) {
  const target = args.target
  if (!target) throw new Error('target (id таблицы вида tbl3-77c1) обязателен')
  const action = String(args.action || '')
  let op
  if (action === 'add_row') op = { op: 'table_add_row', target, cells: Array.isArray(args.cells) ? args.cells : [], ...(args.at !== undefined ? { at: args.at } : {}) }
  else if (action === 'delete_row') op = { op: 'table_delete_row', target, row: args.row }
  else if (action === 'set_cell') op = { op: 'table_set_cell', target, row: args.row, col: args.col, text: args.text }
  else if (action === 'merge') op = { op: 'table_merge', target, range: args.range }
  else throw new Error('action: add_row | delete_row | set_cell | merge')
  if (op.op === 'table_delete_row' && op.row == null) throw new Error('delete_row: row обязателен (нумерация с 0)')
  if (op.op === 'table_set_cell' && (op.row == null || op.col == null)) throw new Error('set_cell: row и col обязательны (нумерация с 0)')
  if (op.op === 'table_merge' && !op.range) throw new Error('merge: range обязателен, например "A1:B2"')
  return runEdit(args.path, [op])
}

async function wordLayout(args) {
  const ops = []
  if (args.page && typeof args.page === 'object') ops.push({ op: 'page', ...args.page })
  if (args.header) ops.push({ op: 'header_footer', which: 'header', ...args.header })
  if (args.footer) ops.push({ op: 'header_footer', which: 'footer', ...args.footer })
  if (args.watermark === false || args.watermark === null) ops.push({ op: 'remove_watermark' })
  else if (args.watermark && args.watermark.text) ops.push({ op: 'watermark', ...args.watermark })
  if (args.typography && typeof args.typography === 'object') ops.push({ op: 'typography', ...args.typography })
  if (!ops.length) throw new Error('word_layout: укажи page, header, footer, watermark или typography')
  return runEdit(args.path, ops)
}

// ── Регистрация группы ────────────────────────────────────────────────────

function registerWordEditTools(syntee) {
  registry.defineGroup('word_edit', 'Точечные правки существующего .docx (форматирование не ломается)', [
    {
      name: 'word_replace',
      description: 'Replace text in an existing .docx without rebuilding it (formatting of every untouched run is preserved; text split into several runs is found). edits: [{find, replace, in?, all?, expected?}] — one or more replacements. in = block id (paragraph or table) to limit the scope; all=false → only first match; expected = exact number of replacements, otherwise the edit is rejected. If nothing matched, the file is not rewritten.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .docx' },
          edits: {
            type: 'array',
            description: 'Replacements applied in order: [{find:"старый текст", replace:"новый", in?:"p12-3f9a", all?:true, expected?:1}]',
            items: {
              type: 'object',
              properties: {
                find: { type: 'string', description: 'Text to find (within one paragraph)' },
                replace: { type: 'string', description: 'Replacement text (empty string deletes the text)' },
                in: { type: 'string', description: 'Block id to limit the replacement (from word_read)' },
                all: { type: 'boolean', description: 'false → replace only the first occurrence (default true)' },
                expected: { type: 'integer', description: 'Expected number of matches; mismatch aborts the whole edit' },
              },
              required: ['find', 'replace'],
            },
          },
          engine: { type: 'string', enum: ['auto', 'ooxml', 'com'], description: 'auto/ooxml = direct XML patch (default). com = real Microsoft Word (also covers headers, footnotes, text boxes; requires Word installed)' },
        },
        required: ['path', 'edits'],
      },
      handler: wordReplace,
      requiresApproval: true,
    },
    {
      name: 'word_insert',
      description: 'Insert new blocks into an existing .docx right after/before a block id (or at the start/end of the document) without rebuilding the document. blocks use the word_create spec format (paragraph, heading, list, table, image, math, hyperlink, pageBreak, hr, toc) — see office_help {topic:"word_blocks"}. Styles/numbering/images the inserted content needs are merged into the document automatically.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .docx' },
          after: { type: 'string', description: 'Block id to insert after (from word_read)' },
          before: { type: 'string', description: 'Block id to insert before' },
          at: { type: 'string', enum: ['end', 'start'], description: 'Insert at the end (default) or at the very start of the document when after/before are omitted' },
          blocks: { type: 'array', description: 'Blocks in word_create spec format, e.g. [{"type":"paragraph","text":"…"}]', items: { type: 'object' } },
        },
        required: ['path', 'blocks'],
      },
      handler: wordInsert,
      requiresApproval: true,
    },
    {
      name: 'word_delete',
      description: 'Delete blocks (paragraphs/tables) from an existing .docx by their ids. The rest of the document is untouched.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .docx' },
          targets: { type: 'array', items: { type: 'string' }, description: 'Block ids to delete (from word_read)' },
        },
        required: ['path', 'targets'],
      },
      handler: wordDelete,
      requiresApproval: true,
    },
    {
      name: 'word_format',
      description: 'Change paragraph formatting of existing blocks: alignment (left|center|right|justify), indent {firstLine,left,right,hanging} in twips (567 = 1 cm), spacing {before,after,line,lineHeight} in twips / multiplier, pStyle (paragraph style id, e.g. "Heading2" or "Normal"), keepNext, pageBreakBefore, and textStyle {bold, italic, underline, strike, size (half-points), font, color (RRGGBB), highlight} applied to all runs. targets = block ids (or all:true for the whole document).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .docx' },
          targets: { type: 'array', items: { type: 'string' }, description: 'Block ids to format' },
          all: { type: 'boolean', description: 'Format every block of the document' },
          alignment: { type: 'string', enum: ['left', 'center', 'right', 'justify'], description: 'Paragraph alignment' },
          indent: {
            type: 'object',
            description: 'Indents in twips (567 twips = 1 cm)',
            properties: {
              firstLine: { type: 'integer' }, left: { type: 'integer' }, right: { type: 'integer' }, hanging: { type: 'integer' },
            },
          },
          spacing: {
            type: 'object',
            description: 'Spacing in twips (before/after/line) or lineHeight as a multiplier (1.5)',
            properties: {
              before: { type: 'integer' }, after: { type: 'integer' }, line: { type: 'integer' }, lineHeight: { type: 'number' },
            },
          },
          pStyle: { type: 'string', description: 'Paragraph style id (Heading1..6, Normal, Title…)' },
          keepNext: { type: 'boolean', description: 'Keep paragraph with the next one (не отрывать заголовок от текста)' },
          pageBreakBefore: { type: 'boolean', description: 'Start a new page before the paragraph' },
          textStyle: { type: 'object', description: 'Run formatting for all text in the target blocks: {bold, italic, underline, strike, size, font, color, highlight, superscript, subscript}' },
        },
        required: ['path'],
      },
      handler: wordFormat,
      requiresApproval: true,
    },
    {
      name: 'word_style_text',
      description: 'Apply inline formatting to a text fragment inside one paragraph (e.g. make a term bold or colour a phrase) without touching the rest of the paragraph. Finds the fragment even if Word split the text into several runs; formatting of neighbouring fragments is preserved.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .docx' },
          target: { type: 'string', description: 'Paragraph (or table) block id from word_read' },
          find: { type: 'string', description: 'Text fragment to style' },
          style: {
            type: 'object',
            description: 'Formatting: {bold, italic, underline, strike, size, font, color, highlight, superscript, subscript}',
            properties: {
              bold: { type: 'boolean' }, italic: { type: 'boolean' }, underline: { type: 'boolean' }, strike: { type: 'boolean' },
              size: { type: 'integer', description: 'Half-points (24 = 12pt)' }, font: { type: 'string' }, color: { type: 'string', description: 'RRGGBB' },
              highlight: { type: 'string' }, superscript: { type: 'boolean' }, subscript: { type: 'boolean' },
            },
          },
          all: { type: 'boolean', description: 'Style every occurrence in the block (default true)' },
        },
        required: ['path', 'target', 'find', 'style'],
      },
      handler: wordStyleText,
      requiresApproval: true,
    },
    {
      name: 'word_table',
      description: 'Edit an existing table inside .docx by table id (tbl3-77c1 from word_read). action "add_row" {cells:["a","b"], at?} inserts a row cloned from the previous one (formatting kept); "delete_row" {row}; "set_cell" {row, col, text}; "merge" {range:"A1:B2"} merges a rectangle of cells. Rows and columns are 0-based.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .docx' },
          target: { type: 'string', description: 'Table block id (tbl3-77c1)' },
          action: { type: 'string', enum: ['add_row', 'delete_row', 'set_cell', 'merge'], description: 'Table operation' },
          cells: { type: 'array', items: { type: 'string' }, description: 'add_row: cell texts (strings)' },
          at: { type: 'integer', description: 'add_row: insert position (0-based, default — append)' },
          row: { type: 'integer', description: 'Row index (0-based)' },
          col: { type: 'integer', description: 'Column index (0-based)' },
          text: { type: 'string', description: 'set_cell: new cell text' },
          range: { type: 'string', description: 'merge: rectangle like "A1:B2" (A1 = top-left cell)' },
        },
        required: ['path', 'target', 'action'],
      },
      handler: wordTable,
      requiresApproval: true,
    },
    {
      name: 'word_layout',
      description: 'Document-level layout of an existing .docx: page {size, orientation, margins (cm), columns, differentFirstPage}, header/footer {text?, pageNumber? ("center"|"left"|"right")}, watermark {text, color?, opacity?, diagonal?} or watermark:false to remove it, typography {firstLineIndent ("on"|"off"|cm), smartBreaks}. Everything is patched in place; sections/headers not mentioned are kept.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .docx' },
          page: {
            type: 'object',
            description: 'Page setup: size (a4|a3|a5|letter|legal), orientation (portrait|landscape), margins in cm, columns, differentFirstPage',
            properties: {
              size: { type: 'string' }, orientation: { type: 'string', enum: ['portrait', 'landscape'] },
              margins: { type: 'object', properties: { top: { type: 'number' }, right: { type: 'number' }, bottom: { type: 'number' }, left: { type: 'number' } } },
              columns: { type: 'integer' }, differentFirstPage: { type: 'boolean' },
            },
          },
          header: {
            type: 'object', description: 'Header: text and/or page number',
            properties: { text: { type: 'string' }, pageNumber: { type: 'string', enum: ['center', 'left', 'right'] } },
          },
          footer: {
            type: 'object', description: 'Footer: text and/or page number',
            properties: { text: { type: 'string' }, pageNumber: { type: 'string', enum: ['center', 'left', 'right'] } },
          },
          watermark: {
            description: 'Watermark object {text, color, opacity, diagonal} or false to remove it',
            type: 'object',
            properties: { text: { type: 'string' }, color: { type: 'string' }, opacity: { type: 'number' }, diagonal: { type: 'boolean' } },
          },
          typography: {
            type: 'object', description: 'firstLineIndent: "on" (1.25 cm) | "off" | number in cm; smartBreaks: keep headings with text, don\'t split table rows',
            properties: { firstLineIndent: { description: '"on" | "off" | cm' }, smartBreaks: { type: 'boolean' } },
          },
        },
        required: ['path'],
      },
      handler: wordLayout,
      requiresApproval: true,
    },
  ])
}

module.exports = { registerWordEditTools, wordReplace, wordInsert, wordDelete, wordFormat, wordStyleText, wordTable, wordLayout, runEdit, fragCtx, hintOtherParts }

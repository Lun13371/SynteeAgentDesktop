// wordRead — тул word_read: чтение .docx с адресуемыми id блоков.
// Режимы: outline (заголовки + id + версия), blocks (список блоков), block
// (один блок по id), search (поиск → id), text, stats, full (спека для word_create).
const nodePath = require('path')
const state = require('../state')
const recent = require('../lib/recent')
const registry = require('./registry')

/** Папка для извлечённых картинок: {pluginDir}/cache/media (переживает resync). */
function mediaDir() {
  const api = state.api
  return api && api.pluginDir
    ? nodePath.join(api.pluginDir, 'cache', 'media')
    : undefined // дефолт read.js: os.tmpdir()/office-tools-media
}

async function readWord(args) {
  const p = args && args.path
  if (!p) throw new Error('path обязателен')
  const api = state.api
  const st = await api.fs.stat(p)
  if (!st.exists) throw new Error('Файл не найден: ' + p)

  const reader = require('../lib/word/read')
  const m = args.mode || 'outline'
  const res = await reader.readDocument(p, m, {
    imageDir: mediaDir(),
    id: args.id,
    from: args.from,
    count: args.count,
    query: args.query,
  })

  // Журнал + превью панели
  if (res && typeof res === 'object' && res.version) {
    await recent.add({
      path: p,
      kind: 'word',
      op: 'read',
      name: p.split(/[\\/]/).pop(),
      size: st.size,
      stats: res.stats || null,
      outline: res.outline || null,
    })
  }

  let out = typeof res === 'string' ? res : JSON.stringify(res, null, 1)

  if (m === 'outline' && res && res.outline) {
    out += '\n\nДальше: word_read {mode:"blocks"} — все блоки с id; word_read {mode:"block", id} — блок целиком;'
      + ' word_read {mode:"search", query} — найти текст. Правки: office_tools {load:["word_edit"]}, затем'
      + ' word_replace / word_insert / word_format / word_table / word_layout с этими id.'
  }
  if (res && res.images && res.images.length) {
    const list = res.images.map((im) => '  [' + im.index + '] ' + im.path).join('\n')
    out += '\nКартинки извлечены в файлы (смотреть через analyze_image):\n' + list
  }
  return out
}

function registerWordReadTools(syntee) {
  registry.defineCore([{
    name: 'word_read',
    description: 'Read a .docx and return addressable block ids for editing. Modes: "outline" (default: headings with ids + version + stats + page setup), "blocks" (all blocks: id, type, preview; paginate with from/count), "block" (one block by id: full text, runs with formatting, table cells), "search" (find text → block ids), "text" (plain text), "stats", "full" (full JSON spec for rebuilding via word_create). Block ids look like p12-3f9a (paragraph) or tbl3-77c1 (table) and are valid for the returned version — read before editing.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to .docx' },
        mode: { type: 'string', enum: ['outline', 'blocks', 'block', 'search', 'text', 'stats', 'full'], description: 'Read mode (default outline)' },
        id: { type: 'string', description: 'mode "block": block id (e.g. p12-3f9a)' },
        query: { type: 'string', description: 'mode "search": text to find' },
        from: { type: 'integer', description: 'mode "blocks": first block index (default 0)' },
        count: { type: 'integer', description: 'mode "blocks": how many blocks (default 40, max 200)' },
      },
      required: ['path'],
    },
    handler: readWord,
  }])
}

module.exports = { registerWordReadTools, readWord, mediaDir }

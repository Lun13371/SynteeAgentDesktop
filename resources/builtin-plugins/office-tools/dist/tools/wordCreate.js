// wordCreate — тул word_create: .docx из JSON-спеки
const state = require('../state')
const paths = require('../lib/paths')
const settings = require('../lib/settings')
const recent = require('../lib/recent')
const widgets = require('../ui/widgets')
const registry = require('./registry')

/** ctx для spec-сборщика: чтение картинок (base64) через fs хоста +
 *  layout-дефолты из настроек плагина (поля/красная строка/списки/разрывы). */
async function makeCtx() {
  const api = state.api
  const defaults = await settings.layoutDefaults()
  return {
    defaults,
    async readImage(p) {
      const b64 = await api.fs.readFile(p, { encoding: 'base64' })
      const ext = (p.split('.').pop() || 'png').toLowerCase()
      return { base64: b64, ext }
    },
  }
}

/** Создание файла. Возвращает маркер виджета-карточки (+ текст при open). */
async function createWordFile({ path: p, name, spec, open }) {
  const api = state.api
  if (!spec || !Array.isArray(spec.content)) {
    throw new Error('spec.content (массив блоков) обязателен. Формат спеки: office_help {topic:"word_spec"}')
  }
  // Ленивый require: пакет docx ставится при первом запуске плагина
  const builder = require('../lib/word/spec')
  const target = await paths.resolveTarget({ path: p, name, ext: '.docx' })

  const built = await builder.buildDocument(spec, await makeCtx())
  await api.fs.writeFile(target, Buffer.from(built.buffer).toString('base64'), { encoding: 'base64' })

  const st = await api.fs.stat(target)
  const entry = await recent.add({
    path: target,
    kind: 'word',
    op: 'create',
    name: target.split(/[\\/]/).pop(),
    size: st.size,
    stats: built.stats,
    outline: built.outline,
  })

  let extra = ''
  // Проверка результата (spec → XML → пакет) прошла до записи; здесь
  // показываем предупреждения — то, что не ломает документ, но стоит знать.
  if (built.warnings && built.warnings.length) {
    extra += '\nПредупреждения проверки:\n' + built.warnings.slice(0, 10).map((w) => '  ⚠ ' + w).join('\n')
  }
  if (open) {
    try {
      const com = require('../lib/com/word')
      await com.openDoc(target)
    } catch (e) {
      extra = '\n(Word не открылся: ' + e.message + ')' + extra
    }
  }

  const s = await settings.get()
  if (!s.showPreview) {
    return 'Создан файл: ' + target + '\n' + JSON.stringify(built.stats) + extra
  }
  return widgets.fileCard({ entry }) + extra
}

function registerWordTools(syntee) {
  registry.defineCore([{
    name: 'word_create',
    description: 'Create a NEW Word .docx from a JSON spec (use for new documents only — to edit an existing file use word_read + word_replace/word_insert/word_format, which keep the original formatting). Spec supports headings, paragraphs with styled runs, lists, tables (merges, fills, borders), images, hyperlinks, LaTeX math as native Word equations, TOC, headers/footers with page numbers, footnotes, watermark, cover page, bookmarks and page setup. Full spec format: office_help {topic:"word_spec"} (read it before complex documents). Returns a file card.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute output .docx path. Omit to auto-save into the configured save dir' },
        name: { type: 'string', description: 'File name without extension (used when path omitted)' },
        spec: {
          type: 'object',
          description: 'Document spec: { page?, styles?, numbering?, header?, footer?, content: [blocks] }. See office_help {topic:"word_spec"}',
        },
        open: { type: 'boolean', description: 'Open the file in MS Word after creation (default false)' },
      },
      required: ['spec'],
    },
    handler: createWordFile,
  }])
}

module.exports = { registerWordTools, createWordFile }

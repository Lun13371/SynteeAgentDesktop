// pptCreate — тул ppt_create: .pptx из JSON-спеки
const state = require('../state')
const paths = require('../lib/paths')
const settings = require('../lib/settings')
const recent = require('../lib/recent')
const widgets = require('../ui/widgets')
const registry = require('./registry')

/** ctx для spec-сборщика: картинки/медиа читаются через fs хоста (base64). */
async function makeCtx() {
  const api = state.api
  return {
    async readImage(p) {
      const b64 = await api.fs.readFile(p, { encoding: 'base64' })
      const ext = (p.split('.').pop() || 'png').toLowerCase()
      return { base64: b64, ext }
    },
  }
}

/** Создание файла. Возвращает маркер виджета-карточки (+ текст при open). */
async function createPptFile({ path: p, name, spec, template, open }) {
  const api = state.api
  if (!spec || !Array.isArray(spec.slides)) {
    throw new Error('spec.slides (массив слайдов) обязателен. Формат спеки: office_help {topic:"ppt_spec"}')
  }
  // Тема/шаблон: параметр тула выигрывает над spec.template
  if (template) spec.template = template
  // Ленивый require: пакет pptxgenjs ставится при первом запуске плагина
  const builder = require('../lib/ppt/spec')
  const target = await paths.resolveTarget({ path: p, name, ext: '.pptx' })

  const built = await builder.buildPresentation(spec, await makeCtx())
  await api.fs.writeFile(target, Buffer.from(built.buffer).toString('base64'), { encoding: 'base64' })

  const st = await api.fs.stat(target)
  const entry = await recent.add({
    path: target,
    kind: 'ppt',
    op: 'create',
    name: target.split(/[\\/]/).pop(),
    size: st.size,
    stats: built.stats,
  })

  let extra = ''
  if (open) {
    try {
      const com = require('../lib/com/powerpoint')
      await com.openPres(target)
    } catch (e) {
      extra = '\n(PowerPoint не открылся: ' + e.message + ')'
    }
  }

  const s = await settings.get()
  if (!s.showPreview) {
    return 'Создан файл: ' + target + '\n' + JSON.stringify(built.stats) + extra
  }
  return widgets.fileCard({ entry }) + extra
}

function registerPptTools(syntee) {
  registry.defineCore([{
    name: 'ppt_create',
    description: 'Create a NEW PowerPoint .pptx from a JSON spec (to edit an existing deck use ppt_read + ppt_text/ppt_slide/ppt_object — they keep the design). DESIGN TEMPLATES: pass template (built-in theme id like "midnight"/"corporate-blue"/"sunset" — catalog via ppt_templates — or a path to a .pptx/.potx file) to auto-apply masters, backgrounds, text/chart colours and fonts. Spec supports slide layouts, custom masters, backgrounds, hidden slides, speaker notes, slide numbers, styled text with bullets, tables, images, 180+ shapes, NATIVE EDITABLE CHARTS (bar/line/pie/doughnut/area/scatter/bubble/radar/3d/combo), media, transitions. Full spec + design patterns: office_help {topic:"ppt_spec"}.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute output .pptx path. Omit to auto-save into the configured save dir' },
        name: { type: 'string', description: 'File name without extension (used when path omitted)' },
        template: { type: 'string', description: 'Design template: built-in theme id (midnight, corporate-blue, sunset, minimal, forest, elegant, startup, mono, ocean, warm-earth) or path to a .pptx/.potx template file. Overrides spec.template' },
        spec: {
          type: 'object',
          description: 'Presentation spec: { layout?, title?, author?, theme?, masters?, template?, slides: [{ background?, hidden?, notes?, transition?, objects: [...] }] }. See office_help {topic:"ppt_spec"}',
        },
        open: { type: 'boolean', description: 'Open the file in MS PowerPoint after creation (default false)' },
      },
      required: ['spec'],
    },
    handler: createPptFile,
  }])
}

module.exports = { registerPptTools, createPptFile }

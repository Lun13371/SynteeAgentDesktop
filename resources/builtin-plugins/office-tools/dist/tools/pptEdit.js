// pptEdit — группа ppt_edit: правка существующей .pptx на уровне XML слайдов.
// Оформление, макеты, диаграммы, картинки и переходы сохраняются; файл не
// пересобирается. Каждый тул отвечает за свой слой: слайды, текст, объекты.

const state = require('../state')
const recent = require('../lib/recent')
const registry = require('./registry')

async function runPpt(p, ops) {
  if (!p) throw new Error('path обязателен')
  const api = state.api
  const st = await api.fs.stat(p)
  if (!st.exists) throw new Error('Файл не найден: ' + p)
  const settings = require('../lib/settings')
  const s = await settings.get()
  const editor = require('../lib/ppt/edit')
  const res = await editor.applyOps(p, ops, { keepVersions: s.historyKeep })

  const st2 = await api.fs.stat(p)
  await recent.add({
    path: p,
    kind: 'ppt',
    op: 'edit',
    name: p.split(/[\\/]/).pop(),
    size: st2.size,
    stats: { slides: res.slideCount },
  })

  const lines = []
  if (!res.changed) lines.push('Изменений нет — файл не перезаписан.')
  for (const a of res.applied) lines.push('• ' + a)
  for (const w of res.warnings) lines.push('⚠ ' + w)
  lines.push('Слайдов: ' + res.slideCount)
  if (res.version) lines.push('Версия презентации: ' + res.version + (res.backup ? ' (предыдущая — в истории: ' + res.backup.id + ')' : ''))
  return lines.join('\n')
}

function mapSlideOps(ops) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops: массив операций обязателен')
  return ops.map(o => {
    const a = String(o && o.action || '')
    if (a === 'duplicate') return { op: 'duplicate_slide', slide: o.slide }
    if (a === 'add') return { op: 'add_slide', ...(o.after != null ? { after: o.after } : {}), ...(o.layout !== undefined ? { layout: o.layout } : {}), ...(o.title !== undefined ? { title: o.title } : {}), ...(o.body !== undefined ? { body: o.body } : {}) }
    if (a === 'delete') return { op: 'delete_slide', slide: o.slide }
    if (a === 'move') return { op: 'move_slide', slide: o.slide, to: o.to }
    if (a === 'hide') return { op: 'hide_slide', slide: o.slide, ...(o.hidden !== undefined ? { hidden: o.hidden } : {}) }
    if (a === 'transition') return { op: 'set_transition', ...(o.slide != null ? { slide: o.slide } : {}), transition: o.transition }
    throw new Error('ppt_slide: неизвестное action "' + a + '" (duplicate | add | delete | move | hide | transition)')
  })
}

function mapTextOps(ops) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops: массив операций обязателен')
  return ops.map(o => {
    const a = String(o && o.action || '')
    if (a === 'findReplace') return { op: 'find_replace', find: o.find, replace: o.replace == null ? '' : o.replace, ...(o.slide != null ? { slide: o.slide } : {}) }
    if (a === 'setText') return { op: 'set_text', slide: o.slide, ...(o.shape ? { shape: o.shape } : {}), text: o.text }
    if (a === 'setNotes') return { op: 'set_notes', slide: o.slide, notes: o.notes }
    throw new Error('ppt_text: неизвестное action "' + a + '" (findReplace | setText | setNotes)')
  })
}

function mapObjectOps(ops) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops: массив операций обязателен')
  return ops.map(o => {
    const a = String(o && o.action || '')
    if (a === 'move') {
      const op = { op: 'set_shape_position', shape: o.shape }
      for (const k of ['x', 'y', 'w', 'h']) if (o[k] !== undefined) op[k] = o[k]
      return op
    }
    if (a === 'background') return { op: 'set_background', ...(o.slide != null ? { slide: o.slide } : {}), color: o.color }
    throw new Error('ppt_object: неизвестное action "' + a + '" (move | background)')
  })
}

function registerPptEditTools(syntee) {
  registry.defineGroup('ppt_edit', 'Правка существующей .pptx: слайды, текст, объекты (оформление сохраняется)', [
    {
      name: 'ppt_slide',
      description: 'Manage slides of an existing .pptx (1-based slide numbers in presentation order). ops: [{action:"duplicate", slide}, {action:"add", after?, layout?:"title"|"titleAndContent"|"sectionHeader", title?, body?}, {action:"delete", slide}, {action:"move", slide, to} (to = final position), {action:"hide", slide, hidden?}, {action:"transition", slide?, transition:{type:"fade"|"push"|"wipe"|"zoom"|…, dir?, advanceAfterMs?}}]. Duplicated slides keep layout, images and charts; add uses the presentation layout so new slides match the design.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .pptx' },
          ops: {
            type: 'array',
            description: 'Slide operations, e.g. [{action:"duplicate", slide:3}, {action:"move", slide:5, to:2}]',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['duplicate', 'add', 'delete', 'move', 'hide', 'transition'] },
                slide: { type: 'integer', description: 'Slide number (1-based)' },
                to: { type: 'integer', description: 'move: final 1-based position' },
                after: { type: 'integer', description: 'add: insert after this slide (default — at the end)' },
                layout: { type: 'string', enum: ['title', 'titleAndContent', 'sectionHeader'], description: 'add: layout type (default: auto)' },
                title: { type: 'string', description: 'add: slide title' },
                body: { type: 'string', description: 'add: body text (bullets separated by \\n)' },
                hidden: { type: 'boolean', description: 'hide: true (default) hides the slide' },
                transition: { type: 'object', description: 'transition: {type, dir?, spd?, advanceAfterMs?}' },
              },
              required: ['action'],
            },
          },
        },
        required: ['path', 'ops'],
      },
      handler: async args => runPpt(args.path, mapSlideOps(args.ops)),
      requiresApproval: true,
    },
    {
      name: 'ppt_text',
      description: 'Edit text of an existing .pptx keeping its formatting. ops: {action:"findReplace", find, replace, slide?} — finds text even when PowerPoint split it into several runs, keeps each run\'s formatting, without slide = all slides + notes; {action:"setText", slide, shape?, text} — replace a shape\'s text (shape id from ppt_read, e.g. s3-2-ab12; without shape — the largest text body); {action:"setNotes", slide, notes} — speaker notes ("\\n" starts a new paragraph).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .pptx' },
          ops: {
            type: 'array',
            description: 'Text operations, e.g. [{action:"findReplace", find:"2024", replace:"2025"}, {action:"setText", slide:1, shape:"s1-2-ab12", text:"Новый заголовок"}]',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['findReplace', 'setText', 'setNotes'] },
                find: { type: 'string' }, replace: { type: 'string' },
                slide: { type: 'integer', description: 'Slide number (1-based); optional for findReplace' },
                shape: { type: 'string', description: 'Shape id from ppt_read (s3-2-ab12)' },
                text: { type: 'string', description: 'setText: new text' },
                notes: { type: 'string', description: 'setNotes: speaker notes' },
              },
              required: ['action'],
            },
          },
        },
        required: ['path', 'ops'],
      },
      handler: async args => runPpt(args.path, mapTextOps(args.ops)),
      requiresApproval: true,
    },
    {
      name: 'ppt_object',
      description: 'Move/resize or recolour objects of an existing .pptx. ops: {action:"move", shape, x?, y?, w?, h?} — position and size in inches (shape id from ppt_read, e.g. s3-2-ab12); {action:"background", slide?, color} — solid slide background ("RRGGBB"), without slide = all slides.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .pptx' },
          ops: {
            type: 'array',
            description: 'Object operations, e.g. [{action:"move", shape:"s4-3-1a2b", x:1, y:1.5, w:8, h:2}, {action:"background", slide:1, color:"1A1A2E"}]',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['move', 'background'] },
                shape: { type: 'string', description: 'Shape id from ppt_read' },
                x: { type: 'number', description: 'Left position, inches' },
                y: { type: 'number', description: 'Top position, inches' },
                w: { type: 'number', description: 'Width, inches' },
                h: { type: 'number', description: 'Height, inches' },
                slide: { type: 'integer', description: 'background: slide number (default all slides)' },
                color: { type: 'string', description: 'background: RRGGBB' },
              },
              required: ['action'],
            },
          },
        },
        required: ['path', 'ops'],
      },
      handler: async args => runPpt(args.path, mapObjectOps(args.ops)),
      requiresApproval: true,
    },
  ])
}

module.exports = { registerPptEditTools, runPpt, mapSlideOps, mapTextOps, mapObjectOps }

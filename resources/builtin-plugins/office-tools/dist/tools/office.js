// office — базовые тулы Office Tools 2.0: загрузчик групп, справка,
// история версий и проверки. Это «ядро» — оно есть всегда; остальные тулы
// (правка Word/Excel/PPT, конвертация, шаблоны) подключаются через office_tools.

const fs = require('fs')
const os = require('os')
const path = require('path')
const state = require('../state')
const registry = require('./registry')

// ── Справка ───────────────────────────────────────────────────────────────

const HELP = {
  overview: `Office Tools 2.0 — работа с .docx / .xlsx / .pptx.

Создание и правка — разные процессы:
• Создать документ с нуля: word_create / excel_create / ppt_create (спека JSON).
• Изменить существующий: сначала прочитай адресуемые id (word_read / excel_read / ppt_read),
  затем загрузи группу правок (office_tools {load:["word_edit"]}) и правь точечно —
  остальной документ не пересобирается, оформление, стили, формулы, диаграммы,
  колонтитулы остаются нетронутыми.

id блоков: вида "p12-3f9a" (абзац), "tbl3-77c1" (таблица), "s5-2-ab12" (объект слайда).
Они привязаны к версии файла. Если файл изменился после чтения (например, пользователь
поправил его в Word), плагин остановит правку и попросит перечитать — не правь вслепую.
Любое успешное word_read (в любом режиме) фиксирует версию файла: перечитал → снова можно править.

Безопасность:
• Перед каждой записью оригинал сохраняется в историю версий. Откат: office_history + office_restore.
• Если операция ничего не изменила (например, replace не нашёл текст), файл НЕ перезаписывается.
• Запись атомарная: файл либо заменяется целиком, либо остаётся прежним.
• Результат проверяется ДО записи (валидация XML/пакета/значений) и ПОСЛЕ: собранный, но
  непригодный для Word файл (например HEX в w:highlight) не попадёт на диск — придёт понятная
  ошибка с указанием места в спеке/части пакета.
• Формулы читаются как LaTeX (word_read: mathText / runs[].math), а не «x=-b±b2-4ac2a».

Группы тулов (подключаются через office_tools {load:[...]}):
word_edit, excel_edit, ppt_edit, convert, templates, check.

Частые сценарии:
1) Исправить текст/ошибки в Word: word_read (outline/blocks) → office_tools {load:["word_edit"]} → word_replace.
2) Добавить абзац/таблицу/формулу: word_read → word_insert (блоки спеки).
3) Поправить ячейки Excel, не ломая оформление: excel_read → excel_cells / excel_format.
4) Поправить слайд: ppt_read → ppt_text / ppt_slide / ppt_object.
5) Проверить вёрстку перед сдачей: office_check.
Документация по теме: office_help {topic: "word_edit" | "word_blocks" | "word_spec" | "excel_edit" | "excel_spec" | "ppt_edit" | "ppt_spec" | "checks" | "history" | "engine"}.`,

  word_edit: `# Правка существующего .docx (группа word_edit)

Инструменты:
• word_replace {path, edits:[{find, replace, in?, all?, expected?}]} — замена текста.
  Находит текст и внутри абзацев, разбитых на несколько runs (Word режет строку при смене
  оформления), сохраняет оформление. "in" — id абзаца/таблицы, ограничить замену им.
  "expected" — сколько замен ожидается: если не совпало, правка не применяется (защита от
  массовой порчи текста). "all":false — только первое вхождение.
• word_insert {path, after?|before?|at?, blocks:[…]} — вставка новых блоков (формат: topic word_blocks).
  after/before — id соседнего блока; at:"end"|"start" — в начало/конец документа.
• word_delete {path, targets:[id, …]} — удалить блоки.
• word_format {path, targets?|all?, alignment?, indent?, spacing?, pStyle?, keepNext?,
   pageBreakBefore?, textStyle?} — свойства абзацев. textStyle применяется ко всем фрагментам.
• word_style_text {path, target, find, style, all?} — выделить фрагмент внутри абзаца
  (bold/italic/underline/strike/size/font/color/highlight/super/subscript).
• word_table {path, target, action:"add_row"|"delete_row"|"set_cell"|"merge", …} — таблицы.
  target — id таблицы (tbl3-77c1); add_row {cells:["…"], at?}; delete_row {row};
  set_cell {row, col, text} (нумерация с 0); merge {range:"A1:B2"} (A1 — левая верхняя ячейка).
• word_layout {path, page?, header?, footer?, watermark?, typography?} — страница
  (size/orientation/margins/columns/differentFirstPage), колонтитулы (text/pageNumber),
  водяной знак (watermark:false — удалить), типографика (firstLineIndent, smartBreaks).

Правила:
• id берутся из word_read (mode outline/blocks/search/block). После правки id изменённого блока
  меняется — в пределах одного пакета это отслеживается автоматически, в следующем вызове
  перечитай документ.
• Единицы: indent/spacing — twips (567 = 1 см, 20 = 1 пт), size — half-points (24 = 12pt),
  margins — см.
• Если замена не нашла текст в теле документа, проверь колонтитулы/сноски: для них есть
  office_find_replace (через установленный Word) — группа convert.`,

  word_blocks: `# Блоки для word_insert (и spec.content у word_create)

{ "type": "paragraph", "text": "…", "alignment": "left|center|right|justify",
  "indent": { "firstLine": 720 }, "spacing": { "before": 120, "after": 120, "line": 276 },
  "style": { "bold": true, "italic": true, "size": 24, "font": "Times New Roman", "color": "333333" } }
{ "type": "paragraph", "runs": [ { "text": "обычный " }, { "text": "жирный", "bold": true } ] }
{ "type": "heading", "level": 1, "text": "Заголовок" }
{ "type": "list", "ordered": true, "items": [ "пункт", { "text": "вложенный", "level": 1 } ] }
{ "type": "table", "header": true, "rows": [ [ { "text": "A" }, { "text": "B" } ], [ "1", "2" ] ] }
{ "type": "image", "path": "C:/abs/pic.png", "width": 400, "height": 300, "alignment": "center" }
{ "type": "math", "latex": "\\\\frac{a}{b}", "display": true }
{ "type": "hyperlink", "text": "сайт", "url": "https://example.com" }
{ "type": "pageBreak" }   { "type": "hr" }   { "type": "toc", "title": "Содержание", "levels": 3 }

Полный список (стили таблиц, объединение ячеек, сноски, титульная страница, закладки) —
office_help {topic:"word_spec"}.`,

  excel_edit: `# Правка существующего .xlsx (группа excel_edit)

Ячейки правятся прямо в XML листа: стиль, числовой формат, комментарий, соседние ячейки,
диаграммы, картинки, именованные диапазоны и кэш формул сохраняются.

• excel_cells {path, sheet?, set?:[{ref, value?, formula?, numFmt?, style?}], clear?:{range, style?},
   findReplace?:{find, replace, all?, formulas?}, comment?:{ref, text}, removeComment?:{ref}}
   set: ref — "B5" или диапазон "B5:B7"; value — число/строка/true/false; formula — "SUM(B2:B4)"
   (без "="); numFmt — "0.00" / "#,##0 ₽" / "dd.mm.yyyy"; style — как в excel_format.
   clear: {range:"A2:C10"}, style:true — очищать и оформление тоже.
• excel_format {path, sheet?, cells?:[{range|ref, font?:{bold, italic, size, name, color, underline},
   fill?, numFmt?, align?:{horizontal, vertical, wrapText}, border?:{left|right|top|bottom}}],
   merge?/unmerge?:["A1:B1"], freeze?:"A2"|false, columnWidth?:{[...]:number}|{col, width},
   rowHeight?:{row, height}, hide?:{rows?, cols?}, show?:{rows?, cols?}, tabColor?:{sheet, color}}
• excel_structure {path, …} — операции, меняющие структуру книги (пересборка листов через exceljs):
   addSheet {name}, deleteSheet {name}, renameSheet {name, to}, insertRows {sheet, at, count},
   deleteRows {sheet, at, count}, insertColumns {sheet, at, count}, deleteColumns {sheet, at, count},
   sort {sheet, range, byColumn, ascending}, autoFilter {sheet, range}, copyRange {sheet, from, to},
   protect {sheet, password?, options?}, recalc:true (пересчёт через установленный Excel, COM).
   ВАЖНО: если в книге есть диаграммы/рисунки/сводные таблицы/таблицы, структурная операция
   откажется работать (strict) и перечислит, что было бы потеряно. Выход: recalc через Excel,
   либо подтвердить потерю (параметр allowLossy:true), либо excel_create заново.

Единицы: row/col в операциях структуры — 1-based, ref/range — как в Excel.
Цвета: "RRGGBB" или "AARRGGBB".`,

  ppt_edit: `# Правка существующей .pptx (группа ppt_edit)

Правки идут в XML слайдов: оформление, макеты, диаграммы, картинки, переходы сохраняются.

• ppt_slide {path, ops:[…]} — слайды: duplicate {slide}, add {after?, layout?, title?, body?},
   delete {slide}, move {slide, to} (to — итоговая позиция), hide {slide, hidden?},
   transition {slide?, transition:{type, dir?, advanceAfterMs?}}.
• ppt_text {path, ops:[…]} — текст: findReplace {find, replace, slide?} (находит фразу, даже если
   она разбита на несколько runs; сохраняет оформление), setText {slide, shape?, text},
   setNotes {slide, notes} ("\\n" — новый абзац).
• ppt_object {path, ops:[…]} — объекты: move {shape, x?, y?, w?, h?} (дюймы), background {slide?, color}.
Проверка вёрстки (выход за границы, наложения, переполнение текста, пустые слайды) — office_check {path}.

id объектов берутся из ppt_read (mode slides/full): вид "s3-2-ab12".
Номера слайдов — 1-based в порядке презентации.`,

  checks: `# office_check — проверки перед сдачей

office_check {path, fix?:false, dryRun?:false, only?:[ids], probe?:false} → находки со severity error/warn/info.
Word: пустые абзацы подряд/в конце (не внутри полей TOC/PAGEREF/SEQ и не служебные),
пропущенные уровни заголовков, абзацы без красной строки (центр/право, висячий отступ,
списки и подписи-по-центру не считаются дефектом), поля не по ГОСТ (3/1.5/2/2 см),
рисунки без alt-текста, заглушки (TODO / ____), нет оглавления при ≥5 заголовках.
Excel: ошибки формул (#REF!/#DIV/0!/#NAME?/#VALUE!/#N/A/#NUM!), именованные диапазоны с #REF!,
пустые листы.
PowerPoint: объекты за границей слайда, наложения объектов, переполнение текста (оценка),
пустые слайды.

fix:true — БЕЗОПАСНЫЕ точечные автоисправления и ПОВТОРНАЯ проверка (в ответе before/after):
• Word: в каждой серии пустых абзацев удаляются лишние (первый остаётся); абзацы с sectPr,
  поля, разрывы, рисунки и служебные разделители таблиц не трогаются. Красная строка
  1.25 см ставится ТОЛЬКО абзацам из находки (центр/право, висячий отступ, списки, поля
  и абзацы внутри полей пропускаются). Поля страницы → ГОСТ.
• PowerPoint: объекты за границей сдвигаются И уменьшаются в размер слайда.
Excel не автоисправляется — только отчёт.

dryRun:true — показать план правок (plan) без изменения файла.
only:["empty_paragraphs","margins_gost"] — чинить только указанные виды находок.
probe:true (только .docx) — дополнительно открыть документ реальным Microsoft Word (COM,
read-only) и подтвердить, что он не повреждён; нужен установленный Office.`,

  history: `# История версий

Перед каждой записью Office Tools сохраняет копию файла.
• office_history {path} — список версий (новые сверху): id, дата, размер.
• office_history {path, action:"diff", version} — сравнить текущий файл с версией (для .docx).
• office_restore {path, version} — откатить файл к версии (текущее состояние тоже попадёт в историю).
Хранятся последние 10 версий (настройка historyKeep).`,

  engine: `# Движок правок

• OOXML (по умолчанию) — прямая правка XML внутри пакета: без установленного Office, быстро,
  форматирование не теряется.
• COM (установленный Word/Excel/PowerPoint) — для того, что OOXML не умеет: пересчёт формул
  Excel (excel_structure recalc), обновление полей/TOC Word (office_update_fields), экспорт PDF,
  замена текста в колонтитулах/сносках (office_find_replace), диаграммы Excel (excel_chart).
Универсальной «пересборки» при правке нет: если операция не поддерживается точечно, плагин
сообщает об этом, а не пересоздаёт документ молча.`,
}

const TOPICS = Object.keys(HELP)

function helpText(topic) {
  const t = String(topic || 'overview').toLowerCase()
  if (t === 'word_spec') return require('../lib/word/specDoc').specDoc()
  if (t === 'excel_spec') return require('../lib/excel/specDoc').specDoc()
  if (t === 'ppt_spec') return require('../lib/ppt/specDoc').specDoc()
  if (HELP[t]) return HELP[t]
  return 'Неизвестная тема "' + topic + '". Доступно: ' + [...TOPICS, 'word_spec', 'excel_spec', 'ppt_spec'].join(', ')
}

// ── Загрузчик групп ───────────────────────────────────────────────────────

async function officeTools(args) {
  const api = state.api
  const added = []
  const removed = []
  const errors = []
  const load = Array.isArray(args && args.load) ? args.load : []
  const unload = Array.isArray(args && args.unload) ? args.unload : []
  for (const name of load) {
    try { added.push(...registry.registerGroup(api, String(name))) } catch (e) { errors.push(e.message) }
  }
  for (const name of unload) {
    try { removed.push(...registry.unregisterGroup(api, String(name))) } catch (e) { errors.push(e.message) }
  }
  if (added.length || removed.length) await registry.persistLoaded(api)
  const groups = registry.overview()
  return JSON.stringify({
    ...(added.length ? { added_tools: added, next_step: 'Схемы этих тулов доступны со следующего ответа — вызывай их напрямую по имени.' } : {}),
    ...(removed.length ? { removed_tools: removed } : {}),
    ...(errors.length ? { errors } : {}),
    groups: groups.map(g => ({ name: g.name, description: g.description, tools: g.tools, loaded: g.loaded })),
  }, null, 1)
}

// ── История версий ────────────────────────────────────────────────────────

function fmtSize(n) {
  return n > 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' МБ' : Math.max(1, Math.round(n / 1024)) + ' КБ'
}

async function officeHistory(args) {
  const p = args && args.path
  if (!p) throw new Error('path обязателен')
  if (!fs.existsSync(p)) throw new Error('Файл не найден: ' + p)
  const history = require('../lib/core/history')
  const safefile = require('../lib/core/safefile')
  const action = String((args && args.action) || 'list')
  const versions = history.list(p)
  if (action === 'list') {
    return JSON.stringify({
      path: p,
      currentVersion: safefile.versionOf(fs.readFileSync(p)),
      versions: versions.map(v => ({ id: v.id, at: v.at, size: fmtSize(v.size) })),
      ...(versions.length ? {} : { note: 'История пуста — файл ещё не правился Office Tools (или папка истории недоступна)' }),
    }, null, 1)
  }
  if (action === 'diff') {
    if (!args.version) throw new Error('diff: нужен version (id из списка версий)')
    if (safefile.kindOf(p) !== 'docx') throw new Error('diff поддерживается только для .docx')
    const buf = history.read(p, args.version)
    const tmp = path.join(os.tmpdir(), 'office-tools-diff-' + Date.now() + '.docx')
    fs.writeFileSync(tmp, buf)
    try {
      const { compareDocuments } = require('../lib/word/compare')
      const res = await compareDocuments(tmp, p, { mode: 'blocks' })
      const lines = [res.summary]
      for (const d of res.details.slice(0, 40)) {
        const mark = d.kind === 'added' ? '+' : d.kind === 'removed' ? '−' : '~'
        lines.push(mark + ' ' + String(d.kind === 'changed' ? (d.oldText || '') + ' → ' + (d.newText || '') : (d.newText || d.oldText || '')).slice(0, 140))
      }
      if (res.details.length > 40) lines.push('… и ещё ' + (res.details.length - 40) + ' изменений')
      return lines.join('\n')
    } finally {
      try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    }
  }
  throw new Error('office_history: action = list | diff')
}

async function officeRestore(args) {
  const p = args && args.path
  if (!p) throw new Error('path обязателен')
  if (!args.version) throw new Error('version обязателен (id из office_history)')
  const history = require('../lib/core/history')
  const safefile = require('../lib/core/safefile')
  const docstate = require('../lib/core/docstate')
  const buf = history.read(p, String(args.version))
  const res = safefile.commit(p, buf, { keepVersions: args.keepVersions })
  await docstate.forget(p)
  return 'Файл восстановлен из версии ' + args.version + ': ' + p +
    '\nТекущее состояние сохранено в историю как ' + (res.backup ? res.backup.id : '—') +
    '\nПеречитай документ перед следующими правками (id изменились).'
}

async function officeCheck(args) {
  const p = args && args.path
  if (!p) throw new Error('path обязателен')
  if (!fs.existsSync(p)) throw new Error('Файл не найден: ' + p)
  const { checkFile } = require('../lib/checks')
  const only = Array.isArray(args.only) ? args.only.map(String) : undefined
  const res = await checkFile(p, {
    fix: args.fix === true,
    dryRun: args.dryRun === true,
    ...(only && only.length ? { only } : {}),
  })
  const out = { ...res }
  if (!out.findings.length) out.note = 'Замечаний нет'
  // L4-проверка: реально открыть документ в Microsoft Word (COM, read-only).
  // Опционально — требует установленного Office и лишний Word-процесс.
  if (args.probe === true && /\.docx$/i.test(String(p))) {
    try {
      const com = require('../lib/com/word')
      await com.probe(p)
      out.probe = 'Word открыл документ без ошибок (COM, только чтение)'
    } catch (e) {
      const item = { error: e.message }
      out.findings = [...(out.findings || []), {
        id: 'word_open_failed', severity: 'error', count: 1, items: [item],
        title: 'Microsoft Word не смог открыть документ',
      }]
      out.summary = { ...(out.summary || {}), errors: ((out.summary && out.summary.errors) || 0) + 1, findings: ((out.summary && out.summary.findings) || 0) + 1 }
      out.probe = 'Word НЕ открыл документ: ' + e.message
    }
  }
  return JSON.stringify(out, null, 1)
}

// ── Регистрация ───────────────────────────────────────────────────────────

function registerOfficeTools(syntee) {
  registry.defineCore([
    {
      name: 'office_tools',
      description: 'Tool loader for the Office plugin. Without arguments returns the list of tool groups (name, description, tools, loaded). Pass {"load":["word_edit"]} to enable a group for the next responses, {"unload":[...]} to disable. Groups: word_edit, excel_edit, ppt_edit, convert, templates, check. Load a group only when the task needs it.',
      parameters: {
        type: 'object',
        properties: {
          load: { type: 'array', items: { type: 'string' }, description: 'Group names to enable (word_edit, excel_edit, ppt_edit, convert, templates, check)' },
          unload: { type: 'array', items: { type: 'string' }, description: 'Group names to disable' },
        },
      },
      handler: officeTools,
    },
    {
      name: 'office_help',
      description: 'Reference for the Office plugin. Topics: overview (how to edit existing documents safely), word_edit, word_blocks, word_spec, excel_edit, excel_spec, ppt_edit, ppt_spec, checks, history, engine. Read word_blocks/word_spec before inserting or creating content, and *_edit before editing.',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'overview | word_edit | word_blocks | word_spec | excel_edit | excel_spec | ppt_edit | ppt_spec | checks | history | engine', enum: [...TOPICS, 'word_spec', 'excel_spec', 'ppt_spec'] },
        },
        required: ['topic'],
      },
      handler: async ({ topic }) => helpText(topic),
    },
    {
      name: 'office_history',
      description: 'Version history of a document. Every edit saves the previous version first. action "list" (default) returns saved versions; action "diff" with version compares the current .docx with that version. Read-only.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path' },
          action: { type: 'string', enum: ['list', 'diff'], description: 'list (default) or diff' },
          version: { type: 'string', description: 'Version id (needed for diff)' },
        },
        required: ['path'],
      },
      handler: officeHistory,
    },
    {
      name: 'office_restore',
      description: 'Restore a document from a saved version (see office_history list). The current state is saved to history too, so restoring is reversible. Afterwards the document must be re-read before further edits.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path' },
          version: { type: 'string', description: 'Version id from office_history' },
        },
        required: ['path', 'version'],
      },
      handler: officeRestore,
      requiresApproval: true,
    },
    {
      name: 'office_check',
      description: 'Check document quality/layout: Word (empty paragraphs, skipped heading levels, missing first-line indent, GOST margins, images without alt text, leftover placeholders, missing TOC), Excel (formula errors #REF!/#DIV/0!/#NAME?, broken defined names, empty sheets), PowerPoint (objects off slide, overlapping objects, text overflow, empty slides). fix:true applies SAFE point fixes (only the reported blocks: extra empty paragraphs per run, first-line indent to body paragraphs only, GOST margins, PPT objects moved/resized inside slide) and re-checks the file, returning before/after summaries. dryRun:true returns the plan without touching the file. only:[finding ids] limits which findings get fixed.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to .docx/.xlsx/.pptx' },
          fix: { type: 'boolean', description: 'Apply safe point auto-fixes and re-check the result' },
          dryRun: { type: 'boolean', description: 'Show what fix would change without modifying the file' },
          only: { type: 'array', items: { type: 'string' }, description: 'Finding ids to fix, e.g. ["empty_paragraphs","margins_gost"]' },
          probe: { type: 'boolean', description: 'Word only: also try to open the .docx in real Microsoft Word (COM) to be sure it is not corrupted' },
        },
        required: ['path'],
      },
      handler: officeCheck,
      requiresApproval: false,
    },
  ])
}

module.exports = { registerOfficeTools, HELP, helpText, officeTools, officeHistory, officeRestore, officeCheck }

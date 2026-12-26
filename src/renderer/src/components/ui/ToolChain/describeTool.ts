/**
 * Человекочитаемое описание действий агента.
 *
 * Раньше лента показывала технические имена тулов и первые попавшиеся
 * аргументы (`plugin__office-tools__ppt_read`, `[object Object]`, `true`).
 * Пользователь должен видеть, ЧТО агент сделал («Изменил auth.ts»), а не
 * какую функцию он вызвал. Технические детали остаются в раскрытой карточке
 * (ToolResultRenderer) и в trace вложенных вызовов.
 *
 * Модуль чистый (без React): описания используют ToolChain, TraceRow и
 * группировка одинаковых действий.
 */
import { getToolMeta, parseMcpToolName, parsePluginToolName } from '../../../../../shared/toolMeta'

export type ActivityKind =
  | 'read' | 'search' | 'edit' | 'create' | 'command' | 'code' | 'check'
  | 'web' | 'browser' | 'media' | 'agent' | 'chat' | 'plan' | 'memory'
  | 'ext' | 'ask' | 'other'

export interface ActivityDescriptor {
  kind: ActivityKind
  /** Глагол в прошедшем времени: «Изменил», «Прочитал», «Выполнил». */
  verb: string
  /** Тот же глагол в настоящем: «Изменяю», «Читаю», «Выполняю команду».
   *  Показывается, пока действие ещё выполняется, — и меняется на
   *  прошедшее, когда пришёл результат. */
  present: string
  /** Файл-цель (рендерится плашкой FileChip в шапке строки). */
  file?: string
  /** Цель — каталог (для find_files / list_directory). */
  fileIsDir?: boolean
  /** Дополнительные файлы помимо первого (`read_files`). */
  more?: number
  /** Прочие аргументы одной строкой: команда, запрос, URL, промпт. */
  text?: string
  /** text — код/команда/путь: рендерим моноширинно. */
  textMono?: boolean
  /** Сервис действия: «Office», имя MCP-сервера. */
  service?: string
  icon: string
  color: string
  /** Полное человекочитаемое название (tooltip, доступность). */
  label: string
}

/** Русская форма множественного числа по числу. */
export function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few
  return many
}

/** Значение аргумента как строка — без «[object Object]». */
export function argText(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    return value.map(v => argText(v)).filter(Boolean).join(', ')
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return ''
    }
  }
  return String(value)
}

function truncateText(s: string, n = 110): string {
  const clean = s.replace(/\s+/g, ' ').trim()
  return clean.length > n ? clean.slice(0, n) + '…' : clean
}

/** Путь из аргументов: одиночный path/file_path/filePath или список paths. */
function pickPath(a: Record<string, unknown>): { file?: string; more?: number } {
  const single = a.path ?? a.file_path ?? a.filePath ?? a.file ?? a.target
  if (typeof single === 'string' && single) return { file: single }
  const list = Array.isArray(a.paths) ? a.paths : null
  if (list) {
    const files = list.filter((x): x is string => typeof x === 'string' && !!x)
    if (files.length > 0) return { file: files[0], more: Math.max(0, files.length - 1) }
  }
  return {}
}

/** «office-tools» → «Office», «my_mcp_server» → «My mcp server». */
function humanizeService(id: string): string {
  const clean = id.replace(/[-_]+/g, ' ').trim()
  if (!clean) return id
  return clean.charAt(0).toUpperCase() + clean.slice(1)
}

/** `create_issue` → «create issue» — для неизвестных плагинных/MCP-тулов. */
function humanizeToolName(name: string): string {
  return name.replace(/[_-]+/g, ' ').trim()
}

/**
 * Человекочитаемые описания операций плагина Office Tools. Плагин отдаёт
 * технические имена (ppt_slide, word_replace), которые в чате выглядели как
 * внутренности программы.
 */
const PLUGIN_PHRASES: Record<string, { verb: string; kind: ActivityKind }> = {
  // Office Tools — Word
  word_read: { verb: 'Прочитал документ', kind: 'read' },
  word_create: { verb: 'Создал документ', kind: 'create' },
  word_replace: { verb: 'Изменил текст документа', kind: 'edit' },
  word_insert: { verb: 'Добавил блок в документ', kind: 'edit' },
  word_delete: { verb: 'Удалил блок документа', kind: 'edit' },
  word_format: { verb: 'Изменил оформление документа', kind: 'edit' },
  word_style_text: { verb: 'Выделил текст в документе', kind: 'edit' },
  word_table: { verb: 'Изменил таблицу документа', kind: 'edit' },
  word_layout: { verb: 'Изменил макет документа', kind: 'edit' },
  word_export_pdf: { verb: 'Экспортировал документ в PDF', kind: 'create' },
  // Office Tools — Excel
  excel_read: { verb: 'Прочитал таблицу', kind: 'read' },
  excel_create: { verb: 'Создал таблицу', kind: 'create' },
  excel_cells: { verb: 'Изменил ячейки', kind: 'edit' },
  excel_format: { verb: 'Изменил оформление таблицы', kind: 'edit' },
  excel_structure: { verb: 'Изменил структуру таблицы', kind: 'edit' },
  excel_chart: { verb: 'Добавил диаграмму', kind: 'create' },
  // Office Tools — PowerPoint
  ppt_read: { verb: 'Прочитал презентацию', kind: 'read' },
  ppt_create: { verb: 'Создал презентацию', kind: 'create' },
  ppt_text: { verb: 'Изменил текст на слайдах', kind: 'edit' },
  ppt_slide: { verb: 'Изменил слайды', kind: 'edit' },
  ppt_object: { verb: 'Изменил объекты слайда', kind: 'edit' },
  ppt_export_pdf: { verb: 'Экспортировал презентацию в PDF', kind: 'create' },
  // Office Tools — общее
  office_help: { verb: 'Изучил справку Office', kind: 'read' },
  office_tools: { verb: 'Подготовил инструменты Office', kind: 'read' },
  office_check: { verb: 'Проверил оформление документа', kind: 'check' },
  office_history: { verb: 'Посмотрел историю версий', kind: 'read' },
  office_restore: { verb: 'Откатил версию документа', kind: 'edit' },
  office_convert: { verb: 'Конвертировал документ', kind: 'create' },
  office_open: { verb: 'Открыл документ', kind: 'read' },
  office_save_as: { verb: 'Сохранил в другом формате', kind: 'create' },
  office_export_pdf: { verb: 'Экспортировал в PDF', kind: 'create' },
  office_find_replace: { verb: 'Заменил текст в документе', kind: 'edit' },
  office_accept_changes: { verb: 'Принял правки', kind: 'edit' },
  office_reject_changes: { verb: 'Отклонил правки', kind: 'edit' },
  office_update_fields: { verb: 'Обновил поля документа', kind: 'edit' },
}

/** Правила для незнакомых плагинных тулов — по ключевому слову в имени. */
const PLUGIN_VERB_RULES: Array<{ re: RegExp; verb: string; kind: ActivityKind }> = [
  { re: /(^|_)(read|get|show|list|fetch|search|find|query|inspect)(_|$)/, verb: 'Прочитал данные', kind: 'read' },
  { re: /(^|_)(create|add|new|insert|post|send|publish)(_|$)/, verb: 'Создал', kind: 'create' },
  { re: /(^|_)(update|edit|set|patch|replace|move|rename|write|delete|remove)(_|$)/, verb: 'Изменил', kind: 'edit' },
  { re: /(^|_)(check|validate|lint|verify|test)(_|$)/, verb: 'Проверил', kind: 'check' },
  { re: /(^|_)(export|convert|save|download)(_|$)/, verb: 'Экспортировал', kind: 'create' },
]

const VERB_WORD: Record<string, string> = {
  read_file: 'Прочитал',
}

/**
 * Настоящее время для каждого глагола ленты. Пока инструмент работает,
 * строка читается как «Выполняю команду npm run build», а после ответа —
 * «Выполнил команду npm run build». Точные формы (а не общий морфологический
 * суффикс) — чтобы не рождались «выполняю» из «выполнил» криво.
 */
const PRESENT_FORMS: Record<string, string> = {
  'Прочитал': 'Читаю',
  'Просмотрел папку': 'Просматриваю папку',
  'Искал файлы': 'Ищу файлы',
  'Искал в коде': 'Ищу в коде',
  'Искал в файлах проекта': 'Ищу в файлах проекта',
  'Изучил структуру проекта': 'Изучаю структуру проекта',
  'Прочитал структуру файла': 'Читаю структуру файла',
  'Изменил': 'Изменяю',
  'Записал': 'Записываю',
  'Выполнил команду': 'Выполняю команду',
  'Выполнил скрипт': 'Выполняю скрипт',
  'Проверил типы и линтер': 'Проверяю типы и линтер',
  'Искал в интернете': 'Ищу в интернете',
  'Открыл страницу': 'Открываю страницу',
  'Искал изображения': 'Ищу изображения',
  'Сгенерировал изображение': 'Создаю изображение',
  'Проанализировал изображение': 'Анализирую изображение',
  'Проанализировал видео': 'Анализирую видео',
  'Проанализировал аудио': 'Анализирую аудио',
  'Делегировал задачу': 'Делегирую задачу',
  'Проверил сабагентов': 'Проверяю сабагентов',
  'Работал с чатами': 'Работаю с чатами',
  'Прочитал прикреплённый чат': 'Читаю прикреплённый чат',
  'Прочитал основной чат': 'Читаю основной чат',
  'Обновил план': 'Обновляю план',
  'Обновил заметки чата': 'Обновляю заметки чата',
  'Сохранил в память': 'Сохраняю в память',
  'Искал в памяти': 'Ищу в памяти',
  'Искал расширения': 'Ищу расширения',
  'Загрузил навык': 'Загружаю навык',
  'Искал MCP-инструменты': 'Ищу MCP-инструменты',
  'Запросил доступ': 'Запрашиваю доступ',
  'Спросил пользователя': 'Спрашиваю пользователя',
  'Проверил результат': 'Проверяю результат',
  // Браузер
  'Открыл страницу в браузере': 'Открываю страницу в браузере',
  'Снял снимок страницы': 'Делаю снимок страницы',
  'Кликнул на странице': 'Кликаю на странице',
  'Ввёл текст на странице': 'Ввожу текст на странице',
  'Нажал клавишу': 'Нажимаю клавишу',
  'Прокрутил страницу': 'Прокручиваю страницу',
  'Сделал скриншот': 'Делаю скриншот',
  'Вернулся назад': 'Возвращаюсь назад',
  'Перешёл вперёд': 'Перехожу вперёд',
  'Перезагрузил страницу': 'Перезагружаю страницу',
  'Посмотрел список вкладок': 'Смотрю список вкладок',
  'Открыл вкладку': 'Открываю вкладку',
  'Переключил вкладку': 'Переключаю вкладку',
  'Закрыл вкладку': 'Закрываю вкладку',
  'Подождал страницу': 'Жду загрузку страницы',
  'Действие в браузере': 'Работаю в браузере',
  // Office Tools
  'Прочитал документ': 'Читаю документ',
  'Создал документ': 'Создаю документ',
  'Изменил текст документа': 'Изменяю текст документа',
  'Добавил блок в документ': 'Добавляю блок в документ',
  'Удалил блок документа': 'Удаляю блок документа',
  'Изменил оформление документа': 'Изменяю оформление документа',
  'Выделил текст в документе': 'Выделяю текст в документе',
  'Изменил таблицу документа': 'Изменяю таблицу документа',
  'Изменил макет документа': 'Изменяю макет документа',
  'Экспортировал документ в PDF': 'Экспортирую документ в PDF',
  'Прочитал таблицу': 'Читаю таблицу',
  'Создал таблицу': 'Создаю таблицу',
  'Изменил ячейки': 'Изменяю ячейки',
  'Изменил оформление таблицы': 'Изменяю оформление таблицы',
  'Изменил структуру таблицы': 'Изменяю структуру таблицы',
  'Добавил диаграмму': 'Добавляю диаграмму',
  'Прочитал презентацию': 'Читаю презентацию',
  'Создал презентацию': 'Создаю презентацию',
  'Изменил текст на слайдах': 'Изменяю текст на слайдах',
  'Изменил слайды': 'Изменяю слайды',
  'Изменил объекты слайда': 'Изменяю объекты слайда',
  'Экспортировал презентацию в PDF': 'Экспортирую презентацию в PDF',
  'Изучил справку Office': 'Изучаю справку Office',
  'Подготовил инструменты Office': 'Готовлю инструменты Office',
  'Проверил оформление документа': 'Проверяю оформление документа',
  'Посмотрел историю версий': 'Смотрю историю версий',
  'Откатил версию документа': 'Откатываю версию документа',
  'Конвертировал документ': 'Конвертирую документ',
  'Открыл документ': 'Открываю документ',
  'Сохранил в другом формате': 'Сохраняю в другом формате',
  'Экспортировал в PDF': 'Экспортирую в PDF',
  'Заменил текст в документе': 'Заменяю текст в документе',
  'Принял правки': 'Принимаю правки',
  'Отклонил правки': 'Отклоняю правки',
  'Обновил поля документа': 'Обновляю поля документа',
  // Прочие плагины / MCP
  'Прочитал данные': 'Читаю данные',
  'Создал': 'Создаю',
  'Проверил': 'Проверяю',
  'Экспортировал': 'Экспортирую',
  'Вызвал': 'Вызываю',
  'Выполнил': 'Выполняю',
  'Задал': 'Задаю',
}

/** Настоящее время глагола ленты. Неизвестная форма остаётся как есть —
 *  лучше прошедшее, чем ломаная грамматика. */
export function presentVerb(past: string): string {
  const exact = PRESENT_FORMS[past]
  if (exact) return exact
  // Динамические формы («Задал 3 вопроса») — по первому слову.
  const head = past.split(' ')[0]
  const headPresent = PRESENT_FORMS[head]
  if (headPresent) return past.replace(head, headPresent)
  return past
}

/** Описание действия по имени тула и аргументам. */
export function describeActivity(
  toolName: string | undefined,
  args?: Record<string, unknown> | null,
): ActivityDescriptor {
  const name = toolName ?? ''
  const a = (args ?? {}) as Record<string, unknown>
  const meta = getToolMeta(name)
  const path = pickPath(a)
  const base = { icon: meta.icon, color: meta.color, label: meta.label }

  const d = (
    kind: ActivityKind,
    verb: string,
    extra: Partial<ActivityDescriptor> = {},
  ): ActivityDescriptor => ({ kind, verb, present: presentVerb(verb), ...base, ...extra })

  switch (name) {
    // ── Файлы ──
    case 'read_file':
      return d('read', 'Прочитал', { ...path, label: 'Прочитал файл' })
    case 'read_files':
      return d('read', 'Прочитал', { ...path, label: 'Прочитал файлы' })
    case 'list_directory':
      return d('read', 'Просмотрел папку', {
        file: path.file ?? (typeof a.path === 'string' ? a.path : undefined),
        fileIsDir: true,
        label: 'Просмотрел папку',
      })
    case 'find_files':
      return d('search', 'Искал файлы', {
        text: truncateText(argText(a.pattern ?? a.query ?? a.glob ?? '')),
        textMono: true,
        label: 'Искал файлы',
      })
    case 'search_code':
      return d('search', 'Искал в коде', {
        text: truncateText(argText(a.pattern ?? a.query ?? '')),
        textMono: true,
        label: 'Искал в коде',
      })
    case 'search_code_files':
      return d('search', 'Искал в файлах проекта', { textMono: true })
    case 'project_map': {
      const action = argText(a.action)
      const q = argText(a.query)
      return d('read', 'Изучил структуру проекта', {
        text: truncateText([action, q].filter(Boolean).join(' · ')),
        label: 'Изучил структуру проекта',
      })
    }
    case 'get_file_outline':
      return d('read', 'Прочитал структуру файла', { ...path, label: 'Прочитал структуру файла' })
    case 'edit_file':
      return d('edit', 'Изменил', { ...path, label: 'Изменил файл' })
    case 'write_file':
      return d('create', 'Записал', { ...path, label: 'Записал файл' })

    // ── Команды и код ──
    case 'run_command':
      return d('command', 'Выполнил команду', {
        text: truncateText(argText(a.command), 140),
        textMono: true,
        label: 'Выполнил команду',
      })
    case 'execute_code':
      return d('code', 'Выполнил скрипт', { textMono: true, label: 'Выполнил скрипт' })
    case 'get_diagnostics':
      return d('check', 'Проверил типы и линтер', {
        text: truncateText(argText(a.files ?? a.mode ?? a.path)),
        label: 'Проверил типы и линтер',
      })

    // ── Интернет ──
    case 'search_web':
      return d('web', 'Искал в интернете', {
        text: truncateText(argText(a.query)),
        label: 'Искал в интернете',
      })
    case 'fetch_page':
      return d('web', 'Открыл страницу', {
        text: truncateText(argText(a.url), 90),
        textMono: true,
        label: 'Открыл страницу',
      })
    case 'search_images':
      return d('web', 'Искал изображения', {
        text: truncateText(argText(a.query)),
        label: 'Искал изображения',
      })

    // ── Медиа ──
    case 'generate_image':
      return d('media', 'Сгенерировал изображение', {
        text: truncateText(argText(a.prompt ?? a.description)),
        label: 'Сгенерировал изображение',
      })
    case 'analyze_image':
      return d('media', 'Проанализировал изображение', { ...path, label: 'Проанализировал изображение' })
    case 'analyze_video':
      return d('media', 'Проанализировал видео', { ...path, label: 'Проанализировал видео' })
    case 'analyze_audio':
      return d('media', 'Проанализировал аудио', { ...path, label: 'Проанализировал аудио' })

    // ── Агенты и чаты ──
    case 'spawn_agent':
      return d('agent', 'Делегировал задачу', {
        text: truncateText(argText(a.description ?? a.task), 70),
        label: 'Делегировал задачу',
      })
    case 'get_agent_status':
      return d('agent', 'Проверил сабагентов', { label: 'Проверил сабагентов' })
    case 'manage_chats':
      return d('chat', 'Работал с чатами', { text: truncateText(argText(a.action)), label: 'Работал с чатами' })
    case 'read_chat':
      return d('chat', 'Прочитал прикреплённый чат', { label: 'Прочитал прикреплённый чат' })
    case 'get_main_chat_messages':
      return d('chat', 'Прочитал основной чат', { label: 'Прочитал основной чат' })

    // ── План и память ──
    case 'update_todo': {
      const items = Array.isArray(a.items) ? (a.items as Array<{ status?: string }>) : []
      const done = items.filter(i => i?.status === 'done').length
      return d('plan', 'Обновил план', {
        text: items.length ? `${done} из ${items.length}` : undefined,
        label: 'Обновил план',
      })
    }
    case 'update_working_memory':
      return d('memory', 'Обновил заметки чата', { label: 'Обновил заметки чата' })
    case 'save_memory':
      return d('memory', 'Сохранил в память', { text: truncateText(argText(a.title ?? a.key)), label: 'Сохранил в память' })
    case 'recall_memory':
    case 'recall_context':
      return d('memory', 'Искал в памяти', { text: truncateText(argText(a.query)), label: 'Искал в памяти' })

    // ── Расширения ──
    case 'list_extensions':
      return d('ext', 'Искал расширения', { text: truncateText(argText(a.query)), label: 'Искал расширения' })
    case 'get_skill':
      return d('ext', 'Загрузил навык', { text: truncateText(argText(a.name ?? a.id)), label: 'Загрузил навык' })
    case 'discover_mcp_tools':
      return d('ext', 'Искал MCP-инструменты', { label: 'Искал MCP-инструменты' })
    case 'request_access':
      return d('ask', 'Запросил доступ', { text: truncateText(argText(a.capability)), label: 'Запросил доступ' })

    // ── Вопрос пользователю ──
    case 'ask_user': {
      const questions = Array.isArray(a.questions)
        ? (a.questions as Array<{ question?: string; header?: string }>)
        : []
      const first = questions[0]
      return d('ask', questions.length > 1 ? `Задал ${questions.length} вопроса` : 'Спросил пользователя', {
        text: truncateText(first?.question ?? first?.header ?? ''),
        label: 'Спросил пользователя',
      })
    }

    // ── Служебные шаги агента ──
    case '_error':
      return d('other', 'Остановился из-за ошибки', { label: 'Ошибка выполнения' })
    case '_limit':
      return d('other', 'Достиг лимита шагов', { label: 'Достиг лимита шагов' })
    case '_loop_guard':
      return d('other', 'Прервал повторяющийся цикл', { label: 'Защита от цикла' })
    case '_verification':
      return d('check', 'Проверил результат', { label: 'Проверка результата' })
  }

  // ── Браузер ──
  if (name.startsWith('browser_')) {
    const map: Record<string, string> = {
      browser_navigate: 'Открыл страницу в браузере',
      browser_snapshot: 'Снял снимок страницы',
      browser_click: 'Кликнул на странице',
      browser_type: 'Ввёл текст на странице',
      browser_press_key: 'Нажал клавишу',
      browser_scroll: 'Прокрутил страницу',
      browser_screenshot: 'Сделал скриншот',
      browser_back: 'Вернулся назад',
      browser_forward: 'Перешёл вперёд',
      browser_reload: 'Перезагрузил страницу',
      browser_tabs_list: 'Посмотрел список вкладок',
      browser_tab_new: 'Открыл вкладку',
      browser_tab_select: 'Переключил вкладку',
      browser_tab_close: 'Закрыл вкладку',
      browser_wait: 'Подождал страницу',
    }
    const verb = map[name] ?? 'Действие в браузере'
    const target = name === 'browser_navigate'
      ? argText(a.url)
      : name === 'browser_type'
        ? argText(a.text)
        : name === 'browser_click'
          ? argText(a.selector ?? a.text)
          : name === 'browser_press_key'
            ? argText(a.key)
            : ''
    return d('browser', verb, {
      text: truncateText(target, 80),
      textMono: name === 'browser_navigate',
      label: verb,
    })
  }

  // ── Плагины ──
  const plugin = parsePluginToolName(name)
  if (plugin) {
    const service = humanizeService(plugin.pluginId)
    const phrase = PLUGIN_PHRASES[plugin.tool]
    if (phrase) {
      return d(phrase.kind, phrase.verb, {
        service,
        ...path,
        label: phrase.verb,
      })
    }
    const rule = PLUGIN_VERB_RULES.find(r => r.re.test(plugin.tool))
    return d(rule?.kind ?? 'other', rule?.verb ?? 'Выполнил', {
      service,
      ...path,
      text: rule ? truncateText(humanizeToolName(plugin.tool)) : truncateText(humanizeToolName(plugin.tool)),
      label: humanizeToolName(plugin.tool),
    })
  }

  // ── MCP ──
  const mcp = parseMcpToolName(name)
  if (mcp) {
    return d('other', 'Вызвал', {
      service: humanizeService(mcp.server),
      text: truncateText(humanizeToolName(mcp.tool)),
      label: humanizeToolName(mcp.tool),
    })
  }

  // ── Неизвестный тул: не показываем сырой id, но и не врём про смысл ──
  const fallbackVerb = VERB_WORD[name] ?? 'Выполнил'
  return {
    ...base,
    kind: 'other',
    verb: fallbackVerb,
    present: presentVerb(fallbackVerb),
    text: humanizeToolName(name),
    label: meta.label || humanizeToolName(name),
  }
}

// ── Группировка однотипных действий ──────────────────────────────────

const EXPLORATION_KINDS: ActivityKind[] = ['read', 'search', 'web', 'browser', 'memory', 'ext']

/** Действия, которые в финальной ленте схлопываются в одну строку. */
export function isExplorationKind(kind: ActivityKind): boolean {
  return EXPLORATION_KINDS.includes(kind)
}

const UNIT: Partial<Record<ActivityKind, [string, string, string]>> = {
  read: ['файл', 'файла', 'файлов'],
  edit: ['файл', 'файла', 'файлов'],
  create: ['файл', 'файла', 'файлов'],
  search: ['поиск', 'поиска', 'поисков'],
  command: ['команда', 'команды', 'команд'],
  web: ['страница', 'страницы', 'страниц'],
  browser: ['действие', 'действия', 'действий'],
  media: ['файл', 'файла', 'файлов'],
  memory: ['запрос', 'запроса', 'запросов'],
  agent: ['агент', 'агента', 'агентов'],
  ext: ['запрос', 'запроса', 'запросов'],
  check: ['проверка', 'проверки', 'проверок'],
  other: ['вызов', 'вызова', 'вызовов'],
}

export interface GroupSummary {
  verb: string
  text: string
  icon: string
  color: string
  failed: boolean
}

/**
 * Сводка группы действий: «Изучил 6 файлов · 2 поиска» вместо шести
 * одинаковых строк. Вид группы определяется по наборам ActivityKind, поэтому
 * в одну группу попадают связанные по смыслу действия (чтение + поиск),
 * а не только точные дубли по имени тула.
 */
export function summarizeGroup(items: Array<{ toolName?: string; args?: Record<string, unknown>; failed?: boolean }>): GroupSummary {
  const counts = new Map<ActivityKind, number>()
  let icon = 'zap'
  let color = '#94a3b8'
  let failed = false
  for (const item of items) {
    const d = describeActivity(item.toolName, undefined)
    counts.set(d.kind, (counts.get(d.kind) ?? 0) + 1)
    if (item.failed) failed = true
    icon = d.icon
    color = d.color
  }
  const kinds = [...counts.keys()]
  const explorationOnly = kinds.every(k => isExplorationKind(k))

  const parts: string[] = []
  for (const kind of kinds) {
    const n = counts.get(kind) ?? 0
    if (n === 0) continue
    if (kind === 'read' && counts.size === 1) {
      parts.push(`${n} ${plural(n, ...(UNIT.read as [string, string, string]))}`)
      continue
    }
    const unit = UNIT[kind]
    if (!unit) continue
    parts.push(`${n} ${plural(n, ...unit)}`)
  }

  if (explorationOnly) {
    const total = items.length
    const verb = counts.size === 1 && counts.has('read')
      ? 'Прочитал'
      : counts.size === 1 && counts.has('search')
        ? 'Искал'
        : 'Изучил'
    return {
      verb,
      text: parts.join(' · ') || `${total} ${plural(total, 'действие', 'действия', 'действий')}`,
      icon,
      color,
      failed,
    }
  }

  const verbs = new Set(items.map(item => describeActivity(item.toolName, undefined).verb))
  const verb = verbs.size === 1 ? [...verbs][0] : 'Выполнил'
  const total = items.length
  return {
    verb,
    text: parts.join(' · ') || `${total} ${plural(total, 'действие', 'действия', 'действий')}`,
    icon,
    color,
    failed,
  }
}

// ── Итоги выполнения ────────────────────────────────────────────────

/**
 * Короткая подпись результата для свёрнутой строки: «12 совпадений»,
 * «48 строк», «5 результатов». Возвращает пустую строку, если добавить
 * нечего (лучше ничего, чем шум).
 */
export function resultHint(toolName: string | undefined, content: string | undefined, success?: boolean): string {
  if (!content || success === false) return ''
  const text = content
  switch (toolName) {
    case 'search_code':
    case 'find_files':
    case 'search_images':
    case 'search_web': {
      const m = text.match(/(\d+)\s+(совпадени|результат|файл|изображени)/i)
      if (m) {
        const n = Number(m[1])
        if (/совпадени/i.test(m[2])) return `${n} ${plural(n, 'совпадение', 'совпадения', 'совпадений')}`
        if (/результат/i.test(m[2])) return `${n} ${plural(n, 'результат', 'результата', 'результатов')}`
        if (/файл/i.test(m[2])) return `${n} ${plural(n, 'файл', 'файла', 'файлов')}`
        return `${n} ${plural(n, 'находка', 'находки', 'находок')}`
      }
      return ''
    }
    case 'read_file':
    case 'read_files': {
      const lines = text.split('\n').length
      return lines > 3 ? `${lines} ${plural(lines, 'строка', 'строки', 'строк')}` : ''
    }
    case 'run_command': {
      const exit = text.match(/\[exit: (-?\d+)\]/)?.[1]
      if (exit && exit !== '0') return ''
      return ''
    }
    default:
      return ''
  }
}

/** ANSI-последовательности: ESC собираем из кода, чтобы не держать
 *  управляющий символ в литерале регулярного выражения. */
const ANSI_RE = new RegExp(String.fromCharCode(27) + '\\[[0-9;?]*[a-zA-Z]', 'g')

/** Первая содержательная строка ошибки — показывается прямо в ленте. */
export function firstErrorLine(content: string | undefined): string {
  if (!content) return ''
  const cleaned = content
    .replace(ANSI_RE, '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !/^\[exit: /.test(l))
  const line = cleaned.find(l => /error|ошибка|failed|fail|exception|traceback|cannot|не удалось/i.test(l)) ?? cleaned[0] ?? ''
  return truncateText(line, 160)
}

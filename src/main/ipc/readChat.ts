/**
 * read_chat — чтение чата, прикреплённого пользователем к текущему запросу.
 *
 * Почему в main: воркер агента не имеет инициализированной БД (тот же паттерн,
 * что recall_memory/project_map). Воркер шлёт round-trip, main отвечает.
 *
 * Политика доступа — единственное место, где она проверяется:
 *   allowedChatIds приходят НЕ от модели, а из вложений текущего запроса
 *   (chatSendEngine). Любой другой chat_id отклоняется. Живёт разрешение
 *   ровно один ран: следующим сообщением без вложения инструмента уже нет
 *   в тулсете, а исторические записи доступа не восстанавливают.
 *
 * Только чтение: ничего не пишем в исходный чат, не запускаем тулы,
 * не трогаем его историю/резюме.
 */

import {
  getChatSummary,
  getDB,
  getMessages,
  getProjectById,
  getTaskSummaryState,
  getWorkingMemory,
} from '../../core/db'
import { sanitizeFtsQuery } from '../../core/memory/chatSearch'
import { getContextPreferences } from '../../core/db/contextControls'
import { stripAttachTokens } from '../../shared/attachmentMarkdown'
import { stripPlanTags } from '../../shared/planParser'
import type { Message, ToolStep } from '../../shared/types'
import type { ReadChatMode, ReadChatParams, ReadChatResult } from '../../shared/readChat'

const DEFAULT_MAX_CHARS = 4_000
const HARD_MAX_CHARS = 12_000

export interface ReadChatContext {
  /** Чаты, прикреплённые пользователем ИМЕННО к этому запросу. */
  allowedChatIds: string[]
  /** Текущий чат: ссылка на себя бессмысленна и запрещена. */
  currentChatId?: string
}

interface ChatMeta {
  id: string
  title: string
  isIncognito: number
  projectId: string | null
  workdir: string | null
  mode: string
  modelId: string | null
  createdAt: number
  updatedAt: number
}

// ─── Утилиты ────────────────────────────────────────────────────────────────

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function fmtTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString('ru-RU', {
      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    })
  } catch { return String(ts) }
}

function collapse(text: string): string {
  return text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

function cleanMessageText(message: Message): string {
  try {
    return collapse(stripAttachTokens(stripPlanTags(message.content)))
  } catch { return collapse(message.content ?? '') }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()}…`
}

function firstLine(text: string, max: number): string {
  const line = text.split('\n').map(part => part.trim()).find(Boolean) ?? ''
  return truncate(line, max)
}

function roleLabel(role: Message['role']): string {
  return role === 'user' ? 'пользователь' : role === 'assistant' ? 'ассистент' : 'система'
}

/** Постраничная выдача: возвращает кусок и offset следующей страницы. */
function paginate(text: string, offset: number, maxChars: number): { text: string; next?: number } {
  const start = Math.max(0, Math.min(Math.floor(offset), text.length))
  if (start >= text.length) return { text: '[конец вывода: offset за пределами документа]' }
  const slice = text.slice(start, start + maxChars)
  const end = start + slice.length
  if (end >= text.length) return { text: slice }
  return {
    text: `${slice}\n\n…[обрезано на ${maxChars} символах; продолжение: offset=${end}, total=${text.length}]`,
    next: end,
  }
}

const ARG_PRIORITY = [
  'path', 'paths', 'file_path', 'files', 'query', 'pattern', 'command', 'url', 'name', 'action',
  'mode', 'chat_id', 'prompt', 'text', 'section', 'message',
]

/** Компактное описание аргументов вызова: приоритет — путь/команда/запрос. */
function summarizeArgs(args: Record<string, unknown> | undefined, max = 160): string {
  if (!args || typeof args !== 'object') return ''
  const parts: string[] = []
  const used = new Set<string>()
  const push = (key: string, value: unknown): void => {
    if (value === undefined || value === null) return
    const rendered = Array.isArray(value)
      ? value.slice(0, 3).map(item => String(item)).join(', ')
      : typeof value === 'object' ? JSON.stringify(value) : String(value)
    const oneLine = rendered.replace(/\s+/g, ' ').trim()
    if (!oneLine) return
    parts.push(`${key}=${oneLine}`)
    used.add(key)
  }
  for (const key of ARG_PRIORITY) {
    if (parts.length >= 3) break
    push(key, args[key])
  }
  for (const key of Object.keys(args)) {
    if (parts.length >= 3) break
    if (!used.has(key)) push(key, args[key])
  }
  return truncate(parts.join(' '), max)
}

function toolCallsOf(messages: Message[]): Array<{ index: number; messageId: string; call: ToolStep; result?: ToolStep }> {
  const calls: Array<{ index: number; messageId: string; call: ToolStep; result?: ToolStep }> = []
  messages.forEach((message, position) => {
    const steps = message.toolSteps ?? []
    if (!steps.length) return
    const results = new Map<string, ToolStep>()
    for (const step of steps) {
      if (step.type === 'tool_result' && step.callId) results.set(step.callId, step)
    }
    for (const step of steps) {
      if (step.type !== 'tool_call') continue
      calls.push({
        index: position + 1,
        messageId: message.id,
        call: step,
        result: step.callId ? results.get(step.callId) : undefined,
      })
    }
  })
  return calls
}

/** Пути, которые реально менялись (edit_file/write_file). */
function changedPaths(messages: Message[]): Array<{ path: string; count: number; lastAt: number }> {
  const byPath = new Map<string, { path: string; count: number; lastAt: number }>()
  for (const call of toolCallsOf(messages)) {
    const name = call.call.toolName ?? ''
    if (name !== 'edit_file' && name !== 'write_file') continue
    const raw = call.call.toolArgs?.path ?? call.call.toolArgs?.file_path
    if (typeof raw !== 'string' || !raw.trim()) continue
    const path = raw.trim()
    const entry = byPath.get(path) ?? { path, count: 0, lastAt: 0 }
    entry.count += 1
    entry.lastAt = Math.max(entry.lastAt, call.call.timestamp || 0)
    byPath.set(path, entry)
  }
  return [...byPath.values()].sort((a, b) => b.lastAt - a.lastAt)
}

function getChatMeta(chatId: string): ChatMeta | undefined {
  return getDB().prepare(`
    SELECT id, title, is_incognito as isIncognito, project_id as projectId, workdir, mode,
           model_id as modelId, created_at as createdAt, updated_at as updatedAt
    FROM chats WHERE id = ?
  `).get(chatId) as ChatMeta | undefined
}

function loadLiveMessages(chatId: string): Message[] {
  return getMessages(chatId).filter(message => message.role !== 'system' && !message.hiddenFromContext)
}

/**
 * Контекстные предпочтения чата (вкладка «Контекст»): что пользователь
 * исключил из контекста, read_chat тоже не показывает. Возвращает ошибку,
 * если история чата выключена как источник.
 */
function contextGate(chatId: string): { toolsAllowed: boolean; blocked?: string } {
  const prefs = (() => { try { return getContextPreferences(chatId) } catch { return undefined } })()
  if (!prefs) return { toolsAllowed: true }
  if (prefs.sources.history === false) {
    return {
      toolsAllowed: false,
      blocked: 'read_chat: в этом чате история отключена как источник контекста (настройки контекста чата) — читать её нельзя.',
    }
  }
  return { toolsAllowed: prefs.sources.tools !== false }
}

/** Без доступа к инструментам чата вызовы/результаты не отдаём. */
function stripTools(messages: Message[], toolsAllowed: boolean): Message[] {
  if (toolsAllowed) return messages
  return messages.map(message => ({
    ...message,
    toolSteps: undefined,
    iterations: undefined,
    thinkingBlocks: undefined,
    thinking: undefined,
  }))
}

/** Короткая подсказка «что делать дальше» — по режимам, без воды. */
const NEXT_STEP_HINT = 'Дальше: mode=timeline — оглавление; mode=search query="…" — найти решение/причину; '
  + 'mode=messages from=N to=M — прочитать оригинал; mode=tools — что реально вызывалось.'

// ─── Режимы ─────────────────────────────────────────────────────────────────

function buildOverview(meta: ChatMeta, messages: Message[], maxChars: number): string {
  const calls = toolCallsOf(messages)
  const toolCounts = new Map<string, number>()
  for (const call of calls) {
    const name = call.call.toolName || 'unknown'
    toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1)
  }
  const topTools = [...toolCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
  const userCount = messages.filter(message => message.role === 'user').length
  const assistants = messages.filter(message => message.role === 'assistant')
  const summary = (() => { try { return getChatSummary(meta.id) } catch { return '' } })()
  const workingMemory = (() => { try { return getWorkingMemory(meta.id) } catch { return '' } })()
  const files = changedPaths(messages)
  const project = meta.projectId ? (() => { try { return getProjectById(meta.projectId)?.name } catch { return undefined } })() : undefined
  const taskState = (() => { try { return getTaskSummaryState(meta.id) } catch { return undefined } })()

  const lines: string[] = [
    `# Чат «${meta.title}»`,
    '',
    `- id: ${meta.id}`,
    `- Сообщений: ${messages.length} (пользователь: ${userCount}, ассистент: ${assistants.length})`,
    `- Период: ${messages.length ? `${fmtTime(messages[0].createdAt)} — ${fmtTime(messages[messages.length - 1].createdAt)}` : 'пусто'}`,
    `- Обновлён: ${fmtTime(meta.updatedAt)} · создан: ${fmtTime(meta.createdAt)}`,
    `- Режим: ${meta.mode}${project ? ` · проект: ${project}` : ''}${meta.workdir ? ` · workdir: ${meta.workdir}` : ''}`,
    `- Модель чата: ${meta.modelId || 'по умолчанию'}`,
    `- Вызовов инструментов: ${calls.length}`,
  ]
  if (topTools.length) {
    lines.push(`  чаще всего: ${topTools.map(([name, count]) => `${name}×${count}`).join(', ')}`)
  }
  lines.push(
    `- Сохранённое резюме сжатия: ${summary ? `есть (${summary.length} симв.) — mode=summary` : 'нет (чат не сжимался)'}`,
    `- Рабочая память чата: ${workingMemory ? `есть (${workingMemory.length} симв.) — mode=summary` : 'нет'}`,
    `- Изменённые файлы: ${files.length ? `${files.length} — mode=changes` : 'нет'}`,
  )
  if (taskState?.tasks.length) {
    const active = taskState.tasks[taskState.tasks.length - 1]
    const open = active.todo.filter(item => item.status === 'pending' || item.status === 'in_progress').length
    lines.push(`- Карточка задачи: «${active.title}» (${active.status}), открытых пунктов: ${open} — mode=tasks`)
  }
  lines.push('', `Всего пронумерованных сообщений: ${messages.length} (номера #1…#${messages.length}).`, NEXT_STEP_HINT)
  return paginate(lines.join('\n'), 0, maxChars).text
}

function buildTimeline(messages: Message[], limit: number, offset: number, maxChars: number): string {
  // Сегмент = запрос пользователя + всё, что делалось до следующего запроса.
  const segments: Array<{ index: number; message: Message; until: number }> = []
  messages.forEach((message, position) => {
    if (message.role === 'user') segments.push({ index: position + 1, message, until: messages.length })
  })
  segments.forEach((segment, position) => {
    segment.until = segments[position + 1]?.index ? segments[position + 1].index - 1 : messages.length
  })

  if (!segments.length) return 'В чате нет сообщений пользователя.'

  const page = segments.slice(offset, offset + limit)
  const lines: string[] = [
    `# Оглавление чата (${segments.length} запросов пользователя, показаны ${offset + 1}–${offset + page.length})`,
    '',
  ]
  for (const segment of page) {
    const text = cleanMessageText(segment.message)
    lines.push(`#${String(segment.index).padStart(3, '0')} [${fmtTime(segment.message.createdAt)}] ${firstLine(text, 180)}`)
    const slice = messages.slice(segment.index, segment.until)
    if (slice.length) {
      const calls = toolCallsOf(slice)
      const counts = new Map<string, number>()
      for (const call of calls) {
        const name = call.call.toolName || 'unknown'
        counts.set(name, (counts.get(name) ?? 0) + 1)
      }
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
      const files = changedPaths(slice).slice(0, 3).map(item => item.path.split(/[\\/]/).pop())
      const lastAnswer = [...slice].reverse().find(message => message.role === 'assistant')
      const outcome = lastAnswer ? firstLine(cleanMessageText(lastAnswer), 120) : ''
      const facts: string[] = []
      if (calls.length) facts.push(`вызовов: ${calls.length}${top.length ? ` (${top.map(([n, c]) => `${n}×${c}`).join(', ')})` : ''}`)
      if (files.length) facts.push(`файлы: ${files.join(', ')}`)
      if (outcome) facts.push(`итог: ${outcome}`)
      if (facts.length) lines.push(`      → ${facts.join(' · ')}`)
    }
  }
  if (offset + page.length < segments.length) {
    lines.push('', `Дальше: mode=timeline offset=${offset + page.length} limit=${limit}`)
  }
  lines.push('', NEXT_STEP_HINT)
  return paginate(lines.join('\n'), 0, maxChars).text
}

function buildSummary(chatId: string, offset: number, maxChars: number): { text: string; next?: number } {
  const summary = (() => { try { return getChatSummary(chatId) } catch { return '' } })()
  const workingMemory = (() => { try { return getWorkingMemory(chatId) } catch { return '' } })()
  if (!summary && !workingMemory) {
    return { text: 'Резюме сжатия и рабочая память не заполнены. Читай оригинал: mode=timeline / mode=messages / mode=search.' }
  }
  const blocks: string[] = ['# Сохранённый смысл чата']
  if (summary) blocks.push(`## Резюме сжатия (${summary.length} симв.)\n\n${summary}`)
  if (workingMemory) blocks.push(`## Рабочая память чата (${workingMemory.length} симв.)\n\n${workingMemory}`)
  return paginate(blocks.join('\n\n'), offset, maxChars)
}

interface SearchRow { message_id: string; role: string; created_at: number; content: string }

function searchChat(chatId: string, query: string, limit: number): SearchRow[] {
  const db = getDB()
  const ftsQuery = sanitizeFtsQuery(query)
  if (ftsQuery) {
    try {
      return db.prepare(`
        SELECT mfts.message_id, mfts.role, mfts.created_at, mfts.content
        FROM messages_fts mfts
        WHERE messages_fts MATCH ? AND mfts.chat_id = ?
        ORDER BY bm25(messages_fts)
        LIMIT ?
      `).all(ftsQuery, chatId, limit) as SearchRow[]
    } catch { /* FTS может упасть на сложном запросе — LIKE ниже */ }
  }
  return db.prepare(`
    SELECT id as message_id, role, created_at, content
    FROM messages
    WHERE chat_id = ? AND LOWER(content) LIKE ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(chatId, `%${query.trim().toLowerCase()}%`, limit) as SearchRow[]
}

function buildSearch(messages: Message[], chatId: string, query: string, limit: number, maxChars: number): string {
  const rows = searchChat(chatId, query, limit + 6)
  if (!rows.length) {
    return `Совпадений по запросу «${query}» в этом чате нет. Переформулируй (короче/иначе) или посмотри mode=timeline.`
  }
  const indexById = new Map<string, number>()
  messages.forEach((message, position) => indexById.set(message.id, position + 1))
  // Скрытые из контекста сообщения не отдаём, даже если FTS по ним совпал.
  const visible = rows.filter(row => indexById.has(row.message_id)).slice(0, limit)
  if (!visible.length) {
    return `Совпадения по запросу «${query}» есть только в сообщениях, скрытых из контекста этого чата.`
  }
  const terms = query.toLowerCase().split(/\s+/).filter(word => word.length >= 3)
  const lines: string[] = [`# Совпадения: ${visible.length} (запрос «${query}»)`, '']
  for (const row of visible) {
    const content = collapse(row.content ?? '')
    const lower = content.toLowerCase()
    let at = -1
    for (const term of terms) {
      const found = lower.indexOf(term)
      if (found >= 0 && (at < 0 || found < at)) at = found
    }
    const start = at > 120 ? at - 120 : 0
    const snippet = content.slice(start, start + 320)
    const index = indexById.get(row.message_id)
    lines.push(
      `#${index ? String(index).padStart(3, '0') : '?'} [${fmtTime(row.created_at)}] ${roleLabel(row.role as Message['role'])}`
      + `\n  …${snippet.replace(/\n+/g, ' ')}…`,
    )
  }
  const first = indexById.get(visible[0].message_id)
  if (first) lines.push('', `Прочитать контекст: mode=messages from=${Math.max(1, first - 1)} to=${first + 3}`)
  return paginate(lines.join('\n'), 0, maxChars).text
}

function toolLines(message: Message, budget: number): string[] {
  const steps = message.toolSteps ?? []
  if (!steps.length) return []
  const lines: string[] = []
  const results = new Map<string, ToolStep>()
  for (const step of steps) {
    if (step.type === 'tool_result' && step.callId) results.set(step.callId, step)
  }
  let used = 0
  for (const step of steps) {
    if (step.type !== 'tool_call') continue
    const result = step.callId ? results.get(step.callId) : undefined
    const status = result ? (result.success === false ? '✗' : '✓') : '…'
    const args = summarizeArgs(step.toolArgs, 120)
    const head = result?.content ? truncate(collapse(result.content).replace(/\n+/g, ' '), 200) : ''
    const line = `  ⚙ ${step.toolName}${args ? ` ${args}` : ''} ${status}${head ? ` → ${head}` : ''}`
    if (used + line.length > budget) {
      lines.push('  … [остальные вызовы не показаны — mode=tools]')
      break
    }
    used += line.length
    lines.push(line)
  }
  return lines
}

function buildMessages(messages: Message[], params: ReadChatParams, maxChars: number): string {
  if (!messages.length) return 'В чате нет сообщений.'
  const total = messages.length
  let from = typeof params.from === 'number' ? Math.floor(params.from) : undefined
  let to = typeof params.to === 'number' ? Math.floor(params.to) : undefined
  const limit = clamp(params.limit, 1, 20, 8)
  if (from === undefined && to === undefined) {
    to = total
    from = Math.max(1, total - limit + 1)
  } else if (from === undefined) {
    from = Math.max(1, (to as number) - limit + 1)
  } else if (to === undefined) {
    to = Math.min(total, from + limit - 1)
  }
  from = Math.max(1, Math.min(from as number, total))
  to = Math.max(from as number, Math.min(to as number, total))
  const slice = messages.slice((from as number) - 1, to as number)
  const perMessage = Math.max(240, Math.floor(maxChars / Math.max(1, slice.length)) - 80)

  const lines: string[] = [`# Сообщения #${from}–#${to} из ${total}`, '']
  slice.forEach((message, position) => {
    const index = (from as number) + position
    const text = cleanMessageText(message)
    lines.push(`#${String(index).padStart(3, '0')} [${fmtTime(message.createdAt)}] ${roleLabel(message.role)}${message.model ? ` (${message.model})` : ''}`)
    if (text) lines.push(truncate(text, perMessage))
    else if (message.toolSteps?.length) lines.push('[без текста — только вызовы инструментов]')
    const tools = toolLines(message, Math.max(120, perMessage))
    if (tools.length) lines.push(...tools)
    lines.push('')
  })
  if (to < total) lines.push(`Дальше: mode=messages from=${(to as number) + 1} to=${Math.min(total, (to as number) + limit)}`)
  return paginate(lines.join('\n'), 0, maxChars).text
}

function buildMessage(messages: Message[], params: ReadChatParams, maxChars: number): { text: string; next?: number } {
  if (!messages.length) return { text: 'В чате нет сообщений.' }
  let index: number | undefined
  if (params.message_id) {
    const found = messages.findIndex(message => message.id === params.message_id)
    if (found < 0) return { text: `Сообщение ${params.message_id} не найдено среди сообщений этого чата.` }
    index = found + 1
  }
  if (!index && typeof params.from === 'number') {
    index = Math.max(1, Math.min(Math.floor(params.from), messages.length))
  }
  if (!index) return { text: 'Укажи message_id или номер сообщения (from).' }

  const message = messages[index - 1]
  const text = cleanMessageText(message)
  const blocks: string[] = [
    `# #${index} · ${roleLabel(message.role)} · ${fmtTime(message.createdAt)}${message.model ? ` · ${message.model}` : ''}`,
    '',
    text || '[текст пуст — сообщение содержит только вызовы инструментов]',
  ]
  if (message.todo?.length) {
    blocks.push('', '## План', ...message.todo.map(item => `- [${item.status}] ${item.text}`))
  }
  const tools = toolLines(message, 3_000)
  if (tools.length) blocks.push('', '## Вызовы инструментов', ...tools)
  if (message.thinking) blocks.push('', '## Рассуждения модели', truncate(collapse(message.thinking), 1_500))
  return paginate(blocks.join('\n'), Math.max(0, Math.floor(params.offset ?? 0)), maxChars)
}

function buildTools(messages: Message[], params: ReadChatParams, maxChars: number): string {
  const filter = typeof params.tool === 'string' && params.tool.trim() ? params.tool.trim().toLowerCase() : undefined
  const all = toolCallsOf(messages).filter(call => !filter
    || (call.call.toolName ?? '').toLowerCase().includes(filter))
  if (!all.length) {
    return filter ? `Вызовов инструмента «${params.tool}» в этом чате нет.` : 'В этом чате нет вызовов инструментов.'
  }
  const limit = clamp(params.limit, 1, 30, 12)
  const offset = Math.max(0, Math.floor(params.offset ?? 0))
  const page = all.slice(offset, offset + limit)
  const lines: string[] = [`# Вызовы инструментов ${offset + 1}–${offset + page.length} из ${all.length}${filter ? ` (фильтр: ${params.tool})` : ''}`, '']
  for (const entry of page) {
    const status = entry.result ? (entry.result.success === false ? '✗ FAIL' : '✓') : '… нет результата'
    lines.push(`#${String(entry.index).padStart(3, '0')} ⚙ ${entry.call.toolName} ${status} · ${fmtTime(entry.call.timestamp)}`)
    const args = summarizeArgs(entry.call.toolArgs, 200)
    if (args) lines.push(`   аргументы: ${args}`)
    if (entry.result?.content) {
      lines.push(`   результат: ${truncate(collapse(entry.result.content).replace(/\n+/g, ' '), 240)}`)
    }
  }
  if (offset + page.length < all.length) {
    lines.push('', `Дальше: mode=tools offset=${offset + page.length} limit=${limit}`)
  }
  return paginate(lines.join('\n'), 0, maxChars).text
}

function buildChanges(messages: Message[], chatId: string, maxChars: number): string {
  const files = changedPaths(messages)
  const commands = (() => {
    const seen = new Map<string, number>()
    for (const call of toolCallsOf(messages)) {
      if (call.call.toolName !== 'run_command') continue
      const command = call.call.toolArgs?.command
      if (typeof command !== 'string' || !command.trim()) continue
      const key = command.trim().replace(/\s+/g, ' ')
      seen.set(key, (seen.get(key) ?? 0) + 1)
    }
    return [...seen.entries()]
  })()

  const lines: string[] = ['# Что менялось в чате']
  if (files.length) {
    lines.push('', `## Файлы (${files.length})`)
    for (const file of files) lines.push(`- ${file.path} — правок: ${file.count}${file.lastAt ? `, последняя ${fmtTime(file.lastAt)}` : ''}`)
  } else {
    lines.push('', '## Файлы', 'Правок через edit_file/write_file не было.')
  }
  if (commands.length) {
    lines.push('', `## Команды (${commands.length} уникальных)`)
    for (const [command, count] of commands.slice(0, 20)) lines.push(`- ${truncate(command, 160)}${count > 1 ? ` ×${count}` : ''}`)
  }
  try {
    const taskState = getTaskSummaryState(chatId)
    const task = taskState.tasks[taskState.tasks.length - 1]
    if (task?.changes.length) {
      lines.push('', '## Изменения из карточки задачи')
      for (const change of task.changes.slice(0, 20)) lines.push(`- ${change.path}${change.diff ? ` (diff: ${change.diff.length} симв.)` : ''}`)
    }
    if (task?.checks.length) {
      lines.push('', '## Проверки')
      for (const check of task.checks.slice(0, 10)) {
        const status = check.status === 'passed' ? '✓ пройдена' : check.status === 'failed' ? '✗ ошибка' : '? не подтверждена'
        lines.push(`- ${check.title} — ${status}`)
      }
    }
  } catch { /* карточка задачи опциональна */ }
  return paginate(lines.join('\n'), 0, maxChars).text
}

function buildTasks(chatId: string, maxChars: number): string {
  const state = (() => { try { return getTaskSummaryState(chatId) } catch { return undefined } })()
  if (!state?.tasks.length) {
    return 'Карточка задачи в этом чате не заполнялась. План работы смотри через mode=timeline / mode=tools / mode=changes.'
  }
  const lines: string[] = [`# Задачи чата (${state.tasks.length})`]
  for (const task of state.tasks.slice(-3)) {
    lines.push('', `## «${task.title}» — ${task.status} (обновлено ${fmtTime(task.updatedAt)})`)
    if (task.todo.length) {
      lines.push('Пункты:')
      for (const item of task.todo) {
        const mark = item.status === 'done' ? '[x]' : item.status === 'in_progress' ? '[~]' : item.status === 'skipped' ? '[-]' : '[ ]'
        lines.push(`${mark} ${item.text}`)
      }
    }
    if (task.summary) lines.push(`Итог: ${truncate(collapse(task.summary), 800)}`)
    if (task.remaining) lines.push(`Осталось: ${truncate(collapse(task.remaining), 600)}`)
    if (task.checks.length) {
      lines.push('Проверки:')
      for (const check of task.checks.slice(0, 10)) {
        const status = check.status === 'passed' ? '✓' : check.status === 'failed' ? '✗' : '?'
        lines.push(`${status} ${check.title}${check.status === 'failed' && check.detail ? ` — ${truncate(collapse(check.detail), 200)}` : ''}`)
      }
    }
    if (task.changes.length) {
      const unique = [...new Set(task.changes.map(change => change.path))]
      lines.push(`Изменённые файлы: ${unique.slice(0, 15).join(', ')}`)
    }
    if (task.participants?.length) {
      lines.push(`Участники: ${task.participants.slice(0, 8).map(part => `${part.title} (${part.status})`).join(', ')}`)
    }
  }
  return paginate(lines.join('\n'), 0, maxChars).text
}

// ─── Точка входа ────────────────────────────────────────────────────────────

export async function executeReadChat(params: ReadChatParams, ctx: ReadChatContext): Promise<ReadChatResult> {
  const allowed = [...new Set((ctx.allowedChatIds ?? [])
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
    .filter(id => id !== ctx.currentChatId))]

  if (!allowed.length) {
    return {
      success: false,
      output: '',
      error: 'read_chat недоступен: к этому запросу не прикреплён ни один чат. Инструмент работает только для чатов, прикреплённых пользователем в текущем сообщении.',
    }
  }

  const requested = typeof params.chat_id === 'string' && params.chat_id.trim() ? params.chat_id.trim() : undefined
  if (requested && !allowed.includes(requested)) {
    return {
      success: false,
      output: '',
      error: `read_chat: чат ${requested} не прикреплён к этому запросу. Доступны: ${allowed.join(', ')}.`,
    }
  }
  const chatId = requested ?? (allowed.length === 1 ? allowed[0] : undefined)
  if (!chatId) {
    return {
      success: false,
      output: '',
      error: `read_chat: прикреплено несколько чатов (${allowed.join(', ')}) — укажи chat_id.`,
    }
  }

  const meta = getChatMeta(chatId)
  if (!meta) return { success: false, output: '', error: 'read_chat: чат не найден (удалён?).' }
  if (meta.isIncognito) return { success: false, output: '', error: 'read_chat: инкогнито-чаты недоступны для чтения.' }

  // Что пользователь исключил из контекста чата — не показываем и здесь.
  const gate = contextGate(chatId)
  if (gate.blocked) return { success: false, output: '', error: gate.blocked }
  const loadMessages = (): Message[] => stripTools(loadLiveMessages(chatId), gate.toolsAllowed)

  const mode: ReadChatMode = params.mode ?? 'overview'
  const maxChars = clamp(params.max_chars, 200, HARD_MAX_CHARS, DEFAULT_MAX_CHARS)

  try {
    let text: string
    let next: number | undefined

    if (mode === 'overview') {
      text = buildOverview(meta, loadMessages(), maxChars)
    } else if (mode === 'summary') {
      const page = buildSummary(chatId, Math.max(0, Math.floor(params.offset ?? 0)), maxChars)
      text = page.text
      next = page.next
    } else {
      const messages = loadMessages()
      switch (mode) {
        case 'timeline':
          text = buildTimeline(messages, clamp(params.limit, 1, 60, 30), Math.max(0, Math.floor(params.offset ?? 0)), maxChars)
          break
        case 'search': {
          const query = (params.query ?? '').trim()
          if (query.length < 2) return { success: false, output: '', error: 'read_chat mode=search: нужен query (минимум 2 символа).' }
          text = buildSearch(messages, chatId, query, clamp(params.limit, 1, 15, 6), maxChars)
          break
        }
        case 'messages':
          text = buildMessages(messages, params, maxChars)
          break
        case 'message': {
          const page = buildMessage(messages, params, maxChars)
          text = page.text
          next = page.next
          break
        }
        case 'tools':
          text = buildTools(messages, params, maxChars)
          break
        case 'changes':
          text = buildChanges(messages, chatId, maxChars)
          break
        case 'tasks':
          text = buildTasks(chatId, maxChars)
          break
        default:
          return { success: false, output: '', error: `read_chat: неизвестный режим «${String(mode)}».` }
      }
    }

    return {
      success: true,
      output: text,
      chars: text.length,
      ...(next ? { next_offset: next } : {}),
    }
  } catch (e) {
    return { success: false, output: '', error: `read_chat: ${e instanceof Error ? e.message : String(e)}` }
  }
}

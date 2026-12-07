// ── Portable chat transfer: DB-операции ─────────────────────────────────────
//
// Экспорт: чтение исходника (чат + сообщения + рабочая память + резюме + имя
// проекта) для сборки архива в main.
//
// Импорт: ЕДИНСТВЕННАЯ точка записи в БД. Всё выполняется в одной транзакции:
// чат, сообщения (с ремапом replyTo на новые id), pin-флаги + pinned_messages,
// рабочая память, сжатое резюме. Любая ошибка → полный откат (вызывающий код
// затем чистит созданные файлы/папки).
//
// SQL написан здесь напрямую (а не через db/chats|messages), чтобы транзакция
// была атомарной и не зависела от побочных эффектов saveMessage (кеш-колбэки,
// touchChat). Список колонок messages ДОЛЖЕН совпадать с
// src/core/db/messages.ts#writeMessageRow — при добавлении колонки обновите оба.
//
// Типы входа — намеренно «плоские» (не shared Chat/Message): данные приходят из
// недоверенного архива уже нормализованными (src/shared/chatTransfer.ts).

import { v4 as uuid } from 'uuid'
import { getDB } from './handle'
import { getMessages } from './messages'
import type { Message } from '../../shared/types'

// ── Экспорт: чтение исходника ────────────────────────────────────────────────

export interface ChatTransferSource {
  title: string
  mode: 'code' | 'work'
  createdAt: number
  updatedAt: number
  isPinned: boolean
  isIncognito: boolean
  /** Имя проекта-источника (для превью на принимающей стороне). */
  projectName?: string
  workingMemory: string
  summary: string
  messages: Message[]
}

/** null — чата нет. */
export function readChatTransferSource(chatId: string): ChatTransferSource | null {
  const db = getDB()
  const row = db.prepare(`
    SELECT c.title, c.created_at as createdAt, c.updated_at as updatedAt, c.is_pinned as isPinned,
           c.is_incognito as isIncognito, c.mode, p.name as projectName
    FROM chats c LEFT JOIN projects p ON c.project_id = p.id
    WHERE c.id = ?
  `).get(chatId) as {
    title: string; createdAt: number; updatedAt: number; isPinned: number; isIncognito: number
    mode: string | null; projectName: string | null
  } | undefined
  if (!row) return null
  const wm = db.prepare('SELECT content FROM chat_working_memory WHERE chat_id = ?').get(chatId) as { content: string } | undefined
  const summary = db.prepare('SELECT content FROM chat_summaries WHERE chat_id = ?').get(chatId) as { content: string } | undefined
  return {
    title: row.title,
    mode: row.mode === 'work' ? 'work' : 'code',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    isPinned: !!row.isPinned,
    isIncognito: !!row.isIncognito,
    projectName: row.projectName ?? undefined,
    workingMemory: wm?.content ?? '',
    summary: summary?.content ?? '',
    messages: getMessages(chatId),
  }
}

// ── Импорт: атомарная запись ─────────────────────────────────────────────────

export interface ImportedChatAttachment {
  kind: 'file' | 'image' | 'audio' | 'video'
  name: string
  mime?: string
  size?: number
  /** Путь в app-storage, созданный при импорте. undefined = файла нет. */
  path?: string
}

export interface ImportedChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
  createdAt: number
  isPinned?: boolean
  model?: string
  thinking?: string
  thinkingMs?: number
  slashCommand?: { name: string; args: string }
  iterations?: ImportedChatIteration[]
  planData?: unknown
  todo?: unknown
  compactSummary?: string
  compactStats?: unknown
  attachments?: ImportedChatAttachment[]
  attachmentResult?: unknown
  /**
   * Все reply-цитаты. quote.index ремапится на новые id; если цели нет в
   * импортируемой истории — цитата сохраняется снимком текста (синтетический id).
   */
  replyQuotes?: ImportedReplyQuote[]
  /** v1-совместимость: единственная цитата по индексу. */
  replyToIndex?: number
  /** Сгенерированные изображения сообщения (новые пути в app-storage). */
  images?: ImportedChatImage[]
  hiddenFromContext?: boolean
}

/** Reply-цитата из архива (index = позиция цели в массиве импортируемых сообщений). */
export interface ImportedReplyQuote {
  role: 'user' | 'assistant'
  content: string
  attachmentsCount?: number
  index?: number
}

/** Raster-изображение, материализованное импортом в app-storage. */
export interface ImportedChatImage {
  name: string
  /** Новый путь под userData/draft-attachments/<newChatId>/; undefined = файла нет. */
  path?: string
  mime?: string
  size?: number
}

/**
 * Tool-шаг для записи в messages.iterations. Только для отображения: пиксели
 * уже материализованы в app-storage, никакого auto-execution и «живых» статусов.
 */
export interface ImportedToolStep {
  type: 'tool_call' | 'tool_result' | 'steer'
  toolName?: string
  toolArgs?: Record<string, unknown>
  content: string
  success?: boolean
  timestamp: number
  diff?: string
  callId?: string
  serverName?: string
  visualAnalysis?: { status: 'responded' | 'failed'; findings?: string }
  codeMode?: { code: string; trace?: Array<{ name: string; status: 'success' | 'failure'; result: string; diff?: string }> }
  /** Новые пути в app-storage (созданы импортом), только для показа картинок. */
  imagePaths?: string[]
  /** §steer: raster-вложения реплики с новыми путями. */
  attachments?: Array<{ kind: 'image'; name: string; path?: string; mime?: string; size?: number }>
}

export interface ImportedChatIteration {
  label?: string
  textBefore: string
  thinking?: string
  thinkingMs?: number
  steps: ImportedToolStep[]
}

export interface ImportedChatInput {
  /** Заранее сгенерированный id: нужен, чтобы материализовать вложения в папку чата до записи в БД. */
  chatId: string
  title: string
  mode: 'code' | 'work'
  createdAt: number
  updatedAt: number
  isPinned: boolean
  projectId?: string
  workingMemory?: string
  summary?: string
  messages: ImportedChatMessage[]
}

const REPLY_QUOTE_CHARS = 500
/** Жёсткий предел количества цитат в одном reply_to (мультиреплай). */
const REPLY_QUOTES_MAX = 8

interface ReplyTargetRow {
  id: string
  role: 'user' | 'assistant'
  content: string
  attachmentsCount?: number
}

function clampQuote(content: string): string {
  return content.length > REPLY_QUOTE_CHARS ? content.slice(0, REPLY_QUOTE_CHARS) : content
}

/** Нормализует входные цитаты: новые replyQuotes либо v1 replyToIndex. */
function normalizeReplyQuotes(message: ImportedChatMessage): ImportedReplyQuote[] {
  if (message.replyQuotes && message.replyQuotes.length > 0) return message.replyQuotes
  if (typeof message.replyToIndex === 'number') return [{ role: 'user', content: '', index: message.replyToIndex }]
  return []
}

function buildReplyTo(
  message: ImportedChatMessage,
  messages: ImportedChatMessage[],
  ids: string[],
): ReplyTargetRow[] | null {
  const out: ReplyTargetRow[] = []
  for (const quote of normalizeReplyQuotes(message)) {
    if (out.length >= REPLY_QUOTES_MAX) break
    const index = quote.index
    if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < messages.length) {
      const target = messages[index]
      const targetId = ids[index]
      if (target && targetId && (target.role === 'user' || target.role === 'assistant')) {
        const count = quote.attachmentsCount ?? target.attachments?.length ?? 0
        out.push({
          id: targetId,
          role: target.role,
          // Снимок из архива приоритетнее: он отражает состояние на момент ответа.
          content: clampQuote(quote.content || target.content),
          ...(count > 0 ? { attachmentsCount: count } : {}),
        })
        continue
      }
    }
    // Цель удалена/не попала в архив, но цитата персистилась снимком текста:
    // сохраняем её для показа. Синтетический id — чтобы UI не «прыгал» никуда.
    const role = quote.role
    if (role !== 'user' && role !== 'assistant') continue
    out.push({
      id: uuid(),
      role,
      content: clampQuote(quote.content ?? ''),
      ...(typeof quote.attachmentsCount === 'number' && quote.attachmentsCount > 0
        ? { attachmentsCount: quote.attachmentsCount }
        : {}),
    })
  }
  return out.length > 0 ? out : null
}

/**
 * Итерации с tool-шагами для записи в messages.iterations.
 * Шагам даём собственные id и ТОЛЬКО новые app-storage пути к картинкам:
 * историческая подпись тулов остаётся, «живого» состояния (pending/steer
 * ожидание) не появляется.
 */
function buildIterations(message: ImportedChatMessage): unknown[] | null {
  if (!message.iterations || message.iterations.length === 0) return null
  return message.iterations.map((iteration) => ({
    ...(iteration.label ? { label: iteration.label } : {}),
    textBefore: iteration.textBefore,
    ...(iteration.thinking ? { thinking: iteration.thinking } : {}),
    ...(iteration.thinkingMs ? { thinkingMs: iteration.thinkingMs } : {}),
    steps: (iteration.steps ?? []).map((step) => ({
      id: uuid(),
      type: step.type,
      ...(step.toolName ? { toolName: step.toolName } : {}),
      ...(step.toolArgs ? { toolArgs: step.toolArgs } : {}),
      content: step.content,
      ...(typeof step.success === 'boolean' ? { success: step.success } : {}),
      timestamp: step.timestamp,
      ...(step.diff ? { diff: step.diff } : {}),
      ...(step.callId ? { callId: step.callId } : {}),
      ...(step.serverName ? { serverName: step.serverName } : {}),
      ...(step.visualAnalysis ? { visualAnalysis: step.visualAnalysis } : {}),
      ...(step.codeMode ? { codeMode: step.codeMode } : {}),
      ...(step.imagePaths && step.imagePaths.length > 0
        ? { imageUrl: step.imagePaths[0], imagePaths: step.imagePaths }
        : {}),
      ...(step.attachments && step.attachments.length > 0
        ? {
            attachments: step.attachments.map(attachment => ({
              id: uuid(),
              kind: attachment.kind,
              name: attachment.name,
              ...(attachment.path ? { path: attachment.path } : {}),
              ...(attachment.mime ? { mime: attachment.mime } : {}),
              ...(typeof attachment.size === 'number' && attachment.size > 0 ? { size: attachment.size } : {}),
            })),
          }
        : {}),
    })),
  }))
}

function buildAttachments(message: ImportedChatMessage, createdAt: number): unknown[] | null {
  const list: ImportedChatAttachment[] = [
    ...(message.attachments ?? []),
    // Сгенерированные изображения сообщения тоже показываем чипами: файл уже
    // материализован в app-storage, путь — наш собственный.
    ...(message.images ?? []).map(image => ({
      kind: 'image' as const,
      name: image.name,
      path: image.path,
      mime: image.mime,
      size: image.size,
    })),
  ]
  if (list.length === 0) return null
  return list.map((attachment) => ({
    id: uuid(),
    kind: attachment.kind,
    name: attachment.name,
    ...(attachment.path ? { path: attachment.path } : {}),
    ...(attachment.mime ? { mime: attachment.mime } : {}),
    ...(typeof attachment.size === 'number' && attachment.size > 0 ? { size: attachment.size } : {}),
    source: 'dialog',
    attachedAt: createdAt,
  }))
}

type SqlValue = string | number | null

/**
 * Пишет импортированный чат одной транзакцией. Возвращает id нового чата.
 * Бросает исключение при любой ошибке (транзакция откатывается целиком).
 */
export function insertImportedChat(input: ImportedChatInput): { chatId: string } {
  const db = getDB()
  const now = Date.now()

  const transaction = db.transaction(() => {
    let workdir: string | null = null
    if (input.projectId) {
      const project = db.prepare('SELECT workdir FROM projects WHERE id = ?').get(input.projectId) as { workdir: string } | undefined
      // Проект мог быть удалён между превью и импортом — отказываем целиком.
      if (!project) throw new Error('Проект для импорта не найден')
      workdir = project.workdir
    }

    db.prepare(`
      INSERT INTO chats (id, title, created_at, updated_at, is_incognito, is_pinned, is_archived, mode, workdir, project_context, project_id)
      VALUES (?, ?, ?, ?, 0, ?, 0, ?, ?, NULL, ?)
    `).run(
      input.chatId, input.title, input.createdAt, input.updatedAt,
      input.isPinned ? 1 : 0, input.mode, workdir, input.projectId ?? null,
    )
    if (input.projectId) {
      db.prepare('UPDATE projects SET last_used = ? WHERE id = ?').run(now, input.projectId)
    }

    const ids = input.messages.map(() => uuid())
    const insert = db.prepare(`
      INSERT INTO messages (id, chat_id, role, content, created_at, is_pinned, model, tool_steps, thinking, thinking_ms,
        slash_command, iterations, plan_data, todo, compact_summary, compact_stats, attachments, attachment_result,
        duration_ms, prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens, tool_calls_count,
        thinking_blocks, finish_reason, streaming_ms, reply_to, hidden_from_context, orchestration)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)
    `)
    const insertPin = db.prepare('INSERT OR IGNORE INTO pinned_messages (message_id, pinned_at) VALUES (?, ?)')

    let previousCreatedAt = 0
    input.messages.forEach((message, index) => {
      // Хронология сохраняется, но строго возрастает (курсор пагинации
      // опирается на пару created_at,id; одинаковые метки допустимы, но
      // инверсия порядка — нет).
      const createdAt = Math.max(message.createdAt, previousCreatedAt + 1)
      previousCreatedAt = createdAt
      const replyTo = buildReplyTo(message, input.messages, ids)
      const attachments = buildAttachments(message, createdAt)
      const iterations = buildIterations(message)
      const values: SqlValue[] = [
        ids[index], input.chatId, message.role, message.content, createdAt,
        message.isPinned ? 1 : 0, message.model ?? null,
        message.thinking ?? null, message.thinkingMs ?? null,
        message.slashCommand ? JSON.stringify(message.slashCommand) : null,
        iterations ? JSON.stringify(iterations) : null,
        message.planData ? JSON.stringify(message.planData) : null,
        message.todo ? JSON.stringify(message.todo) : null,
        message.compactSummary ?? null,
        message.compactStats ? JSON.stringify(message.compactStats) : null,
        attachments ? JSON.stringify(attachments) : null,
        message.attachmentResult ? JSON.stringify(message.attachmentResult) : null,
        replyTo ? JSON.stringify(replyTo) : null,
        message.hiddenFromContext ? 1 : 0,
      ]
      insert.run(...values)
      if (message.isPinned) insertPin.run(ids[index], createdAt)
    })

    if (input.workingMemory) {
      db.prepare(`
        INSERT INTO chat_working_memory (chat_id, content, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
      `).run(input.chatId, input.workingMemory.slice(0, 8_000), now)
    }
    if (input.summary) {
      db.prepare(`
        INSERT INTO chat_summaries (chat_id, content, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
      `).run(input.chatId, input.summary.slice(0, 12_000), now)
    }

    return { chatId: input.chatId }
  })

  return transaction()
}
/**
 * memoryRecall — единая реализация recall_memory для main-процесса
 * (основной чат и субагенты). Вынесено из chatSendEngine/AgentManager,
 * чтобы режимы (search/read/resume/tasks/recent) работали одинаково.
 */

import { getDB } from '../../core/db/handle'
import {
  getMemoryItem,
  searchAllSources,
  bumpMemoryHit,
  type MemoryKind,
} from '../../core/memory/MemoryStore'
import { getGlobalMemoryEnabled, getMemorySettings } from '../../core/memory/globalMemorySettings'
import {
  getActiveProjectTasks,
  formatProjectTaskBriefing,
  isContinuationQuery,
  type ProjectTask,
} from '../../core/memory/projectTasks'

export interface RecallRequest {
  query?: string
  mode?: string
  id?: string
  kind?: string
  scope?: string
  projectId?: string
  limit?: number
  sources?: string[]
  crossProject?: boolean
}

export interface RecallReplyResult {
  source: string
  title: string | null
  content: string
  score: number
  id?: string
  kind?: string
  scope?: string
  key?: string | null
  status?: string
  updatedAt?: number
  chatId?: string
  chatTitle?: string
  messageId?: string
  role?: string
  date?: number
}

export interface RecallReply {
  success: boolean
  results: RecallReplyResult[]
  error?: string
}

function taskToResult(task: ProjectTask, score: number): RecallReplyResult {
  return {
    source: 'task',
    title: task.title,
    content: formatProjectTaskBriefing(task, true),
    score,
    id: task.id,
    kind: 'project_task',
    scope: 'project',
    status: task.status,
    updatedAt: task.updatedAt,
  }
}

function readById(id: string): RecallReplyResult | null {
  const item = getMemoryItem(id)
  if (item) {
    return {
      source: 'memory',
      title: item.title || null,
      content: item.content,
      score: 1,
      id: item.id,
      kind: item.kind,
      scope: item.scope,
      key: item.key,
      status: item.status,
      updatedAt: item.updatedAt,
    }
  }
  try {
    const db = getDB()
    const msg = db.prepare(
      `SELECT m.id, m.content, m.role, m.created_at, m.chat_id, c.title
       FROM messages m LEFT JOIN chats c ON c.id = m.chat_id WHERE m.id = ?`
    ).get(id) as { id: string; content: string; role: string; created_at: number; chat_id: string; title: string | null } | undefined
    if (msg) {
      return {
        source: 'messages',
        title: msg.title ?? null,
        content: msg.content,
        score: 1,
        id: msg.id,
        messageId: msg.id,
        chatId: msg.chat_id,
        chatTitle: msg.title ?? undefined,
        role: msg.role,
        date: msg.created_at,
      }
    }
    const summary = db.prepare(
      `SELECT cs.chat_id, cs.content, cs.updated_at, c.title
       FROM chat_summaries cs LEFT JOIN chats c ON c.id = cs.chat_id WHERE cs.chat_id = ?`
    ).get(id) as { chat_id: string; content: string; updated_at: number; title: string | null } | undefined
    if (summary) {
      return {
        source: 'summaries',
        title: summary.title ?? null,
        content: summary.content,
        score: 1,
        id: summary.chat_id,
        chatId: summary.chat_id,
        chatTitle: summary.title ?? undefined,
        date: summary.updated_at,
      }
    }
  } catch { /* ok */ }
  return null
}

function recentEpisodes(projectId?: string, limit = 8): RecallReplyResult[] {
  const out: RecallReplyResult[] = []
  try {
    const db = getDB()
    const rows = projectId
      ? db.prepare(
          `SELECT * FROM memory_items
           WHERE scope = 'project' AND project_id = ?
             AND kind IN ('conversation', 'agent_outcome')
             AND COALESCE(status, 'active') NOT IN ('archived', 'superseded', 'rejected')
           ORDER BY updated_at DESC LIMIT ?`
        ).all(projectId, limit)
      : db.prepare(
          `SELECT * FROM memory_items
           WHERE scope = 'global' AND kind = 'agent_outcome'
             AND COALESCE(status, 'active') NOT IN ('archived', 'superseded', 'rejected')
           ORDER BY updated_at DESC LIMIT ?`
        ).all(limit)
    ;(rows as Array<Record<string, unknown>>).forEach((row, i) => {
      const item = getMemoryItem(row.id as string)
      if (!item) return
      out.push({
        source: 'memory',
        title: item.title || null,
        content: item.content,
        score: Math.max(0.5, 0.9 - i * 0.02),
        id: item.id,
        kind: item.kind,
        scope: item.scope,
        key: item.key,
        status: item.status,
        updatedAt: item.updatedAt,
      })
    })
  } catch { /* ok */ }
  return out
}

/**
 * Единая точка входа recall_memory. Режимы:
 *  - search (default) — multi-source поиск + активные задачи при «продолжить»
 *  - read — полный текст записи по id
 *  - resume / tasks — незавершённые задачи проекта
 *  - recent — последние результаты работы (эпизоды + задачи)
 */
export async function runRecall(req: RecallRequest): Promise<RecallReply> {
  const mode = req.mode ?? 'search'
  const settings = getMemorySettings()
  if (!settings.enabled) {
    return { success: false, results: [], error: 'Память Syntee выключена пользователем: чтение запрещено.' }
  }

  if (mode === 'read') {
    const id = String(req.id ?? '').trim()
    if (!id) return { success: false, results: [], error: 'id is required for mode=read' }
    const found = readById(id)
    return { success: true, results: found ? [found] : [] }
  }

  if (mode === 'resume' || mode === 'tasks') {
    const tasks = req.projectId ? getActiveProjectTasks(req.projectId, 5) : []
    return { success: true, results: tasks.map((t, i) => taskToResult(t, 0.95 - i * 0.01)) }
  }

  if (mode === 'recent') {
    const results = [
      ...(req.projectId ? getActiveProjectTasks(req.projectId, 3).map((t, i) => taskToResult(t, 0.95 - i * 0.01)) : []),
      ...recentEpisodes(req.projectId, 8),
    ]
    return { success: true, results }
  }

  // ── search ──
  const query = String(req.query ?? '')
  if (!query.trim()) return { success: false, results: [], error: 'query is required' }

  const scope = req.scope as 'global' | 'project' | 'all' | undefined
  if (!getGlobalMemoryEnabled() && scope === 'global') {
    return {
      success: false,
      results: [],
      error: 'Глобальная память выключена пользователем: чтение запрещено. Проектная память — отдельная область.',
    }
  }

  const results = await searchAllSources({
    query,
    kind: req.kind as MemoryKind | undefined,
    scope,
    projectId: req.projectId,
    limit: req.limit,
    sources: req.sources as never,
    crossProject: req.crossProject,
  })

  // «Продолжим» — первым делом отдаём незавершённые задачи проекта,
  // а не случайное сообщение с этим словом из старого чата.
  const taskResults: RecallReplyResult[] = []
  if (req.projectId && !req.crossProject && isContinuationQuery(query)) {
    const tasks = getActiveProjectTasks(req.projectId, 3)
    tasks.forEach((task, i) => taskResults.push(taskToResult(task, 0.95 - i * 0.01)))
  }

  const hitIds = results.filter(r => r.source === 'memory' && r.item?.id).map(r => r.item!.id)
  if (hitIds.length > 0) {
    try { bumpMemoryHit(hitIds) } catch { /* ok */ }
  }

  return {
    success: true,
    results: [...taskResults, ...results.map(r => ({
      source: r.source,
      title: r.item?.title ?? null,
      content: r.content,
      score: r.score,
      // id нужен для дочитывания записи (mode=read)
      id: r.item?.id ?? r.messageId ?? r.chatId ?? r.sourceId,
      kind: r.item?.kind,
      scope: r.item?.scope,
      key: r.item?.key ?? null,
      status: r.item?.status,
      updatedAt: r.item?.updatedAt,
      chatId: r.chatId,
      chatTitle: r.chatTitle,
      messageId: r.messageId,
      role: r.role,
      date: r.date,
    }))],
  }
}

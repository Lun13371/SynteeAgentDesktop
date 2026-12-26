/**
 * projectTasks.ts — незавершённая работа проекта (переживает чаты).
 *
 * Зачем: раньше прогресс жил только в chat_working_memory (привязана к чату)
 * и в долгосрочных фактах, куда по инструкции нельзя писать временный
 * прогресс. В новом чате модель не могла восстановить, что делали и что
 * осталось. Project Tasks — промежуточный уровень памяти между рабочей
 * памятью чата и долгосрочными знаниями проекта.
 *
 * Заполняется детерминированно (без LLM): update_todo → completed/remaining/
 * nextAction; file_changed → modifiedFiles; save_memory → decisions;
 * завершение рана / смена статуса → status. Читается в новом чате
 * (curated-сводка, продолжение работы) и через recall_memory mode=resume/tasks.
 */

import { v4 as uuid } from 'uuid'
import { getDB } from '../db/handle'

export type ProjectTaskStatus = 'active' | 'paused' | 'blocked' | 'done' | 'cancelled'

export interface ProjectTask {
  id: string
  projectId: string
  chatId: string | null
  title: string
  goal: string | null
  status: ProjectTaskStatus
  completed: string[]
  remaining: string[]
  decisions: string[]
  modifiedFiles: string[]
  verification: { typecheck?: string; tests?: string; command?: string }
  nextAction: string | null
  branch: string | null
  sourceChats: string[]
  createdAt: number
  updatedAt: number
}

export interface ProjectTaskPatch {
  title?: string
  goal?: string | null
  status?: ProjectTaskStatus
  completed?: string[]
  remaining?: string[]
  decisions?: string[]
  modifiedFiles?: string[]
  verification?: ProjectTask['verification']
  nextAction?: string | null
  branch?: string | null
}

const MAX_FILES = 60
const MAX_LIST = 40

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    const parsed = JSON.parse(raw)
    return (parsed ?? fallback) as T
  } catch {
    return fallback
  }
}

function rowToTask(row: Record<string, unknown>): ProjectTask {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    chatId: (row.chat_id as string | null) ?? null,
    title: (row.title as string) ?? '',
    goal: (row.goal as string | null) ?? null,
    status: ((row.status as ProjectTaskStatus) ?? 'active'),
    completed: parseJson<string[]>(row.completed, []),
    remaining: parseJson<string[]>(row.remaining, []),
    decisions: parseJson<string[]>(row.decisions, []),
    modifiedFiles: parseJson<string[]>(row.modified_files, []),
    verification: parseJson<ProjectTask['verification']>(row.verification, {}),
    nextAction: (row.next_action as string | null) ?? null,
    branch: (row.branch as string | null) ?? null,
    sourceChats: parseJson<string[]>(row.source_chats, []),
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  }
}

function cleanList(items: unknown, max = MAX_LIST): string[] {
  if (!Array.isArray(items)) return []
  const out: string[] = []
  for (const item of items) {
    const text = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
    if (text && !out.includes(text)) out.push(text)
    if (out.length >= max) break
  }
  return out
}

/** Название чата (для заголовка задачи, если его ещё нет). */
function chatTitle(chatId: string): string | undefined {
  try {
    const row = getDB().prepare(`SELECT title FROM chats WHERE id = ?`).get(chatId) as { title?: string } | undefined
    const title = row?.title?.trim()
    if (!title) return undefined
    // Дефолтное имя чата не несёт смысла для задачи.
    if (/^(новый чат|new chat)/i.test(title)) return undefined
    return title.slice(0, 120)
  } catch {
    return undefined
  }
}

export function getProjectTask(id: string): ProjectTask | null {
  const row = getDB().prepare(`SELECT * FROM project_tasks WHERE id = ?`).get(id) as Record<string, unknown> | undefined
  return row ? rowToTask(row) : null
}

/** Активные (незавершённые) задачи проекта, свежие сверху. */
export function getActiveProjectTasks(projectId: string, limit = 5): ProjectTask[] {
  if (!projectId) return []
  const rows = getDB().prepare(
    `SELECT * FROM project_tasks
     WHERE project_id = ? AND status IN ('active', 'paused', 'blocked')
     ORDER BY updated_at DESC LIMIT ?`
  ).all(projectId, Math.max(1, Math.min(limit, 20))) as Record<string, unknown>[]
  return rows.map(rowToTask)
}

/** Все задачи проекта (включая завершённые) — для UI. */
export function listProjectTasks(projectId: string, limit = 50): ProjectTask[] {
  if (!projectId) return []
  const rows = getDB().prepare(
    `SELECT * FROM project_tasks WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?`
  ).all(projectId, Math.max(1, Math.min(limit, 200))) as Record<string, unknown>[]
  return rows.map(rowToTask)
}

export function getLatestActiveProjectTask(projectId: string): ProjectTask | null {
  return getActiveProjectTasks(projectId, 1)[0] ?? null
}

/** Текущая незавершённая задача конкретного чата (или null). */
export function getChatTask(chatId: string): ProjectTask | null {
  if (!chatId) return null
  const row = getDB().prepare(
    `SELECT * FROM project_tasks
     WHERE chat_id = ? AND status IN ('active', 'paused', 'blocked')
     ORDER BY updated_at DESC LIMIT 1`
  ).get(chatId) as Record<string, unknown> | undefined
  return row ? rowToTask(row) : null
}

function insertTask(task: ProjectTask): void {
  getDB().prepare(
    `INSERT INTO project_tasks
     (id, project_id, chat_id, title, goal, status, completed, remaining, decisions, modified_files, verification, next_action, branch, source_chats, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    task.id, task.projectId, task.chatId, task.title, task.goal, task.status,
    JSON.stringify(task.completed), JSON.stringify(task.remaining), JSON.stringify(task.decisions),
    JSON.stringify(task.modifiedFiles), JSON.stringify(task.verification),
    task.nextAction, task.branch, JSON.stringify(task.sourceChats), task.createdAt, task.updatedAt,
  )
}

function saveTask(task: ProjectTask): ProjectTask {
  getDB().prepare(
    `UPDATE project_tasks
     SET chat_id = ?, title = ?, goal = ?, status = ?, completed = ?, remaining = ?, decisions = ?,
         modified_files = ?, verification = ?, next_action = ?, branch = ?, source_chats = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    task.chatId, task.title, task.goal, task.status,
    JSON.stringify(task.completed), JSON.stringify(task.remaining), JSON.stringify(task.decisions),
    JSON.stringify(task.modifiedFiles), JSON.stringify(task.verification),
    task.nextAction, task.branch, JSON.stringify(task.sourceChats), task.updatedAt, task.id,
  )
  return task
}

/**
 * Синхронизация задачи с update_todo. Это главный источник прогресса:
 * completed/remaining/nextAction берутся из todo-списка агента.
 */
export function upsertTaskFromTodo(params: {
  projectId?: string
  chatId: string
  items: Array<{ text: string; status: string }>
  title?: string
}): ProjectTask | null {
  if (!params.projectId || !params.chatId) return null
  const items = Array.isArray(params.items) ? params.items : []
  if (items.length === 0) return null

  const now = Date.now()
  const existing = getChatTask(params.chatId)
  const completed = cleanList(items.filter(i => i.status === 'done' || i.status === 'skipped').map(i => i.text))
  const remaining = cleanList(items.filter(i => i.status === 'pending' || i.status === 'in_progress').map(i => i.text))
  const inProgress = items.find(i => i.status === 'in_progress')?.text ?? remaining[0] ?? null
  const nextAction = remaining.length > 0 ? String(inProgress ?? remaining[0]).slice(0, 300) : null

  // Все пункты закрыты → задача завершена (агент дошёл до конца плана).
  const status: ProjectTaskStatus = remaining.length === 0 && completed.length > 0 ? 'done' : 'active'

  if (existing) {
    const updated: ProjectTask = {
      ...existing,
      chatId: params.chatId,
      title: params.title ?? existing.title,
      status,
      completed,
      remaining,
      nextAction: status === 'done' ? null : nextAction,
      sourceChats: existing.sourceChats.includes(params.chatId) ? existing.sourceChats : [...existing.sourceChats, params.chatId].slice(-10),
      updatedAt: now,
    }
    return saveTask(updated)
  }

  const title = params.title ?? chatTitle(params.chatId) ?? remaining[0] ?? completed[0] ?? 'Задача проекта'
  const task: ProjectTask = {
    id: uuid(),
    projectId: params.projectId,
    chatId: params.chatId,
    title: String(title).slice(0, 120),
    goal: null,
    status,
    completed,
    remaining,
    decisions: [],
    modifiedFiles: [],
    verification: {},
    nextAction: status === 'done' ? null : nextAction,
    branch: null,
    sourceChats: [params.chatId],
    createdAt: now,
    updatedAt: now,
  }
  insertTask(task)
  return task
}

/** Частичное обновление задачи (статус, цель, следующий шаг, проверка и т.д.). */
export function updateProjectTask(id: string, patch: ProjectTaskPatch): ProjectTask | null {
  const existing = getProjectTask(id)
  if (!existing) return null
  const updated: ProjectTask = {
    ...existing,
    ...patch,
    completed: patch.completed ? cleanList(patch.completed) : existing.completed,
    remaining: patch.remaining ? cleanList(patch.remaining) : existing.remaining,
    decisions: patch.decisions ? cleanList(patch.decisions) : existing.decisions,
    modifiedFiles: patch.modifiedFiles ? cleanList(patch.modifiedFiles, MAX_FILES) : existing.modifiedFiles,
    verification: patch.verification ?? existing.verification,
    updatedAt: Date.now(),
  }
  return saveTask(updated)
}

export function setProjectTaskStatus(id: string, status: ProjectTaskStatus): ProjectTask | null {
  return updateProjectTask(id, { status })
}

export function deleteProjectTask(id: string): boolean {
  return getDB().prepare(`DELETE FROM project_tasks WHERE id = ?`).run(id).changes > 0
}

/** Найти активную задачу для правки: задача чата → последняя активная проекта. */
function resolveTaskForEdit(projectId: string, chatId: string): ProjectTask | null {
  return getChatTask(chatId) ?? getLatestActiveProjectTask(projectId)
}

/** Добавить изменённые файлы к активной задаче (из file_changed). */
export function appendTaskFiles(projectId: string, chatId: string, files: string[]): void {
  if (!projectId || !chatId) return
  const task = resolveTaskForEdit(projectId, chatId)
  if (!task) return
  const normalized = files
    .map(f => f.replace(/\\/g, '/').replace(/^\.\//, '').trim())
    .filter(f => f && !task.modifiedFiles.includes(f))
  if (normalized.length === 0) return
  updateProjectTask(task.id, { modifiedFiles: [...task.modifiedFiles, ...normalized] })
}

/** Добавить принятое решение/итог к активной задаче. */
export function appendTaskDecision(projectId: string, chatId: string, text: string): void {
  if (!projectId || !chatId || !text.trim()) return
  const task = resolveTaskForEdit(projectId, chatId)
  if (!task) return
  updateProjectTask(task.id, { decisions: [...task.decisions, text] })
}

/** Зафиксировать результат проверки (typecheck/tests/command). */
export function recordTaskVerification(projectId: string, chatId: string, key: 'typecheck' | 'tests' | 'command', value: string): void {
  if (!projectId || !chatId) return
  const task = resolveTaskForEdit(projectId, chatId)
  if (!task) return
  updateProjectTask(task.id, { verification: { ...task.verification, [key]: value.slice(0, 120) } })
}

const CONTINUATION_RE = /(продолж|продолжь|продолжа|дальше|с того места|где мы остан|где останов|остановились|не доделал|додела|continue|resume|carry on|where we left)/i

/** Похоже ли сообщение пользователя на «продолжить прошлую работу». */
export function isContinuationQuery(query: string | undefined): boolean {
  return !!query && CONTINUATION_RE.test(query)
}

const TASK_STATUS_LABEL: Record<ProjectTaskStatus, string> = {
  active: 'в работе',
  paused: 'на паузе',
  blocked: 'заблокирована',
  done: 'завершена',
  cancelled: 'отменена',
}

/** Компактное представление задачи для промпта/инструмента. */
export function formatProjectTaskBriefing(task: ProjectTask, detailed = false): string {
  const lines: string[] = [`Задача: ${task.title} (${TASK_STATUS_LABEL[task.status] ?? task.status})`]
  if (task.goal) lines.push(`Цель: ${task.goal}`)
  if (task.completed.length) lines.push(`Сделано: ${task.completed.slice(0, detailed ? 20 : 4).join('; ')}`)
  if (task.remaining.length) lines.push(`Осталось: ${task.remaining.slice(0, detailed ? 20 : 4).join('; ')}`)
  if (task.nextAction) lines.push(`Следующий шаг: ${task.nextAction}`)
  if (task.decisions.length) lines.push(`Решения: ${task.decisions.slice(-(detailed ? 8 : 2)).join('; ')}`)
  if (task.modifiedFiles.length) lines.push(`Изменённые файлы: ${task.modifiedFiles.slice(0, detailed ? 20 : 6).join(', ')}`)
  const checks = Object.entries(task.verification ?? {}).filter(([, v]) => v)
  if (checks.length) lines.push(`Проверки: ${checks.map(([k, v]) => `${k}=${v}`).join(', ')}`)
  if (task.branch) lines.push(`Ветка: ${task.branch}`)
  if (detailed) lines.push(`Обновлено: ${new Date(task.updatedAt).toLocaleString('ru')}; чатов-источников: ${task.sourceChats.length}`)
  return lines.join('\n')
}

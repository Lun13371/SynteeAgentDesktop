import type { Project, ProjectSourcesTrust } from '../../shared/types'
import { normalizeProjectSourcesTrust } from '../../shared/types/projectSources'
import { v4 as uuid } from 'uuid'
import { basename } from 'path'
import { getDB } from './handle'
import { deleteChat } from './chats'

// === PROJECTS ===

export function createProject(workdir: string, projectContext?: string): Project {
  const db = getDB()
  const now = Date.now()
  const name = basename(workdir) || workdir
  // Если проект с таким workdir уже существует — возвращаем его (UNIQUE на workdir).
  const existing = db.prepare(`SELECT * FROM projects WHERE workdir = ?`).get(workdir) as Project | undefined
  if (existing) {
    // Обновляем last_used и контекст если передан новый
    if (projectContext) {
      db.prepare(`UPDATE projects SET project_context = ?, last_used = ? WHERE id = ?`).run(projectContext, now, existing.id)
    } else {
      db.prepare(`UPDATE projects SET last_used = ? WHERE id = ?`).run(now, existing.id)
    }
    return { ...existing, lastUsed: now, projectContext: projectContext ?? existing.projectContext }
  }
  const project: Project = {
    id: uuid(),
    name,
    workdir,
    projectContext,
    createdAt: now,
    lastUsed: now,
  }
  db.prepare(`INSERT INTO projects (id, name, workdir, project_context, created_at, last_used) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(project.id, project.name, project.workdir, projectContext ?? null, project.createdAt, project.lastUsed)
  return project
}

type ProjectRow = Omit<Project, 'contextFiles' | 'autoDiscoverInstructions' | 'disabledDiscoveryFiles' | 'sourcesTrust'> & {
  contextFilesRaw: string | null
  autoDiscoverRaw: number
  disabledDiscoveryFilesRaw: string | null
  sourcesTrustRaw: string | null
}

const PROJECT_SELECT = `
  SELECT id, name, workdir, project_context as projectContext, verification_command as verificationCommand,
         color, icon, context_files as contextFilesRaw, auto_discover_instructions as autoDiscoverRaw,
         disabled_discovery_files as disabledDiscoveryFilesRaw, sources_trust as sourcesTrustRaw,
         created_at as createdAt, last_used as lastUsed
  FROM projects`

/** Гидратация строки projects в Project (JSON-поля + дефолты). */
function mapProjectRow(r: ProjectRow): Project {
  return {
    ...r,
    contextFiles: parseContextFiles(r.contextFilesRaw),
    autoDiscoverInstructions: r.autoDiscoverRaw !== 0,
    disabledDiscoveryFiles: parseContextFiles(r.disabledDiscoveryFilesRaw),
    sourcesTrust: normalizeProjectSourcesTrust(parseJson(r.sourcesTrustRaw)),
    contextFilesRaw: undefined,
    autoDiscoverRaw: undefined,
    disabledDiscoveryFilesRaw: undefined,
    sourcesTrustRaw: undefined,
  } as Project
}

export function getAllProjects(): Project[] {
  const rows = getDB().prepare(`${PROJECT_SELECT} ORDER BY last_used DESC`).all() as ProjectRow[]
  return rows.map(mapProjectRow)
}

export function renameProject(id: string, name: string): void {
  getDB().prepare('UPDATE projects SET name = ? WHERE id = ?').run(name, id)
}

export function setProjectVerificationCommand(id: string, command: string | null): void {
  getDB().prepare('UPDATE projects SET verification_command = ? WHERE id = ?').run(command, id)
}

export function setProjectAppearance(id: string, color: string, icon: string): void {
  getDB().prepare('UPDATE projects SET color = ?, icon = ? WHERE id = ?').run(color, icon, id)
}

/**
 * Перепривязка проекта к другой папке (папку удалили/переименовали/перенесли).
 *
 * Чаты хранят workdir денормализованно (кэш из projects) — обновляем и их,
 * иначе инструменты агента продолжат работать в старом, уже несуществующем
 * каталоге. projectContext: undefined — оставить прежний, null — сбросить
 * (контекст старой папки после переезда заведомо неверен).
 */
export function setProjectWorkdir(id: string, workdir: string, projectContext?: string | null): void {
  const db = getDB()
  db.transaction(() => {
    if (projectContext === undefined) {
      db.prepare('UPDATE projects SET workdir = ? WHERE id = ?').run(workdir, id)
    } else {
      db.prepare('UPDATE projects SET workdir = ?, project_context = ? WHERE id = ?').run(workdir, projectContext, id)
    }
    db.prepare('UPDATE chats SET workdir = ? WHERE project_id = ?').run(workdir, id)
  })()
}

export function deleteProject(id: string, deleteChats = false): void {
  const db = getDB()
  db.transaction(() => {
    if (deleteChats) {
      // Удаляем все чаты проекта (с полным каскадом: граф, summary, memory, messages)
      const chatIds = db.prepare('SELECT id FROM chats WHERE project_id = ?').all(id) as { id: string }[]
      for (const { id: chatId } of chatIds) {
        deleteChat(chatId)
      }
    } else {
      // Чаты остаются, но workdir и project_context зануляем —
      // иначе migrateChatsToProjects() пересоздаст проект при следующем старте.
      db.prepare(
        'UPDATE chats SET project_id = NULL, workdir = NULL, project_context = NULL WHERE project_id = ?'
      ).run(id)
    }
    db.prepare('DELETE FROM projects WHERE id = ?').run(id)
  })()
}

export function getProjectById(id: string): Project | undefined {
  const row = getDB().prepare(`${PROJECT_SELECT} WHERE id = ?`).get(id) as ProjectRow | undefined
  return row ? mapProjectRow(row) : undefined
}

/** Проект по рабочей папке (workdir UNIQUE). */
export function getProjectByWorkdir(workdir: string): Project | undefined {
  const row = getDB().prepare(`SELECT id FROM projects WHERE workdir = ?`).get(workdir) as { id: string } | undefined
  return row ? getProjectById(row.id) : undefined
}

/** Парсит JSON-массив путей к .md файлам из БД. null/пусто → undefined. */
function parseContextFiles(raw: string | null): string[] | undefined {
  if (!raw) return undefined
  try {
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr : undefined
  } catch { return undefined }
}

/** Парсит JSON-значение из БД. null/битый JSON → undefined. */
function parseJson(raw: string | null): unknown {
  if (!raw) return undefined
  try {
    return JSON.parse(raw)
  } catch { return undefined }
}

/** Сохраняет политику доверия к источникам проекта (MCP/скиллы/команды/плагины). */
export function setProjectSourcesTrust(id: string, trust: ProjectSourcesTrust): void {
  const normalized = normalizeProjectSourcesTrust(trust)
  getDB().prepare(`UPDATE projects SET sources_trust = ? WHERE id = ?`)
    .run(JSON.stringify(normalized), id)
}

/** Сохраняет настройки контекстных файлов: кастомные файлы, авто-дискавери,
 *  отключённые стандартные файлы. */
export function setProjectContextFiles(
  id: string,
  files: string[],
  autoDiscover: boolean,
  disabledDiscoveryFiles?: string[],
): void {
  getDB().prepare(
    `UPDATE projects SET context_files = ?, auto_discover_instructions = ?, disabled_discovery_files = ? WHERE id = ?`
  ).run(
    JSON.stringify(files),
    autoDiscover ? 1 : 0,
    JSON.stringify(disabledDiscoveryFiles ?? []),
    id,
  )
}

export function touchProject(id: string): void {
  getDB().prepare('UPDATE projects SET last_used = ? WHERE id = ?').run(Date.now(), id)
}

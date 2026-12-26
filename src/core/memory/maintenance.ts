/**
 * maintenance.ts — диагностика recall и безопасная очистка памяти.
 *
 * Диагностика показывает, что реально находит и что попадёт в контекст
 * модели по запросу (результаты по источникам, curated-сводка, активные
 * задачи) — качество памяти проверяется на конкретных примерах, а не на
 * ощущениях.
 *
 * Очистка работает в два шага: preview (dryRun=true, по умолчанию) ничего не
 * меняет, apply (dryRun=false) удаляет только точные дубликаты (не ручные и
 * не закреплённые) и записи, прошедшие критерии forget-policy.
 */

import { getDB } from '../db/handle'
import {
  buildCuratedSummary,
  searchAllSources,
  getMemoryStats,
} from './MemoryStore'
import { getActiveProjectTasks, type ProjectTask } from './projectTasks'
import { getGlobalMemoryEnabled, getMemorySettings } from './globalMemorySettings'

export interface DiagnosisResultRow {
  source: string
  score: number
  title: string | null
  id: string | null
  snippet: string
  semanticScore?: number
  lexicalScore?: number
}

export interface MemoryDiagnosis {
  query: string
  durationMs: number
  results: DiagnosisResultRow[]
  bySource: Record<string, number>
  curatedSummary: string
  curatedChars: number
  activeTasks: ProjectTask[]
  notes: string[]
}

const PROTECTED_SOURCES = new Set(['user_explicit', 'user_manual'])

/** Что найдёт recall и что уйдёт в промпт по данному запросу. */
export async function diagnoseRecall(query: string, projectId?: string): Promise<MemoryDiagnosis> {
  const started = Date.now()
  const settings = getMemorySettings()
  const notes: string[] = []
  if (!settings.enabled) {
    notes.push('Память выключена — recall ничего не вернёт.')
  }
  if (!settings.project) notes.push('Память проектов выключена — проектные знания и задачи не участвуют.')
  if (!settings.chat) notes.push('Память чатов выключена — сообщения/резюме/логи не ищутся.')
  if (!getGlobalMemoryEnabled()) notes.push('Глобальная память выключена — факты о пользователе не участвуют.')

  const results = query.trim()
    ? await searchAllSources({ query, projectId, limit: 20 })
    : []

  const bySource: Record<string, number> = {}
  for (const r of results) bySource[r.source] = (bySource[r.source] ?? 0) + 1

  const curated = buildCuratedSummary(projectId, { query })
  const activeTasks = projectId ? getActiveProjectTasks(projectId, 5) : []
  if (activeTasks.length > 0 && !curated.includes('[Активная задача проекта]')) {
    notes.push('Активные задачи есть, но не попали в сводку (бюджет или ошибка чтения).')
  }
  if (query.trim() && results.length === 0) {
    notes.push('Ничего не найдено: попробуйте другие слова или crossProject (поиск по всем проектам).')
  }

  return {
    query,
    durationMs: Date.now() - started,
    results: results.map(r => ({
      source: r.source,
      score: Number(r.score.toFixed(4)),
      title: r.item?.title ?? null,
      id: r.item?.id ?? r.messageId ?? r.chatId ?? r.sourceId ?? null,
      snippet: r.content.slice(0, 300),
      semanticScore: r.semanticScore,
      lexicalScore: r.lexicalScore,
    })),
    bySource,
    curatedSummary: curated,
    curatedChars: curated.length,
    activeTasks,
    notes,
  }
}

export interface CleanupDuplicateGroup {
  keepId: string
  keepTitle: string
  deleteIds: string[]
  preview: string
}

export interface CleanupReport {
  dryRun: boolean
  totalItems: number
  duplicateGroups: CleanupDuplicateGroup[]
  staleCandidates: number
  archivedOldCandidates: number
  deletedDuplicates: number
  deletedStale: number
  deletedArchived: number
}

function normContent(content: string): string {
  return content.toLowerCase().replace(/\s+/g, ' ').replace(/[.,;:!?]+$/g, '').trim().slice(0, 240)
}

/**
 * Очистка памяти. dryRun=true — только отчёт (ничего не меняет).
 * dryRun=false — удаляет:
 *   1) точные дубликаты контента (в пределах scope+владельца); остаётся
 *      запись с приоритетом pinned → ручной источник → важность → свежесть;
 *   2) записи, проходящие forget-policy (importance < 0.2, не ручные, не
 *      закреплённые, не запрашивались 30+ дней);
 *   3) archived/superseded старше 90 дней.
 */
export function runMemoryCleanup(options: { dryRun?: boolean; projectId?: string } = {}): CleanupReport {
  const dryRun = options.dryRun !== false
  const db = getDB()
  const scopeFilter = options.projectId ? `WHERE project_id = ?` : ''
  const scopeArgs = options.projectId ? [options.projectId] : []
  const rows = db.prepare(`SELECT * FROM memory_items ${scopeFilter}`).all(...scopeArgs) as Array<Record<string, unknown>>

  const totalItems = rows.length
  const groups = new Map<string, Array<Record<string, unknown>>>()
  for (const row of rows) {
    const owner = `${row.scope}|${row.project_id ?? ''}|${row.chat_id ?? ''}`
    const key = `${owner}|${normContent(String(row.content ?? ''))}`
    if (!key.endsWith('|')) {
      const list = groups.get(key) ?? []
      list.push(row)
      groups.set(key, list)
    }
  }

  const duplicateGroups: CleanupDuplicateGroup[] = []
  const deleteDuplicateIds: string[] = []
  for (const list of groups.values()) {
    if (list.length < 2) continue
    const sorted = [...list].sort((a, b) => {
      const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
      if (pinDiff !== 0) return pinDiff
      const manDiff = Number(PROTECTED_SOURCES.has(String(b.source ?? ''))) - Number(PROTECTED_SOURCES.has(String(a.source ?? '')))
      if (manDiff !== 0) return manDiff
      const impDiff = Number(b.importance ?? 0) - Number(a.importance ?? 0)
      if (impDiff !== 0) return impDiff
      return Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0)
    })
    const keep = sorted[0]
    // Никогда не удаляем закреплённые и ручные записи даже как «дубликат».
    const toDelete = sorted.slice(1).filter(r => !r.pinned && !PROTECTED_SOURCES.has(String(r.source ?? '')))
    if (toDelete.length === 0) continue
    duplicateGroups.push({
      keepId: String(keep.id),
      keepTitle: String(keep.title ?? ''),
      deleteIds: toDelete.map(r => String(r.id)),
      preview: String(keep.content ?? '').slice(0, 120),
    })
    deleteDuplicateIds.push(...toDelete.map(r => String(r.id)))
  }

  const now = Date.now()
  const cutoff30 = now - 30 * 24 * 60 * 60 * 1000
  const cutoff90 = now - 90 * 24 * 60 * 60 * 1000
  const staleIds = rows
    .filter(r => !r.pinned
      && !PROTECTED_SOURCES.has(String(r.source ?? ''))
      && Number(r.importance ?? 0) < 0.2
      && (r.last_accessed_at == null || Number(r.last_accessed_at) < cutoff30)
      && Number(r.created_at ?? now) < cutoff30)
    .map(r => String(r.id))
  const archivedOldIds = rows
    .filter(r => !r.pinned
      && !PROTECTED_SOURCES.has(String(r.source ?? ''))
      && ['archived', 'superseded', 'rejected'].includes(String(r.status ?? ''))
      && Number(r.updated_at ?? now) < cutoff90)
    .map(r => String(r.id))

  let deletedDuplicates = 0
  let deletedStale = 0
  let deletedArchived = 0
  if (!dryRun) {
    const del = db.prepare(`DELETE FROM memory_items WHERE id = ?`)
    const tx = db.transaction(() => {
      for (const id of deleteDuplicateIds) deletedDuplicates += del.run(id).changes
      for (const id of staleIds) deletedStale += del.run(id).changes
      for (const id of archivedOldIds) deletedArchived += del.run(id).changes
    })
    tx()
  }

  return {
    dryRun,
    totalItems,
    duplicateGroups: duplicateGroups.slice(0, 100),
    staleCandidates: staleIds.length,
    archivedOldCandidates: archivedOldIds.length,
    deletedDuplicates,
    deletedStale,
    deletedArchived,
  }
}

/** Сводка для UI/диагностики: размеры и распределение памяти. */
export function getMemoryHealthSummary(): {
  total: number
  byStatus: Record<string, number>
  bySource: Record<string, number>
} {
  const db = getDB()
  const byStatusRows = db.prepare(`SELECT COALESCE(status, 'active') AS s, COUNT(*) AS c FROM memory_items GROUP BY s`).all() as Array<{ s: string; c: number }>
  const bySourceRows = db.prepare(`SELECT source AS s, COUNT(*) AS c FROM memory_items GROUP BY s`).all() as Array<{ s: string; c: number }>
  const stats = getMemoryStats()
  return {
    total: stats.total,
    byStatus: Object.fromEntries(byStatusRows.map(r => [r.s, r.c])),
    bySource: Object.fromEntries(bySourceRows.map(r => [r.s, r.c])),
  }
}

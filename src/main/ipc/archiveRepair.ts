/**
 * Восстановление recall-архива из БД (аудит сжатия, P0-3).
 *
 * Проблема, которую это закрывает: архив оригиналов живёт в
 * `assistants-state/<chat>.json` и ограничен по числу записей. Пока лимит не
 * достигнут — всё честно. Но как только он упёрся, старые записи вытесняются,
 * а `[recall:id]` в истории БД остаются: модель зовёт recall_context и получает
 * «Context archive entry not found».
 *
 * Между тем оригинал tool-результата НЕ потерян: при персистентном триме
 * `chat_compact_history.trimmed_tool_steps` хранит снимок прежних tool_steps
 * (он нужен для отката сжатия). Здесь мы этим пользуемся: находим в истории
 * ссылки, которых нет в архиве, и восстанавливаем записи из снимков.
 *
 * Вызывается в main перед стартом воркера (архив читается воркером с диска) и
 * только когда архив реально упёрся в лимит — иначе вытеснения быть не может,
 * а полный проход по истории на каждом сообщении не нужен.
 */
import { app } from 'electron'
import { loadAssistantState, saveAssistantState } from '../../core/context/assistantState'
import { MAX_JANITOR_ARCHIVE_ENTRIES, type JanitorArchiveEntry } from '../../core/context/janitor'
import { listCompactHistory } from '../../core/db'
import { getMessagesCached } from './historyCache'
import { log } from '../../core/logger'

interface StepLike {
  type?: string
  callId?: string
  content?: unknown
}

interface SnapshotLike {
  id?: string
  toolSteps?: StepLike[]
  iterations?: Array<{ steps?: StepLike[] }>
}

function stepsOf(row: { toolSteps?: unknown; iterations?: unknown }): StepLike[] {
  const out: StepLike[] = []
  if (Array.isArray(row.toolSteps)) out.push(...(row.toolSteps as StepLike[]))
  if (Array.isArray(row.iterations)) {
    for (const iteration of row.iterations as Array<{ steps?: StepLike[] }>) {
      if (Array.isArray(iteration?.steps)) out.push(...iteration.steps)
    }
  }
  return out
}

/** Оригинальный текст tool-результата из снимка отката. */
function originalFromSnapshot(snapshot: SnapshotLike | undefined, callId: string, stub: string): string | null {
  if (!snapshot) return null
  const steps = [
    ...(Array.isArray(snapshot.toolSteps) ? snapshot.toolSteps : []),
    ...(Array.isArray(snapshot.iterations) ? snapshot.iterations.flatMap(i => i?.steps ?? []) : []),
  ]
  const results = steps.filter(step => step?.type === 'tool_result' && typeof step.content === 'string')
  const byCall = callId ? results.find(step => step.callId === callId) : undefined
  const picked = byCall ?? results.find(step => step.content !== stub)
  if (!picked || typeof picked.content !== 'string' || picked.content === stub) return null
  return picked.content
}

export interface ArchiveRepairReport {
  /** Сколько записей восстановлено из БД. */
  added: number
  /** Сколько ссылок нашли в истории, но восстановить не удалось. */
  unresolved: number
  /** Архив не упёрся в лимит — восстановление не требовалось. */
  skipped?: boolean
}

/**
 * Достраивает архив записями, на которые ссылается история, но которых в нём
 * уже нет. Ничего не удаляет и не переписывает существующие записи.
 */
export function repairArchiveFromDb(chatId: string): ArchiveRepairReport {
  const empty: ArchiveRepairReport = { added: 0, unresolved: 0 }
  if (!chatId || chatId.startsWith('sidechat:')) return { ...empty, skipped: true }
  const userDataPath = app.getPath('userData')
  const state = loadAssistantState(userDataPath, chatId)
  const archive = state?.janitorArchive ?? []
  // Пока лимит не достигнут, вытеснения не было: ссылки не могут быть битыми.
  if (archive.length < MAX_JANITOR_ARCHIVE_ENTRIES) return { ...empty, skipped: true }

  const known = new Set(archive.map(entry => entry.id))
  const refs = new Map<string, { messageId: string; callId: string; summary: string }>()
  let rows: ReturnType<typeof getMessagesCached>
  try {
    rows = getMessagesCached(chatId)
  } catch {
    return { ...empty, skipped: true }
  }
  for (const row of rows) {
    for (const step of stepsOf(row as { toolSteps?: unknown; iterations?: unknown })) {
      if (typeof step.content !== 'string' || !step.content.includes('[recall:')) continue
      for (const match of step.content.matchAll(/\[recall:([^\]\s]+)\]/g)) {
        if (known.has(match[1]) || refs.has(match[1])) continue
        refs.set(match[1], { messageId: row.id, callId: step.callId ?? '', summary: step.content })
      }
    }
  }
  if (refs.size === 0) return empty

  // Снимки отката: messageId → прежние tool_steps/iterations.
  const snapshots = new Map<string, SnapshotLike>()
  try {
    for (const record of listCompactHistory(chatId, 50)) {
      if (!record.trimmedToolSteps) continue
      const parsed = JSON.parse(record.trimmedToolSteps) as SnapshotLike[]
      for (const snapshot of Array.isArray(parsed) ? parsed : []) {
        if (snapshot?.id && !snapshots.has(snapshot.id)) snapshots.set(snapshot.id, snapshot)
      }
    }
  } catch { /* битый снимок — просто не восстановим эту запись */ }

  const added: JanitorArchiveEntry[] = []
  let unresolved = 0
  for (const [id, ref] of refs) {
    const original = originalFromSnapshot(snapshots.get(ref.messageId), ref.callId, ref.summary)
    if (!original) { unresolved++; continue }
    added.push({
      id,
      originalMessages: [{ role: 'tool', tool_call_id: ref.callId, content: original } as never],
      summary: ref.summary,
      ts: Date.now(),
    })
  }
  if (added.length === 0) {
    if (unresolved > 0) log('[archive-repair] unresolved=%d chatId=%s', unresolved, chatId)
    return { added: 0, unresolved }
  }
  const saved = saveAssistantState(userDataPath, chatId, {
    janitorArchive: [...archive, ...added],
  }, { keepIds: [...refs.keys()] })
  if (!saved) return { added: 0, unresolved: unresolved + added.length }
  log('[archive-repair] restored=%d unresolved=%d chatId=%s', added.length, unresolved, chatId)
  return { added: added.length, unresolved }
}

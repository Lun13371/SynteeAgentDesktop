/**
 * Recall-архив должен хранить ПОЛНЫЕ оригиналы tool-результатов, даже если
 * джanitor строил запись уже по AI-проекции (свёрнутый/усечённый текст).
 * Оригиналы берём из messages.tool_steps, которые больше не переписываются.
 */

import type { Message } from '../../shared/types'
import type { JanitorArchiveEntry } from '../../core/context/janitor'

interface ArchiveOriginalMessage {
  role?: string
  tool_call_id?: string
  content?: unknown
  messageId?: string
  [key: string]: unknown
}

function buildOriginalIndex(liveMessages: Message[]): {
  byMessageCall: Map<string, string>
  byCall: Map<string, Set<string>>
} {
  const byMessageCall = new Map<string, string>()
  const byCall = new Map<string, Set<string>>()
  for (const message of liveMessages) {
    for (const step of message.toolSteps ?? []) {
      if (step.type !== 'tool_result' || typeof step.content !== 'string') continue
      const callId = step.callId ?? ''
      byMessageCall.set(`${message.id}\u0000${callId}`, step.content)
      if (callId) {
        let set = byCall.get(callId)
        if (!set) { set = new Set(); byCall.set(callId, set) }
        set.add(step.content)
      }
    }
  }
  return { byMessageCall, byCall }
}

/**
 * Возвращает копии записей архива, где tool-оригиналы заменены полными
 * текстами из сообщений (если они там есть). Неизвестные/старые записи,
 * для которых оригинал не найден, остаются как есть — не затираем их.
 */
export function hydrateArchiveOriginals<T extends JanitorArchiveEntry>(
  archive: T[],
  liveMessages: Message[],
): T[] {
  if (!archive.length || !liveMessages.length) return archive
  const { byMessageCall, byCall } = buildOriginalIndex(liveMessages)
  return archive.map(entry => {
    const originals = entry.originalMessages as unknown as ArchiveOriginalMessage[] | undefined
    if (!Array.isArray(originals) || originals.length === 0) return entry
    let changed = false
    const next = originals.map(orig => {
      if (!orig || orig.role !== 'tool' || typeof orig.content !== 'string') return orig
      const callId = orig.tool_call_id ?? ''
      const mid = typeof orig.messageId === 'string' ? orig.messageId : ''
      let full = mid ? byMessageCall.get(`${mid}\u0000${callId}`) : undefined
      if (full === undefined && callId) {
        const candidates = byCall.get(callId)
        if (candidates?.size === 1) full = candidates.values().next().value as string
      }
      if (full === undefined || full === orig.content) return orig
      changed = true
      return { ...orig, content: full }
    })
    return changed ? { ...entry, originalMessages: next as unknown as JanitorArchiveEntry['originalMessages'] } : entry
  })
}

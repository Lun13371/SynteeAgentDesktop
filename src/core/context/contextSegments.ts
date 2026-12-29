/**
 * Прогрессивные индексированные сегменты внутри одного длинного хода.
 *
 * prepareSegments() — чистая подготовка: исходные сообщения и recall-архив
 * не меняются до commit(). Сворачиваются только старые завершённые пачки
 * tool-результатов: каждый результат остаётся на своём месте рядом со своим
 * tool_call (пара не разрывается), меняется только content на краткий
 * структурированный вывод с [recall:id]. Пользовательские, системные,
 * reasoning-сообщения и свежий хвост не трогаются.
 *
 * archiveTool() — немедленная архивация одного tool-оригинала для обработки
 * пачки инструментов ДО запроса к модели. При небезопасности/нехватке места
 * возвращает undefined и ничего не меняет в архиве.
 */
import type { ChatMessage } from './contextManager'
import { JANITOR_MARKER } from '../../shared/assistants'
import {
  computeTailBoundary,
  summarizeToolResult,
  toolCallDetail,
  PINNED_TOOLS,
  FILE_MUTATORS,
  MAX_JANITOR_ARCHIVE_ENTRIES,
  MAX_JANITOR_ARCHIVE_CHARS,
  type Janitor,
  type JanitorArchiveEntry,
  type ArchiveCapacity,
} from './janitor'
import { estimateTokens } from '../tokens/usageTracker'

const MESSAGE_OVERHEAD_TOKENS = 8
const IMAGE_ESTIMATE_TOKENS = 1500

const PLAN_TOOL_NAMES = new Set([
  ...PINNED_TOOLS,
  'todo_write', 'create_plan', 'update_plan', 'set_plan', 'plan', 'exit_plan_mode',
])
const DIFF_TOOL_NAMES = new Set([
  ...FILE_MUTATORS,
  'apply_patch', 'patch_file', 'multi_edit', 'replace_in_file', 'edit_file', 'write_file',
])
const VISUAL_TOOL_NAMES = new Set([
  'analyze_image', 'analyze_video', 'generate_image', 'image_generation', 'view_image',
  'read_image', 'screenshot', 'browser_screenshot', 'take_screenshot',
])

interface SegmentToolCall {
  name: string
  detail: string
}

interface CompletedToolBatch {
  assistantIndex: number
  calls: Map<string, SegmentToolCall>
  results: Map<string, number>
}

interface PlannedSegmentEntry {
  original: ChatMessage
  entry: JanitorArchiveEntry
}

/** Консервативная оценка токенов без LLM: tiktoken + нижняя граница по длине. */
function textTokens(text: unknown): number {
  if (typeof text !== 'string' || !text) return 0
  const estimated = estimateTokens(text)
  const lowerBound = Math.ceil(text.length / 4)
  const value = Number.isFinite(estimated) ? Math.max(estimated, lowerBound) : lowerBound
  return Math.max(0, Math.ceil(value))
}

function messageTokens(message: ChatMessage): number {
  let total = MESSAGE_OVERHEAD_TOKENS
  total += textTokens(message.content)
  if (message.name) total += textTokens(message.name)
  if (message.tool_call_id) total += textTokens(message.tool_call_id)
  if (message.tool_calls?.length) {
    for (const call of message.tool_calls) {
      total += textTokens(call.id)
      total += textTokens(call.function?.name)
      total += textTokens(call.function?.arguments)
    }
  }
  if (message.thinking_blocks?.length) {
    for (const block of message.thinking_blocks) {
      total += textTokens(block.thinking)
      total += textTokens(block.signature)
    }
  }
  if (message.reasoning_content) total += textTokens(message.reasoning_content)
  if (message.imagePaths?.length) total += message.imagePaths.length * IMAGE_ESTIMATE_TOKENS
  return total
}

function estimateMessagesTokens(messages: ChatMessage[]): number {
  let total = 0
  for (const message of messages) total += messageTokens(message)
  return total
}

function fnv1a(text: string, seed: number): string {
  let hash = seed >>> 0
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}

/** Стабильный id сегмента: одинаковый оригинал даёт одинаковый id. */
function archiveIdBase(original: ChatMessage): string {
  const key = `${original.role}\u0000${original.tool_call_id ?? ''}\u0000${original.name ?? ''}\u0000${original.content}`
  return `seg-${fnv1a(key, 0x811c9dc5)}-${fnv1a(key, 0x9e3779b9)}`
}

function sameOriginalBinding(a: ChatMessage | undefined, b: ChatMessage): boolean {
  return !!a && a.role === b.role && a.tool_call_id === b.tool_call_id
    && typeof a.content === 'string' && a.content === b.content
    && (a.name ?? '') === (b.name ?? '')
}

function isReadySegment(message: ChatMessage): boolean {
  if (message.janitorCollapsed) return true
  const content = typeof message.content === 'string' ? message.content : ''
  // Сообщение, уже ссылающееся на архив (`[recall:...]`), повторно не сворачиваем:
  // иначе новая архивная запись сохранила бы сокращение вместо полного оригинала.
  return content.startsWith(JANITOR_MARKER) || content.includes('[recall:')
}

function isVisualContent(content: string): boolean {
  return /data:image\//i.test(content)
    || /"type"\s*:\s*"(?:image_url|input_image)"/i.test(content)
    || /"image_url"\s*:/i.test(content)
}

function isDiffContent(content: string): boolean {
  return /^(?:diff --git |Index: |--- a\/|\+\+\+ b\/|@@ )/m.test(content)
}

function isErrorContent(content: string): boolean {
  for (const match of content.matchAll(/\[exit:\s*([^\]]+)\]/g)) {
    if (match[1].trim() !== '0') return true
  }
  return /(?:^|\s)error TS\d+/i.test(content)
    || /^Traceback(?:\s|:|\()/m.test(content)
    || /^(?:Error|ERROR|Exception|Fatal|TypeError|SyntaxError|ReferenceError|RangeError|EvalError|Failed|Failure|UnhandledPromiseRejection)\b/m.test(content)
    || /"isError"\s*:\s*true/i.test(content)
    || /^\s*\{\s*"error"\s*:/m.test(content)
    || /^<tool_use_error>/im.test(content)
}

function isProtectedSegment(message: ChatMessage, toolName: string): boolean {
  if (!message || message.role !== 'tool') return true
  if (message.janitorProtected || message.imagePaths?.length) return true
  if (typeof message.content !== 'string' || !message.content.trim()) return true
  if (isReadySegment(message)) return true
  const lowerName = toolName.trim().toLowerCase()
  if (lowerName) {
    if (PLAN_TOOL_NAMES.has(lowerName) || /(?:^|_)(?:plan|todo)(?:_|$)/.test(lowerName)) return true
    if (DIFF_TOOL_NAMES.has(lowerName)) return true
    if (VISUAL_TOOL_NAMES.has(lowerName)) return true
  }
  if (isVisualContent(message.content) || isDiffContent(message.content) || isErrorContent(message.content)) return true
  return false
}

function callDetail(argumentsText: string | undefined): string {
  try {
    return toolCallDetail(JSON.parse(argumentsText ?? '{}') as Record<string, unknown>)
  } catch {
    return ''
  }
}

/** Находит только завершённые пачки: assistant.tool_calls + ровно по одному tool-результату на вызов. */
function collectCompletedBatches(messages: ChatMessage[]): CompletedToolBatch[] {
  const batches: CompletedToolBatch[] = []
  let i = 0
  while (i < messages.length) {
    const message = messages[i]
    if (message?.role !== 'assistant' || !message.tool_calls?.length) {
      i++
      continue
    }
    const calls = new Map<string, SegmentToolCall>()
    let valid = true
    for (const call of message.tool_calls) {
      const id = typeof call?.id === 'string' ? call.id : ''
      if (!id || calls.has(id)) {
        valid = false
        continue
      }
      calls.set(id, {
        name: call.function?.name ?? '',
        detail: callDetail(call.function?.arguments),
      })
    }
    const results = new Map<string, number>()
    let complete = valid && calls.size > 0
    let j = i + 1
    while (j < messages.length && messages[j]?.role === 'tool') {
      const tool = messages[j]
      const id = typeof tool.tool_call_id === 'string' ? tool.tool_call_id : ''
      if (!id || !calls.has(id) || results.has(id)) {
        complete = false
      } else {
        results.set(id, j)
      }
      j++
    }
    if (complete) {
      for (const id of calls.keys()) {
        if (!results.has(id)) {
          complete = false
          break
        }
      }
    }
    if (complete) batches.push({ assistantIndex: i, calls, results })
    i = j
  }
  return batches
}

function janitorIsActive(janitor: Janitor): boolean {
  const maybe = janitor as unknown as { isActive?: () => boolean }
  return typeof maybe.isActive === 'function' ? maybe.isActive() : true
}

function tailStepsOf(janitor: Janitor): number {
  const maybe = janitor as unknown as { getProtocolTailSteps?: () => number }
  return typeof maybe.getProtocolTailSteps === 'function' ? Math.max(1, maybe.getProtocolTailSteps()) : 2
}

function archiveEntriesOf(janitor: Janitor): JanitorArchiveEntry[] {
  const maybe = janitor as unknown as { getArchiveEntries?: () => JanitorArchiveEntry[] }
  return typeof maybe.getArchiveEntries === 'function' ? maybe.getArchiveEntries() : []
}

function archiveCapacityOf(janitor: Janitor): ArchiveCapacity {
  const maybe = janitor as unknown as { getArchiveCapacity?: () => ArchiveCapacity }
  if (typeof maybe.getArchiveCapacity === 'function') return maybe.getArchiveCapacity()
  return {
    entries: typeof janitor.getArchiveSize === 'function' ? janitor.getArchiveSize() : 0,
    chars: typeof janitor.getArchiveChars === 'function' ? janitor.getArchiveChars() : 0,
    maxEntries: MAX_JANITOR_ARCHIVE_ENTRIES,
    maxChars: MAX_JANITOR_ARCHIVE_CHARS,
  }
}

function findExistingEntry(janitor: Janitor, original: ChatMessage, entries: JanitorArchiveEntry[]): JanitorArchiveEntry | undefined {
  const maybe = janitor as unknown as { findArchiveEntryForOriginal?: (m: ChatMessage) => JanitorArchiveEntry | undefined }
  if (typeof maybe.findArchiveEntryForOriginal === 'function') return maybe.findArchiveEntryForOriginal(original)
  return entries.find(entry => entry.originalMessages.length === 1 && sameOriginalBinding(entry.originalMessages[0], original))
}

function chooseArchiveId(original: ChatMessage, byId: Map<string, JanitorArchiveEntry>, plannedById: Map<string, PlannedSegmentEntry>): string {
  const base = archiveIdBase(original)
  let candidate = base
  let suffix = 1
  while (true) {
    const existing = byId.get(candidate)
    const planned = plannedById.get(candidate)
    if (existing) {
      if (sameOriginalBinding(existing.originalMessages[0], original)) return candidate
    } else if (planned) {
      if (sameOriginalBinding(planned.original, original)) return candidate
    } else {
      return candidate
    }
    candidate = `${base}-${++suffix}`
  }
}

function segmentSummary(baseSummary: string, archiveId: string): string {
  // Текст исходного результата мог сам содержать [recall:…] (например, файл с
  // примером). Убираем чужие ссылки, чтобы сегмент ссылался только на свой архив.
  const cleaned = baseSummary.replace(/\[recall:[^\]\s]+\]/g, '').trim()
  const body = cleaned.startsWith(JANITOR_MARKER)
    ? cleaned
    : `${JANITOR_MARKER} ${cleaned}`
  return `${body} [recall:${archiveId}]`
}

function noopResult(messages: ChatMessage[]): {
  messages: ChatMessage[]
  saved: number
  firstIndex: number
  commit: () => boolean
} {
  return { messages, saved: 0, firstIndex: Array.isArray(messages) ? messages.length : 0, commit: () => true }
}

export function prepareSegments(
  messages: ChatMessage[],
  targetTokens: number,
  janitor: Janitor,
  keepFrom = Infinity,
): { messages: ChatMessage[]; saved: number; firstIndex: number; commit: () => boolean } {
  if (!Array.isArray(messages) || messages.length === 0 || !janitor || typeof janitor !== 'object') return noopResult(messages)
  if (!janitorIsActive(janitor)) return noopResult(messages)
  if (!Number.isFinite(targetTokens) || targetTokens < 0) return noopResult(messages)

  const budget = Math.floor(targetTokens)
  const total = estimateMessagesTokens(messages)
  if (total <= budget) return noopResult(messages)

  const boundary = Math.min(keepFrom, computeTailBoundary(messages, tailStepsOf(janitor)))
  if (boundary <= 0) return noopResult(messages)

  const batches = collectCompletedBatches(messages)
  if (!batches.length) return noopResult(messages)

  const existingEntries = archiveEntriesOf(janitor)
  const byId = new Map(existingEntries.map(entry => [entry.id, entry]))
  const plannedById = new Map<string, PlannedSegmentEntry>()
  const capacity = archiveCapacityOf(janitor)
  let plannedNewEntries = 0
  let plannedNewChars = 0
  const availableEntries = Math.max(0, capacity.maxEntries - capacity.entries)
  const availableChars = Math.max(0, capacity.maxChars - capacity.chars)

  const replacements = new Map<number, string>()
  const entriesToCommit: JanitorArchiveEntry[] = []
  let remaining = total
  let saved = 0
  let firstIndex = messages.length

  outer: for (const batch of batches) {
    if (batch.assistantIndex >= boundary) continue
    const resultIndexes = [...batch.results.values()].sort((a, b) => a - b)
    if (resultIndexes.some(index => index >= boundary)) continue

    for (const index of resultIndexes) {
      if (remaining <= budget) break outer
      const message = messages[index]
      const call = batch.calls.get(message?.tool_call_id ?? '')
      if (!message || !call) continue
      const toolName = message.name?.trim() || call.name || ''
      if (isProtectedSegment(message, toolName)) continue
      const content = message.content
      if (typeof content !== 'string') continue

      const existing = findExistingEntry(janitor, message, existingEntries)
      let archiveId: string
      let summaryText: string
      let newEntry: JanitorArchiveEntry | undefined
      let plannedSame: PlannedSegmentEntry | undefined

      if (existing) {
        if (!existing.summary.includes(`[recall:${existing.id}]`)) continue
        archiveId = existing.id
        summaryText = existing.summary
      } else {
        archiveId = chooseArchiveId(message, byId, plannedById)
        plannedSame = plannedById.get(archiveId)
        if (plannedSame) {
          summaryText = plannedSame.entry.summary
        } else {
          const body = summarizeToolResult(toolName, content, call.detail)
          summaryText = segmentSummary(body, archiveId)
        }
      }

      const delta = textTokens(content) - textTokens(summaryText)
      if (delta <= 0) continue

      if (!existing && !plannedSame) {
        if (plannedNewEntries + 1 > availableEntries || plannedNewChars + content.length > availableChars) continue
        newEntry = {
          id: archiveId,
          originalMessages: [{ ...message }],
          summary: summaryText,
          ts: Date.now(),
          projected: true,
        }
      } else if (plannedSame) {
        // Тот же оригинал уже запланирован: второй сегмент разделяет recall-id.
        archiveId = plannedSame.entry.id
      }

      if (newEntry) {
        plannedById.set(newEntry.id, { original: message, entry: newEntry })
        entriesToCommit.push(newEntry)
        plannedNewEntries++
        plannedNewChars += content.length
        byId.set(newEntry.id, newEntry)
      }
      replacements.set(index, summaryText)
      saved += delta
      remaining -= delta
      if (index < firstIndex) firstIndex = index
    }
  }

  if (!replacements.size || saved <= 0 || firstIndex >= messages.length) return noopResult(messages)

  const resultMessages = messages.slice()
  for (const [index, summary] of replacements) {
    const original = messages[index]
    resultMessages[index] = { ...original, content: summary, janitorCollapsed: true }
  }

  let committed = false
  const commit = (): boolean => {
    if (committed) return true
    if (!entriesToCommit.length) {
      committed = true
      return true
    }
    const maybe = janitor as unknown as {
      commitArchiveEntries?: (entries: JanitorArchiveEntry[], liveMessages?: ChatMessage[]) => boolean
    }
    if (typeof maybe.commitArchiveEntries !== 'function') return false
    if (maybe.commitArchiveEntries(entriesToCommit, messages)) committed = true
    return committed
  }

  return { messages: resultMessages, saved, firstIndex, commit }
}

/**
 * Архивирует один tool-оригинал и возвращает готовый summary с маркером
 * архива. undefined — если сообщение не safely-сворачиваемое, архив
 * переполнен/недоступен или summary не даёт выгоды. До проверки всех
 * условий архив не изменяется.
 */
/**
 * Архивация полного оригинала для recall (в т.ч. больших команд, ошибок и логов),
 * даже когда `janitorEnabled === false`. Модель должна получить честную ссылку
 * на уже сохранённый оригинал, а не мнимый `[recall:id]` в пустоту.
 *
 * Возвращает готовый текст summary с уникальным `[recall:id]` или undefined,
 * если архив переполнен/недоступен (тогда вызывающий НЕ вставляет ссылку).
 */
export function archiveToolOriginal(janitor: Janitor, original: ChatMessage, baseSummary: string): string | undefined {
  if (!janitor || typeof janitor !== 'object' || !original || original.role !== 'tool') return undefined
  if (typeof original.tool_call_id !== 'string' || !original.tool_call_id) return undefined
  if (typeof original.content !== 'string' || !original.content.trim()) return undefined
  if (original.imagePaths?.length) return undefined
  const maybe = janitor as unknown as {
    commitArchiveEntries?: (entries: JanitorArchiveEntry[], liveMessages?: ChatMessage[]) => boolean
    recall?: (id: string) => unknown
  }
  if (typeof maybe.commitArchiveEntries !== 'function' || typeof maybe.recall !== 'function') return undefined

  const entries = archiveEntriesOf(janitor)
  const existing = findExistingEntry(janitor, original, entries)
  if (existing) return existing.summary.includes(`[recall:${existing.id}]`) ? existing.summary : undefined

  // Чистим базовое summary от чужих ссылок, но НЕ требуем наличие JANITOR_MARKER
  // в самом summary (нужный префикс поставит сама проверка normalizeArchiveBatch).
  const cleaned = baseSummary.replace(/\[recall:[^\]\s]+\]/g, '').trim()
  if (!cleaned) return undefined

  const capacity = archiveCapacityOf(janitor)
  if (capacity.entries + 1 > capacity.maxEntries || capacity.chars + original.content.length > capacity.maxChars) return undefined

  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const archiveId = chooseArchiveId(original, byId, new Map())
  const summary = `${JANITOR_MARKER} ${cleaned} [recall:${archiveId}]`
  if (textTokens(summary) >= textTokens(original.content)) return undefined

  const entry: JanitorArchiveEntry = {
    id: archiveId,
    originalMessages: [{ ...original }],
    summary,
    ts: Date.now(),
    projected: true,
  }
  if (!maybe.commitArchiveEntries([entry])) return undefined
  return summary
}

export function archiveTool(janitor: Janitor, original: ChatMessage, summary: string): string | undefined {
  if (!janitor || typeof janitor !== 'object' || !original || typeof original !== 'object') return undefined
  if (original.role !== 'tool' || typeof original.tool_call_id !== 'string' || !original.tool_call_id) return undefined
  if (typeof original.content !== 'string' || !original.content.trim()) return undefined
  if (typeof summary !== 'string' || !summary.trim()) return undefined
  if (summary.includes('[recall:')) return undefined
  const toolName = original.name?.trim() ?? ''
  if (original.janitorCollapsed || original.imagePaths?.length || original.content.includes('[recall:')) return undefined
  if (isProtectedSegment(original, toolName)) return undefined

  const capacity = archiveCapacityOf(janitor)
  const entries = archiveEntriesOf(janitor)
  const existing = findExistingEntry(janitor, original, entries)
  if (existing) {
    return existing.summary.includes(`[recall:${existing.id}]`) ? existing.summary : undefined
  }

  if (capacity.entries + 1 > capacity.maxEntries
    || capacity.chars + original.content.length > capacity.maxChars) return undefined

  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const archiveId = chooseArchiveId(original, byId, new Map())
  const wrapped = segmentSummary(summary, archiveId)
  if (textTokens(wrapped) >= textTokens(original.content)) return undefined

  const entry: JanitorArchiveEntry = {
    id: archiveId,
    originalMessages: [{ ...original }],
    summary: wrapped,
    ts: Date.now(),
    projected: true,
  }
  const maybe = janitor as unknown as {
    commitArchiveEntries?: (entries: JanitorArchiveEntry[], liveMessages?: ChatMessage[]) => boolean
  }
  if (typeof maybe.commitArchiveEntries !== 'function') return undefined
  if (!maybe.commitArchiveEntries([entry])) return undefined
  return wrapped
}

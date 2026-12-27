/**
 * AI-проекция tool-результатов.
 *
 * Оригиналы сообщений (messages.tool_steps / messages.iterations) остаются
 * неизменными: их видит UI и из них всегда можно восстановить контекст.
 * Оптимизированная для модели версия хранится отдельно — как набор замен
 * ТОЛЬКО content у существующих tool_result-шагов. Структура пар
 * tool_call→tool_result, аргументы и служебные поля не дублируются и не могут
 * быть подменены проекцией.
 *
 * Модуль чистый (без БД и Node API), чтобы его можно было использовать и в
 * main/ipc, и в юнит-тестах без Electron.
 */

import type { ToolStep } from './types'

/** Одна замена content конкретного tool_result (ordinal — номер result в steps). */
export interface ToolProjectionOverride {
  ordinal: number
  key: string
  content: string
}

/** Сохранённая AI-проекция одного Message. */
export interface StoredToolProjection {
  messageId: string
  chatId: string
  /** Хеш оригинальных tool_steps + привязки к чату/сообщению. */
  sourceHash: string
  overrides: ToolProjectionOverride[]
  /** Идентификатор операции сжатия, создавшей эту проекцию (для отката). */
  operationId: string
  updatedAt: number
}

/** Снимок для отката: какой была проекция до операции. */
export interface ToolProjectionRollbackSnapshot {
  kind: 'tool-projection'
  id: string
  chatId: string
  appliedOperationId: string
  sourceHash: string
  previous: StoredToolProjection | null
}

/** Старый формат снимка (до проекций): в нём лежали переписанные оригиналы. */
export interface LegacyTrimmedSnapshot {
  kind?: undefined
  id: string
  toolSteps?: unknown
  iterations?: unknown
}

export type CompactTrimSnapshot = ToolProjectionRollbackSnapshot | LegacyTrimmedSnapshot

export function isProjectionRollbackSnapshot(value: unknown): value is ToolProjectionRollbackSnapshot {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return v.kind === 'tool-projection'
    && typeof v.id === 'string'
    && typeof v.chatId === 'string'
    && typeof v.appliedOperationId === 'string'
    && typeof v.sourceHash === 'string'
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null'
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => stableStringify(item === undefined ? null : item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  const parts: string[] = []
  for (const key of keys) {
    const item = obj[key]
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
    parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`)
  }
  return `{${parts.join(',')}}`
}

/**
 * Быстрый детерминированный хеш (два независимых 32-битных FNV-1a + длина).
 * Нужен только для привязки проекции к точному исходному tool_steps: любое
 * изменение оригинала (правка, повторная запись, чужая проекция) даёт
 * несовпадение и проекция игнорируется. Не является средством аутентичности.
 */
function stableHash(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= c + i
    h2 = Math.imul(h2 ^ (c >>> 7), 0x85ebca6b) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}${text.length.toString(16)}`
}

/** Ключи tool_result в том же порядке, в каком их разворачивает messageToContextMessages. */
export function toolResultKeys(steps: ReadonlyArray<{ type: string; callId?: string }>): string[] {
  const keys: string[] = []
  let iterIndex = 0
  let callsInIter = 0
  let resultsInIter = 0
  let pending: string | null = null
  for (const step of steps) {
    if (step.type === 'tool_call') {
      if (resultsInIter > 0) { iterIndex++; callsInIter = 0; resultsInIter = 0 }
      pending = step.callId || `call_${iterIndex + 1}_${callsInIter}`
      callsInIter++
    } else if (step.type === 'tool_result') {
      keys.push(step.callId || pending || `call_${iterIndex + 1}_${resultsInIter}`)
      pending = null
      resultsInIter++
    }
  }
  return keys
}

export function toolStepsSourceHash(chatId: string, messageId: string, steps: readonly ToolStep[]): string {
  return stableHash(`syntee.tool-projection.v1\n${chatId}\n${messageId}\n${stableStringify(steps)}`)
}

/** Секреты не должны копироваться в отдельную таблицу/снимок проекции. */
export function redactProjectionText(text: string): string {
  return text
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|ghp|github_pat|hf|xox[baprs]|glpat)[-_][A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g, '[REDACTED]')
    .replace(/((?:api[-_]?key|access[-_]?token|refresh[-_]?token|authorization|password|secret)\s*["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s"']+/gi, '$1[REDACTED]')
}

/**
 * Строит замены content для tool_result, которые действительно меняются
 * относительно оригинала. Только изменённые значения попадают в проекцию
 * (и маскируются от секретов); неизменённые результаты не дублируются.
 */
export function buildToolProjectionOverrides(
  originalSteps: readonly ToolStep[],
  nextContentByCallId: ReadonlyMap<string, string>,
  keys: string[] = toolResultKeys(originalSteps),
): ToolProjectionOverride[] {
  const overrides: ToolProjectionOverride[] = []
  let ordinal = 0
  for (const step of originalSteps) {
    if (step.type !== 'tool_result') continue
    const currentOrdinal = ordinal++
    const key = step.callId || keys[currentOrdinal] || ''
    const next = nextContentByCallId.get(key)
    if (next === undefined) continue
    if (next === step.content) continue
    const masked = redactProjectionText(next)
    if (masked === step.content) continue
    overrides.push({ ordinal: currentOrdinal, key, content: masked })
  }
  return overrides
}

/** Проверяет форму overrides из БД. Повреждённая запись не применяется. */
export function parseProjectionOverrides(raw: unknown): ToolProjectionOverride[] | null {
  if (!Array.isArray(raw)) return null
  const seen = new Set<number>()
  const out: ToolProjectionOverride[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null
    const r = item as Record<string, unknown>
    if (typeof r.ordinal !== 'number' || !Number.isInteger(r.ordinal) || r.ordinal < 0) return null
    if (typeof r.key !== 'string' || typeof r.content !== 'string') return null
    if (seen.has(r.ordinal)) return null
    seen.add(r.ordinal)
    out.push({ ordinal: r.ordinal, key: r.key, content: r.content })
  }
  return out
}

export function projectionOverridesEqual(a: readonly ToolProjectionOverride[], b: readonly ToolProjectionOverride[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].ordinal !== b[i].ordinal || a[i].key !== b[i].key || a[i].content !== b[i].content) return false
  }
  return true
}

export interface ProjectionTarget {
  id: string
  chatId: string
  toolSteps?: ToolStep[]
}

/**
 * Применяет проекцию к КОПИИ оригинальных steps. Оригинал не мутируется.
 * Возвращает null, если проекция устарела/повреждена/принадлежит другому
 * сообщению — тогда AI получает оригинал (безопасный fallback).
 */
export function applyToolProjection(target: ProjectionTarget, projection: StoredToolProjection): ToolStep[] | null {
  const original = target.toolSteps
  if (!Array.isArray(original) || original.length === 0) return null
  if (projection.messageId !== target.id || projection.chatId !== target.chatId) return null
  if (projection.sourceHash !== toolStepsSourceHash(target.chatId, target.id, original)) return null
  const overrides = parseProjectionOverrides(projection.overrides)
  if (!overrides || overrides.length === 0) return null

  const keys = toolResultKeys(original)
  const resultSteps = original.filter(step => step.type === 'tool_result') as Array<{ content?: unknown }>
  const seen = new Set<number>()
  for (const override of overrides) {
    if (seen.has(override.ordinal)) return null
    seen.add(override.ordinal)
    if (override.ordinal >= resultSteps.length) return null
    if ((keys[override.ordinal] ?? '') !== override.key) return null
    if (typeof resultSteps[override.ordinal].content !== 'string') return null
  }

  const cloned = JSON.parse(JSON.stringify(original)) as ToolStep[]
  let resultOrdinal = 0
  for (const step of cloned) {
    if (step.type !== 'tool_result') continue
    const current = resultOrdinal++
    const override = overrides.find(o => o.ordinal === current)
    if (override) step.content = override.content
  }
  return cloned
}

/**
 * Поля, которые разрешено менять проекции: только content у tool_result.
 * Служебные поля и вызовы тулов должны совпадать с оригиналом.
 */
export function projectionKeepsStructure(originalSteps: readonly ToolStep[], projectedSteps: readonly ToolStep[]): boolean {
  if (originalSteps.length !== projectedSteps.length) return false
  for (let i = 0; i < originalSteps.length; i++) {
    const a = originalSteps[i] as unknown as Record<string, unknown>
    const b = projectedSteps[i] as unknown as Record<string, unknown>
    if (a.type !== b.type) return false
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    for (const key of keys) {
      if (key === 'content' && a.type === 'tool_result') continue
      if (stableStringify(a[key]) !== stableStringify(b[key])) return false
    }
  }
  return true
}

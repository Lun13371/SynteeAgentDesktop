/**
 * Контракт рекомендаций моделей от Syntee Gateway (/v1/models → recommendations)
 * и настройки режима назначения ролей в Syntee Helper.
 *
 * Чистый модуль: используется в main, renderer и worker-потоках.
 */

import type { ModelAssignment } from './types'

export const GATEWAY_PROVIDER_ID = 'syntee-gateway'

export type GatewayRecommendedEntry =
  | string
  | { type: 'main_fallback' }

export interface GatewayRecommendationsPayload {
  version?: number
  roles?: Record<string, GatewayRecommendedEntry[]>
}

/** Внутреннее представление роли в настройках Helper. */
export interface RoleAssignmentModeConfig {
  /** undefined — legacy-поведение (пользовательское закрепление сохраняется). */
  mode?: 'auto' | 'manual'
  /** Последняя запись, которую автоматически записал Gateway (для отката UI). */
  autoManaged?: boolean
}

export type RoleAssignmentModes = Partial<Record<string, RoleAssignmentModeConfig>>

/** Роли, для которых Gateway присылает рекомендации. */
export const GATEWAY_RECOMMENDED_ROLES = [
  'main',
  'fast',
  'vision',
  'memory',
  'summary',
  'subagent',
  'video',
  'audio',
  'stt',
  'tts',
  'embedding',
] as const

export type GatewayRecommendedRole = (typeof GATEWAY_RECOMMENDED_ROLES)[number]

/** Описание одного кандидата в стандартизированном виде. */
export interface RecommendedModelCandidate {
  modelId: string
  providerId: string
  contextWindow?: number
  supportsTools?: boolean
  supportsVision?: boolean
  supportsStreaming?: boolean
  inputModalities?: string[] | null
  outputModalities?: string[] | null
  modality?: string
  status?: string
}

export interface ResolveRoleOptions {
  /** Применять ли список рекомендаций Gateway для этой роли. */
  auto: boolean
  recommendations?: GatewayRecommendationsPayload | null
  /** Пул доступных моделей провайдера (Gateway). */
  catalog: RecommendedModelCandidate[]
  /** Сохранённое ручное назначение. */
  manual?: ModelAssignment | null
  /** Провайдер существует и включён. */
  isProviderEnabled?: (providerId: string) => boolean
  /** Модели, временно пропускаемые из-за недавних ошибок (cooldown). */
  isTemporarilyUnavailable?: (modelId: string, providerId: string) => boolean
  /** Роли, где можно использовать main при отсутствии/сбое кандидатов. */
  mainAssignment?: ModelAssignment | null
  /** Разрешён ли резерв на основную модель (по умолчанию true для текстовых ролей). */
  allowMainFallback?: boolean
  /** Глубина рекурсии резерва на main (защита от циклов). */
  _depth?: number
}

export interface ResolvedRoleModel {
  modelId: string
  providerId: string
  source: 'manual' | 'recommendation' | 'main_fallback' | 'legacy' | 'empty'
  /** true, если использована резервная модель (не первый выбор списка). */
  isFallback: boolean
  reason?: string
}

/** Позиция первого элемента в рекомендациях, являющегося строкой (id модели). */
export function firstRecommendedModelId(entries?: GatewayRecommendedEntry[]): string | undefined {
  if (!Array.isArray(entries)) return undefined
  const hit = entries.find(e => typeof e === 'string' && e.trim())
  return typeof hit === 'string' ? hit : undefined
}

/**
 * Совместима ли модель Gateway с ролью Helper.
 * Метаданные (input_modalities и т.п.) у старых Gateway часто null — в таком
 * случае опираемся на supports_* флаги и modality группы, не отвергая модель
 * только из-за неизвестной модальности (кроме video/audio, где вход обязателен).
 */
export function isCandidateCompatibleWithRole(
  role: string,
  candidate: RecommendedModelCandidate,
  requiredContextTokens = 0,
): { ok: boolean; reason?: string } {
  const status = candidate.status
  if (status === 'down' || status === 'unavailable') {
    return { ok: false, reason: `Модель ${candidate.modelId} недоступна (${status})` }
  }
  const modality = candidate.modality || 'chat'
  const inputs = candidate.inputModalities
  const outputs = candidate.outputModalities

  if (role === 'stt') {
    return modality === 'transcription' ? { ok: true } : { ok: false, reason: 'Требуется модель транскрибации (STT)' }
  }
  if (role === 'tts') {
    return modality === 'tts' ? { ok: true } : { ok: false, reason: 'Требуется модель синтеза речи (TTS)' }
  }
  if (role === 'embedding') {
    return modality === 'embedding' ? { ok: true } : { ok: false, reason: 'Требуется embedding-модель' }
  }

  if (modality && modality !== 'chat') {
    return { ok: false, reason: `Модель типа ${modality} не возвращает текст` }
  }

  if (role === 'vision') {
    const hasVision = candidate.supportsVision || Boolean(inputs?.includes('image'))
    if (!hasVision) return { ok: false, reason: 'Модель не поддерживает изображения' }
  }
  if (role === 'video' && !inputs?.includes('video')) {
    return { ok: false, reason: 'Модель не поддерживает входное видео' }
  }
  if (role === 'audio' && !inputs?.includes('audio')) {
    return { ok: false, reason: 'Модель не поддерживает входное аудио' }
  }
  if ((role === 'main' || role === 'subagent') && candidate.supportsTools === false) {
    return { ok: false, reason: 'Модель не поддерживает инструменты' }
  }
  if (outputs && !outputs.includes('text')) {
    return { ok: false, reason: 'Модель не возвращает текст' }
  }
  if (requiredContextTokens > 0 && candidate.contextWindow && candidate.contextWindow < requiredContextTokens) {
    return { ok: false, reason: `Окно контекста модели меньше необходимого (${candidate.contextWindow} < ${requiredContextTokens})` }
  }
  return { ok: true }
}

function isValidAssignment(a?: { modelId?: string; providerId?: string } | null): a is ModelAssignment {
  return Boolean(a?.modelId && a?.providerId)
}

const TEXT_FALLBACK_ROLES = new Set(['main', 'fast', 'vision', 'memory', 'summary', 'subagent'])

/** Проверяет, подходит ли модель из цепочки main как РЕЗЕРВ для роли role (например, vision у main). */
function isFallbackCandidateCompatible(
  role: string,
  candidate: { modelId: string; providerId: string },
  opts: ResolveRoleOptions,
): boolean {
  if (role === 'main') return true
  if (candidate.providerId === GATEWAY_PROVIDER_ID) {
    const found = opts.catalog.find(c => c.modelId.toLowerCase() === candidate.modelId.toLowerCase())
    if (found && !isCandidateCompatibleWithRole(role, found).ok) return false
  }
  return true
}

/** Имя роли для передачи рекомендаций Gateway (для per-subagent переопределений нет). */
export function recommendationRoleKey(role: string): string | null {
  if ((GATEWAY_RECOMMENDED_ROLES as readonly string[]).includes(role)) return role
  if (role.startsWith('subagent:')) return 'subagent'
  return null
}

/**
 * Полная упорядоченная цепочка моделей для роли (основная + резервные).
 * В ручном режиме цепочка состоит только из закреплённой модели.
 */
export type RoleChainEntry = { modelId: string; providerId: string; source: ResolvedRoleModel['source'] }

export function buildRoleModelChain(role: string, opts: ResolveRoleOptions): RoleChainEntry[] {
  const depth = opts._depth ?? 0
  const gatewayEnabled = opts.isProviderEnabled ? opts.isProviderEnabled(GATEWAY_PROVIDER_ID) : true
  const chain: RoleChainEntry[] = []
  const seen = new Set<string>()
  const push = (modelId: string, providerId: string, source: ResolvedRoleModel['source']) => {
    if (!modelId || !providerId) return
    const key = `${providerId}::${modelId.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    chain.push({ modelId, providerId, source })
  }

  if (!opts.auto) {
    if (isValidAssignment(opts.manual)) push(opts.manual.modelId, opts.manual.providerId, 'manual')
    return chain
  }

  const recKey = recommendationRoleKey(role)
  const entries = recKey ? opts.recommendations?.roles?.[recKey] : undefined
  const byId = new Map<string, RecommendedModelCandidate>()
  for (const c of opts.catalog) byId.set(c.modelId, c)

  for (const entry of entries ?? []) {
    if (typeof entry === 'object' && entry?.type === 'main_fallback') {
      if (depth < 2) {
        const mainChain = role === 'main'
          ? (isValidAssignment(opts.mainAssignment) ? [{ ...opts.mainAssignment }] : [])
          : buildRoleModelChain('main', { ...opts, _depth: depth + 1 })
        for (const m of mainChain) {
          if (isFallbackCandidateCompatible(role, m, opts)) push(m.modelId, m.providerId, 'main_fallback')
        }
      }
      continue
    }
    if (typeof entry !== 'string' || !entry.trim()) continue
    if (!gatewayEnabled) continue
    const found = byId.get(entry) ?? [...byId.values()].find(c => c.modelId.toLowerCase() === entry.toLowerCase())
    if (!found) continue
    if (found.status === 'down' || found.status === 'unavailable') continue
    if (opts.isTemporarilyUnavailable?.(found.modelId, GATEWAY_PROVIDER_ID)) continue
    if (!isCandidateCompatibleWithRole(role, found).ok) continue
    push(found.modelId, GATEWAY_PROVIDER_ID, 'recommendation')
  }

  // Основная модель — финальный резерв для текстовых ролей (даже без явного
  // токена main_fallback в списке). Для видео/аудио/STT/TTS/embedding это
  // отключено: текстовая модель физически не обработает их вход.
  const allowsMain = opts.allowMainFallback ?? (TEXT_FALLBACK_ROLES.has(role) || role.startsWith('subagent'))
  if (allowsMain && depth < 2) {
    const mainChain = role === 'main'
      ? (isValidAssignment(opts.mainAssignment) ? [opts.mainAssignment] : [])
      : buildRoleModelChain('main', { ...opts, _depth: depth + 1 })
    for (const m of mainChain) {
      if (isFallbackCandidateCompatible(role, m, opts)) push(m.modelId, m.providerId, 'main_fallback')
    }
  }

  if (isValidAssignment(opts.manual)) {
    push(opts.manual.modelId, opts.manual.providerId, chain.length > 0 ? 'manual' : 'manual')
  }
  return chain
}

/**
 * Резолвит, какую модель сейчас следует использовать для роли.
 * Ручной режим никогда не меняется молча; автоматический перебирает список
 * рекомендаций Gateway и при необходимости переходит на main (или сохранённое).
 */
export function resolveRoleModelAssignment(role: string, opts: ResolveRoleOptions): ResolvedRoleModel {
  if (!opts.auto) {
    if (isValidAssignment(opts.manual)) {
      return { modelId: opts.manual.modelId, providerId: opts.manual.providerId, source: 'manual', isFallback: false }
    }
    return { modelId: '', providerId: '', source: 'empty', isFallback: false }
  }

  const chain = buildRoleModelChain(role, opts)
  const firstRec = firstRecommendedModelId(opts.recommendations?.roles?.[recommendationRoleKey(role) ?? ''])
  const first = chain[0]
  if (!first) {
    if (isValidAssignment(opts.manual)) {
      return { modelId: opts.manual.modelId, providerId: opts.manual.providerId, source: 'manual', isFallback: false }
    }
    return { modelId: '', providerId: '', source: 'empty', isFallback: false }
  }
  return {
    modelId: first.modelId,
    providerId: first.providerId,
    source: first.source,
    isFallback: first.source === 'main_fallback' || Boolean(firstRec && firstRec.toLowerCase() !== first.modelId.toLowerCase()),
  }
}

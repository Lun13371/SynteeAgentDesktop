/**
 * Синхронизация ролей Syntee Helper с рекомендациями Syntee Gateway.
 *
 * Хранит в store:
 *   modelAssignmentModes: Record<role, { mode: 'auto'|'manual', autoManaged?: boolean }>
 *   gatewayRecommendationsCache: GatewayRecommendationsPayload (persisted на случай оффлайна)
 *
 * Авто-режим:
 *   - роли с mode='auto' следуют списку рекомендаций Gateway;
 *   - в modelAssignments записывается первый доступный и совместимый кандидат
 *     (чтобы UI, ModelSelector и getModelContextWindow видели конкретную модель);
 *   - если все кандидаты недоступны, запросы на лету резолвят резерв через
 *     resolveRoleModelAssignment, а modelAssignments сохраняет лучшего доступного.
 *
 * Ручной режим / legacy:
 *   - существующие пользовательские назначения не перезаписываются.
 */

import type Store from 'electron-store'
import type { ModelAssignment } from '../../shared/types'
import {
  GATEWAY_PROVIDER_ID,
  isCandidateCompatibleWithRole,
  resolveRoleModelAssignment,
  type GatewayRecommendationsPayload,
  type RecommendedModelCandidate,
  type RoleAssignmentModes,
  type ResolvedRoleModel,
} from '../../shared/gatewayRecommendations'
import { getGatewayRawModelsCache } from '../../core/tokens/gatewayModelsCache'
import {
  getGatewayRecommendationsCache,
  toRecommendedCandidate,
} from '../../core/tokens/gatewayRecommendationsCache'

export const MODEL_ASSIGNMENT_MODES_KEY = 'modelAssignmentModes'
export const GATEWAY_RECOMMENDATIONS_STORE_KEY = 'gatewayRecommendations'

// Временный cooldown моделей Gateway после ошибки запроса (404/5xx/пустой ответ).
const modelCooldownUntil = new Map<string, number>()
const COOLDOWN_MS = 5 * 60_000

export function markGatewayModelFailure(modelId: string, durationMs = COOLDOWN_MS): void {
  modelCooldownUntil.set(modelId.toLowerCase(), Date.now() + durationMs)
}

export function markGatewayModelSuccess(modelId: string): void {
  modelCooldownUntil.delete(modelId.toLowerCase())
}

export function isGatewayModelCoolingDown(modelId: string): boolean {
  const until = modelCooldownUntil.get(modelId.toLowerCase())
  if (!until) return false
  if (until <= Date.now()) {
    modelCooldownUntil.delete(modelId.toLowerCase())
    return false
  }
  return true
}

export function clearGatewayModelCooldowns(): void {
  modelCooldownUntil.clear()
}

export function getPersistedRecommendations(store: Pick<Store, 'get'>): GatewayRecommendationsPayload | null {
  const mem = getGatewayRecommendationsCache()
  if (mem) return mem
  const saved = store.get(GATEWAY_RECOMMENDATIONS_STORE_KEY) as GatewayRecommendationsPayload | undefined
  return saved && typeof saved === 'object' && saved.roles ? saved : null
}

export function getRoleAssignmentModes(store: Pick<Store, 'get'>): RoleAssignmentModes {
  return (store.get(MODEL_ASSIGNMENT_MODES_KEY) as RoleAssignmentModes | undefined) ?? {}
}

/** Авто-режим у роли: либо явно 'auto', либо роль ещё не инициализирована и назначение пустое. */
export function isRoleAutoAssigned(store: Pick<Store, 'get'>, role: string): boolean {
  const modes = getRoleAssignmentModes(store)
  const m = modes[role]?.mode
  if (m === 'auto') return true
  if (m === 'manual') return false
  return false
}

function buildCatalog(): RecommendedModelCandidate[] {
  return getGatewayRawModelsCache().map(toRecommendedCandidate)
}

function isProviderEnabledFromStore(store: Pick<Store, 'get'>, providerId: string): boolean {
  const providers = store.get('providers') as Array<{ id: string; enabled?: boolean }> | undefined
  if (!providers) return providerId === GATEWAY_PROVIDER_ID
  const p = providers.find(x => x.id === providerId)
  return Boolean(p?.enabled)
}

export function resolveEffectiveRoleModel(
  store: Pick<Store, 'get'>,
  role: string,
): ResolvedRoleModel {
  const assignments = (store.get('modelAssignments') as ModelAssignment[] | undefined) ?? []
  const manual = assignments.find(a => a.role === role)
    ?? (role.startsWith('subagent:') ? assignments.find(a => a.role === 'subagent') : undefined)
  const mainManual = assignments.find(a => a.role === 'main')
  const auto = isRoleAutoAssigned(store, role) && role !== 'subagent:' // generic subagent может быть auto
  const isAuto = role === 'subagent' ? isRoleAutoAssigned(store, 'subagent') : auto

  return resolveRoleModelAssignment(role, {
    auto: isAuto,
    recommendations: getPersistedRecommendations(store),
    catalog: buildCatalog(),
    manual: manual && manual.modelId ? manual : null,
    mainAssignment: mainManual ?? null,
    isProviderEnabled: pid => isProviderEnabledFromStore(store, pid),
    isTemporarilyUnavailable: (modelId) => isGatewayModelCoolingDown(modelId),
  })
}

/**
 * Переписывает modelAssignments для ролей в auto-режиме по рекомендациям Gateway.
 * Возвращает true, если что-то изменилось.
 */
export function syncAutoAssignmentsWithGateway(
  store: Store,
  payload?: GatewayRecommendationsPayload | null,
): boolean {
  const recs = payload ?? getPersistedRecommendations(store)
  if (!recs) return false
  if (payload) {
    setStoredRecommendations(store, payload)
  }

  const assignments = [...((store.get('modelAssignments') as ModelAssignment[] | undefined) ?? [])]
  const modes = { ...getRoleAssignmentModes(store) }
  const catalog = buildCatalog()
  let changed = false

  for (const [role, cfg] of Object.entries(modes)) {
    if (cfg?.mode !== 'auto') continue
    const resolved = resolveRoleModelAssignment(role, {
      auto: true,
      recommendations: recs,
      catalog,
      manual: assignments.find(a => a.role === role) ?? null,
      mainAssignment: assignments.find(a => a.role === 'main') ?? null,
      isProviderEnabled: pid => isProviderEnabledFromStore(store, pid),
      isTemporarilyUnavailable: (modelId) => isGatewayModelCoolingDown(modelId),
    })
    if (!resolved.modelId || !resolved.providerId) continue
    const idx = assignments.findIndex(a => a.role === role)
    if (idx >= 0) {
      if (assignments[idx].modelId !== resolved.modelId || assignments[idx].providerId !== resolved.providerId) {
        assignments[idx] = { role: role as ModelAssignment['role'], modelId: resolved.modelId, providerId: resolved.providerId }
        changed = true
      }
    } else {
      assignments.push({ role: role as ModelAssignment['role'], modelId: resolved.modelId, providerId: resolved.providerId })
      changed = true
    }
    modes[role] = { ...modes[role], autoManaged: true }
  }

  if (changed) {
    store.set('modelAssignments', assignments)
    store.set(MODEL_ASSIGNMENT_MODES_KEY, modes)
  }
  return changed
}

function setStoredRecommendations(store: Store, payload: GatewayRecommendationsPayload): void {
  store.set(GATEWAY_RECOMMENDATIONS_STORE_KEY, payload)
}

/**
 * Включить авто-режим Gateway для конкретной роли (и сразу применить выбор).
 * Для ролей без рекомендаций в payload сохраняем текущее ручное назначение.
 */
export function enableRoleAutoMode(store: Store, role: string): ModelAssignment | null {
  const modes = { ...getRoleAssignmentModes(store) }
  modes[role] = { mode: 'auto', autoManaged: true }
  store.set(MODEL_ASSIGNMENT_MODES_KEY, modes)
  syncAutoAssignmentsWithGateway(store)
  return (store.get('modelAssignments') as ModelAssignment[]).find(a => a.role === role) ?? null
}

/** Перевести роль в ручной режим (текущая модель остаётся закреплённой). */
export function setRoleManualMode(store: Store, role: string, assignment?: ModelAssignment): ModelAssignment {
  const modes = { ...getRoleAssignmentModes(store) }
  modes[role] = { mode: 'manual', autoManaged: false }
  store.set(MODEL_ASSIGNMENT_MODES_KEY, modes)
  if (assignment) setStoredAssignment(store, assignment)
  const list = store.get('modelAssignments') as ModelAssignment[]
  return list.find(a => a.role === role) ?? { role: role as ModelAssignment['role'], modelId: '', providerId: '' }
}

export function setStoredAssignment(store: Store, assignment: ModelAssignment): void {
  const list = [...((store.get('modelAssignments') as ModelAssignment[] | undefined) ?? [])]
  const idx = list.findIndex(a => a.role === assignment.role)
  if (idx >= 0) list[idx] = assignment
  else list.push(assignment)
  store.set('modelAssignments', list)
}

export { isCandidateCompatibleWithRole, toRecommendedCandidate }

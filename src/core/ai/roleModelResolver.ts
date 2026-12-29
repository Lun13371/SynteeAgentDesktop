/**
 * Чистый резолвер модели роли по storeData (main и worker-поток).
 * Читает modelAssignments, modelAssignmentModes и gatewayRecommendations,
 * а список доступных моделей Gateway берёт из общего in-memory кэша.
 */

import type { ModelAssignment } from '../../shared/types'
import {
  GATEWAY_PROVIDER_ID,
  buildRoleModelChain,
  type RoleChainEntry,
  resolveRoleModelAssignment,
  type GatewayRecommendationsPayload,
  type RecommendedModelCandidate,
  type RoleAssignmentModes,
  type ResolvedRoleModel,
} from '../../shared/gatewayRecommendations'
import { getGatewayRawModelsCache } from '../tokens/gatewayModelsCache'
import { toRecommendedCandidate } from '../tokens/gatewayRecommendationsCache'

export function resolveRoleInStoreData(
  storeData: Record<string, unknown>,
  role: string,
  isCoolingDown?: (modelId: string, providerId: string) => boolean,
): ResolvedRoleModel {
  const assignments = (storeData.modelAssignments as ModelAssignment[] | undefined) ?? []
  const modes = (storeData.modelAssignmentModes as RoleAssignmentModes | undefined) ?? {}
  const explicitAuto = modes[role]?.mode === 'auto'

  const manual = assignments.find(a => a.role === role)
    ?? (role.startsWith('subagent:') && explicitAuto ? assignments.find(a => a.role === 'subagent') : undefined)
  const mainAssignment = assignments.find(a => a.role === 'main')

  const providers = storeData.providers as Array<{ id: string; enabled?: boolean }> | undefined
  const isProviderEnabled = (pid: string): boolean => {
    if (!providers) return pid === GATEWAY_PROVIDER_ID
    return Boolean(providers.find(p => p.id === pid)?.enabled)
  }

  const catalog: RecommendedModelCandidate[] = getGatewayRawModelsCache().map(toRecommendedCandidate)

  const recs = (storeData.gatewayRecommendations as GatewayRecommendationsPayload | undefined) ?? null
  return resolveRoleModelAssignment(role, {
    auto: explicitAuto,
    recommendations: recs,
    catalog,
    manual: manual && manual.modelId ? manual : null,
    mainAssignment: mainAssignment ?? null,
    isProviderEnabled,
    isTemporarilyUnavailable: isCoolingDown,
  })
}

/** Упорядоченная цепочка кандидатов роли для переключения при сбоях. */
export function buildRoleCandidateChainInStoreData(
  storeData: Record<string, unknown>,
  role: string,
  isCoolingDown?: (modelId: string, providerId: string) => boolean,
): RoleChainEntry[] {
  const assignments = (storeData.modelAssignments as ModelAssignment[] | undefined) ?? []
  const modes = (storeData.modelAssignmentModes as RoleAssignmentModes | undefined) ?? {}
  const explicitAuto = modes[role]?.mode === 'auto'
  const manual = assignments.find(a => a.role === role)
  const mainAssignment = assignments.find(a => a.role === 'main')
  const providers = storeData.providers as Array<{ id: string; enabled?: boolean }> | undefined
  const isProviderEnabled = (pid: string): boolean => {
    if (!providers) return pid === GATEWAY_PROVIDER_ID
    return Boolean(providers.find(p => p.id === pid)?.enabled)
  }
  const catalog: RecommendedModelCandidate[] = getGatewayRawModelsCache().map(toRecommendedCandidate)
  return buildRoleModelChain(role, {
    auto: explicitAuto,
    recommendations: (storeData.gatewayRecommendations as GatewayRecommendationsPayload | undefined) ?? null,
    catalog,
    manual: manual && manual.modelId ? manual : null,
    mainAssignment: mainAssignment ?? null,
    isProviderEnabled,
    isTemporarilyUnavailable: isCoolingDown,
  })
}

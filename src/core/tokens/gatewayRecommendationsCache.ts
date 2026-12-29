/**
 * Кэш рекомендаций Syntee Gateway в core (без Electron-зависимостей).
 * Заполняется при успешном ответе `/v1/models` в main-процессе; worker-потоки
 * получают снимок через storeData (`gatewayRecommendations`) при старте рана.
 */

import type {
  GatewayRecommendationsPayload,
  RecommendedModelCandidate,
} from '../../shared/gatewayRecommendations'

export interface RawGatewayModelForRecommendation {
  id: string
  modality?: string
  supports_tools?: boolean
  supports_vision?: boolean
  supports_streaming?: boolean
  max_tokens?: number
  input_modalities?: string[] | null
  output_modalities?: string[] | null
  status?: string
}

let currentRecommendations: GatewayRecommendationsPayload | null = null

export function setGatewayRecommendationsCache(payload: GatewayRecommendationsPayload | null | undefined): void {
  if (!payload || typeof payload !== 'object' || !payload.roles || typeof payload.roles !== 'object') {
    currentRecommendations = null
    return
  }
  currentRecommendations = {
    version: typeof payload.version === 'number' ? payload.version : 1,
    roles: payload.roles,
  }
}

export function getGatewayRecommendationsCache(): GatewayRecommendationsPayload | null {
  return currentRecommendations
}

export function toRecommendedCandidate(m: RawGatewayModelForRecommendation): RecommendedModelCandidate {
  return {
    modelId: m.id,
    providerId: 'syntee-gateway',
    contextWindow: m.max_tokens,
    supportsTools: m.supports_tools,
    supportsVision: m.supports_vision,
    supportsStreaming: m.supports_streaming,
    inputModalities: m.input_modalities,
    outputModalities: m.output_modalities,
    modality: m.modality,
    status: m.status,
  }
}

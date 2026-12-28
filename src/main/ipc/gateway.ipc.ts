/**
 * Gateway models & status IPC handlers.
 *
 * Pulls the model catalog and live status from Syntee-Gateway:
 *  - /v1/models              → list of models/groups with capabilities + status
 *  - /v1/model-status/buckets → per-model hourly uptime (for status panel)
 *  - /v1/provider-status      → per-provider request counts + uptime
 *
 * All requests run from the main process with JWT bearer auth (auto-refresh
 * on 401). The renderer never sees the token — it goes through IPC.
 */
import { ipcMain, BrowserWindow } from 'electron'
import type Store from 'electron-store'
import {
  getGatewayAuthToken,
  forceRefreshGatewayToken,
  getGatewayApiUrl,
  GatewayAuthError,
} from '../services/gatewayClient'
import { hasTokens } from '../services/tokenStore'
import { setGatewayModelsCache, setGatewayRawModelsCache, GATEWAY_PROVIDER_ID } from '../../core/tokens/gatewayModelsCache'
import { setGatewayRecommendationsCache } from '../../core/tokens/gatewayRecommendationsCache'
import type { ModelAssignment, ModelMeta } from '../../shared/types'
import type { GatewayRecommendationsPayload } from '../../shared/gatewayRecommendations'
import {
  enableRoleAutoMode,
  getRoleAssignmentModes,
  isGatewayModelCoolingDown,
  resolveEffectiveRoleModel,
  setRoleManualMode,
  syncAutoAssignmentsWithGateway,
} from '../services/modelRecommendationSync'

export interface GatewayModel {
  id: string
  object: string
  created?: number
  owned_by?: string
  prefix?: string
  display_name?: string
  supports_streaming?: boolean
  supports_tools?: boolean
  supports_vision?: boolean
  /** Модальности модели/группы из админки Gateway (null = не задано). */
  input_modalities?: string[] | null
  output_modalities?: string[] | null
  max_tokens?: number
  /** Режимы мышления из конфига группы (уровни reasoning_effort). */
  reasoning?: { supported: boolean; levels: string[] }
  pricing?: {
    input_price: number
    output_price: number
    /** Опциональные тарифы кэша в тех же единицах, что input_price/output_price. */
    cache_read_price?: number
    cache_write_price?: number
    unit: string
  }
  api_type?: string
  type?: string
  /** Модальность группы: chat | embedding | image | transcription | tts. */
  modality?: string
  description?: string
  routing_mode?: string
  providers?: string[]
  /** 'operational' | 'degraded' | 'down' for models; 'available' | 'unavailable' for groups */
  status?: string
}

export interface GatewayModelsResponse {
  object: string
  data: GatewayModel[]
  recommendations?: GatewayRecommendationsPayload
}

export interface UptimeBucket {
  timestamp: string
  requests: number
  success: number
  errors: number
  uptime: number
}

export interface ModelStatusBuckets {
  model: string
  buckets: UptimeBucket[]
}

export interface ProviderStatusRow {
  provider_id: string
  name: string
  prefix: string
  is_active: boolean
  status: string
  requests_1hr: number
  requests_10min: number
  success_count: number
  error_count: number
  uptime: number
  fallback_percentage: number
  total_keys: number
  active_keys: number
}

/** Преобразует GatewayModel в ModelMeta для UI/ModelPicker. */
export function toModelMeta(m: GatewayModel): ModelMeta {
  const caps: ModelMeta['capabilities'] = []
  // input_modalities приходят из админки Gateway; null → «неизвестно» (не «ничего»).
  const inputs = m.input_modalities ?? undefined
  const outputs = m.output_modalities ?? undefined
  if (m.supports_vision || inputs?.includes('image')) caps.push('vision')
  if (inputs?.includes('video')) caps.push('video')
  if (inputs?.includes('audio')) { caps.push('audio_input'); caps.push('stt') }
  if (m.supports_tools) caps.push('tools')
  if (m.supports_streaming) caps.push('code')
  // Группа с настроенным reasoning-конфигом → capability для фильтров UI
  if (m.reasoning?.supported) caps.push('reasoning')
  // Модальность группы (models.py: chat|embedding|image|transcription|tts) →
  // capability: без этого image-модели gateway не попадают в пикер «Генерация
  // изображений» (filterCaps=['image_gen']) и роли TTS/STT/Embeddings.
  if (m.modality === 'image') caps.push('image_gen')
  else if (m.modality === 'embedding') caps.push('embedding')
  else if (m.modality === 'tts') caps.push('tts')
  else if (m.modality === 'transcription') caps.push('stt')
  if (!caps.length) caps.push('tools', 'code')

  let speed: ModelMeta['speed'] = 'fast'
  if (m.max_tokens && m.max_tokens > 200_000) speed = 'slow'
  else if (m.max_tokens && m.max_tokens > 32_000) speed = 'medium'

  // ModelMeta хранит цены за 1M токенов. Современный gateway уже
  // возвращает per_1m_tokens; ×1000 нужен только для старого per_1k_tokens.
  // Нетокенные/неизвестные единицы не выдаём за цену токенов.
  const priceMultiplier = m.pricing?.unit === 'per_1m_tokens' ? 1
    : m.pricing?.unit === 'per_1k_tokens' ? 1000 : undefined
  const tokenPrice = (price: number | undefined): number | undefined =>
    priceMultiplier !== undefined && typeof price === 'number' && Number.isFinite(price) && price >= 0
      ? price * priceMultiplier : undefined
  const inputPrice = tokenPrice(m.pricing?.input_price)
  const outputPrice = tokenPrice(m.pricing?.output_price)
  const cacheReadPrice = tokenPrice(m.pricing?.cache_read_price)
  const cacheWritePrice = tokenPrice(m.pricing?.cache_write_price)

  const meta: ModelMeta = {
    id: m.id,
    providerId: GATEWAY_PROVIDER_ID,
    name: m.display_name || m.id,
    contextWindow: m.max_tokens ?? 0,
    inputPrice,
    outputPrice,
    speed,
    capabilities: caps,
    inputModalities: inputs,
    outputModalities: outputs,
    description: m.description ?? (m.routing_mode ? `Маршрут: ${m.routing_mode}` : undefined),
    reasoning: m.reasoning,
  }
  // Preserve optional cache tariffs only when gateway returned valid numbers.
  if (cacheReadPrice !== undefined) meta.cacheReadPrice = cacheReadPrice
  if (cacheWritePrice !== undefined) meta.cacheWritePrice = cacheWritePrice
  return meta
}

/**
 * Транзиентные ошибки (таймаут/сеть), при которых имеет смысл retry.
 * Auth/HTTP-ошибки сюда не входят — их ретраить бессмысленно.
 */
function isTransientError(e: unknown): boolean {
  if (e instanceof DOMException && e.name === 'AbortError') return true
  // TypeError — fetch упал на сетевом уровне (DNS/CORS/ECONNREFUSED/...) в Node.
  if (e instanceof TypeError) return true
  return false
}

async function gatewayFetch<T>(
  path: string,
  opts: { timeoutMs?: number; retries?: number } = {},
): Promise<T> {
  const { timeoutMs = 10000, retries = 0 } = opts
  if (!hasTokens()) {
    throw new GatewayAuthError('Not authenticated with Syntee-Gateway')
  }
  let token = await getGatewayAuthToken()
  if (!token) {
    throw new GatewayAuthError('No valid session')
  }

  let lastError: unknown
  let retried401 = false
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let res: Response
    try {
      res = await fetch(`${getGatewayApiUrl()}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      })
    } catch (e) {
      clearTimeout(timer)
      lastError = e
      // Retry только для транзиентных ошибок (таймаут/сеть).
      if (attempt < retries && isTransientError(e)) {
        await new Promise(r => setTimeout(r, 1500))
        continue
      }
      throw e
    }
    clearTimeout(timer)
    if (res.status === 401) {
      // Access-токен мог протухнуть после getGatewayAuthToken (гонка/старое
      // хранилище) — один раз форс-рефрешим и повторяем с новым токеном.
      if (!retried401) {
        retried401 = true
        const fresh = await forceRefreshGatewayToken()
        if (fresh) {
          token = fresh
          attempt-- // ретрай 401 не расходует бюджет транзиентных попыток
          continue
        }
      }
      throw new GatewayAuthError('Session expired', 401)
    }
    if (!res.ok) {
      throw new Error(`Gateway ${path} → HTTP ${res.status}`)
    }
    return (await res.json()) as T
  }
  // Недостижимо: цикл всегда либо return'ит, либо throw'ит на последней
  // итерации. На случайfuture-рефакторинга — пробрасываем последнюю ошибку.
  throw lastError instanceof Error ? lastError : new Error('gatewayFetch: no result')
}

// ── In-memory кэш сырых GatewayModel[] ──────────────────────────────────────
// Последний успешно загруженный список моделей. При транзиентном сбое /v1/models
// отдаём его как stale, чтобы рендерер не терял модели из-за кратковременного
// лага сети/gateway. Отдельно от setGatewayModelsCache (ModelMeta[]) — тот
// используется models:getAll и тоже обновляется только при успехе.
let gatewayRawModelsCache: GatewayModel[] = []

export interface FetchModelsResult {
  models: GatewayModel[]
  /** non-null, если запрос упал — рендерер показывает ошибку, но может
   *  использовать models (stale-кэш) вместо пустого списка. */
  error: string | null
  recommendations?: GatewayRecommendationsPayload | null
}

function notifyAssignmentsChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('models:assignmentsChanged')
  }
}

export function registerGatewayIPC(store?: Store): void {
  ipcMain.handle('gateway:fetchModels', async (): Promise<FetchModelsResult> => {
    // Контракт: при транзиентных сбоях (таймаут/сеть) НЕ reject'им —
    // возвращаем последний закэшированный список + error. Это убирает спам
    // "Error occurred in handler for 'gateway:fetchModels'" в консоли Electron
    // и даёт рендереру stale-данные вместо пустоты.
    // GatewayAuthError по-прежнему пробрасываем — это сценарий логаута,
    // его обрабатывает auth-флоу в renderer.
    try {
      const data = await gatewayFetch<GatewayModelsResponse>('/v1/models', {
        timeoutMs: 20000,
        retries: 1,
      })
      const models = data.data ?? []
      gatewayRawModelsCache = models
      setGatewayModelsCache(models.map(toModelMeta))
      setGatewayRawModelsCache(models)
      const recommendations = data.recommendations && typeof data.recommendations === 'object'
        ? data.recommendations
        : null
      if (recommendations) {
        setGatewayRecommendationsCache(recommendations)
        if (store) {
          const changed = syncAutoAssignmentsWithGateway(store, recommendations)
          if (changed) notifyAssignmentsChanged()
        }
      }
      return { models, error: null, recommendations }
    } catch (e) {
      if (e instanceof GatewayAuthError) throw e
      const msg = e instanceof Error ? e.message : String(e)
      return { models: gatewayRawModelsCache, error: msg }
    }
  })

  ipcMain.handle('gateway:getAssignmentModes', () => {
    return store ? getRoleAssignmentModes(store) : {}
  })

  ipcMain.handle('gateway:setRoleAssignmentMode', (_e, role: string, mode: 'auto' | 'manual', assignment?: ModelAssignment) => {
    if (!store || typeof role !== 'string' || !role) return { ok: false, error: 'Invalid role' }
    if (mode === 'auto') {
      const next = enableRoleAutoMode(store, role)
      notifyAssignmentsChanged()
      return { ok: true, assignment: next }
    }
    // При переходе auto → manual закрепляем ту модель, которая СЕЙЧАС разрешена
    // в авто-режиме (modelAssignments могла не синхронизироваться, если список
    // совпадал при последнем fetchModels).
    let pinned = assignment
    if (!pinned?.modelId) {
      const eff = resolveEffectiveRoleModel(store, role)
      if (eff.modelId) pinned = { role: role as ModelAssignment['role'], modelId: eff.modelId, providerId: eff.providerId }
    }
    const next = setRoleManualMode(store, role, pinned)
    notifyAssignmentsChanged()
    return { ok: true, assignment: next }
  })

  ipcMain.handle('gateway:applyRecommendationsToAll', (_e, includeManual = false) => {
    if (!store) return { ok: false, changed: false }
    if (includeManual) {
      const modes = getRoleAssignmentModes(store)
      const next = { ...modes }
      for (const role of ['main', 'fast', 'vision', 'memory', 'summary', 'subagent', 'video', 'audio']) {
        if (next[role]?.mode !== 'manual') next[role] = { mode: 'auto' }
      }
      store.set('modelAssignmentModes', next)
    }
    const changed = syncAutoAssignmentsWithGateway(store)
    notifyAssignmentsChanged()
    return { ok: true, changed }
  })

  ipcMain.handle('gateway:getEffectiveAssignment', (_e, role: string) => {
    if (!store) return null
    return resolveEffectiveRoleModel(store, role)
  })

  ipcMain.handle('gateway:isModelCoolingDown', (_e, modelId: string) => isGatewayModelCoolingDown(String(modelId || '')))

  ipcMain.handle('gateway:fetchModelStatus', async (): Promise<ModelStatusBuckets[]> => {
    try {
      return await gatewayFetch<ModelStatusBuckets[]>('/v1/model-status/buckets?hours=12')
    } catch {
      return []
    }
  })

  ipcMain.handle('gateway:fetchProviderStatus', async (): Promise<ProviderStatusRow[]> => {
    try {
      return await gatewayFetch<ProviderStatusRow[]>('/v1/provider-status?hours=1')
    } catch {
      return []
    }
  })

  ipcMain.handle('gateway:isAvailable', () => hasTokens())
}

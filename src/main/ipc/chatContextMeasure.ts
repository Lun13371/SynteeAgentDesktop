/**
 * Единый замер контекста чата для main-процесса.
 *
 * Зачем: кольцо контекста (`context:calculate`) считало одно, а автосжатие
 * (`chatCompactRun`) — другое. Кольцо учитывало модель конкретного чата,
 * системный промпт, схемы инструментов, проекции джанитора и калибровку;
 * автосжатие брало сырую историю и окно глобальной main-модели. В результате
 * кольцо показывало 160k, автосжатие считало 300k и срабатывало раньше
 * времени — либо, наоборот, молчало, пока контекст уже упирался в лимит.
 *
 * Теперь замер ровно один: `measureChatContext()`. Его используют и
 * `context:calculate` (кольцо), и порог автосжатия, и пре-флайт отправки.
 * Расхождение возможно только при разных настройках/модели, но не из-за
 * разных формул.
 *
 * Важно про два вида истории:
 *   • `requestHistory` — то, что реально уйдёт модели (проекции джанитора
 *     применены). По нему СЧИТАЕМ токены.
 *   • `rawHistory` — та же live-история, но без проекций (полные tool-выводы).
 *     По нему СУММАРИЗУЕМ: суммаризатору полезнее исходный текст, а не
 *     свёрнутое `[recall:id]`. Оба построены на одном и том же отфильтрованном
 *     подмножестве (скрытые сообщения и выключенные источники исключены).
 */

import { app } from 'electron'
import type Store from 'electron-store'
import { DEFAULT_SETTINGS } from '../../shared/constants'
import { resolveRoleInStoreData } from '../../core/ai/roleModelResolver'
import type { Message } from '../../shared/types'
import { getChatModel } from '../../core/db'
import { filterContextHistory } from '../../core/db/contextControls'
import {
  getContextSettings, getModelContextWindow,
  type ChatMessage, type ContextSettings,
} from '../../core/context/contextManager'
import {
  buildSnapshotFromEstimate, calibrationKey, type UsageSnapshot,
} from '../../core/tokens/usageTracker'
import { projectRequestHistory } from '../../core/context/historyCompressor'
import { loadAssistantState } from '../../core/context/assistantState'
import { getAssistantsSettings } from '../assistants/bridge'
import { buildContextHistory } from './chatContextHelpers'
import { getMessagesAfterLatestCompactCached } from './historyCache'
import { getSystemPrompt } from './chatSystemPrompt'
import { buildContextToolSchemas } from './contextToolSchemas'

/**
 * Ключи electron-store, нужные для замера контекста и сжатия. Должен
 * совпадать с набором в `context:calculate` — иначе один и тот же чат считался
 * бы с разными настройками (например, без `mainModel` окно падало в дефолт).
 */
const CONTEXT_STORE_KEYS = [
  'apiKey', 'apiEndpoint', 'providers', 'modelAssignments', 'customModels', 'mainModel',
  'temperature', 'maxTokens', 'reasoningValue', 'agentSettings', 'agentPermissions',
  'projectPermissions', 'chatApprovalAllowlist', 'integrations',
  'voiceId', 'embeddingModel',
  'imageProviderId', 'imageModelId', 'imageDefaultSize', 'imageDefaultQuality',
  'contextSettings', 'modelAssignmentModes', 'gatewayRecommendations',
] as const

export function readContextStore(store: Store): Record<string, unknown> {
  const storeData: Record<string, unknown> = {}
  for (const k of CONTEXT_STORE_KEYS) {
    const v = store.get(k)
    if (v !== undefined) storeData[k] = v
  }
  return storeData
}

/** Модель чата (per-chat переопределение → глобальный main → дефолт). */
export function resolveChatModel(
  storeData: Record<string, unknown>,
  chatId: string,
): { modelId: string; providerId: string } {
  const chatModel = (() => {
    try { return getChatModel(chatId) } catch { return null }
  })()
  const main = resolveRoleInStoreData(storeData, 'main')
  const modelId = chatModel?.modelId
    || main?.modelId
    || (storeData.mainModel as string | undefined)
    || DEFAULT_SETTINGS.mainModel
  const providerId = chatModel?.modelProvider ?? main?.providerId ?? ''
  return { modelId, providerId }
}

export interface MeasuredChatContext {
  chatId: string
  modelId: string
  providerId: string
  calibration: string
  contextWindow: number
  settings: ContextSettings
  /** Live-подмножество: после последнего divider'а, без скрытых, по источникам. */
  liveMessages: Message[]
  /** История для подсчёта токенов (проекции джанитора применены). */
  requestHistory: ChatMessage[]
  /** История для суммаризации (проекции джанитора НЕ применены). */
  rawHistory: ChatMessage[]
  systemPrompt: string
  snapshot: UsageSnapshot
  /** Токенов в следующем запросе — одна и та же цифра для кольца и порогов. */
  tokens: number
}

/**
 * Замер контекста чата. `withSystemPrompt: false` пропускает сборку системного
 * промпта (она дорогая: память, скиллы, карта проекта) — нужен только там, где
 * важен голый вес истории (например, порог автосжатия в фоне).
 */
export async function measureChatContext(
  store: Store,
  chatId: string,
  opts: { withSystemPrompt?: boolean } = {},
): Promise<MeasuredChatContext> {
  const storeData = readContextStore(store)
  const settings = getContextSettings(storeData)
  const { modelId, providerId } = resolveChatModel(storeData, chatId)
  const contextWindow = getModelContextWindow(storeData, 'main', { modelId, providerId })
  const calibration = calibrationKey(providerId, modelId)

  // Та же выборка, что уходит в модель при chat:send: граница последнего
  // divider'а + скрытые сообщения + настройки источников контекста.
  // Раньше сжатие брало getLiveMessages() (только граница divider'а) и могло
  // затянуть в резюме сообщения, которые пользователь исключил из контекста.
  const liveMessages = filterContextHistory(chatId, getMessagesAfterLatestCompactCached(chatId))
  // Та же AI-копия, что уйдёт в модель (включая per-tool потолок, P1-16).
  const rawHistory = buildContextHistory(liveMessages, {
    toolTruncEnabled: settings.toolTruncEnabled,
    toolMaxChars: settings.toolMaxChars,
  })

  const assistants = getAssistantsSettings()
  const archive = assistants.enabled && assistants.janitorEnabled
    ? loadAssistantState(app.getPath('userData'), chatId)?.janitorArchive
    : undefined
  const requestHistory = projectRequestHistory(rawHistory, assistants, calibration, archive)

  const systemPrompt = opts.withSystemPrompt === false
    ? ''
    : await getSystemPrompt(store, chatId)
  const toolSchemas = buildContextToolSchemas(store, chatId, requestHistory)
  const snapshot = buildSnapshotFromEstimate(requestHistory, contextWindow, {
    systemPrompt,
    includeToolSchemas: true,
    toolSchemas,
    calibrationKey: calibration,
  })

  return {
    chatId,
    modelId,
    providerId,
    calibration,
    contextWindow,
    settings,
    liveMessages,
    requestHistory,
    rawHistory,
    systemPrompt,
    snapshot,
    tokens: snapshot.estimated,
  }
}

/**
 * Предпросмотр очистки инструментов для UI (P0-1, P2-19…P2-22, P2-24).
 *
 * Зачем: кнопка сжатия в кольце контекста смотрела ТОЛЬКО на число токенов.
 * Сразу после авто-очистки контекст оставался выше порога, и кнопка снова
 * предлагала «Очистить инструменты», хотя чистить было уже нечего. Теперь
 * main считает тот же анализ, что и сама очистка (тот же Janitor, та же
 * live-история, тот же архив), и отдаёт renderer'у:
 *   • есть ли что чистить и сколько это даст токенов;
 *   • разбивку по видам (дубли / перечитывания / устаревшие);
 *   • сколько сообщений просмотрено;
 *   • что дала последняя очистка (из плашки в ленте).
 *
 * Анализ кэшируется per chat и сбрасывается вместе с кэшем истории
 * (`onHistoryInvalidated`).
 */

import { app } from 'electron'
import type Store from 'electron-store'
import { filterContextHistory } from '../../core/db/contextControls'
import { previewLightToolCleanup } from '../../core/context/lightCompaction'
import { loadAssistantState } from '../../core/context/assistantState'
import { getContextSettings } from '../../core/context/contextManager'
import { emptyCleanupPreview, type CleanupPreview, type LastCleanupInfo } from '../../shared/compactPreview'
import type { Message } from '../../shared/types'
import { getAssistantsSettings } from '../assistants/bridge'
import { buildContextHistory } from './chatContextHelpers'
import { readContextStore } from './chatContextMeasure'
import { getMessagesAfterLatestCompactCached, getMessagesCached, onHistoryInvalidated } from './historyCache'
import { isLightCleanupDivider, LIGHT_AUTO_DIVIDER_ARGS } from './chatCompaction'
import { log } from '../../core/logger'

const _previewCache = new Map<string, CleanupPreview>()
onHistoryInvalidated(chatId => { _previewCache.delete(chatId) })

/** Сброс кэша (тесты/выход). */
export function clearCleanupPreviewCache(): void {
  _previewCache.clear()
}

/** Последняя выполненная лёгкая очистка — по плашке в ленте. */
function lastLightCleanup(messages: Message[]): LastCleanupInfo | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!isLightCleanupDivider(message)) continue
    const stats = message.compactStats
    return {
      at: message.createdAt,
      saved: stats?.tokensSaved ?? 0,
      actions: stats?.removedCount ?? 0,
      scannedMessages: stats?.scannedMessages,
      byKind: stats?.byKind,
      trigger: message.slashCommand?.args === LIGHT_AUTO_DIVIDER_ARGS ? 'auto' : 'manual',
    }
  }
  return undefined
}

function computePreview(store: Store, chatId: string): CleanupPreview {
  const settings = getContextSettings(readContextStore(store))
  const liveMessages = filterContextHistory(chatId, getMessagesAfterLatestCompactCached(chatId))
  // Та же AI-копия истории, что уходит в модель и в лёгкую очистку.
  const rawHistory = buildContextHistory(liveMessages, {
    toolTruncEnabled: settings.toolTruncEnabled,
    toolMaxChars: settings.toolMaxChars,
  })
  const assistants = getAssistantsSettings()
  const janitorEnabled = !!(assistants.enabled && assistants.janitorEnabled)
  let archive
  try {
    archive = janitorEnabled ? loadAssistantState(app.getPath('userData'), chatId)?.janitorArchive : undefined
  } catch { /* userData недоступен — анализ без архива */ }
  const analysis = previewLightToolCleanup(rawHistory, assistants, { archive })
  return {
    chatId,
    available: analysis.available,
    actions: analysis.actionCount,
    estimatedSavings: analysis.totalTokensSaved,
    scannedMessages: analysis.scannedMessages,
    byKind: analysis.byKind,
    skipReason: analysis.skipReason,
    janitorEnabled,
    lastCleanup: lastLightCleanup(getMessagesCached(chatId)),
    ts: Date.now(),
  }
}

/**
 * Предпросмотр очистки для кольца контекста. Синхронный по природе (кэш
 * истории + скан), но наружу отдаётся промисом IPC-хендлера.
 */
export async function getCompactCleanupPreview(store: Store, chatId: string): Promise<CleanupPreview> {
  if (!chatId || chatId.startsWith('sidechat:')) return emptyCleanupPreview(chatId ?? '', 'unavailable')
  const cached = _previewCache.get(chatId)
  if (cached) return cached
  try {
    const preview = computePreview(store, chatId)
    _previewCache.set(chatId, preview)
    return preview
  } catch (e) {
    log('[chat:compact:preview] failed chatId=%s: %s', chatId, (e as Error).message)
    return emptyCleanupPreview(chatId, 'unavailable')
  }
}

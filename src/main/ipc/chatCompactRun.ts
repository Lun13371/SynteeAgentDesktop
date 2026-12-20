/**
 * Единая реализация сжатия контекста чата.
 *
 * Раньше вся логика жила внутри IPC-хендлера `chat:compact`. Умное
 * автосжатие (после успешного хода агента, когда контекст перевалил за
 * рабочий порог) должно вызывать ровно ту же операцию — поэтому тело
 * хендлера вынесено сюда, а хендлер стал тонкой обёрткой.
 *
 * Отличия режимов:
 *   • manual — пользовательский `/compact [full|last] [фокус]`:
 *     forceCompress=true, стрим резюме в compacting-индикатор,
 *     trigger='manual' в CHAT_COMPACTED;
 *   • auto (smart) — фоновое автосжатие: forceCompress=true, но режим
 *     'smart' (свежий связный хвост + relevance-гейт), без стрима,
 *     trigger='auto'. Решение «пора» принимает вызывающий
 *     (getCompactThresholds → autoAt).
 *
 * Инварианты сохранены: divider ставится на границу middle|tail, summary
 * пишется в chat_summaries, abort не коммитит ничего.
 */
import type { BrowserWindow, WebContents } from 'electron'
import type Store from 'electron-store'
import {
  applyRollingWindowAsync, getContextSettings, estimateMessagesTokensAsync,
  estimateTokens, getModelContextWindow, getCompactThresholds,
} from '../../core/context/contextManager'
import { buildSnapshotFromEstimate, calibrationKey } from '../../core/tokens/usageTracker'
import { buildContextToolSchemas } from './contextToolSchemas'
import { getChatCost } from '../services/usageLedger'
import { log } from '../../core/logger'
import {
  getAllProjects, getChatSummary, getChatWorkdirContext, getDB, getMessages,
  saveMessage, setChatSummary, clearChatLastUsage,
} from '../../core/db'
import { onCompactionTrigger } from '../../core/memory/extractor'
import { AIClient } from '../../core/ai/AIClient'
import { parseCompactArgs } from '../../shared/slashCommands'
import { buildContextHistory, countToolCalls } from './chatContextHelpers'
import { buildContextUsagePayload } from '../../shared/contextUsage'
import { forgetContextUsage, rememberContextUsage } from './contextUsageCache'
import { slimMessagesForUI } from './slimMessages'
import { getMessagesCached } from './historyCache'
import {
  activeRuns, activeRunMeta, chatQueues, compactRuns, emitRunStatus,
} from './chatShared'
import { drainQueue, updateForegroundBusy } from './chatRunSupport'
import {
  compactDividerCreatedAt, createCompactDivider, emitChatCompacted, getLiveMessages, persistTailToolTrim,
} from './chatCompaction'
import { getSystemPrompt } from './chatSystemPrompt'
import { IPC_EVENTS } from '../../shared/constants'

/** Ключи electron-store, нужные для сжатия (тот же набор, что в chat:compact). */
const COMPACT_STORE_KEYS = [
  'apiKey', 'apiEndpoint', 'providers', 'modelAssignments', 'customModels',
  'temperature', 'maxTokens', 'reasoningValue', 'agentSettings', 'agentPermissions',
  'projectPermissions', 'chatApprovalAllowlist', 'integrations',
  'voiceId', 'embeddingModel',
  'imageProviderId', 'imageModelId', 'imageDefaultSize', 'imageDefaultQuality',
  'contextSettings',
] as const

export function readContextStore(store: Store): Record<string, unknown> {
  const storeData: Record<string, unknown> = {}
  for (const k of COMPACT_STORE_KEYS) {
    const v = store.get(k)
    if (v !== undefined) storeData[k] = v
  }
  return storeData
}

export interface ChatCompactOptions {
  store: Store
  chatId: string
  /** Сырые аргументы `/compact` (только manual). */
  args?: string
  win: BrowserWindow | null
  /** Куда стримить резюме. Для автосжатия не передаётся. */
  sender?: WebContents | null
  /** 'manual' (по умолчанию) | 'auto' — умное автосжатие. */
  trigger?: 'manual' | 'auto'
}

export interface ChatCompactStats {
  removedCount: number
  tokensBefore: number
  tokensAfter: number
  tokensSaved: number
  dividerMessageId: string
  mode: 'full' | 'last' | 'smart'
  focus?: string
}

export interface ChatCompactResult {
  error?: string
  cancelled?: boolean
  /** Причина отказа (auto-режим) — для лога, пользователю не показываем. */
  skipReason?: string
  messages?: ReturnType<typeof slimMessagesForUI>
  stats?: ChatCompactStats
}

export async function runChatCompact(opts: ChatCompactOptions): Promise<ChatCompactResult> {
  const { store, chatId, args, win } = opts
  const isAuto = opts.trigger === 'auto'

  // Sidechat-чаты (incognito, префикс 'sidechat:') — эфемерны:
  // история не в БД, summary не сохраняется — компакция бессмысленна.
  if (chatId.startsWith('sidechat:')) {
    return { error: 'Компакция недоступна для параллельного side-чата.' }
  }
  if (activeRuns.has(chatId) || activeRunMeta.has(chatId)) {
    return { error: 'Чат активен — дождитесь завершения ответа перед сжатием.' }
  }
  if (compactRuns.has(chatId)) {
    return { error: 'Сжатие уже идёт — дождитесь завершения.' }
  }

  // Итог компакции для терминального run-статуса в finally
  // (done/cancelled/error) — сайдбар-бейдж после завершения сжатия.
  let compactOutcome: 'done' | 'cancelled' | 'error' = 'done'
  let smartEventSent = false

  try {
    const storeData = readContextStore(store)
    const ctxSettings = getContextSettings(storeData)

    const history = getMessagesCached(chatId)
    const liveMessages = getLiveMessages(history)
    const rawHistory = buildContextHistory(liveMessages)
    if (rawHistory.length === 0) {
      return { error: 'Чат пуст — нечего сжимать.' }
    }

    let storedSummary = ''
    try { storedSummary = getChatSummary(chatId) } catch { /* ok */ }

    const realContextWindow = getModelContextWindow(storeData)
    const rollingSettings = { ...ctxSettings, contextLimitTokens: realContextWindow }
    // Ключ калибровки оценки для пост-сжатого снапшота (см. context:calculate).
    const calibration = calibrationKey(
      (storeData.modelAssignments as Array<{ role: string; providerId?: string }> | undefined)?.find(a => a.role === 'main')?.providerId,
      (storeData.modelAssignments as Array<{ role: string; modelId?: string }> | undefined)?.find(a => a.role === 'main')?.modelId,
    )

    // AbortController для отмены сжатия пользователем (Stop-кнопка).
    const controller = new AbortController()
    compactRuns.set(chatId, controller)
    updateForegroundBusy()
    emitRunStatus(win, chatId, 'compacting')
    if (isAuto) {
      smartEventSent = true
      win?.webContents.send(IPC_EVENTS.CHAT_SMART_COMPACT, { chatId, active: true })
    }

    const summaryFn = async (systemPrompt: string, userContent: string): Promise<string> => {
      const aiClient = new AIClient(store, { chatId, source: 'compaction' })
      let result = ''
      const sender = opts.sender
      // Сигнал рендереру: начало стрима резюме (manual /compact). Для
      // автосжатия индикатора нет — стримить некуда и незачем.
      if (sender && !sender.isDestroyed()) {
        sender.send(IPC_EVENTS.CHAT_COMPACT_STREAM, { chatId, start: true })
      }
      const streamOpts = {
        onToken: (t: string) => {
          result += t
          if (sender && !sender.isDestroyed()) {
            sender.send(IPC_EVENTS.CHAT_COMPACT_STREAM, { chatId, chunk: t })
          }
        },
        onDone: () => {},
        onError: () => {},
      }
      try {
        await aiClient.streamChat(
          [{ role: 'user', content: userContent }],
          streamOpts,
          'summary',
          systemPrompt,
          controller.signal,
        )
        // streamChat вызывает onError() и возвращается БЕЗ throw —
        // result остаётся пустым. Проверяем и бросаем, чтобы catch
        // переключил на main-модель.
        if (!result) throw new Error('summary model returned empty')
      } catch {
        // Если summary-модель не сработала — fallback на main (модель чата)
        if (controller.signal.aborted) throw new Error('aborted')
        result = ''
        await aiClient.streamChat(
          [{ role: 'user', content: userContent }],
          streamOpts,
          'main',
          systemPrompt,
          controller.signal,
        )
        if (!result) throw new Error('main model returned empty')
      }
      return result
    }

    // forceCompress=true — форсируем сжатие даже если порог токенов
    // не достигнут (пользователь явно попросил /compact, либо авто-режим
    // уже проверил порог сам через getCompactThresholds).
    const tokensBefore = await estimateMessagesTokensAsync(rawHistory)
    // /compact [full|last] [фокус...] — режим + свободный фокус для резюме.
    const parsed = parseCompactArgs(args)
    const compactMode: 'full' | 'last' | 'smart' = isAuto ? 'smart' : parsed.mode
    const focus = isAuto ? undefined : parsed.focus
    log('[chat:compact] chatId=%s mode=%s trigger=%s focus=%s',
      chatId, compactMode, isAuto ? 'auto' : 'manual', focus ? `"${focus.slice(0, 80)}"` : '—')
    const result = await applyRollingWindowAsync(
      rawHistory, rollingSettings, summaryFn, storedSummary || undefined,
      true, compactMode, focus || undefined,
    )
    if (!result.compressed) {
      compactOutcome = 'error'
      if (isAuto) {
        log('[chat:compact] auto skip chatId=%s reason=%s', chatId, result.skipReason ?? 'nothing-to-compact')
        return { skipReason: result.skipReason ?? 'nothing-to-compact' }
      }
      return { error: 'Сжимать нечего — вся история уже в свежем хвосте контекста.' }
    }

    // Пост-сжатый footprint = tail + summary (summary живёт в system prompt
    // следующих запросов). Без слагаемого summary «сэкономлено ~X» завышено.
    const tokensAfter = await estimateMessagesTokensAsync(result.messages)
      + (result.summaryContent ? estimateTokens(result.summaryContent) : 0)

    // ═══════ Guard от user-initiated cancel ═══════
    // Проверку делаем ДВАЖДЫ — перед транзакцией и внутри неё перед
    // commit — чтобы закрыть race-окно между setChatSummary и
    // saveMessage(divider).
    if (controller.signal.aborted) {
      log('[chat:compact] aborted chatId=%s — summary & divider NOT applied', chatId)
      compactOutcome = 'cancelled'
      return { cancelled: true, error: 'Сжатие отменено' }
    }

    // Видимый разделитель «Контекст сжат» ставится на ГРАНИЦУ middle|tail
    // (createdAt = первый tail Message минус 1) — иначе следующее чтение
    // live-истории отсекло бы сохранённый tail.
    const divider = createCompactDivider(chatId, {
      removedCount: result.removedCount,
      tokensBefore,
      tokensAfter,
      summaryContent: result.summaryContent ?? '',
      createdAt: compactDividerCreatedAt(result.messages, liveMessages),
      modeLabel: isAuto ? 'авто' : (focus ? `${compactMode} + фокус` : compactMode),
      modeArgs: isAuto ? 'smart' : '',
    })

    // Атомарная транзакция: summary + divider коммитятся вместе.
    const db = getDB()
    const tx = db.transaction(() => {
      if (result.summaryContent) setChatSummary(chatId, result.summaryContent)
      // Персистентный трим tail'а: без него ужатые tool-результаты жили бы
      // только в текущем контексте — следующий chat:send пересобрал бы из БД
      // полный вес мега-хода.
      const trimmedMsgs = persistTailToolTrim(result.messages, liveMessages)
      if (trimmedMsgs > 0) {
        log('[chat:compact] chatId=%s: персистентный трим tool_steps в %d Message', chatId, trimmedMsgs)
      }
      saveMessage(divider)
    })
    if (controller.signal.aborted) {
      log('[chat:compact] aborted (pre-tx) chatId=%s — summary & divider NOT applied', chatId)
      compactOutcome = 'cancelled'
      return { cancelled: true, error: 'Сжатие отменено' }
    }
    tx()

    // Фаза 3: compaction-триггер памяти — sync summary → memory_items
    // (episodic). Fire-and-forget.
    if (result.summaryContent) {
      const summaryText = result.summaryContent
      ;(async () => {
        try {
          let compactionProjectId: string | undefined
          const wctx = (() => { try { return getChatWorkdirContext(chatId) } catch { return null } })()
          if (wctx?.workdir) {
            const found = getAllProjects().find(p => p.workdir === wctx.workdir)
            compactionProjectId = found?.id
          }
          await onCompactionTrigger(store, {
            chatId,
            summary: summaryText,
            projectId: compactionProjectId,
          })
        } catch (e) {
          log('[chat:compact] memory extraction failed: %s', (e as Error).message)
        }
      })()
    }

    // Сообщения НЕ удаляем из БД. AI-контекст ограничен live-подмножеством
    // (после divider'а) + summary в system prompt.
    log('[chat:compact] chatId=%s: removed=%d сообщ., trimmed=%d tool-рез., tokens %d→%d (saved %d)',
      chatId, result.removedCount, result.trimmedToolResults ?? 0, tokensBefore, tokensAfter, tokensBefore - tokensAfter)

    // Сброс last_usage — иначе context:calculate пересоберёт real-снапшот
    // из устаревшего promptTokens (до-сжатия).
    clearChatLastUsage(chatId)
    forgetContextUsage(chatId)
    if (ctxSettings.tokenCounterEnabled) {
      try {
        const contextWindow = realContextWindow
        const sysPrompt = await getSystemPrompt(store, chatId)
        const snapshot = buildSnapshotFromEstimate(result.messages, contextWindow, {
          systemPrompt: sysPrompt,
          currentMsgTokens: 0,
          includeToolSchemas: true,
          toolSchemas: buildContextToolSchemas(store, chatId, result.messages),
          calibrationKey: calibration,
        })
        const payload = {
          ...buildContextUsagePayload({
            chatId,
            snapshot,
            source: 'estimate' as const,
            scope: 'next_request' as const,
            compressed: true,
            historyMessages: result.messages.length,
            toolCallsCount: countToolCalls(history),
          }),
          ...getChatCost(chatId),
        }
        rememberContextUsage(payload)
        win?.webContents.send(IPC_EVENTS.CONTEXT_USAGE, payload)
      } catch (e) {
        log('[chat:compact] post-compact CONTEXT_USAGE emit failed: %s', (e as Error).message)
      }
    }

    emitChatCompacted(win, {
      chatId,
      dividerMessageId: divider.id,
      removedCount: result.removedCount,
      tokensBefore,
      tokensAfter,
      trigger: isAuto ? 'auto' : 'manual',
    })

    const stats: ChatCompactStats = {
      removedCount: result.removedCount,
      tokensBefore,
      tokensAfter,
      tokensSaved: Math.max(0, tokensBefore - tokensAfter),
      dividerMessageId: divider.id,
      mode: compactMode,
      focus: focus || undefined,
    }
    // Для авто-режима renderer сам перечитает ленту по CHAT_COMPACTED —
    // полный список сообщений ему не нужен (и дорог).
    if (isAuto) return { stats }
    return { messages: slimMessagesForUI(getMessages(chatId)), stats }
  } catch (e) {
    log('[chat:compact] error chatId=%s: %s', chatId, (e as Error).message)
    compactOutcome = 'error'
    return { error: `Ошибка сжатия контекста: ${(e as Error).message}` }
  } finally {
    compactRuns.delete(chatId)
    updateForegroundBusy()
    if (smartEventSent) {
      win?.webContents.send(IPC_EVENTS.CHAT_SMART_COMPACT, { chatId, active: false })
    }
    emitRunStatus(win, chatId, compactOutcome)
    drainQueue(win, chatId)
  }
}

// ─── Умное автосжатие: когда пора ───────────────────────────────────────────

/**
 * Пауза перед автосжатием. Нужна, чтобы не вклиниваться в момент, когда
 * пользователь сразу после ответа печатает следующее сообщение (иначе
 * сжатие отработает и тут же начнётся новый ход — двойная работа).
 */
const SMART_COMPACT_DELAY_MS = 1500

/** Чаты, для которых автосжатие уже запланировано (защита от дублей). */
const scheduled = new Set<string>()

/**
 * Планирует умное автосжатие после успешного хода агента. Ничего не делает
 * для incognito/sidechat, при незавершённом ходе и при выключенной настройке.
 * Порог проверяется отложенно (в момент срабатывания) — к тому времени
 * история уже включает только что сохранённый ответ.
 */
export function scheduleSmartCompact(
  store: Store,
  chatId: string,
  win: BrowserWindow | null,
  opts: { incognito?: boolean; finishReason?: 'done' | 'stopped' | 'error' },
): void {
  if (opts.incognito || chatId.startsWith('sidechat:')) return
  if (opts.finishReason && opts.finishReason !== 'done') return
  if (scheduled.has(chatId)) return
  scheduled.add(chatId)
  const timer = setTimeout(() => {
    scheduled.delete(chatId)
    void runSmartCompactIfDue(store, chatId, win)
  }, SMART_COMPACT_DELAY_MS)
  // Не держим процесс живым из-за таймера.
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

/** Проверяет порог и, если пора, запускает автосжатие. */
export async function runSmartCompactIfDue(
  store: Store,
  chatId: string,
  win: BrowserWindow | null,
): Promise<void> {
  try {
    if (activeRuns.has(chatId) || activeRunMeta.has(chatId) || compactRuns.has(chatId)) return
    if ((chatQueues.get(chatId)?.length ?? 0) > 0) return

    const storeData = readContextStore(store)
    const ctxSettings = getContextSettings(storeData)
    if (!ctxSettings.smartAutoCompact) return

    const realContextWindow = getModelContextWindow(storeData)
    const { autoAt } = getCompactThresholds(realContextWindow, ctxSettings)

    const liveMessages = getLiveMessages(getMessagesCached(chatId))
    const rawHistory = buildContextHistory(liveMessages)
    if (rawHistory.length === 0) return

    const tokens = await estimateMessagesTokensAsync(rawHistory)
    if (tokens < autoAt) return

    // Повторная проверка после await: пользователь мог отправить сообщение
    // или запустить /compact, пока считались токены.
    if (activeRuns.has(chatId) || activeRunMeta.has(chatId) || compactRuns.has(chatId)) return
    if ((chatQueues.get(chatId)?.length ?? 0) > 0) return

    log('[chat:compact] auto due chatId=%s tokens=%d autoAt=%d window=%d',
      chatId, tokens, autoAt, realContextWindow)
    await runChatCompact({ store, chatId, win, trigger: 'auto' })
  } catch (e) {
    log('[chat:compact] auto failed chatId=%s: %s', chatId, (e as Error).message)
  }
}

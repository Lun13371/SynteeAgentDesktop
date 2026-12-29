/**
 * Единая реализация сжатия контекста чата.
 *
 * Раньше вся логика жила внутри IPC-хендлера `chat:compact`. Умное
 * автосжатие (после успешного хода агента, когда контекст перевалил за
 * рабочий порог) должно вызывать ровно ту же операцию — поэтому тело
 * хендлера вынесено сюда, а хендлер стал тонкой обёрткой.
 *
 * Отличия режимов:
 *   • manual — пользовательский `/compact [full|last|smart] [фокус]`:
 *     forceCompress=true, стрим резюме в compacting-индикатор,
 *     trigger='manual' в CHAT_COMPACTED;
 *   • auto (smart) — фоновое автосжатие: forceCompress=true, но режим
 *     'smart' (свежий связный хвост + relevance-гейт), без стрима,
 *     trigger='auto'. Решение «пора» принимает вызывающий
 *     (getCompactThresholds → lightAt/autoAt);
 *   • light — лёгкая очистка инструментов без AI-резюме: делегируется в
 *     runLightCompact (chatCompactLight.ts) ДО захвата слота; в автосжатии
 *     это первая ступень, полная smart-компакция идёт только если после неё
 *     контекст всё ещё выше autoAt.
 *
 * Инварианты:
 *   • один слот на чат (compactRuns) — второй запуск отклоняется, а НЕ
 *     вытесняет первый: раньше повторный запуск из кольца контекста оставлял
 *     операцию без отмены (renderer стирал состояние в своём finally);
 *   • замер объёма контекста — тот же, что у кольца (measureChatContext):
 *     модель чата, системный промпт, схемы инструментов, проекции джанитора,
 *     калибровка. Раньше здесь считалась сырая история → порог автосжатия
 *     срабатывал не там, где показывало кольцо;
 *   • история для суммаризации — ровно то подмножество, что уходит модели:
 *     скрытые сообщения и выключенные источники контекста исключены;
 *   • отмена ≠ сбой: `cancelled` приходит отдельным исходом, а не через
 *     `skipReason='summary-failed'` с run-статусом 'error';
 *   • недописанное резюме не коммитится: стрим обязан завершиться успешно;
 *   • divider ставится на границу middle|tail, summary пишется в
 *     chat_summaries, abort не коммитит ничего;
 *   • перед коммитом сохраняется снимок прежнего состояния — сжатие можно
 *     откатить (chat_compact_history).
 */

import { app } from 'electron'
import type { BrowserWindow, WebContents } from 'electron'
import type Store from 'electron-store'
import {
  applyRollingWindowAsync, getContextSettings, getCompactThresholds,
  estimateTokens,
} from '../../core/context/contextManager'
import { buildSnapshotFromEstimate, calibrationKey } from '../../core/tokens/usageTracker'
import { buildContextToolSchemas } from './contextToolSchemas'
import {
  clearChatLastUsage, getAllProjects, getChatSummary, getChatWorkdirContext, getDB, getMessages,
  saveMessage, setChatSummary, recordCompactHistory,
} from '../../core/db'
import { onCompactionTrigger } from '../../core/memory/extractor'
import { AIClient } from '../../core/ai/AIClient'
import { parseCompactArgs } from '../../shared/slashCommands'
import { countToolCalls } from './chatContextHelpers'
import { buildContextUsagePayload } from '../../shared/contextUsage'
import { forgetContextUsage, rememberContextUsage } from './contextUsageCache'
import { clearContextDetailCache } from '../services/contextDetailService'
import { slimMessagesForUI } from './slimMessages'
import { activeRuns, activeRunMeta, chatQueues, emitRunStatus } from './chatShared'
import { drainQueue, updateForegroundBusy } from './chatRunSupport'
import {
  chatFeedTailAt, compactDividerCreatedAt, createCompactDivider, emitChatCompacted,
  persistTailToolTrimWithSnapshot,
} from './chatCompaction'
import { getSystemPrompt } from './chatSystemPrompt'
import { adaptiveMinSavingsTokens, previewLightToolCleanup } from '../../core/context/lightCompaction'
import { decideCleanup, contextBudget, smartCheckpoint } from '../../core/context/contextGovernor'
import { protectSmartTools, reviewSmartHistory } from '../../core/context/smartReview'
import type { SmartStatus } from '../../shared/compactPreview'
import { onHistoryInvalidated } from './historyCache'
import { estimateMessagesTokens, getModelPriceInfo } from '../../core/tokens/usageTracker'
import { getLastChatCacheUsage } from '../services/usageLedger'
import { recoveryCostTokens } from './contextContinuity'
import { getAssistantsSettings } from '../assistants/bridge'
import type { ChatMessage } from '../../core/context/contextManager'
import { readContextStore, measureChatContext } from './chatContextMeasure'
import {
  abortCompactOperation, acquireCompactSlot, compactRuns, CompactAbortedError,
  createCompactOperation, emitOperationState, isCompactAbortError, raceCompactAbort,
  releaseCompactSlot, setCompactPhase,
} from './compactOps'
import { IPC_EVENTS } from '../../shared/constants'
import { getChatCost } from '../services/usageLedger'
import { log } from '../../core/logger'
import { runLightCompact } from './chatCompactLight'
import { loadAssistantState, mergeCompactSummaries, saveAssistantState } from '../../core/context/assistantState'
import type {
  ChatCompactOptions, ChatCompactResult, ChatCompactStats,
} from './chatCompactTypes'

export { readContextStore }

// Типы операций живут в chatCompactTypes.ts (их же использует
// chatCompactLight.ts — без циклического импорта). Ре-экспорт сохраняет
// прежнюю точку импорта для остальных модулей.
export type {
  ChatCompactModeUsed, ChatCompactOptions, ChatCompactResult, ChatCompactStats,
} from './chatCompactTypes'

export async function runChatCompact(opts: ChatCompactOptions): Promise<ChatCompactResult> {
  const { store, chatId, args, win } = opts
  const isAuto = opts.trigger === 'auto'
  const trigger = isAuto ? 'auto' : 'manual'

  // ── /compact light — лёгкая очистка инструментов без AI-резюме ───────────
  // Делегируем ДО захвата слота: runLightCompact сам занимает и освобождает
  // слот (иначе он увидел бы занятый слот и вернул бы «сжатие уже идёт»).
  if (!isAuto && parseCompactArgs(args).mode === 'light') {
    return runLightCompact({ ...opts, args: undefined, trigger: 'manual' })
  }

  // Sidechat-чаты (incognito, префикс 'sidechat:') — эфемерны:
  // история не в БД, summary не сохраняется — компакция бессмысленна.
  if (chatId.startsWith('sidechat:')) {
    return { error: 'Компакция недоступна для параллельного side-чата.' }
  }
  if (activeRuns.has(chatId) || activeRunMeta.has(chatId)) {
    return { error: 'Чат активен — дождитесь завершения ответа перед сжатием.' }
  }
  // ── Единственный слот на чат ─────────────────────────────────────────────
  // Второй запуск НЕ вытесняет первый и не трогает его состояние: иначе
  // повторный клик из кольца контекста оставлял работающую операцию без
  // возможности отмены (renderer получал отказ и в своём finally гасил
  // индикатор первой операции).
  const existing = compactRuns.get(chatId)
  if (existing) {
    return {
      error: 'Сжатие уже идёт — дождитесь завершения или отмените его.',
      runId: existing.runId,
    }
  }

  // Итог операции для терминального run-статуса в finally (done/cancelled/error).
  let compactOutcome: 'done' | 'cancelled' | 'error' = 'done'
  let stale = false
  const unsubscribe = isAuto ? onHistoryInvalidated(id => { if (id === chatId) stale = true }) : undefined
  let op: ReturnType<typeof createCompactOperation> | null = null

  try {
    const storeData = readContextStore(store)
    const ctxSettings = getContextSettings(storeData)

    // Слот занимаем АТОМАРНО и синхронно, до первого await: measureChatContext
    // собирает системный промпт (десятки-сотни мс), и два одновременных
    // ручных запуска успевали оба пройти проверку выше — второй перезаписывал
    // слот первым, и отмена снова промахивалась.
    const slot = acquireCompactSlot(chatId, trigger)
    if (!slot.ok) {
      return {
        error: 'Сжатие уже идёт — дождитесь завершения или отмените его.',
        runId: slot.existing.runId,
      }
    }
    op = slot.op
    const operation = op

    // Замер (системный промпт + схемы + подсчёт токенов) на большом чате
    // тоже небыстрый: отмена не должна ждать его конца.
    const measured = opts.measured
      ?? await raceCompactAbort(measureChatContext(store, chatId), operation.controller.signal)
    if (measured.rawHistory.length === 0) {
      return { error: 'Чат пуст — нечего сжимать.' }
    }
    if (operation.controller.signal.aborted) {
      log('[chat:compact] aborted chatId=%s runId=%s — до начала сжатия', chatId, operation.runId)
      compactOutcome = 'cancelled'
      return { cancelled: true, message: 'Сжатие отменено — контекст не изменён', runId: operation.runId }
    }

    let storedSummary = ''
    try { storedSummary = getChatSummary(chatId) } catch { /* ok */ }

    const realContextWindow = measured.contextWindow
    const smartReview = isAuto && ctxSettings.compactRelevance !== false && !ctxSettings.contextShadow
      ? reviewSmartHistory(measured.rawHistory) : undefined
    const rollingSettings = { ...ctxSettings, contextLimitTokens: realContextWindow, smartReview }
    if (isAuto && measured.tokens < getCompactThresholds(realContextWindow, measured.settings).autoAt) {
      return { skipped: true, skipReason: 'below-threshold' }
    }
    const calibration = calibrationKey(measured.providerId, measured.modelId)
    const tokensBefore = measured.tokens
    operation.tokensBefore = tokensBefore

    // Теперь, когда известно, что сжимать есть что, объявляем операцию
    // наружу (run-статус чата + состояние для renderer/карточки/кольца).
    updateForegroundBusy()
    emitRunStatus(win, chatId, 'compacting')
    emitOperationState(win, operation, true)

    let usedCompactModel: CompactModelInfo | undefined
    const summaryFn = createSummaryFn({
      store, chatId, win, operation,
      sender: isAuto ? null : opts.sender ?? null,
      onModelUsed: info => { usedCompactModel = info },
    })

    // forceCompress=true — форсируем сжатие даже если порог токенов
    // не достигнут (пользователь явно попросил /compact, либо авто-режим
    // уже проверил порог сам через getCompactThresholds).
    // /compact [full|last|light|smart] [фокус...] — режим + свободный фокус.
    // 'light' сюда не доходит: он обработан делегированием в runLightCompact
    // в самом начале (до захвата слота).
    const parsed = parseCompactArgs(args)
    const compactMode = (isAuto ? 'smart' : parsed.mode) as 'full' | 'last' | 'smart'
    const focus = isAuto ? undefined : parsed.focus
    log('[chat:compact] chatId=%s mode=%s trigger=%s tokens=%d window=%d focus=%s',
      chatId, compactMode, trigger, tokensBefore, realContextWindow,
      focus ? `"${focus.slice(0, 80)}"` : '—')

    let result: Awaited<ReturnType<typeof applyRollingWindowAsync>>
    try {
      // Отмена обязана освобождать чат сразу: и подсчёт токенов, и стрим
      // резюме после abort() доживают в фоне, а ждать их (до таймаута
      // провайдера) нельзя — индикатор и слот чата держались бы до конца.
      // Покинутый результат не коммитится: guard'ы signal.aborted ниже.
      result = await raceCompactAbort(
        applyRollingWindowAsync(
          measured.rawHistory, rollingSettings, summaryFn, storedSummary || undefined,
          true, compactMode, focus || undefined,
        ),
        operation.controller.signal,
      )
    } catch (e) {
      if (isCompactAbortError(e)) {
        log('[chat:compact] aborted chatId=%s runId=%s — до коммита', chatId, operation.runId)
        compactOutcome = 'cancelled'
        return { cancelled: true, message: 'Сжатие отменено — контекст не изменён', runId: operation.runId }
      }
      throw e
    }

    // Отмена могла прийти в любой момент работы суммаризатора.
    if (operation.controller.signal.aborted) {
      log('[chat:compact] aborted chatId=%s runId=%s — summary & divider NOT applied', chatId, operation.runId)
      compactOutcome = 'cancelled'
      return { cancelled: true, message: 'Сжатие отменено — контекст не изменён', runId: operation.runId }
    }

    if (!result.compressed) {
      // Штатный отказ (нечего/незачем сжимать) — НЕ ошибка: раньше здесь
      // выставлялся run-статус 'error', и сайдбар мигал красным после
      // каждой неудачной попытки фонового сжатия.
      const reason = result.skipReason ?? 'nothing-to-compact'
      log('[chat:compact] skip chatId=%s trigger=%s reason=%s', chatId, trigger, reason)
      return {
        skipped: true,
        skipReason: reason,
        message: isAuto ? undefined : describeSkip(reason),
        runId: operation.runId,
      }
    }

    setCompactPhase(win, operation, 'verifying')

    // Пост-сжатый footprint считается ТОЙ ЖЕ формулой, что и до сжатия
    // (buildSnapshotFromEstimate: история + системный промпт + схемы тулов +
    // калибровка). Раньше здесь было `estimateMessagesTokensAsync(tail) +
    // estimateTokens(summary)` — без системного промпта, тулов и калибровки,
    // поэтому «192k → 4.2k» на плашке сравнивало разные величины, и реальный
    // следующий запрос весил больше, чем показывала экономия.
    // Резюме живёт в system prompt: учитываем дельту «новое резюме минус
    // прежнее» (прежнее уже сидит в measured.systemPrompt).
    const afterBase = buildSnapshotFromEstimate(result.messages, realContextWindow, {
      systemPrompt: measured.systemPrompt,
      currentMsgTokens: 0,
      includeToolSchemas: true,
      toolSchemas: buildContextToolSchemas(store, chatId, result.messages),
      calibrationKey: calibration,
    })
    const prevSummaryTokens = storedSummary ? estimateTokens(storedSummary) : 0
    const nextSummaryTokens = result.summaryContent ? estimateTokens(result.summaryContent) : 0
    const tokensAfter = Math.max(0, afterBase.estimated + nextSummaryTokens - prevSummaryTokens)

    if (isAuto) {
      if (stale || !getContextSettings(readContextStore(store)).smartAutoCompact) {
        return { skipped: true, skipReason: 'stale-review' }
      }
      if (tokensAfter >= tokensBefore) return { skipped: true, skipReason: 'no-real-gain' }
    }
    if (!result.summaryContent && result.trimmedToolResults === 0) {
      // compressed=true без резюме и без трима — противоречивый результат;
      // коммитить divider, который ничего не сжал, нельзя.
      log('[chat:compact] inconsistent result chatId=%s: no summary, no trim', chatId)
      return { skipped: true, skipReason: 'nothing-to-commit', message: describeSkip('nothing-to-commit'), runId: operation.runId }
    }

    // ═══════ Guard от user-initiated cancel ═══════
    // Проверку делаем ДВАЖДЫ — перед транзакцией и внутри неё перед
    // commit — чтобы закрыть race-окно между setChatSummary и
    // saveMessage(divider).
    if (operation.controller.signal.aborted) {
      log('[chat:compact] aborted chatId=%s — summary & divider NOT applied', chatId)
      compactOutcome = 'cancelled'
      return { cancelled: true, message: 'Сжатие отменено — контекст не изменён', runId: operation.runId }
    }

    // Плашка «Контекст сжат» живёт В КОНЦЕ ленты (createdAt = «сейчас», после
    // последнего сообщения) — там, где смотрит пользователь. Граница
    // live-истории хранится отдельно (compactBoundaryAt = первый tail Message
    // минус 1), иначе следующее чтение истории отсекло бы сохранённый tail.
    const divider = createCompactDivider(chatId, {
      removedCount: result.removedCount,
      tokensBefore,
      tokensAfter,
      summaryContent: result.summaryContent ?? '',
      boundaryAt: compactDividerCreatedAt(result.messages, measured.liveMessages),
      createdAt: chatFeedTailAt(chatId),
      modeLabel: isAuto ? 'авто' : (focus ? `${compactMode} + фокус` : compactMode),
      modeArgs: isAuto ? 'smart' : '',
      ...(usedCompactModel ? { compactModel: usedCompactModel } : {}),
    })

    setCompactPhase(win, operation, 'saving')

    // Атомарная транзакция: снимок для отката + summary + трим tail'а + divider.
    const db = getDB()
    const tx = db.transaction(() => {
      // 1) Трим tail'а: без него ужатые tool-результаты жили бы только в
      // текущем контексте — следующий chat:send пересобрал бы из БД полный
      // вес мега-хода. Снимок прежних значений сохраняем для отката.
      const trim = persistTailToolTrimWithSnapshot(result.messages, measured.liveMessages)
      // 2) Снимок состояния ДО сжатия — единственный шанс откатить резюме.
      recordCompactHistory({
        id: divider.id,
        chatId,
        dividerMessageId: divider.id,
        createdAt: Date.now(),
        trigger,
        prevSummary: storedSummary ?? '',
        newSummary: result.summaryContent ?? '',
        tokensBefore,
        tokensAfter,
        trimmedToolSteps: trim.snapshots.length ? JSON.stringify(trim.snapshots) : null,
      })
      if (result.summaryContent) setChatSummary(chatId, result.summaryContent)
      saveMessage(divider)
      return trim.count
    })
    if (operation.controller.signal.aborted) {
      log('[chat:compact] aborted (pre-tx) chatId=%s — summary & divider NOT applied', chatId)
      compactOutcome = 'cancelled'
      return { cancelled: true, message: 'Сжатие отменено — контекст не изменён', runId: operation.runId }
    }
    const trimmedCount = tx()

    // Резюме сжатия — в assistants-state чата: после full/last старые
    // сообщения уже не в контексте, и единственный способ восстановить
    // формулировку требования или причину решения — recall_context
    // (mode="search" | mode="summary"). Воркер читает это на старте рана.
    if (result.summaryContent) {
      try {
        const userDataPath = app.getPath('userData')
        const state = loadAssistantState(userDataPath, chatId)
        saveAssistantState(userDataPath, chatId, {
          constitution: state?.constitution ?? [],
          janitorArchive: state?.janitorArchive ?? [],
          compactSummaries: mergeCompactSummaries(state?.compactSummaries, {
            id: divider.id,
            ts: Date.now(),
            mode: isAuto ? 'smart-auto' : (focus ? `${compactMode}+focus` : compactMode),
            text: result.summaryContent,
          }),
        })
      } catch (e) {
        log('[chat:compact] compact summary persist failed chatId=%s: %s', chatId, (e as Error).message)
      }
    }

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
      chatId, result.removedCount, trimmedCount, tokensBefore, tokensAfter, tokensBefore - tokensAfter)

    // Сброс last_usage — иначе context:calculate пересоберёт real-снапшот
    // из устаревшего promptTokens (до-сжатия).
    clearChatLastUsage(chatId)
    forgetContextUsage(chatId)
    clearContextDetailCache(chatId, { keepHistory: true })
    if (ctxSettings.tokenCounterEnabled) {
      try {
        const sysPrompt = await getSystemPrompt(store, chatId)
        const snapshot = buildSnapshotFromEstimate(result.messages, realContextWindow, {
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
            toolCallsCount: countToolCalls(measured.liveMessages),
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
      trigger,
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
    if (isAuto) return { stats, runId: operation.runId }
    return { messages: slimMessagesForUI(getMessages(chatId)), stats, runId: operation.runId }
  } catch (e) {
    if (isCompactAbortError(e)) {
      compactOutcome = 'cancelled'
      return { cancelled: true, message: 'Сжатие отменено — контекст не изменён', runId: op?.runId }
    }
    log('[chat:compact] error chatId=%s: %s', chatId, (e as Error).message)
    compactOutcome = 'error'
    return { error: `Ошибка сжатия контекста: ${(e as Error).message}`, runId: op?.runId }
  } finally {
    unsubscribe?.()
    if (op) {
      // Освобождает слот только владелец операции (сверка runId).
      releaseCompactSlot(chatId, op.runId)
      emitOperationState(win, op, false)
    }
    updateForegroundBusy()
    emitRunStatus(win, chatId, compactOutcome)
    drainQueue(win, chatId)
  }
}

/** Человеческая подпись для штатного отказа (info, не ошибка). */
function describeSkip(reason: string): string {
  switch (reason) {
    case 'nothing-to-compact':
      return 'Сжимать нечего — вся история уже в свежем хвосте контекста.'
    case 'insufficient-history':
      return 'Истории слишком мало для сжатия — резюме потеряло бы больше, чем сэкономило.'
    case 'fresh-single-task':
      return 'Весь контекст — одна свежая задача: сжимать нечего.'
    case 'little-benefit':
      return 'Сжатие не даст заметной экономии — история осталась как была.'
    case 'no-real-gain':
      return 'После сжатия контекст не уменьшился бы — ничего не изменено.'
    case 'summary-empty':
    case 'summary-implausible':
    case 'no-summarizer':
      return 'Резюме получилось непригодным — контекст оставлен как был.'
    case 'summary-failed':
      return 'Не удалось сгенерировать резюме — контекст оставлен как был.'
    case 'summary-low-quality':
      return 'Резюме не прошло проверку качества (потеряны факты или разделы) — контекст оставлен как был.'
    case 'nothing-to-commit':
      return 'Сжатие нечего сохранять — контекст оставлен как был.'
    default:
      return 'Сжатие не выполнено — контекст оставлен как был.'
  }
}

/**
 * Функция суммаризации для одного запуска сжатия.
 *
 * Главное отличие от прежней реализации: успех определяется ЯВНЫМ
 * завершением стрима (`onDone`), а не наличием текста. Раньше `onError`
 * был пустым, и оборванный на середине стрим отдавался как готовое резюме:
 * модель успевала описать архитектуру, но не дописывала незавершённые
 * задачи — и агент терял контекст того, что надо доделать.
 */
export interface CompactModelInfo { modelId: string; providerId?: string; isFallback?: boolean }

function createSummaryFn(ctx: {
  store: Store
  chatId: string
  win: BrowserWindow | null
  operation: ReturnType<typeof createCompactOperation>
  sender: WebContents | null
  onModelUsed?: (info: CompactModelInfo) => void
}): (systemPrompt: string, userContent: string) => Promise<string> {
  const { store, chatId, win, operation, sender, onModelUsed } = ctx

  const streamOnce = async (role: 'summary' | 'main', isFallback: boolean, systemPrompt: string, userContent: string): Promise<string> => {
    const aiClient = new AIClient(store, { chatId, source: 'compaction' })
    let text = ''
    let completed = false
    let streamError: Error | null = null
    let started = false
    await aiClient.streamChat(
      [{ role: 'user', content: userContent }],
      {
        onToken: (t: string) => {
          if (operation.controller.signal.aborted) return
          if (!started) {
            started = true
            setCompactPhase(win, operation, 'summarizing')
            const used = aiClient.getLastUsedModelForRole(role)
            const info: CompactModelInfo = {
              modelId: used?.modelId || '',
              providerId: used?.providerId,
              isFallback: isFallback || aiClient.wasLastRoleModelFallback(role),
            }
            if (info.modelId) onModelUsed?.(info)
            if (sender && !sender.isDestroyed()) {
              sender.send(IPC_EVENTS.CHAT_COMPACT_STREAM, { chatId, start: true, modelId: info.modelId, isFallback: info.isFallback })
            }
          }
          text += t
          if (sender && !sender.isDestroyed()) {
            sender.send(IPC_EVENTS.CHAT_COMPACT_STREAM, { chatId, chunk: t })
          }
        },
        onDone: () => { completed = true },
        onError: (e: Error) => { streamError = e },
      },
      role,
      systemPrompt,
      operation.controller.signal,
    )
    if (operation.controller.signal.aborted) throw new CompactAbortedError()
    if (streamError) throw streamError
    if (!completed) throw new Error('summary stream ended without completion')
    if (!text.trim()) throw new Error('summary model returned empty text')
    return text
  }

  return async (systemPrompt: string, userContent: string): Promise<string> => {
    try {
      return await streamOnce('summary', false, systemPrompt, userContent)
    } catch (e) {
      if (isCompactAbortError(e)) throw e
      log('[chat:compact] summary model failed chatId=%s: %s — fallback to main', chatId, (e as Error).message)
      return await streamOnce('main', true, systemPrompt, userContent)
    }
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
const scheduled = new Map<string, ReturnType<typeof setTimeout>>()
const checking = new Set<string>()
const statuses = new Map<string, SmartStatus>()
const PENDING_KEY = 'pendingSmartReviews'

export function recordSmartStatus(chatId: string, status: SmartStatus, win: BrowserWindow | null): void {
  statuses.delete(chatId)
  statuses.set(chatId, status)
  if (statuses.size > 200) statuses.delete(statuses.keys().next().value!)
  try {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('chat:smart-review', chatId, status)
    }
  } catch (e) { log('[chat:compact] status delivery failed: %s', (e as Error).message) }
}

export function lastSmartStatus(chatId: string): SmartStatus | undefined {
  return statuses.get(chatId)
}

function pendingReviews(store: Store): string[] {
  const ids = store.get(PENDING_KEY)
  return Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id && !id.startsWith('sidechat:')) : []
}

// Only persist IDs of unfinished idle reviews, never history, prompts or results.
function markPending(store: Store, chatId: string, pending: boolean): void {
  try {
    const ids = new Set(pendingReviews(store))
    if (pending === ids.has(chatId)) return
    if (pending) ids.add(chatId)
    else ids.delete(chatId)
    store.set(PENDING_KEY, [...ids])
  } catch (e) { log('[chat:compact] pending state failed: %s', (e as Error).message) }
}

export function resumeSmartReviews(store: Store, getWindow: () => BrowserWindow | null): void {
  for (const id of pendingReviews(store)) queueReview(store, id, getWindow, 5000)
}

function busy(chatId: string): boolean {
  return activeRuns.has(chatId) || activeRunMeta.has(chatId) || compactRuns.has(chatId)
    || (chatQueues.get(chatId)?.length ?? 0) > 0
}

function queueReview(store: Store, chatId: string, getWindow: () => BrowserWindow | null, delay: number): void {
  if (scheduled.has(chatId)) return
  const timer = setTimeout(async () => {
    scheduled.delete(chatId)
    if (checking.has(chatId) || busy(chatId)) {
      queueReview(store, chatId, getWindow, 5000)
      return
    }
    checking.add(chatId)
    try {
      const retry = await runSmartCompactIfDue(store, chatId, getWindow())
      if (retry && pendingReviews(store).includes(chatId)) queueReview(store, chatId, getWindow, 5000)
    } catch (e) {
      log('[chat:compact] scheduling failed chatId=%s: %s', chatId, (e as Error).message)
    } finally {
      checking.delete(chatId)
      if (!scheduled.has(chatId)) markPending(store, chatId, false)
    }
  }, delay)
  scheduled.set(chatId, timer)
  timer.unref?.()
}

/**
 * Пауза после бесполезного автосжатия: если резюме не дало выигрыша (или
 * упало), не пытаемся снова после каждого хода. Повтор — только если прошло
 * достаточно времени ИЛИ контекст заметно вырос.
 */
const SMART_SKIP_COOLDOWN_MS = 5 * 60_000
const SMART_SKIP_MIN_GROWTH_TOKENS = 8_000
interface SmartSkipState {
  at: number
  tokens: number
  reason: string
  /**
   * Ступень, на которой случился отказ. 'light' — лёгкая очистка ничего не
   * нашла; такой кулдаун НЕ должен откладывать полную компакцию, когда
   * контекст дорос до autoAt. 'full' — отказ полной smart-компакции:
   * кулдаун действует как раньше (иначе суммаризатор дёргался бы каждый ход).
   */
  stage?: 'light' | 'full'
}
const smartSkips = new Map<string, SmartSkipState>()

/** Тестовая/диагностическая очистка состояния фонового сжатия. */
export function resetSmartCompactState(chatId?: string): void {
  for (const [id, timer] of scheduled) {
    if (chatId && id !== chatId) continue
    clearTimeout(timer)
    scheduled.delete(id)
  }
  if (chatId) { smartSkips.delete(chatId); statuses.delete(chatId) }
  else { smartSkips.clear(); statuses.clear() }
}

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
  if (opts.finishReason && opts.finishReason !== 'done') {
    resetSmartCompactState(chatId)
    markPending(store, chatId, false)
    return
  }
  if (!getContextSettings(readContextStore(store)).smartAutoCompact) return
  markPending(store, chatId, true)
  queueReview(store, chatId, () => win, SMART_COMPACT_DELAY_MS)
}

/**
 * Проверяет порог и, если пора, запускает автосжатие.
 *
 * Две ступени (см. getCompactThresholds):
 *   lightAt → лёгкая очистка инструментов (джнитор, БЕЗ вызова AI): повторы,
 *             перечитывания, устаревшие тяжёлые tool-результаты;
 *   autoAt  → полная smart-компакция (AI-резюме старой истории) — только если
 *             после очистки контекст всё ещё выше autoAt.
 *
 * На контрольных точках заново оцениваем пользу, даже во время паузы.
 */
export async function runSmartCompactIfDue(
  store: Store,
  chatId: string,
  win: BrowserWindow | null,
): Promise<'retry' | void> {
  let stale = false
  const unsubscribe = onHistoryInvalidated(id => { if (id === chatId) stale = true })
  try {
    if (busy(chatId)) return 'retry'

    const ctxSettings = getContextSettings(readContextStore(store))
    if (!ctxSettings.smartAutoCompact) return

    // Замер ТОТ ЖЕ, что у кольца контекста: модель чата + системный промпт +
    // схемы инструментов + проекции джанитора + калибровка. Раньше здесь
    // считалась сырая история и окно глобальной main-модели — порог срабатывал
    // не там, где показывало кольцо.
    const measured = await measureChatContext(store, chatId)
    if (measured.rawHistory.length === 0) return
    const { lightAt, autoAt } = getCompactThresholds(measured.contextWindow, measured.settings)
    const tokens = measured.tokens
    if (tokens < lightAt) {
      smartSkips.delete(chatId)
      return
    }
    const budget = contextBudget(measured.contextWindow, measured.settings)
    const checkpoint = smartCheckpoint(tokens, budget).reached
    const report = (action: SmartStatus['action'], reason: string, extra: Partial<SmartStatus> = {}) =>
      recordSmartStatus(chatId, { action, reason, tokens, at: Date.now(), ...extra }, win)

    // Кулдаун после бесполезной попытки: не долбим инструменты каждые 1.5 с.
    // Отказ ЛЁГКОЙ ступени не откладывает полную компакцию: если контекст уже
    // выше autoAt, чистим инструменты и идём в суммаризатор.
    const skip = smartSkips.get(chatId)
    if (skip
      && (skip.stage === 'full' || tokens < autoAt)
      && checkpoint <= smartCheckpoint(skip.tokens, budget).reached
      && Date.now() - skip.at < SMART_SKIP_COOLDOWN_MS
      && tokens - skip.tokens < SMART_SKIP_MIN_GROWTH_TOKENS) {
      log('[chat:compact] auto postponed chatId=%s reason=%s tokens=%d(+%d)',
        chatId, skip.reason, tokens, tokens - skip.tokens)
      return
    }

    if (stale || busy(chatId)) return 'retry'
    if (!getContextSettings(readContextStore(store)).smartAutoCompact) return

    log('[chat:compact] auto due chatId=%s tokens=%d lightAt=%d autoAt=%d window=%d model=%s',
      chatId, tokens, lightAt, autoAt, measured.contextWindow, measured.modelId)

    const adaptiveFloor = adaptiveMinSavingsTokens(tokens)
    const assistants = getAssistantsSettings()
    const review = ctxSettings.compactRelevance !== false && !ctxSettings.contextShadow
      ? reviewSmartHistory(measured.rawHistory) : undefined
    const scan = review ? protectSmartTools(measured.rawHistory, review) : measured.rawHistory
    const preview = previewLightToolCleanup(scan as ChatMessage[], assistants, {
      archive: loadAssistantState(app.getPath('userData'), chatId)?.janitorArchive,
      calibrationKey: measured.calibration,
      minSavingsTokens: adaptiveFloor,
    })

    const cache = getLastChatCacheUsage(chatId)
    const price = getModelPriceInfo(measured.providerId, measured.modelId)
    const cacheKnown = cache.cacheRead !== undefined || cache.cacheWrite !== undefined
    const tariffKnown = price?.cacheReadPerM != null
    const minSavingsTokens = adaptiveFloor
    let lightSkip = preview.available ? undefined : preview.skipReason ?? 'nothing-to-clean'
    if (preview.available) {
      const index = preview.firstChangeIndex ?? 0
      const firstChange = estimateMessagesTokens(measured.rawHistory.slice(0, index))
      const decision = decideCleanup({
        tokens, saved: preview.totalTokensSaved, firstChange, expectedCalls: 2,
        cacheRead: cache.cacheRead, cacheWrite: cache.cacheWrite,
        inputRate: price?.inputPerM, readRate: price?.cacheReadPerM, writeRate: price?.cacheWritePerM,
        pressure: budget.pressure, hard: budget.hard, minSavings: adaptiveFloor,
      })
      const substantial = tokens >= budget.auto && preview.totalTokensSaved >= tokens * 0.35
        && (!cacheKnown || !tariffKnown)
      const apply = decision.apply || substantial || ctxSettings.contextShadow
      log('[chat:compact] auto light decision chatId=%s tokens=%d saved=%d firstChange=%d cacheRead=%s apply=%s reason=%s',
        chatId, tokens, preview.totalTokensSaved, firstChange, cache.cacheRead ?? 'unknown', apply, decision.reason)
      if (!apply) lightSkip = decision.reason
    }
    // A rejected light proposal must not veto an independent Smart review.
    let light: ChatCompactResult = { skipped: true, skipReason: lightSkip }
    if (!lightSkip) {
      light = await runLightCompact({
        store, chatId, win, trigger: 'auto', measured,
        minSavingsTokens, scan,
      })
    }
    if (light.cancelled) {
      // Отмену пользователем не запоминаем: следующий ход попробует снова.
      smartSkips.delete(chatId)
      return
    }
    if (light.error) {
      log('[chat:compact] auto light clean failed chatId=%s: %s', chatId, light.error)
    }
    const afterLight = light.stats?.tokensAfter ?? tokens
    const details = { risk: review?.risk, saved: light.stats?.tokensSaved }
    if (light.stats) report('clean', 'tools', details)

    if (afterLight < autoAt) {
      if (light.stats) {
        // Почистили и влезли под порог полной компакции — на этом всё.
        log('[chat:compact] auto light-only chatId=%s tokens %d→%d (autoAt=%d)',
          chatId, tokens, afterLight, autoAt)
        smartSkips.delete(chatId)
        return
      }
      report('keep', light.skipReason ?? 'nothing-to-clean', details)
      // Чистить нечего, а до полной компакции ещё далеко — пауза, чтобы не
      // сканировать историю на каждом ходе.
      smartSkips.set(chatId, {
        at: Date.now(),
        tokens,
        reason: light.skipReason ?? 'light-nothing-to-clean',
        stage: 'light',
      })
      return
    }

    // ── Ступень 2: полная smart-компакция ─────────────────────────────────
    // AI-резюме платное и тоже меняет старый суффикс. При известных тарифах
    // кэша не платим за перестройку ради экономии, которая не окупится.
    if (busy(chatId) || (stale && !light.stats)) return 'retry'
    if (review?.keepFrom === 0) {
      report(light.stats ? 'clean' : 'keep', review.reason, details)
      smartSkips.set(chatId, { at: Date.now(), tokens: afterLight, reason: review.reason, stage: 'full' })
      return
    }
    const protectedTokens = review ? estimateMessagesTokens(measured.rawHistory.slice(review.keepFrom)) : 0
    const expectedSaved = Math.max(0, afterLight - Math.max(budget.target, protectedTokens))
    if (!ctxSettings.contextShadow && afterLight < budget.pressure
      && cacheKnown && tariffKnown && price) {
      const firstChange = 0
      const summaryCost = (expectedSaved * 0.05) * price.outputPerM / 1_000_000
      const recallCost = recoveryCostTokens(chatId) * price.inputPerM / 1_000_000
      const decision = decideCleanup({
        tokens: afterLight, saved: expectedSaved, firstChange, expectedCalls: 2,
        cacheRead: cache.cacheRead, cacheWrite: cache.cacheWrite,
        inputRate: price.inputPerM, readRate: price.cacheReadPerM, writeRate: price.cacheWritePerM,
        summaryCost, recallCost, pressure: budget.pressure, hard: budget.hard,
        minSavings: Math.max(adaptiveFloor, afterLight * 0.25),
      })
      log('[chat:compact] auto full decision chatId=%s tokens=%d firstChange=%d cacheRead=%s apply=%s reason=%s',
        chatId, tokens, firstChange, cache.cacheRead ?? 'unknown', decision.apply, decision.reason)
      if (!decision.apply) {
        report(light.stats ? 'clean' : 'keep', decision.reason, { ...details, potential: expectedSaved })
        smartSkips.set(chatId, { at: Date.now(), tokens: afterLight, reason: decision.reason, stage: 'full' })
        return
      }
    }
    report('waiting', 'summary', { ...details, potential: expectedSaved })
    // После лёгкой очистки БД изменилась — замер отдаём пересчитать.
    const result = await runChatCompact({
      store, chatId, win, trigger: 'auto', measured: light.stats ? undefined : measured,
    })

    if (result.cancelled) {
      report('keep', 'cancelled', details)
      // Отмену пользователем не запоминаем: следующий ход снова попробует,
      // если контекст всё ещё выше порога.
      smartSkips.delete(chatId)
      return
    }
    if (result.skipReason === 'stale-review') {
      report('waiting', 'stale-review', details)
      return 'retry'
    }
    if (result.skipped || result.error) {
      report(result.error ? 'error' : light.stats ? 'clean' : 'keep', result.skipReason ?? 'failed', details)
      smartSkips.set(chatId, {
        at: Date.now(),
        tokens: afterLight,
        reason: result.skipReason ?? result.error ?? 'unknown',
        stage: 'full',
      })
      return
    }
    report(review && review.keepFrom < review.latest ? 'partial' : 'full', review?.reason ?? 'summary',
      { ...details, saved: tokens - (result.stats?.tokensAfter ?? afterLight) })
    smartSkips.delete(chatId)
  } catch (e) {
    log('[chat:compact] auto failed chatId=%s: %s', chatId, (e as Error).message)
    recordSmartStatus(chatId, { action: 'error', reason: 'failed', at: Date.now(), tokens: 0 }, win)
  } finally {
    unsubscribe()
  }
}

/**
 * Ручной «умный» запуск — то, что делает кнопка «Сжать сейчас».
 *
 * Режим выбирает НЕ renderer, а сам контекст: кнопка видит только `total` из
 * кольца, а вес системного промпта/схем/проекций джанитора знает лишь замер
 * main. Пороги берутся те же, что у фонового автосжатия (getCompactThresholds
 * по measureChatContext), поэтому кнопка не может «разойтись» с авто.
 *
 *   tokens ≥ autoAt → чистка инструментов, и если после неё всё ещё ≥ autoAt
 *                     → полная smart-компакция (как у авто);
 *   lightAt…autoAt  → только чистка (бесплатно, без AI-резюме, ничего не теряет);
 *   < lightAt       → чистка, а если чистить нечего → smart (relevance-гейт сам
 *                     откажет, когда резюме не даст пользы).
 *
 * Порядок «сначала light» принципиален: она не тратит токены и не сжимает
 * переписку, поэтому пробуем её всегда — даже когда пользователь нажал кнопку
 * «просто освободить место».
 */
export async function runSuggestedCompact(opts: {
  store: Store
  chatId: string
  win: BrowserWindow | null
}): Promise<ChatCompactResult> {
  const { store, chatId, win } = opts

  if (chatId.startsWith('sidechat:')) {
    return { error: 'Компакция недоступна для параллельного side-чата.' }
  }
  if (activeRuns.has(chatId) || activeRunMeta.has(chatId)) {
    return { error: 'Чат активен — дождитесь завершения ответа перед сжатием.' }
  }
  const existing = compactRuns.get(chatId)
  if (existing) {
    return {
      error: 'Сжатие уже идёт — дождитесь завершения или отмените его.',
      runId: existing.runId,
    }
  }

  let measured: Awaited<ReturnType<typeof measureChatContext>>
  try {
    measured = await measureChatContext(store, chatId)
  } catch (e) {
    return { error: `Не удалось замерить контекст: ${(e as Error).message}` }
  }
  if (measured.rawHistory.length === 0) {
    return { error: 'Чат пуст — нечего сжимать.' }
  }

  const { lightAt, autoAt } = getCompactThresholds(measured.contextWindow, measured.settings)
  log('[chat:compact:suggested] chatId=%s tokens=%d lightAt=%d autoAt=%d window=%d',
    chatId, measured.tokens, lightAt, autoAt, measured.contextWindow)

  // P0-2: подпись кнопки считается по тем же порогам (suggestCompact):
  // «Сжать с резюме» — только когда контекст выше autoAt. Ниже этого порога
  // кнопка обещает бесплатную очистку без AI, поэтому уходить в суммаризатор
  // «потому что чистить нечего» нельзя.
  const summaryWanted = autoAt > 0 && measured.tokens >= autoAt

  // Ступень 1 — чистка инструментов. Всегда первая: 0 токенов, 0 потерь.
  const light = await runLightCompact({ store, chatId, win, trigger: 'manual', measured })
  if (light.cancelled || light.error) return light

  const cleaned = !!light.stats
  const afterLight = light.stats?.tokensAfter ?? measured.tokens
  // Резюме нужно, если оно было обещано И чистка не опустила контекст ниже
  // autoAt (или чистить было нечего).
  const needSummary = summaryWanted && (!cleaned || afterLight >= autoAt)
  if (!needSummary) {
    log('[chat:compact:suggested] light-only chatId=%s tokens %d→%d (autoAt=%d)',
      chatId, measured.tokens, afterLight, autoAt)
    return light
  }

  const summary = await runChatCompact({
    store, chatId, win, trigger: 'manual', args: 'smart',
    // После чистки БД изменилась — замер отдаём пересчитать.
    measured: cleaned ? undefined : measured,
  })
  // Резюме отказалось (relevance-гейт), но чистка уже сэкономила: показываем
  // её результат, а не «сжимать нечего» — работа ведь сделана.
  if (cleaned && (summary.skipped || summary.error)) {
    log('[chat:compact:suggested] summary refused (%s), keeping light result chatId=%s',
      summary.skipReason ?? summary.error ?? 'unknown', chatId)
    return light
  }
  return summary
}

/** Отмена идущего сжатия (Stop, кнопка в карточке/индикаторе). Идемпотентно. */
export function cancelChatCompact(chatId: string): { cancelled: boolean; runId?: string; reason?: string } {
  const op = compactRuns.get(chatId)
  if (!op) return { cancelled: false }
  if (!abortCompactOperation(op)) {
    // Коммит уже идёт — прерывать его поздно (получили бы частичное состояние).
    return { cancelled: false, runId: op.runId, reason: 'saving' }
  }
  log('[chat:compact:cancel] aborted chatId=%s runId=%s phase=%s', chatId, op.runId, op.phase)
  return { cancelled: true, runId: op.runId }
}

/**
 * Отменяет ФОНОВОЕ сжатие, чтобы не задерживать сообщение пользователя.
 * Возвращает промис «слот освободился» (или false, если отменять нечего).
 * Ручной /compact не трогаем: его запустил сам пользователь, и он ждёт
 * результата.
 */
export async function yieldCompactSlotForSend(chatId: string, timeoutMs = 3000): Promise<boolean> {
  const op = compactRuns.get(chatId)
  if (!op) return false
  if (op.trigger !== 'auto') return false
  if (!abortCompactOperation(op)) return false
  log('[chat:send] фоновое автосжатие отменено ради сообщения chatId=%s runId=%s', chatId, op.runId)
  await Promise.race([
    op.done,
    new Promise<void>(resolve => {
      const timer = setTimeout(resolve, timeoutMs)
      ;(timer as unknown as { unref?: () => void }).unref?.()
    }),
  ])
  return true
}

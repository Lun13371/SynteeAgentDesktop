/**
 * Лёгкая компакция («очистка инструментов») — первая ступень автосжатия.
 *
 * Отличие от полной smart-компакции (`chatCompactRun.ts`):
 *   • НЕТ вызова суммаризатора: модель не тратит токены, резюме не пишется;
 *   • диалог и граница live-истории не трогаются: сообщения из контекста не
 *     уходят (плашка в ленте помечена args='light' и границей НЕ считается);
 *   • переписываются ТОЛЬКО содержимые tool-результатов: точные повторы,
 *     перекрытые перечитывания, устаревшие тяжёлые выводы → структурное
 *     резюме + запись в recall-архиве (`[recall:id]`).
 *
 * Что персистится (иначе следующий запрос пересобрал бы полный вес):
 *   1. AI-проекция ужатых tool-результатов → отдельная таблица
 *      message_tool_projections (оригиналы tool_steps/iterations в messages
 *      не меняются — UI и откат всегда видят полные тексты); снимок прежних
 *      проекций пишется в chat_compact_history;
 *   2. recall-архив → `assistants-state/<chatId>.json` (воркер подхватывает
 *      его на старте, `[recall:id]` переживает перезапуск).
 *
 * Общий слот чата (compactOps) — тот же, что у полной компакции: второй
 * запуск отклоняется, состояние первой операции не трогается.
 */

import { app } from 'electron'
import { v4 as uuid } from 'uuid'
import { buildSnapshotFromEstimate } from '../../core/tokens/usageTracker'
import { buildContextToolSchemas } from './contextToolSchemas'
import {
  clearChatLastUsage, getChatSummary, getDB, getMessages, recordCompactHistory, saveMessage,
} from '../../core/db'
import { loadAssistantState, saveAssistantState } from '../../core/context/assistantState'
import { mergeJanitorArchive, runLightToolCleanup } from '../../core/context/lightCompaction'
import { collectRecallRefs } from '../../core/context/janitor'
import { getAssistantsSettings } from '../assistants/bridge'
import { measureChatContext } from './chatContextMeasure'
import { invalidateHistoryCache } from './historyCache'
import { slimMessagesForUI } from './slimMessages'
import { activeRuns, activeRunMeta, emitRunStatus } from './chatShared'
import { drainQueue, updateForegroundBusy } from './chatRunSupport'
import { chatFeedTailAt, countPersistedTrims, createLightCleanupDivider, emitChatCompacted, persistTailToolTrimWithSnapshot } from './chatCompaction'
import { buildContextUsagePayload } from '../../shared/contextUsage'
import { forgetContextUsage, rememberContextUsage } from './contextUsageCache'
import { clearContextDetailCache } from '../services/contextDetailService'
import { getChatCost } from '../services/usageLedger'
import { countToolCalls } from './chatContextHelpers'
import { hydrateArchiveOriginals } from './toolOriginalIndex'
import {
  acquireCompactSlot, compactRuns, emitOperationState, isCompactAbortError,
  releaseCompactSlot, setCompactPhase, type CompactOperation,
} from './compactOps'
import { IPC_EVENTS } from '../../shared/constants'
import { log } from '../../core/logger'
import type { ChatCompactOptions, ChatCompactResult, ChatCompactStats } from './chatCompactTypes'

/** Человеческая подпись штатного отказа лёгкой очистки (manual). */
export function describeLightSkip(reason?: string): string {
  switch (reason) {
    case 'janitor-disabled':
      return 'Очистка инструментов выключена — включите джанитора в настройках ассистентов.'
    case 'little-benefit':
      return 'Повторных результатов почти нет — очистка не дала бы заметной экономии.'
    default:
      return 'Повторных и устаревших результатов инструментов нет — чистить нечего.'
  }
}

/**
 * Запускает лёгкую очистку инструментов. Возвращает ту же форму результата,
 * что и полная компакция (stats.mode === 'light'), чтобы вызывающий код
 * (автосжатие, ручной /compact, UI) не разветвлялся.
 */
export async function runLightCompact(opts: ChatCompactOptions): Promise<ChatCompactResult> {
  const { store, chatId, win } = opts
  const isAuto = opts.trigger === 'auto'
  const trigger = isAuto ? 'auto' : 'manual'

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

  let compactOutcome: 'done' | 'cancelled' | 'error' = 'done'
  let op: CompactOperation | null = null

  try {
    // Слот занимаем синхронно, до первого await — как в полной компакции.
    const slot = acquireCompactSlot(chatId, trigger)
    if (!slot.ok) {
      return {
        error: 'Сжатие уже идёт — дождитесь завершения или отмените его.',
        runId: slot.existing.runId,
      }
    }
    op = slot.op
    const operation = op

    const measured = opts.measured ?? await measureChatContext(store, chatId)
    if (measured.rawHistory.length === 0) {
      return { error: 'Чат пуст — очищать нечего.' }
    }
    if (operation.controller.signal.aborted) {
      compactOutcome = 'cancelled'
      return { cancelled: true, message: 'Сжатие отменено — контекст не изменён', runId: operation.runId }
    }

    operation.tokensBefore = measured.tokens
    updateForegroundBusy()
    emitRunStatus(win, chatId, 'compacting')
    emitOperationState(win, operation, true)

    const assistants = getAssistantsSettings()
    const userDataPath = app.getPath('userData')
    const state = loadAssistantState(userDataPath, chatId)

    const cleanup = runLightToolCleanup(opts.scan ?? measured.rawHistory, assistants, {
      calibrationKey: measured.calibration,
      archive: state?.janitorArchive,
      minSavingsTokens: opts.minSavingsTokens,
    })
    if (!cleanup.compressed) {
      const reason = cleanup.skipReason ?? 'nothing-to-clean'
      log('[chat:compact:light] skip chatId=%s trigger=%s reason=%s', chatId, trigger, reason)
      return {
        skipped: true,
        skipReason: reason,
        message: isAuto ? undefined : describeLightSkip(reason),
        runId: operation.runId,
      }
    }
    if (operation.controller.signal.aborted) {
      compactOutcome = 'cancelled'
      return { cancelled: true, message: 'Сжатие отменено — контекст не изменён', runId: operation.runId }
    }

    setCompactPhase(win, operation, 'verifying')

    const tokensBefore = measured.tokens
    // Пост-замер — той же формулой, что у кольца контекста: история после
    // очистки + системный промпт + схемы тулов + калибровка. «На глазок»
    // вычитать сэкономленное нельзя: часть дедупа уже учтена проекцией
    // джанитора в measured.tokens.
    const snapshot = buildSnapshotFromEstimate(cleanup.messages, measured.contextWindow, {
      systemPrompt: measured.systemPrompt,
      currentMsgTokens: 0,
      includeToolSchemas: true,
      toolSchemas: buildContextToolSchemas(store, chatId, cleanup.messages),
      calibrationKey: measured.calibration,
    })
    const tokensAfter = snapshot.estimated
    if (isAuto && tokensAfter >= tokensBefore) return { skipped: true, skipReason: 'no-real-gain' }

    let storedSummary = ''
    try { storedSummary = getChatSummary(chatId) } catch { /* ok */ }

    setCompactPhase(win, operation, 'saving')

    // P0-6: если правки не осядут в БД (например, у шагов нет toolSteps или
    // callId), очистку нельзя применять и тем более отчитываться о ней.
    // Считаем план ДО записи архива, чтобы не оставить осиротевшие записи.
    if (countPersistedTrims(cleanup.messages, measured.liveMessages) === 0) {
      log('[chat:compact:light] nothing to persist chatId=%s trigger=%s', chatId, trigger)
      return {
        skipped: true,
        skipReason: 'nothing-to-commit',
        message: isAuto ? undefined : 'Очистка не применилась к истории — контекст не изменён.',
        runId: operation.runId,
      }
    }

    const db = getDB()
    // Recall-архив обязан хранить полные оригиналы, даже если запись
    // построена по уже спроецированной (сжатой) истории. Оригиналы лежат в
    // messages.tool_steps и не переписываются этой очисткой.
    cleanup.archive = hydrateArchiveOriginals(cleanup.archive, measured.liveMessages)
    // Плашка в ленте — тот же разделитель, что у полной компакции, но с
    // args='light': границу live-истории она НЕ двигает (см. getMessagesAfterCompact),
    // зато показывает статистику и умеет откатываться.
    const divider = createLightCleanupDivider(chatId, {
      collapsedCount: cleanup.actions.length,
      tokensBefore,
      tokensAfter,
      trigger,
      scannedMessages: cleanup.scannedMessages,
      byKind: cleanup.byKind,
      // Плашка в ленте — строго после последнего сообщения.
      createdAt: chatFeedTailAt(chatId),
    })
    // id записей recall-архива, которые добавила ЭТА очистка: откат обязан
    // их убрать, иначе restoreSummaries снова свернёт восстановленные
    // tool-результаты (откат виден, а контекст остаётся сжатым).
    const existingArchiveIds = new Set((state?.janitorArchive ?? []).map(e => e.id))
    const addedArchiveIds = cleanup.archive.filter(e => !existingArchiveIds.has(e.id)).map(e => e.id)

    // P0-5: оригиналы для `[recall:id]` обязаны лежать на диске ДО того, как
    // результат в БД заменится ссылкой. Архив аддитивен и идемпотентен,
    // поэтому пишем его первым; отказ записи отменяет очистку целиком.
    const archiveSaved = saveAssistantState(userDataPath, chatId, {
      constitution: state?.constitution ?? [],
      janitorArchive: mergeJanitorArchive(state?.janitorArchive, cleanup.archive),
    }, {
      // Записи с живыми [recall:id] не выбрасываем при обрезке архива:
      // иначе ссылка остаётся, а оригинала нет.
      keepIds: collectRecallRefs(cleanup.messages),
    })
    if (!archiveSaved) {
      log('[chat:compact:light] archive persist failed chatId=%s — cleanup aborted', chatId)
      compactOutcome = 'error'
      return {
        error: 'Не удалось сохранить архив оригиналов — очистка отменена, контекст не изменён.',
        runId: operation.runId,
      }
    }

    const tx = db.transaction(() => {
      // 1) AI-проекция ужатых tool-результатов → message_tool_projections
      //    (снимок прежних проекций — для отката). Оригинальные tool_steps и
      //    iterations в messages не переписываются.
      const trim = persistTailToolTrimWithSnapshot(cleanup.messages, measured.liveMessages)
      if (trim.count === 0) return trim
      // 2) Плашка в ленту (saveMessage дёргает invalidateHistoryCache).
      saveMessage(divider)
      // 3) Снимок для отката: резюме не менялось, менялись только проекции
      //    (+ какие записи архива добавились — для отката архива).
      recordCompactHistory({
        id: `light:${uuid()}`,
        chatId,
        dividerMessageId: divider.id,
        createdAt: divider.createdAt,
        trigger,
        prevSummary: storedSummary,
        newSummary: storedSummary,
        tokensBefore,
        tokensAfter,
        trimmedToolSteps: trim.snapshots.length ? JSON.stringify(trim.snapshots) : null,
        archiveIds: addedArchiveIds,
      })
      return trim
    })
    if (operation.controller.signal.aborted) {
      compactOutcome = 'cancelled'
      return { cancelled: true, message: 'Сжатие отменено — контекст не изменён', runId: operation.runId }
    }
    const trimmed = tx()
    if (trimmed.count === 0) {
      // Гонка: история изменилась между планом и транзакцией.
      log('[chat:compact:light] nothing persisted (race) chatId=%s trigger=%s', chatId, trigger)
      return {
        skipped: true,
        skipReason: 'nothing-to-commit',
        message: isAuto ? undefined : 'Очистка не применилась к истории — контекст не изменён.',
        runId: operation.runId,
      }
    }

    // Кэш истории держит старые AI-проекции — сбрасываем, иначе следующий
    // замер/запрос снова увидел бы полный вес.
    invalidateHistoryCache(chatId)
    clearChatLastUsage(chatId)
    forgetContextUsage(chatId)
    clearContextDetailCache(chatId, { keepHistory: true })

    if (measured.settings.tokenCounterEnabled) {
      try {
        const payload = {
          ...buildContextUsagePayload({
            chatId,
            snapshot,
            source: 'estimate' as const,
            scope: 'next_request' as const,
            compressed: true,
            historyMessages: cleanup.messages.length,
            toolCallsCount: countToolCalls(measured.liveMessages),
          }),
          ...getChatCost(chatId),
        }
        rememberContextUsage(payload)
        win?.webContents.send(IPC_EVENTS.CONTEXT_USAGE, payload)
      } catch (e) {
        log('[chat:compact:light] CONTEXT_USAGE emit failed: %s', (e as Error).message)
      }
    }

    log('[chat:compact:light] chatId=%s collapsed=%d trimmedMessages=%d tokens %d→%d (saved %d) divider=%s',
      chatId, cleanup.actions.length, trimmed.count, tokensBefore, tokensAfter, tokensBefore - tokensAfter, divider.id)

    emitChatCompacted(win, {
      chatId,
      dividerMessageId: divider.id,
      removedCount: cleanup.actions.length,
      tokensBefore,
      tokensAfter,
      trigger,
      kind: 'light',
    })

    const stats: ChatCompactStats = {
      removedCount: cleanup.actions.length,
      tokensBefore,
      tokensAfter,
      tokensSaved: Math.max(0, tokensBefore - tokensAfter),
      dividerMessageId: divider.id,
      mode: 'light',
    }
    if (isAuto) return { stats, runId: operation.runId }
    return { messages: slimMessagesForUI(getMessages(chatId)), stats, runId: operation.runId }
  } catch (e) {
    if (isCompactAbortError(e)) {
      compactOutcome = 'cancelled'
      return { cancelled: true, message: 'Сжатие отменено — контекст не изменён', runId: op?.runId }
    }
    log('[chat:compact:light] error chatId=%s: %s', chatId, (e as Error).message)
    compactOutcome = 'error'
    return { error: `Ошибка очистки инструментов: ${(e as Error).message}`, runId: op?.runId }
  } finally {
    if (op) {
      releaseCompactSlot(chatId, op.runId)
      emitOperationState(win, op, false)
    }
    updateForegroundBusy()
    emitRunStatus(win, chatId, compactOutcome)
    drainQueue(win, chatId)
  }
}

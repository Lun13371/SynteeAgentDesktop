/**
 * Откат сжатия контекста («Вернуть контекст до сжатия»).
 *
 * Сжатие НЕ удаляет сообщения из БД — оно лишь двигает границу live-истории
 * (divider) и переписывает chat_summaries. Поэтому откат полностью обратим:
 *   1. вернуть прежнее резюме (или удалить его, если до сжатия резюме не было);
 *   2. удалить compact-divider — live-подмножество снова начнётся с прежнего
 *      divider'а (он остался в БД), т.е. вернётся ровно тот диапазон, который
 *      модель видела до сжатия;
 *   3. вернуть tool_steps, переписанные персистентным тримом tail'а.
 *
 * Источник правды — запись в chat_compact_history, созданная в той же
 * транзакции, что и divider. После отката запись помечается restored_at и
 * второй раз не предлагается (двойной откат вернул бы чужое состояние).
 */

import { app } from 'electron'
import type { Message } from '../../shared/types'
import {
  clearChatLastUsage, clearChatSummary, deleteMessageById, getDB, getMessages,
  getRestorableCompact, markCompactRestored, setChatSummary,
  type CompactHistoryRecord, type TrimmedMessageSnapshot,
} from '../../core/db'
import { updateMessageToolSteps } from '../../core/db/messages'
import { loadAssistantState, saveAssistantState } from '../../core/context/assistantState'
import { invalidateHistoryCache } from './historyCache'
import { forgetContextUsage } from './contextUsageCache'
import { log } from '../../core/logger'

export interface CompactRestoreResult {
  messages?: Message[]
  error?: string
  /** Что именно вернули — для toast'а. */
  restored?: {
    summaryRestored: boolean
    dividerRemoved: boolean
    toolStepsRestored: number
  }
}

function parseSnapshots(raw: string | null): TrimmedMessageSnapshot[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as TrimmedMessageSnapshot[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * Откатывает последнее сжатие чата (или конкретное, если передан dividerId).
 * Всё в одной транзакции: частично откаченное сжатие — худшее из состояний
 * (резюме вернулось, а divider остался → модель видит и резюме, и историю).
 */
export function restoreCompact(chatId: string, dividerMessageId?: string): CompactRestoreResult {
  const record: CompactHistoryRecord | null = getRestorableCompact(chatId, dividerMessageId)
  if (!record) return { error: 'Откатывать нечего — нет сохранённого состояния до сжатия.' }

  const snapshots = parseSnapshots(record.trimmedToolSteps)
  let toolStepsRestored = 0

  try {
    const db = getDB()
    db.transaction(() => {
      // 1) Резюме: вернуть прежнее либо убрать совсем.
      if (record.prevSummary) setChatSummary(chatId, record.prevSummary)
      else clearChatSummary(chatId)

      // 2) Tool-результаты, переписанные тримом tail'а.
      for (const snap of snapshots) {
        updateMessageToolSteps(
          snap.id,
          (snap.toolSteps ?? []) as NonNullable<Message['toolSteps']>,
          (snap.iterations ?? undefined) as Message['iterations'],
        )
        toolStepsRestored++
      }

      // 3) Divider — граница live-истории. Без него модель снова видит всё,
      //    что было до сжатия (старый divider, если он был, остался в БД).
      deleteMessageById(record.dividerMessageId)

      markCompactRestored(record.id)
    })()

    // 4) Recall-архив: убираем записи, которые добавило откатываемое сжатие.
    //    Иначе restoreSummaries находит их по tool_call_id + точному
    //    исходному контенту и снова сворачивает только что восстановленные
    //    результаты — откат виден, а контекст остаётся сжатым.
    //    Заодно снимаем резюме откатываемого сжатия из истории recall:
    //    оно описывает состояние, которое мы только что отменили.
    try {
      const userDataPath = app.getPath('userData')
      const state = loadAssistantState(userDataPath, chatId)
      if (state?.compactSummaries?.length) {
        const keptSummaries = state.compactSummaries.filter(s => s.id !== record.dividerMessageId)
        if (keptSummaries.length !== state.compactSummaries.length) {
          saveAssistantState(userDataPath, chatId, {
            constitution: state.constitution ?? [],
            janitorArchive: state.janitorArchive ?? [],
            compactSummaries: keptSummaries,
          })
          log('[chat:compact:restore] compact summary dropped chatId=%s id=%s', chatId, record.dividerMessageId)
        }
      }
    } catch (e) {
      log('[chat:compact:restore] compact summary rollback failed chatId=%s: %s', chatId, (e as Error).message)
    }

    if (record.archiveIds?.length) {
      try {
        const userDataPath = app.getPath('userData')
        const state = loadAssistantState(userDataPath, chatId)
        if (state?.janitorArchive?.length) {
          const drop = new Set(record.archiveIds)
          const kept = state.janitorArchive.filter(e => !drop.has(e.id))
          if (kept.length !== state.janitorArchive.length) {
            saveAssistantState(userDataPath, chatId, {
              constitution: state.constitution ?? [],
              janitorArchive: kept,
              // Индекс прошлых резюме не относится к откатываемой очистке —
              // без явной передачи он бы стёрся (P0-3).
              compactSummaries: state.compactSummaries ?? [],
            })
            log('[chat:compact:restore] archive entries dropped chatId=%s count=%d',
              chatId, state.janitorArchive.length - kept.length)
          }
        }
      } catch (e) {
        log('[chat:compact:restore] archive rollback failed chatId=%s: %s', chatId, (e as Error).message)
      }
    }

    invalidateHistoryCache(chatId)
    clearChatLastUsage(chatId)
    forgetContextUsage(chatId)
    log('[chat:compact:restore] chatId=%s divider=%s summary=%s toolSteps=%d',
      chatId, record.dividerMessageId, record.prevSummary ? 'restored' : 'cleared', toolStepsRestored)

    return {
      messages: getMessages(chatId),
      restored: {
        summaryRestored: !!record.prevSummary,
        dividerRemoved: true,
        toolStepsRestored,
      },
    }
  } catch (e) {
    log('[chat:compact:restore] failed chatId=%s: %s', chatId, (e as Error).message)
    return { error: `Не удалось вернуть контекст: ${(e as Error).message}` }
  }
}

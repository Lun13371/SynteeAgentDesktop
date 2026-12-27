/**
 * Откат сжатия контекста («Вернуть контекст до сжатия»).
 *
 * Сжатие НЕ удаляет сообщения из БД — оно лишь двигает границу live-истории
 * (divider) и переписывает chat_summaries. Оригинальные tool_steps и
 * iterations не мутируются: AI-версия лежит отдельно (message_tool_projections),
 * поэтому откат:
 *   1. возвращает прежнее резюме (или удаляет его, если до сжатия резюме не было);
 *   2. удаляет compact-divider — live-подмножество снова начнётся с прежнего
 *      divider'а (он остался в БД);
 *   3. откатывает AI-проекцию: возвращает предыдущую (или убирает текущую),
 *      только если она создана откатываемой операцией и оригинал не изменился.
 *
 * Для старых записей chat_compact_history (до проекций) сохраняется
 * обратная совместимость: их снимок содержал переписанные tool_steps/iterations.
 * Такой снимок применяется только если сообщение принадлежит этому чату,
 * структура вызовов совпадает, а текущие результаты выглядят сжатыми — иначе
 * откат не затирает более новые/битые данные.
 */

import { app } from 'electron'
import type { Message, ToolStep } from '../../shared/types'
import {
  clearChatLastUsage, clearChatSummary, deleteMessageById, getDB, getMessageById, getMessages,
  getRestorableCompact, markCompactRestored, setChatSummary,
  type CompactHistoryRecord,
} from '../../core/db'
import { updateMessageToolSteps } from '../../core/db/messages'
import { loadAssistantState, saveAssistantState } from '../../core/context/assistantState'
import { invalidateHistoryCache } from './historyCache'
import { forgetContextUsage } from './contextUsageCache'
import { log } from '../../core/logger'
import {
  isProjectionRollbackSnapshot, projectionKeepsStructure, type ToolProjectionRollbackSnapshot,
} from '../../shared/toolProjection'
import { deleteToolProjection, rollbackToolProjectionSnapshot } from './toolProjectionStore'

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

function parseSnapshots(raw: string | null): unknown[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function isToolStepArray(value: unknown): value is ToolStep[] {
  return Array.isArray(value) && value.length > 0
    && value.every(step => !!step && typeof step === 'object' && typeof (step as { type?: unknown }).type === 'string')
}

/** Совместима ли старая запись iterations по структуре (не содержимому). */
function iterationsCompatible(current: unknown, snapshot: unknown): boolean {
  if (!Array.isArray(current) || !Array.isArray(snapshot)) return false
  if (current.length !== snapshot.length) return false
  for (let i = 0; i < current.length; i++) {
    const a = current[i] as { steps?: unknown; textBefore?: unknown; label?: unknown; thinking?: unknown; thinkingMs?: unknown }
    const b = snapshot[i] as { steps?: unknown; textBefore?: unknown; label?: unknown; thinking?: unknown; thinkingMs?: unknown }
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
    if (a.textBefore !== b.textBefore || a.label !== b.label || a.thinking !== b.thinking) return false
    if (!isToolStepArray(a.steps) || !isToolStepArray(b.steps)) {
      if (a.steps !== b.steps) return false
      continue
    }
    if (!projectionKeepsStructure(a.steps as ToolStep[], b.steps as ToolStep[])) return false
  }
  return true
}

/**
 * Восстановление старого снимка (до появления AI-проекций). Оригинал уже был
 * переписан в БД, поэтому возвращаем его из снимка, но только безопасно:
 * сообщение из этого чата, снимок не пустой, вызовы/структура совпадают, а
 * текущие tool_result не длиннее оригинала (признак сжатия, а не новой
 * пользовательской правки). iterations возвращаем только если они совместимы
 * со структурой текущих, иначе не трогаем (не затираем свежие правки).
 */
function restoreLegacySnapshot(chatId: string, raw: unknown): number {
  if (!raw || typeof raw !== 'object') return 0
  const snap = raw as { id?: unknown; toolSteps?: unknown; iterations?: unknown }
  if (typeof snap.id !== 'string' || !isToolStepArray(snap.toolSteps)) {
    log('[chat:compact:restore] skip corrupt legacy snapshot chatId=%s', chatId)
    return 0
  }
  const current = getMessageById(snap.id)
  if (!current || current.chatId !== chatId) {
    log('[chat:compact:restore] skip foreign/missing legacy snapshot chatId=%s id=%s', chatId, snap.id)
    return 0
  }
  const currentSteps = current.toolSteps
  if (!isToolStepArray(currentSteps)) return 0
  const targetSteps = snap.toolSteps
  if (!projectionKeepsStructure(currentSteps, targetSteps)) {
    log('[chat:compact:restore] skip changed-structure legacy snapshot chatId=%s id=%s', chatId, snap.id)
    return 0
  }

  let changed = false
  for (let i = 0; i < targetSteps.length; i++) {
    const cur = currentSteps[i]
    const target = targetSteps[i]
    if (cur.type !== 'tool_result') continue
    if (typeof cur.content !== 'string' || typeof target.content !== 'string') return 0
    if (cur.content === target.content) continue
    // Сжатый результат короче оригинала; если стало длиннее — это уже не
    // следствие старого сжатия, не откатываем поверх новых данных.
    if (cur.content.length > target.content.length) {
      log('[chat:compact:restore] skip grown legacy result chatId=%s id=%s', chatId, snap.id)
      return 0
    }
    changed = true
  }
  if (!changed) return 0

  const restoredIterations = (Array.isArray(snap.iterations) && snap.iterations.length > 0
    && iterationsCompatible(current.iterations, snap.iterations))
    ? snap.iterations as Message['iterations']
    : current.iterations
  updateMessageToolSteps(snap.id, targetSteps, restoredIterations)
  // На случай если для этого сообщения осталась проекция от нового кода —
  // при восстановленном оригинале она больше не нужна/не должна влиять.
  deleteToolProjection(snap.id, chatId)
  return 1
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

      // 2) AI-проекции (новый формат) и/или старые снимки переписанных
      //    tool_steps. Оригиналы нового формата не трогаем.
      for (const snap of snapshots) {
        if (isProjectionRollbackSnapshot(snap)) {
          if (rollbackToolProjectionSnapshot(chatId, snap as ToolProjectionRollbackSnapshot)) {
            toolStepsRestored++
          }
        } else {
          toolStepsRestored += restoreLegacySnapshot(chatId, snap)
        }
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
    log('[chat:compact:restore] chatId=%s divider=%s summary=%s toolProjections=%d',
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

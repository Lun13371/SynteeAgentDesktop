import { useCallback, useMemo, useState } from 'react'
import type { ContextInfo } from './useContextCounter'
import {
  clearCompactSnooze,
  getCompactThresholds,
  loadCompactSnooze,
  readCompactPrefs,
  saveCompactSnooze,
  type CompactSnoozeState,
  type CompactThresholds,
  type ResolvedCompactPrefs,
} from '../utils/compactThresholds'

interface UseCompactReminderArgs {
  chatId: string | null
  info: ContextInfo | null
  isIncognito: boolean
  /** Идёт ход агента / стрим — напоминание показываем только «на простое». */
  running: boolean
  /** Запросы в очереди: сжатие посреди очереди сломало бы порядок. */
  queueLength: number
  /** Ручное /compact уже идёт в этом чате. */
  compacting: boolean
  /** Фоновое smart-сжатие реально пишет резюме (событие onSmartCompact). */
  smartActive: boolean
  /** Сырой `settings.contextSettings`. */
  settingsRaw: unknown
}

export interface CompactReminderState {
  visible: boolean
  tokens: number
  limit: number
  percent: number
  thresholds: CompactThresholds
  prefs: ResolvedCompactPrefs
  /** Можно ли запустить сжатие прямо сейчас (не занято, нет очереди). */
  canRun: boolean
  /** Почему нельзя — для подсказки на кнопке. */
  blockedReason: string | null
  snooze: CompactSnoozeState | null
  /** «Позже» — вернуться на repeatAt. */
  snoozeRepeat: () => void
  /** «✕» — молчать до следующего сжатия в этом чате. */
  close: () => void
  /** Сброс молчания (после сжатия). */
  reset: () => void
}

/**
 * Напоминание о сжатии контекста: когда показывать, насколько навязчиво и
 * можно ли действовать. Вся арифметика порогов — в utils/compactThresholds
 * (зеркало core), здесь только состояние UI и snooze per chat.
 *
 * «Не спамить» решается двумя вещами:
 *  - порог: рекомендация → повтор (после «Позже») → авто-порог main;
 *  - snooze в localStorage на чат: «✕» молчит до следующего сжатия.
 */
export function useCompactReminder({
  chatId,
  info,
  isIncognito,
  running,
  queueLength,
  compacting,
  smartActive,
  settingsRaw,
}: UseCompactReminderArgs): CompactReminderState {
  const prefs = useMemo(() => readCompactPrefs(settingsRaw), [settingsRaw])
  // Snooze живёт в localStorage per chat. Держим его в состоянии вместе с
  // chatId, к которому он относится: при переключении чата значение читается
  // прямо в рендере (без setState в эффекте — иначе каскадный ре-рендер).
  const [snoozeState, setSnoozeState] = useState<{ chatId: string | null; value: CompactSnoozeState | null }>(
    () => ({ chatId, value: loadCompactSnooze(chatId) }),
  )
  const snooze = snoozeState.chatId === chatId ? snoozeState.value : loadCompactSnooze(chatId)

  const snoozeRepeat = useCallback(() => {
    saveCompactSnooze(chatId, 'repeat')
    setSnoozeState({ chatId, value: loadCompactSnooze(chatId) })
  }, [chatId])

  const close = useCallback(() => {
    saveCompactSnooze(chatId, 'closed')
    setSnoozeState({ chatId, value: loadCompactSnooze(chatId) })
  }, [chatId])

  const reset = useCallback(() => {
    clearCompactSnooze(chatId)
    setSnoozeState({ chatId, value: null })
  }, [chatId])

  const thresholds = useMemo(
    () => getCompactThresholds(info?.limit ?? 0, prefs),
    [info?.limit, prefs],
  )

  const tokens = info?.total ?? 0
  const limit = info?.limit ?? 0
  const percent = info?.percent ?? 0

  const canRun = !!chatId && !running && queueLength === 0 && !compacting && !smartActive
  const blockedReason = smartActive || compacting
    ? null
    : running
      ? 'Дождитесь завершения хода'
      : queueLength > 0
        ? 'В очереди есть запросы'
        : null

  let visible = false
  if (chatId && !isIncognito) {
    if (smartActive) {
      // Прогресс реального сжатия показываем всегда — это не напоминание,
      // а индикатор уже идущей работы (с отменой). Выключенные напоминания
      // его не скрывают.
      visible = true
    } else if (prefs.compactReminders && info && !running && queueLength === 0 && !compacting && snooze?.mode !== 'closed') {
      const threshold = snooze?.mode === 'repeat' ? thresholds.repeatAt : thresholds.recommendAt
      visible = threshold > 0 && tokens >= threshold
    }
  }

  return {
    visible,
    tokens,
    limit,
    percent,
    thresholds,
    prefs,
    canRun,
    blockedReason,
    snooze,
    snoozeRepeat,
    close,
    reset,
  }
}

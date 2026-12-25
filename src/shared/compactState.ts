/**
 * Контракт состояния сжатия контекста — единственный источник правды для
 * main / preload / renderer.
 *
 * Зачем отдельный модуль: раньше «идёт ли сжатие» жило в двух независимых
 * состояниях на каждой стороне (`compactingChatId` для manual,
 * `smartCompactChatId` для auto) и флаге `compactRuns: Map<chatId,
 * AbortController>` в main. Из-за рассинхрона повторный запуск из кольца
 * контекста терял отмену идущей операции (см. инцидент «сжал → нажал
 * Сжать сейчас в кольце → отменить нечего»).
 *
 * Теперь main — единственный владелец состояния: он эмитит `chat:compact-state`
 * на входе, на каждой смене фазы и на выходе, а renderer только отражает.
 */

/** Кто инициировал сжатие: пользователь (/compact, карточка, кольцо) или фон. */
export type CompactTrigger = 'manual' | 'auto'

/**
 * Реальные этапы операции. Никакого выдуманного процента: renderer
 * показывает ровно тот этап, на котором сейчас main.
 */
export type CompactPhase = 'analyzing' | 'summarizing' | 'verifying' | 'saving'

export const COMPACT_PHASE_ORDER: readonly CompactPhase[] = ['analyzing', 'summarizing', 'verifying', 'saving']

export const COMPACT_PHASE_LABELS: Record<CompactPhase, string> = {
  analyzing: 'Анализ истории',
  summarizing: 'AI пишет резюме',
  verifying: 'Проверка результата',
  saving: 'Сохранение',
}

/** payload события `chat:compact-state`. */
export interface CompactStatePayload {
  chatId: string
  /** true — операция началась/сменила фазу; false — завершилась (любым исходом). */
  active: boolean
  /** Идентификатор конкретного запуска: renderer отличает свой запуск от чужого. */
  runId?: string
  trigger?: CompactTrigger
  phase?: CompactPhase
  /** Токенов в контексте на момент старта (для подписи «268k → сжатие»). */
  tokensBefore?: number
  startedAt?: number
  ts?: number
}

/** Индекс фазы в COMPACT_PHASE_ORDER (для степпера в карточке). */
export function compactPhaseIndex(phase: CompactPhase | undefined): number {
  if (!phase) return -1
  return COMPACT_PHASE_ORDER.indexOf(phase)
}

/**
 * Состояние операции в renderer: зеркало того, что main держит в слоте
 * compactRuns. Живёт в Record<chatId, CompactOpView> — поэтому операции разных
 * чатов не затирают друг друга.
 */
export interface CompactOpView {
  runId: string
  trigger: CompactTrigger
  phase: CompactPhase
  tokensBefore?: number
}

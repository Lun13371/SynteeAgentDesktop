/**
 * Предпросмотр лёгкой очистки инструментов (main → renderer).
 *
 * Один и тот же анализ используется и для подписи кнопки в кольце контекста
 * («Очистить инструменты · ≈32k» / «Инструменты очищены ✓»), и для плиток
 * статистики в панели. Раньше кнопка смотрела только на число токенов и
 * предлагала «Очистить инструменты» сразу после того, как автосжатие уже всё
 * очистило.
 */

/** Разбивка экономии по видам очистки. */
export interface CleanupKindBreakdown {
  /** Точные дубли вызовов (в том числе с другими аргументами). */
  dedup: number
  /** Перечитывания и перекрытые диапазоны чтения файлов. */
  reread: number
  /** Устаревшие тяжёлые результаты → структурное резюме + recall-архив. */
  stale: number
}

/** Итог последней выполненной лёгкой очистки (из плашки в ленте). */
export interface LastCleanupInfo {
  at: number
  saved: number
  actions: number
  scannedMessages?: number
  trigger: 'auto' | 'manual'
  byKind?: CleanupKindBreakdown
}

export interface SmartStatus {
  at: number
  tokens: number
  action: 'keep' | 'clean' | 'partial' | 'full' | 'waiting' | 'error'
  reason: string
  risk?: 'low' | 'high'
  saved?: number
  potential?: number
}

export interface CleanupPreview {
  chatId: string
  /** Есть что чистить прямо сейчас (и экономия выше минимального порога). */
  available: boolean
  /** Сколько результатов инструментов было бы свёрнуто. */
  actions: number
  /** Ожидаемая экономия в токенах. */
  estimatedSavings: number
  /** Сколько сообщений просмотрел анализ. */
  scannedMessages: number
  byKind: CleanupKindBreakdown
  /** Почему чистить нечего: janitor-disabled / nothing-to-clean / little-benefit. */
  skipReason?: string
  janitorEnabled: boolean
  lastCleanup?: LastCleanupInfo
  ts: number
}

export const EMPTY_CLEANUP_BREAKDOWN: CleanupKindBreakdown = { dedup: 0, reread: 0, stale: 0 }

export function emptyCleanupPreview(chatId: string, skipReason = 'nothing-to-clean'): CleanupPreview {
  return {
    chatId,
    available: false,
    actions: 0,
    estimatedSavings: 0,
    scannedMessages: 0,
    byKind: { ...EMPTY_CLEANUP_BREAKDOWN },
    skipReason,
    janitorEnabled: false,
    ts: Date.now(),
  }
}

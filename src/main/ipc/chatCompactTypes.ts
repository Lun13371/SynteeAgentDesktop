/**
 * Общие типы операций сжатия контекста (main).
 *
 * Вынесены отдельно, чтобы `chatCompactRun.ts` (полная smart/full/last
 * компакция) и `chatCompactLight.ts` (лёгкая очистка инструментов без AI)
 * могли пользоваться ими без циклического импорта.
 */

import type { BrowserWindow, WebContents } from 'electron'
import type Store from 'electron-store'
import type { MeasuredChatContext } from './chatContextMeasure'
import type { slimMessagesForUI } from './slimMessages'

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
  /**
   * Готовый замер контекста (автосжатие уже посчитало порог). Позволяет не
   * строить системный промпт дважды за один запуск.
   */
  measured?: MeasuredChatContext
  /** Per-review protection flags used only when scanning for cleanup. */
  scan?: MeasuredChatContext['rawHistory']
  /**
   * Минимальная экономия для этой очистки (токены). Автосжатие передаёт
   * адаптивный порог: переписывать старую историю ради нескольких сотен
   * токенов невыгодно (и инвалидирует префиксный кэш провайдера).
   */
  minSavingsTokens?: number
}

/** Каким путём сжатие выполнялось. */
export type ChatCompactModeUsed = 'full' | 'last' | 'smart' | 'light'

export interface ChatCompactStats {
  /** Для light — сколько tool-результатов свёрнуто (не сообщений). */
  removedCount: number
  tokensBefore: number
  tokensAfter: number
  tokensSaved: number
  /** Пустая строка для light: divider в ленте не ставится (граница live не двигается). */
  dividerMessageId: string
  mode: ChatCompactModeUsed
  focus?: string
}

export interface ChatCompactResult {
  /** Настоящая ошибка (сеть, БД, модель). Не показывается для auto. */
  error?: string
  /** Пользователь отменил операцию — чат не изменён. */
  cancelled?: boolean
  /** Сжимать нечего/незачем — штатный отказ, НЕ ошибка. */
  skipped?: boolean
  /** Причина отказа (для лога и подсказки в UI). */
  skipReason?: string
  /** Готовая подпись для UI (info при skip, error при ошибке). */
  message?: string
  messages?: ReturnType<typeof slimMessagesForUI>
  stats?: ChatCompactStats
  runId?: string
}

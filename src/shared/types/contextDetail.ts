/**
 * Детальная разбивка контекста для вкладки «Контекст» правой панели.
 *
 * Категории ниже НЕ пересекаются: сумма tokens по `categories` равна
 * `ContextDetailSnapshot.total` (при уточнении реальным prompt_tokens —
 * ровно `prompt_tokens` провайдера). Кеш НЕ входит в сумму категорий —
 * это фактическое чтение/запись кэша на весь префикс запроса.
 */

export type ContextCategoryKey =
  | 'codeMode'
  | 'terminal'
  | 'messages'
  | 'reasoning'
  | 'files'
  | 'memory'
  | 'summary'
  | 'tools'
  | 'skills'
  | 'system'

export interface ContextDetailCategory {
  key: ContextCategoryKey
  tokens: number
}

export interface ContextDetailItem {
  id: string
  label: string
  sublabel?: string
  tokens: number
  kind: ContextCategoryKey
  /** ID сообщения в БД — переход в ленту, закрепление/исключение. */
  messageId?: string
  isPinned?: boolean
  isHidden?: boolean
  /** Входит ли элемент в запрос (иначе помечаем в UI). */
  included?: boolean
  /** Превью содержимого для раскрытия прямо в панели (без лишних запросов). */
  preview?: string
  /** Сколько строк в исходном результате. */
  lines?: number
  /** Полный путь файла (для групп файлов и поиска повторных чтений). */
  path?: string
  timestamp?: number
}

export interface ContextDetailGroup {
  key: ContextCategoryKey
  tokens: number
  items: ContextDetailItem[]
}

export interface ContextHistoryPoint {
  /** Порядковый номер запроса в сессии. */
  index: number
  at: number
  total: number
  added: number
  cacheRead?: number
  cacheWrite?: number
  costCents?: number | null
  source: 'real' | 'estimate'
  modelId?: string
  compacted?: boolean
  topGrowth?: Array<{ label: string; tokens: number; kind: ContextCategoryKey }>
}

export interface ContextCompactionMark {
  at: number
  tokensBefore?: number
  tokensAfter?: number
  kind: 'compact' | 'light'
  summaryTokens?: number
}

export interface ContextDetailInsights {
  /** Предпросмотр лёгкой очистки (janitor): сколько можно сэкономить и чем. */
  cleanup?: {
    available: boolean
    estimatedSavings: number
    actions: number
    dedup: number
    reread: number
    stale: number
  }
  compactions: ContextCompactionMark[]
  /** Повторные чтения одних и тех же файлов (по числу результатов read_file на путь). */
  repeatedFiles: Array<{ path: string; reads: number; tokens: number }>
}

export interface ContextDetailSnapshot {
  chatId: string
  total: number
  limit: number
  source: 'real' | 'estimate'
  scope: 'request' | 'next_request'
  modelId?: string
  providerId?: string
  updatedAt: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  lastRequestCostCents?: number | null
  categories: ContextDetailCategory[]
  groups: ContextDetailGroup[]
  history: ContextHistoryPoint[]
  insights: ContextDetailInsights
  /** Сколько сжатий зафиксировано за сессию (включая прошлые). */
  compactCount: number
  compactTokensSaved: number
}

export const CONTEXT_CATEGORY_LABELS: Record<ContextCategoryKey, string> = {
  codeMode: 'Code Mode',
  terminal: 'Терминал',
  messages: 'Сообщения',
  reasoning: 'Рассуждения',
  files: 'Файлы',
  memory: 'Память',
  summary: 'Сжатия',
  tools: 'Инструменты',
  skills: 'Навыки',
  system: 'Система',
}

export const CONTEXT_CATEGORY_COLORS: Record<ContextCategoryKey, string> = {
  codeMode: '#a1a1aa',
  terminal: '#72a582',
  messages: '#8299ce',
  reasoning: '#c4ac78',
  files: '#9185c4',
  memory: '#c18caa',
  summary: '#65aaa7',
  tools: '#8d939e',
  skills: '#c49a6c',
  system: '#73737d',
}

/**
 * Единая политика усечения tool-результатов для AI-копии запроса (P1-16).
 *
 * Раньше она существовала только внутри Agent.run: модель в ране видела
 * результат, урезанный до `toolMaxChars` (6000 симв), а в БД/UI писалась
 * копия до 200 000 симв. На следующем ходе история пересобиралась из БД уже
 * БЕЗ урезания — контекст «раздувался» обратно, и кольцо показывало вес,
 * которого модель в прошлый раз не получала.
 *
 * Теперь одно правило на оба места: и ран, и пересборка истории применяют
 * одинаковый потолок. В БД остаётся полный оригинал; усечение вычисляется
 * заново при каждой загрузке и помечается `viewTruncated`, чтобы персист
 * сжатия не записал урезанный текст поверх оригинала.
 *
 * Для истории доступен tool-aware компактный вид (`compactToolResultForHistory`):
 * он использует тот же рендер, что и входной бюджет tool-раунда, но НИКОГДА
 * не теряет данные, если полный оригинал не сохранён в recall.
 */
import { truncateToolResult } from './contextManager'
import { DISCOVER_MCP_TOOLS } from '../agent/deferredMcpTools'
import { budgetToolBatch } from './toolOutputBudget'
import { estimateTokens } from '../tokens/usageTracker'

/** Тулы, чей вывод НЕ режется общим потолком: у них своя граница/пагинация. */
export const AI_TRUNC_EXEMPT_TOOLS = new Set<string>([
  'search_code',       // своя обрезка по границам файлов (20k)
  // run_command проходит адаптивный бюджет контекста в Agent/ActiveContext
  // (оригинал сохраняется в recall-архиве), а не общий потолок 6000.
  'run_command',
  'get_file_outline',
  'read_file',         // своя обрезка по строкам + offset/limit
  'read_files',
  'spawn_agent',
  'manage_chats',      // валидный JSON + next_offset
  'recall_context',    // пагинация recall-архива
  'read_mcp_result',
  'get_diagnostics',   // бюджет max_chars + report_id
  'fetch_page',        // своя обрезка maxChars
  DISCOVER_MCP_TOOLS,
])

export function isAiTruncExempt(toolName: string): boolean {
  return AI_TRUNC_EXEMPT_TOOLS.has(toolName)
    || toolName.startsWith('plugin__')
    || toolName.startsWith('mcp__')
}

export function aiToolResultLimit(toolName: string, toolMaxChars: number): number {
  return (toolName === 'search_code' || toolName === 'get_file_outline')
    ? Math.max(toolMaxChars, 20000)
    : toolMaxChars
}

export interface AiTruncationOptions {
  toolTruncEnabled?: boolean
  toolMaxChars?: number
  /**
   * Явно указать, доступен ли полный оригинал в recall.
   * false — не трогать; true — tool-aware компактный вид; не задано — legacy.
   */
  recallAvailable?: boolean
  args?: unknown
  protected?: boolean
}

export interface ToolResultCompactOptions {
  /** Полный оригинал доступен в recall. Без явного true обрезки нет. */
  recallAvailable?: boolean
  /** Жёсткий token-бюджет компактного вида. */
  maxTokens?: number
  /** Символьный потолок (переводится в токены для общего рендера). */
  maxChars?: number
  args?: unknown
  protected?: boolean
  toolTruncEnabled?: boolean
}

function asBudget(result: { text: string; truncated: boolean } | undefined): { text: string; truncated: boolean } {
  return result ?? { text: '', truncated: false }
}

/**
 * Единообразный компактный вид результата инструмента для истории AI.
 *
 * Важное правило: без подтверждённого recall (`recallAvailable === true`)
 * функция возвращает исходный текст без изменений. Защищённые результаты
 * (ошибки/diff/визуал, переданные вызывающим) тоже не трогаются.
 */
export function compactToolResultForHistory(
  content: string,
  toolName: string,
  options: ToolResultCompactOptions = {},
): { text: string; truncated: boolean } {
  const original = typeof content === 'string' ? content : ''
  // run_command уже прошёл адаптивную проекцию (или отдаётся полным) — слепое
  // повторное сокращение при пересборке истории разрушило бы его структуру.
  if (toolName === 'run_command') return { text: original, truncated: false }
  if (options.toolTruncEnabled === false) return { text: original, truncated: false }
  if (options.recallAvailable !== true) return { text: original, truncated: false }
  if (options.protected === true) return { text: original, truncated: false }
  if (!original) return { text: original, truncated: false }

  const compact = (maxTokens: number): { text: string; truncated: boolean } => asBudget(
    budgetToolBatch(
      [{ name: toolName, text: original, protected: options.protected, args: options.args }],
      maxTokens,
    )[0],
  )

  if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
    return compact(options.maxTokens)
  }
  if (typeof options.maxChars === 'number' && options.maxChars > 0) {
    if (original.length <= options.maxChars) return { text: original, truncated: false }
    let tokenBudget = Math.max(1, estimateTokens(original.slice(0, options.maxChars)))
    let view = compact(tokenBudget)
    for (let i = 0; i < 4 && view.truncated && view.text.length > options.maxChars; i++) {
      tokenBudget = Math.max(1, Math.floor(tokenBudget * options.maxChars / view.text.length) - 1)
      view = compact(tokenBudget)
    }
    return view
  }
  return { text: original, truncated: false }
}

/** Возвращает AI-копию результата и признак, что она усечена. */
export function truncateToolResultForAi(
  content: string,
  toolName: string,
  options: AiTruncationOptions,
): { text: string; truncated: boolean } {
  // Новый путь: история/коллер знает про recall и получает tool-aware вид.
  if (options.recallAvailable === true) {
    return compactToolResultForHistory(content, toolName, {
      recallAvailable: true,
      maxChars: options.toolMaxChars,
      args: options.args,
      protected: options.protected,
      toolTruncEnabled: options.toolTruncEnabled,
    })
  }
  if (options.toolTruncEnabled === false) return { text: content, truncated: false }
  // Явный отказ от recall (или отсутствие оригинала) — не обрезаем.
  if (options.recallAvailable === false) return { text: content, truncated: false }
  // Без явно заданного потолка не усекаем: «нет настройки» ≠ «6000 симв».
  if (typeof options.toolMaxChars !== 'number' || !(options.toolMaxChars > 0)) {
    return { text: content, truncated: false }
  }
  // Legacy-поведение (когда recallAvailable не передан): старый символьный потолок.
  if (isAiTruncExempt(toolName)) return { text: content, truncated: false }
  const limit = aiToolResultLimit(toolName, options.toolMaxChars)
  if (content.length <= limit) return { text: content, truncated: false }
  return { text: truncateToolResult(content, limit), truncated: true }
}

/** Псевдоним для мест, называющих историю чата явно. */
export const compactToolResultForChatHistory = compactToolResultForHistory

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
 */
import { truncateToolResult } from './contextManager'
import { DISCOVER_MCP_TOOLS } from '../agent/deferredMcpTools'

/** Тулы, чей вывод НЕ режется общим потолком: у них своя граница/пагинация. */
export const AI_TRUNC_EXEMPT_TOOLS = new Set<string>([
  'search_code',       // своя обрезка по границам файлов (20k)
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
}

/** Возвращает AI-копию результата и признак, что она усечена. */
export function truncateToolResultForAi(
  content: string,
  toolName: string,
  options: AiTruncationOptions,
): { text: string; truncated: boolean } {
  if (options.toolTruncEnabled === false) return { text: content, truncated: false }
  // Без явно заданного потолка не усекаем: «нет настройки» ≠ «6000 симв».
  if (typeof options.toolMaxChars !== 'number' || !(options.toolMaxChars > 0)) {
    return { text: content, truncated: false }
  }
  if (isAiTruncExempt(toolName)) return { text: content, truncated: false }
  const limit = aiToolResultLimit(toolName, options.toolMaxChars)
  if (content.length <= limit) return { text: content, truncated: false }
  return { text: truncateToolResult(content, limit), truncated: true }
}

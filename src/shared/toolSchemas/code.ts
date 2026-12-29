// ── Code mode (execute_code) tool schema ─────────────────────────────────
//
// Один TypeScript-скрипт вместо серии отдельных вызовов: скрипт сам дёргает
// тулы через bridge и возвращает уже сжатый результат. Экономит раунды с
// моделью и токены контекста на механической многошаговой работе.

export const EXECUTE_CODE_SCHEMA = {
  type: 'function' as const,
  function: {
    name: 'execute_code',
    description: 'Run one TypeScript script that calls tools (tools.call / tools.<name>, MCP included) and HTTP fetch() itself, returning only what you need. Tools added via request_access can be called right away; failures come back as { success:false, error, errorCode, note } — check note, do not assume a tool is broken. No Node imports; large results are paged via read_mcp_result.',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'TypeScript body of an async function; use return for the final result.' },
      },
      required: ['code'],
      additionalProperties: false,
    },
  },
}

export const CODE_TOOL_SCHEMAS = [EXECUTE_CODE_SCHEMA] as const

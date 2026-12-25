// ── Code mode (execute_code) tool schema ─────────────────────────────────
//
// Один TypeScript-скрипт вместо серии отдельных вызовов: скрипт сам дёргает
// тулы через bridge и возвращает уже сжатый результат. Экономит раунды с
// моделью и токены контекста на механической многошаговой работе.

export const EXECUTE_CODE_SCHEMA = {
  type: 'function' as const,
  function: {
    name: 'execute_code',
    description: 'Run one TypeScript script that calls exposed tools itself and returns only what you need — use it for multi-step inspection, aggregation or cross-file search instead of many round trips. Nested calls follow the same approvals; a denial is returned, not thrown. Use a direct tool call for a single operation or a reviewable edit.',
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

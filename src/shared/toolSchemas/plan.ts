// ── Planning/working-memory tool schemas ────────────────────────────────

export const PLAN_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'update_todo',
      description: 'Keep the visible task checklist for multi-step work: call it with the plan and after each completed step. The user watches it, so it must reflect reality — mark a step done only when it actually is.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: 'All steps in order: { text, status }.',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: 'Step description' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'skipped'], description: 'Step status' },
                verifyCommand: { type: 'string', description: 'Exact run_command whose success proves this step. Omit when completion needs judgement.' },
              },
              required: ['text', 'status'],
            },
          },
        },
        required: ['items'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_working_memory',
      description: 'Replace or extend this chat\'s working notes: what was done, current state, decisions, files touched. Call it before finishing work that later messages must build on (~2000 tokens max). Durable knowledge belongs in save_memory.',
      parameters: {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description: 'New notes. Compact: what was done, current state, important project facts.',
          },
          mode: {
            type: 'string',
            enum: ['replace', 'append'],
            description: 'replace — overwrite (default), append — add to the existing notes.',
          },
        },
        required: ['content'],
      },
    },
  },
] as const

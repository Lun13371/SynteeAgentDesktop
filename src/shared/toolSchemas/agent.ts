// ── Agent / ask_user / delegation tool schemas ───────────────────────────

export const AGENT_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'spawn_agent',
      description: 'Delegate an independent task to a specialised sub-agent. Blocks the turn and returns its full report (what was done, files changed, diffs, commands run). Launch one call per independent area in the SAME response so they run in parallel; the concurrency limit is a ceiling, not a target. Handle small or sequential work yourself. The sub-agent does not see this conversation — write a complete, self-contained brief. If all slots are taken the call fails immediately; it does not queue.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Self-contained brief: objective, files or scopes, constraints, expected result.' },
          role: {
            type: 'string',
            enum: ['researcher', 'deep-researcher', 'editor', 'implementer', 'reviewer'],
            description: 'researcher — read-only code investigation; deep-researcher — read-only plus web/HTTP research; editor — read and edit files, verify with get_diagnostics, no commands; implementer — full tools (default); reviewer — read-only code review. Pick the most restrictive role that still works.',
          },
          isolation: { type: 'string', enum: ['auto', 'worktree', 'none'], description: 'auto — a worktree for a writing role when another writer is already active in that workdir, otherwise the shared workdir; worktree — separate git worktree from HEAD, merged back with git apply --3way; none — shared workdir (avoid overlapping edits). If a worktree cannot be created, the agent runs in the shared workdir and reports it.' },
        },
        required: ['task'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_agent_status',
      description: 'Check a sub-agent: active or finished, current step. Use rarely — spawn_agent already waits for the result.',
      parameters: {
        type: 'object',
        properties: {
          agent_id: { type: 'string', description: 'Sub-agent ID from the [AGENT:id] marker' },
        },
        required: ['agent_id'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'ask_user',
      description: 'Ask up to five clarifying questions when a missing decision materially changes the result. Otherwise proceed on a reasonable assumption. Supports text, choice and yes/no questions, optional branching (showIf).',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            description: 'Questions (1-5); the user answers them one by one.',
            minItems: 1,
            maxItems: 5,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Question id, used for answer mapping and showIf branching.' },
                question: { type: 'string', description: 'Question text.' },
                header: { type: 'string', description: 'Short heading.' },
                type: {
                  type: 'string',
                  enum: ['text', 'choice', 'yesno'],
                  description: 'text — free answer; choice — pick from options; yesno — Yes/No buttons. Auto-detected when omitted: options → choice, otherwise text.',
                },
                options: {
                  type: 'array',
                  description: 'Answer options for choice questions.',
                  items: {
                    type: 'object',
                    properties: {
                      value: { type: 'string', description: 'Option value used in answers.' },
                      label: { type: 'string', description: 'Option text shown to the user.' },
                      description: { type: 'string', description: 'Optional explanation.' },
                    },
                    required: ['value', 'label'],
                  },
                },
                multiple: { type: 'boolean', description: 'Allow multi-select (choice only).' },
                allowCustom: { type: 'boolean', description: 'Allow a custom answer (default true); ignored for yesno.' },
                required: { type: 'boolean', description: 'Cannot be skipped.' },
                placeholder: { type: 'string', description: 'Placeholder for the text field, e.g. "port 3000".' },
                helpText: { type: 'string', description: 'Collapsible extra context under the question.' },
                multiline: { type: 'boolean', description: 'Multi-line answer field.' },
                skipLabel: { type: 'string', description: 'Custom skip button text, e.g. "I don\'t know".' },
                showIf: {
                  type: 'object',
                  description: 'Show this question only when the answer to questionId equals equals — do not ask about CI when tests were answered "no".',
                  properties: {
                    questionId: { type: 'string', description: 'Id of the question whose answer is checked.' },
                    equals: { type: 'string', description: 'Value that shows this question; for yesno "true"/"false".' },
                  },
                  required: ['questionId', 'equals'],
                },
              },
              required: ['question'],
            },
          },
        },
        required: ['questions'],
      },
    },
  },
] as const

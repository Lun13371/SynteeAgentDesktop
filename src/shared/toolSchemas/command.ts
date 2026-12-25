// ── Command / diagnostics tool schemas ───────────────────────────────────

export const COMMAND_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'run_command',
      description: 'Run a terminal command. PowerShell by default on Windows (cmd via shell:"cmd"), bash on Linux/macOS. Pass cwd for projects; the default timeout is 900s, so long builds and installs are fine.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command to run' },
          cwd: { type: 'string', description: 'Working directory' },
          shell: { type: 'string', enum: ['powershell', 'cmd'], description: 'Shell (Windows only, default powershell)' },
          timeout: { type: 'number', description: 'Timeout in seconds (default 900).' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_diagnostics',
      description: 'Run the project type-checker and linter for the detected stack (42 stacks supported) and report errors as file:line. Without "files" the result is sorted with changed files first. Use after edits to verify nothing broke.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Project directory (defaults to the chat working directory)' },
          files: { type: 'array', items: { type: 'string' }, description: 'Check only these files.' },
        },
      },
    },
  },
] as const

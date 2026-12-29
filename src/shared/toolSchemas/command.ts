// ── Command / diagnostics tool schemas ───────────────────────────────────

export const COMMAND_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'run_command',
      description: 'Run a terminal command. PowerShell by default on Windows (cmd via shell:"cmd"), bash on Linux/macOS. Pass cwd for projects; timeout default is 900s. '
        + 'Output budget is adaptive: full documents, JSON and code are returned whole when the context budget allows. '
        + 'If a result carries a [recall:id] with a continuation offset, read the saved original with recall_context(archive_id, offset, limit) — do NOT re-run extraction commands just to see the rest. '
        + 'For multi-megabyte logs, redirect output to a file and read it with read_file(offset/limit).',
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
      description:
        'Run the project type-checker and linter for the detected stack and report errors as file:line. ' +
        'The result is a structured verdict: a status line (CLEAN / FINDINGS / PARTIAL / UNSUPPORTED / UNAVAILABLE), ' +
        'per-check results, coverage of the requested files, and a delta of new vs pre-existing findings since the previous pass. ' +
        'Treat PARTIAL/UNSUPPORTED/UNAVAILABLE as "not verified" — never report those as clean. ' +
        'Without "files" the whole project is checked and only findings NEW since the last pass are shown; pre-existing ones are counted and hidden ' +
        '(use mode:"project" or include:"all" to list them). ' +
        'mode:"changed" focuses on files changed in the worktree, mode:"affected" also adds files that depend on them (code graph), ' +
        'mode:"delta" shows only new/resolved, mode:"baseline" pins the current state as the comparison point for later passes. ' +
        'Long output is paged with report_id + offset instead of re-running the checks.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Project directory (defaults to the chat working directory).' },
          files: { type: 'array', items: { type: 'string' }, description: 'Check only these files (all findings in them are shown, not just new ones).' },
          mode: {
            type: 'string',
            enum: ['auto', 'files', 'changed', 'affected', 'project', 'delta', 'baseline', 'all'],
            description: 'Check scope/diff mode. Default "auto": files → files scope, otherwise project scope with delta.',
          },
          include: { type: 'string', enum: ['new', 'all'], description: 'Show only findings new since the previous pass, or everything.' },
          severity: { type: 'string', enum: ['error', 'warning', 'all'], description: 'Filter by severity (default all).' },
          offset: { type: 'number', description: 'Record offset for paging (use with report_id).' },
          limit: { type: 'number', description: 'Max records to show (use with report_id).' },
          max_chars: { type: 'number', description: 'Response budget in characters (default 8000).' },
          report_id: { type: 'string', description: 'Page an existing report instead of running the checks again.' },
        },
      },
    },
  },
] as const

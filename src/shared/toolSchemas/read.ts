// ── Read/research tool schemas ──────────────────────────────────────────

export const READ_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'read_file',
      description: 'Read a file. Without offset it returns the first 400 lines; with offset/limit an exact line range; full=true reads the whole file chunk by chunk. Output always states [total_lines] and, when truncated, the offset to continue. Repeating the call without offset continues with the next unread chunk.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path (absolute or relative to the working directory)' },
          offset: { type: 'number', description: 'First line to read (1-indexed).' },
          limit: { type: 'number', description: 'Lines to read (default 400; 500-800 is fine for one call).' },
          full: { type: 'boolean', description: 'Read the entire file in chunks of ~5000 characters; each repeated call returns the next chunk. Mutually exclusive with offset/limit.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'read_files',
      description: 'Read up to 10 files at once; each truncated to 250 lines (use read_file for a large file in full). Prefer this over repeated read_file calls.',
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'File paths (up to 10)',
          },
        },
        required: ['paths'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'list_directory',
      description: 'Show a folder as a tree. recursive=true walks nested folders (depth default 3). Ignores node_modules/dist/.git.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Folder path' },
          recursive: { type: 'boolean', description: 'Walk nested folders (default false)' },
          depth: { type: 'number', description: 'Recursion depth (default 3)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'find_files',
      description: 'Find files by name, glob or regex, e.g. "ChatPage.tsx", "*.config.ts". Ignores node_modules/dist/.git. For file CONTENT use search_code.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'File name, glob (*.tsx) or regex, e.g. "index\\.(ts|tsx)"' },
          path: { type: 'string', description: 'Directory to search in' },
          max_results: { type: 'number', description: 'Max results (default 50)' },
        },
        required: ['pattern', 'path'],
      },
    },
  },
] as const

// ── Extensions (MCP/skills) tool schemas ────────────────────────────────

export const EXTENSIONS_TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'list_extensions',
      description: 'List installed extensions or load guidance: scope="skills" — compact paged skill search (query, offset); scope="installation" — where and in which format to put skills, MCP servers and plugins.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['all', 'skills', 'installation'], description: 'all — MCP servers and skills; skills — paged skill search; installation — install paths and record formats.' },
          query: { type: 'string', description: 'Skill keywords. Empty lists skills in order.' },
          offset: { type: 'integer', minimum: 0, description: 'Next offset from the previous page.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_skill',
      description: 'Load a skill\'s full instructions by name or exact id from list_extensions. Also returns its base directory for resolving relative links to bundled files, which you should read only when needed.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Skill name or exact id (the id disambiguates duplicate names)',
          },
        },
        required: ['name'],
      },
    },
  },
] as const

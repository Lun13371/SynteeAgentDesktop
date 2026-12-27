// ── Extensions (MCP/skills/plugins catalog) tool schemas ─────────────────────

export const EXTENSIONS_TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'list_extensions',
      description: 'Search installed skills, MCP servers and plugins by task. No query — a compact catalogue summary (counts only); with query — matching entries and whether each is ready or needs request_access. scope="skills" pages skills, "mcp"/"plugins" filter by kind, "installation" returns install paths and formats.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['all', 'skills', 'mcp', 'plugins', 'installation'], description: 'all — whole catalogue; skills — paged skill search; mcp/plugins — filter by kind; installation — install paths and record formats.' },
          query: { type: 'string', description: 'Task or keywords to find relevant extensions. Empty returns the catalogue summary (all) or the first page (scoped).' },
          offset: { type: 'integer', minimum: 0, description: 'Next offset from the previous page.' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Page size (default 8).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_skill',
      description: 'Load a skill\'s instructions by name or exact id from list_extensions. Large skills also return an outline of their sections; pass section to load just one of them. Returns the base directory for relative links to bundled files — read those only when needed. A skill marked "ask" needs request_access first.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Skill name or exact id (the id disambiguates duplicate names)',
          },
          section: {
            type: 'string',
            description: 'Optional section heading from the returned outline; returns only that part.',
          },
        },
        required: ['name'],
      },
    },
  },
] as const

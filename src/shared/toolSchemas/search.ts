// ── Search/web tool schemas ─────────────────────────────────────────────
//
// §tool-descriptions: описание отвечает на «когда и чем», а не пересказывает
// параметры (они уже в схеме) и не перечисляет внутренние детали. Формат
// вывода объясняется там, где он реально нужен модели.

export const SEARCH_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'search_code',
      description: 'Search file contents with ripgrep: regex or literal text. Respects .gitignore, skips .git and secrets. Smart-case by default; an invalid regex is retried literally. Matches are marked with ">", context with "-"; a truncated header means narrow file_glob/path or raise max_results — do not loop over pattern variants. For file NAMES use find_files.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex or string to find, e.g. "useState", "import.*axios", "class\\s+User".' },
          path: { type: 'string', description: 'Directory or file to search; omit for the whole project.' },
          file_glob: { type: 'string', description: 'File filter: "*.ts", "*.py", "*.{ts,tsx}"' },
          ignore_case: { type: 'boolean', description: 'Force case-insensitive (default smart-case).' },
          literal: { type: 'boolean', description: 'Treat pattern literally, no regex.' },
          files_only: { type: 'boolean', description: 'Return only matching file names with counts — cheap broad overview before narrowing.' },
          max_results: { type: 'number', description: 'Max matches displayed (default 100, ~10 per file).' },
          max_chars: { type: 'number', description: 'Max output characters (default 20000).' },
          context: { type: 'number', description: 'Context lines around a match (default 3).' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'search_web',
      description: 'Web search for current information: news, docs, answers. Follow up with fetch_page to read a result.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Search query' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'fetch_page',
      description: 'Fetch a web page as clean markdown/text; renders JavaScript, so SPA sites work. Not for JSON API endpoints.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Full page URL (https://...)' },
          section: { type: 'string', description: 'Extract only the section under this heading (h1-h3), e.g. "Installation".' },
          max_chars: { type: 'number', description: 'Max characters returned (default 50000; 80000-100000 for long changelogs and docs).' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'search_images',
      description: 'Find images on the web: URLs, thumbnails, sizes and source pages. Prefer English queries. Embed a result with ![title](url).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query (English works better)' },
          size: { type: 'string', enum: ['small', 'medium', 'large', 'wallpaper'], description: 'Minimum image size' },
          type: { type: 'string', enum: ['photo', 'illustration', 'clipart', 'transparent'], description: 'Image type' },
          color: { type: 'string', description: 'Color filter: red, blue, green, black, white, orange, yellow, purple, teal, pink' },
          max_results: { type: 'number', description: 'Number of results (default 10, max 50)' },
          download: { type: 'boolean', description: 'Download the first image to AppData/downloads' },
          download_index: { type: 'number', description: 'Index of the image to download (0-based, default 0)' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'project_map',
      description: 'Query the indexed code graph: search (symbols), semantic (concepts), subsystem (directory purpose), file (symbols + imports), callers/callees, path, affected (change impact), explain, overview, god, communities. Edges marked ~ are heuristic, ? ambiguous — verify missing or uncertain results in source.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['overview', 'search', 'semantic', 'callers', 'callees', 'file', 'subsystem', 'god', 'communities', 'path', 'explain', 'affected'], description: 'What to query.' },
          query: { type: 'string', description: 'search: symbol name. semantic: plain description. subsystem: directory or path prefix. callers/callees/explain/affected: symbol name or nodeId. path: the FROM node.' },
          to: { type: 'string', description: 'For action=path: the TO node (name, nodeId or file path).' },
          nodeId: { type: 'string', description: 'Exact node id from an earlier result, instead of query.' },
          path: { type: 'string', description: 'Relative file path (action=file, or action=affected for a whole file).' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Rows per list (default 12).' },
          depth: { type: 'number', description: 'For path/affected: max hops (default 6 / 3).' },
          relations: { type: 'array', items: { type: 'string', enum: ['calls', 'references', 'imports'] }, description: 'Edge types for path/affected (default all).' },
          budget: { type: 'integer', minimum: 80, maximum: 4000, description: 'Approximate response tokens (default 900); narrow the query or raise the budget if trimmed.' },
        },
        required: ['action'],
      },
    },
  },
] as const

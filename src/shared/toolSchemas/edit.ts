// ── Edit/write tool schemas ─────────────────────────────────────────────

export const EDIT_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'edit_file',
      description: 'Replace an exact fragment of a file. If the current content is already in context from earlier read/write/edit, edit directly without rereading; call read_file first only when the text is missing or may be stale. old_str must match the real content (whitespace differences are tolerated). If old_str occurs more than once, add surrounding lines to make it unique. Returns a diff.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path' },
          old_str: { type: 'string', description: 'Exact text to find in the current file content.' },
          new_str: { type: 'string', description: 'Replacement text; must differ from old_str. Pass empty string "" to delete old_str.' },
          create_if_not_exists: { type: 'boolean', description: 'Create the file (and its folders) when it does not exist.' },
        },
        required: ['path', 'old_str', 'new_str'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'write_file',
      description: 'Write a whole file: creates it or overwrites an existing one. Returns a diff. For targeted changes to an existing file use edit_file instead.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path' },
          content: { type: 'string', description: 'File content' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'generate_image',
      description: 'Generate an image from a text description. Use when the user asks to draw, create or generate a picture.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Detailed prompt, English gives the best quality' },
          model: { type: 'string', description: 'Optional model: dall-e-3, dall-e-2, gpt-image-1' },
          size: { type: 'string', description: 'Optional size: 1024x1024, 1792x1024, 1024x1792' },
          quality: { type: 'string', description: 'standard or hd (dall-e-3), low/medium/high (gpt-image-1)' },
          style: { type: 'string', description: 'dall-e-3 only: vivid or natural' },
        },
        required: ['prompt'],
      },
    },
  },
] as const

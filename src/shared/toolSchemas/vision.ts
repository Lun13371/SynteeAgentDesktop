// ── Vision tools: analyze_image ────────────────────────────────────────
// Распознавание картинок с диска. Механика двойная (паритет с вложениями):
// основная модель с vision получает картинку напрямую (multipart
// tool-сообщение), text-only — структурированное описание от
// вспомогательной vision-модели. Решение принимает эвристика
// core/ai/visionSupport.ts автоматически.

export const VISION_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'analyze_image',
      description: 'Look at an image file on disk (screenshot, photo, diagram, mockup, scan): what it shows, all visible text (OCR), details. On a vision-capable model the image pixels are attached to the next turn — inspect them yourself, state what you actually see, and do not treat the attachment receipt as the answer. Otherwise a vision model returns the description.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Image file path (absolute or relative to the working directory)' },
          question: { type: 'string', description: 'Optional focus, e.g. "what error is shown?" or "read the highlighted text".' },
        },
        required: ['path'],
      },
    },
  },
] as const

// Native inline analysis call to the current capable chat model, auxiliary assignment fallback; results are text.
export const MEDIA_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'analyze_video',
      description: 'Analyse a local video and return text (not native video context). Uses the current chat model when its transport supports video (official Google Gemini, or an OpenAI-compatible /chat/completions endpoint such as Syntee-Gateway whose model declares video input), otherwise the assigned video model. MP4/MOV/WebM/MPEG; inline size limit is 14 MiB via Gemini and 100 MiB via an OpenAI-compatible endpoint. No hosting, conversion or time-range extraction.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Local video path, absolute or relative to the working directory.' },
          question: { type: 'string', description: 'Optional question to focus the analysis.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'analyze_audio',
      description: 'Analyse or transcribe local audio and return text. Official Gemini accepts WAV/MP3/FLAC/OGG/AAC/AIFF, OpenAI audio-chat models and OpenAI-compatible endpoints (e.g. Syntee-Gateway) accept WAV/MP3. Inline size limit is 14 MiB via Gemini/OpenAI and 25 MiB via an OpenAI-compatible endpoint; no hosting or conversion.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Local audio path, absolute or relative to the working directory.' },
          question: { type: 'string', description: 'Optional question or transcription instructions.' },
          task: { type: 'string', enum: ['analyze', 'transcribe'], description: 'analyze (default) or transcribe verbatim in the original language.' },
        },
        required: ['path'],
      },
    },
  },
] as const

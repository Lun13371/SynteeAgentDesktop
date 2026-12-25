// Native inline analysis call to the current capable chat model, auxiliary assignment fallback; results are text.
export const MEDIA_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'analyze_video',
      description: 'Analyse a local video and return text (not native video context). Official Google Gemini only (native media transport or the auxiliary video assignment). MP4/MOV/WebM/MPEG, max 14 MiB. No hosting, conversion or time-range extraction; unsupported proxies fail closed.',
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
      description: 'Analyse or transcribe local audio and return text. Official Gemini accepts WAV/MP3/FLAC/OGG/AAC/AIFF, official OpenAI audio-chat models accept WAV/MP3. Max 14 MiB; no hosting or conversion. Unsupported proxies fail closed.',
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

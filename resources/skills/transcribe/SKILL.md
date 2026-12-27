---
name: transcribe
description: Транскрибация аудио и видео в текст — «расшифруй запись», «транскрибируй», «что сказано на встрече», «текст из подкаста». Используй, когда нужно превратить речь в текст с таймкодами или без.
version: 1.0.0
argument-hint: "[путь к аудио или видео] [язык]"
---

# Transcribe audio/video to text

Convert speech in a local audio or video file into text. Everything runs on the user's machine unless an API STT provider is configured.

## Which path to use

1. **`analyze_audio({ path, task: 'transcribe', question? })`** — the quickest way for a file within the inline limit:
   - Formats: WAV/MP3/FLAC/OGG/AAC/AIFF (OpenAI-compatible endpoints accept WAV/MP3 only).
   - Size: up to 14 MiB via Gemini/OpenAI, 25 MiB via an OpenAI-compatible endpoint (e.g. Syntee-Gateway). No conversion or chunking is done by the tool.
   - Returns text only; no timestamps or speaker labels.
2. **Syntee's built-in speech recognition (STT)** — configured in Settings → Voice:
   - **Local** (`sttProvider: 'local'`): GigaAM v4 CTC (Russian/English, punctuation, offline, ~242 MB) or Whisper (tiny/base via transformers.js). Long audio is split automatically into chunks of ≤24 s at the quietest points, so a whole recording transcribes without manual splitting.
   - **Groq API**: `https://api.groq.com/openai/v1/audio/transcriptions`, model `whisper-large-v3`.
   - **Custom server** (`sttProvider: 'api'`): any OpenAI-compatible `/v1/audio/transcriptions` endpoint, default model `whisper-1`. Audio is sent as WAV 16 kHz mono.
   - The app's STT is used by the microphone input, the voice window and by plugins (`syntee.speech.stt(wavPath)` with the `speech` permission). From the agent there is no direct STT tool — see "Direct API" below for files.
3. **Direct transcription request** to an OpenAI-compatible endpoint (when the file is too big for `analyze_audio` or the user's STT provider is remote). Requires an API key from Syntee's protected variables or an env var; never ask the user to paste the key in chat.

## Long files: split first

`analyze_audio` has no chunking, so for files over the inline limit split them on a quiet boundary and transcribe each chunk, then join with a marker (`[00:00] …`).

- **ffmpeg** (if on PATH):
  ```powershell
  ffmpeg -hide_banner -loglevel error -i long.mp3 -f segment -segment_time 300 -ac 1 -ar 16000 -c:a libmp3lame -q:a 4 chunk_%03d.mp3
  ```
- **Blender** (installed; no ffmpeg needed): load the audio in the VSE and render chunks as WAV — heavier than ffmpeg, so prefer ffmpeg when present.
- **Python** (if the file is WAV): `wave` + slicing is trivial; for MP3/M4A ask ffmpeg/Blender or use the app's own pipeline.

Transcribe chunks in order, then merge: keep a running timecode offset (chunk index × chunk length).

## Direct API request (OpenAI-compatible)

```powershell
$form = @{ file = Get-Item '.\recording.wav'; model = 'whisper-1'; language = 'ru'; response_format = 'json' }
Invoke-RestMethod -Method Post -Uri "$env:SYNTEE_API_BASE/audio/transcriptions" `
  -Headers @{ Authorization = "Bearer $env:SYNTEE_API_KEY" } -Form $form
```
Groq: `https://api.groq.com/openai/v1/audio/transcriptions`, `model = 'whisper-large-v3'`, header `Authorization: Bearer $env:GROQ_API_KEY`.

For timestamps, request `response_format = 'verbose_json'` (segments with `start`/`end`) — `gpt-4o-transcribe` models support `json`/`text` only, segmentation is provider-specific. Speaker diarization is not available through the app; say so if asked.

## After transcription

- Save the transcript as `transcript.txt` (or `transcript.md` with a `[mm:ss]` line per segment) in the user's project or where asked; report the path and character count.
- If the user asked a question about the recording (e.g. what was decided in a meeting), answer from the transcript, quoting key lines with timecodes when available.
- Do not invent words the recognizer did not produce; mark unclear parts `[...]` when the text is ambiguous.

## Rules

- Never upload a file to a third-party server without the user's consent; local STT keeps audio on the machine.
- Never print or echo API keys; use `${{KEY}}` placeholders or env vars.
- If no STT is configured and `analyze_audio` fails, say what is missing (Settings → Voice → provider), do not retry in a loop.
- Auto-detected language is fine for short clips; pass the language hint for long or accented speech if the provider supports it.

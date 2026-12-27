---
name: speech
description: Озвучка текста (text-to-speech) — «озвучь», «сделай narration», «voiceover», «прочитай вслух», аудио-промпты. Используй, когда нужен речевой файл из текста.
version: 1.0.0
argument-hint: "[текст или файл и язык/голос]"
---

# Speech generation (TTS)

Turn text into a spoken audio file. Syntee already has a TTS path: the app's own voice provider, reachable from a plugin (`syntee.speech.tts` → base64 MP3), plus the OpenAI-compatible `/audio/speech` endpoint that Syntee's provider settings are built on.

## Which path to use

1. **App TTS first (no keys needed beyond what Syntee has).** The app exposes `voice:tts(text)` → base64 MP3 via `AIClient.textToSpeech`, using the provider configured in Settings → AI (`apiEndpoint`, `apiKey`, `voiceId` — default `alloy`; selectable: alloy, echo, fable, onyx, nova, shimmer). The model is fixed to `tts-1`, input is truncated to 4000 characters.
   - From the agent there is no direct TTS tool. Options:
     - Ask the user to press the speaker button / use the voice window for a one-off read-out.
     - Write the text to a file, then synthesize via a tiny local script using `run_command` — but only if the user stored their API key in Syntee's protected variables (`${{KEY}}` placeholder) or in an env var; see "Direct API" below.
2. **Direct OpenAI-compatible API.** Same endpoint the app calls:
   ```
   POST {apiEndpoint}/audio/speech
   Authorization: Bearer <key>
   Content-Type: application/json
   { "model": "tts-1", "voice": "alloy", "input": "..." }
   ```
   Returns MP3 bytes. Useful when the user wants a specific model/voice (e.g. `gpt-4o-mini-tts`) or batch files.
3. **Custom voice / cloning** — out of scope; say so.

## Single vs batch

- One narration → one request; save as `<name>.mp3`.
- Many lines (IVR, prompts, lesson parts) → loop over a list, one file per line; keep each `input` ≤ 4000 chars (split longer text at sentence boundaries).

## Voice direction (gpt-4o-mini-tts and newer)

Older `tts-1` ignores style. When the chosen model supports instructions, pass a short labeled spec (only the lines that matter):

```
Voice Affect: Warm and composed.
Tone: Friendly and confident.
Pacing: Steady and moderate.
Emotion: <key emotion>
Pronunciation: <words to enunciate>
Pauses: <where to pause>
Emphasis: Stress "demo" and "show".
```

Rules: keep 4–8 short lines; do not rewrite the user's text; do not invent a persona/accent the user did not ask for; for iterations repeat the invariants (e.g. "keep pacing steady") and change one thing.

## Direct API script

Environment: `SYNTEE_API_BASE` (or the provider endpoint from Settings), `SYNTEE_API_KEY` — or use a Syntee protected variable placeholder `${{OPENAI_API_KEY}}` in the command so the value is substituted at tool time and never shown. Never ask the user to paste the key in chat.

```powershell
$body = @{ model = 'tts-1'; voice = 'alloy'; input = (Get-Content -Raw -Encoding UTF8 narration.txt) } | ConvertTo-Json
Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$env:SYNTEE_API_BASE/audio/speech" `
  -Headers @{ Authorization = "Bearer $env:SYNTEE_API_KEY"; 'Content-Type' = 'application/json' } `
  -Body ([Text.Encoding]::UTF8.GetBytes($body)) -OutFile narration.mp3
```

Python alternative with `openai` if the user prefers it — the key comes from env, never from a pasted literal.

## Output & disclosure

- Save next to the user's project or where asked, report the file path and duration.
- Generated speech is AI-generated; if the audio is published, say so in the deliverable (e.g. a note in the README) when relevant.

## Rules

- Never print, log or echo the API key; never ask for it in chat — tell the user to put it into Syntee's protected variables or an env var.
- No ffmpeg needed for MP3; if WAV is requested, note that the API returns MP3 for `tts-1` (and `gpt-4o-mini-tts` supports `wav`/`opus`/`aac`/`flac` via `response_format`).
- Do not synthesize more than needed; batch cap ~50 requests/minute.
- If no provider is configured, say what is missing (Settings → AI → provider / voice) instead of failing silently.

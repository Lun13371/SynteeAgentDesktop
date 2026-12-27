---
name: video-frames
description: Нарезка видео на кадры для vision-анализа — «посмотри видео», «извлеки кадры», «что в ролике». Используй, когда analyze_video недоступен (нет видео-модели или файл больше лимита) или нужны кадры по таймкодам.
version: 1.0.0
argument-hint: "[путь к видео] [кадров в секунду или интервал]"
---

# Video → frames

Turn a local video into still images so each can be inspected with `analyze_image`, then answer with a timeline of timecodes. Use when `analyze_video` cannot handle the file, or when exact frames are needed instead of a free-text description.

## When to use
- `analyze_video` is unavailable: no video-capable transport, unsupported format, or the file exceeds the inline size limit.
- You need frames at known timestamps, a contact sheet, or a fixed number of samples.
- A long video needs sampling first, then zooming into interesting ranges.

Prefer `analyze_video` for a short clip on a video-capable model — it is one call.

## Order of work

### 1. Probe the file
Windows has no ffmpeg by default; Blender 5.x is installed (`C:\Program Files\Blender Foundation\Blender 5.2\blender.exe`), ffmpeg may or may not be on `PATH`.

- If `ffmpeg` exists: `ffmpeg -hide_banner -i video.mp4` prints duration, resolution, codec.
- Otherwise probe via Windows PowerShell + WinRT `MediaClip` (verified, no installs):

```powershell
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$async = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 } | Select-Object -First 1
function waitOp($op, $typ) { $async.MakeGenericMethod($typ).Invoke($null, @($op)).GetAwaiter().GetResult() }
$file = waitOp ([Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]::GetFileFromPathAsync('C:\path\video.mp4')) ([Windows.Storage.StorageFile])
$clip = waitOp ([Windows.Media.Editing.MediaClip, Windows.Media.Editing, ContentType = WindowsRuntime]::CreateFromFileAsync($file)) ([Windows.Media.Editing.MediaClip])
$clip.OriginalDuration.TotalSeconds
$clip.GetVideoEncodingProperties() | Select-Object Width, Height, Subtype
```

This must be run with **Windows PowerShell 5.1** (`powershell.exe`), not pwsh 7 — WinRT projections are unavailable there. Do not use `MediaComposition.GetThumbnailAsync` to save frames: it can hang on some frames. WinRT is only for probing.

### 2. Extract frames

#### A. ffmpeg (when installed)
```powershell
# evenly spaced, long side capped at 768 px
ffmpeg -hide_banner -loglevel error -i video.mp4 -vf "fps=1/5,scale='min(768,iw)':'-2'" -q:v 4 frames\f_%03d.jpg
# single frame at a timecode
ffmpeg -hide_banner -loglevel error -ss 00:01:23 -i video.mp4 -frames:v 1 -q:v 2 f_0123.jpg
# scene changes
ffmpeg -hide_banner -loglevel error -i video.mp4 -vf "select='gt(scene,0.35)',scale=768:-2" -vsync vfr -q:v 4 scene_%03d.jpg
```
`-ss` before `-i` seeks fast. Use `-t <sec>` to limit the first pass.

#### B. Blender — Video Sequence Editor (installed, verified on 5.2.2)
Write a script and run it headless: `blender.exe --background --factory-startup --python extract.py`.

```python
import bpy, os
src = r"C:\path\video.mp4"
out = r"C:\temp\frames"
fps = 2.0                                  # target frames per second

bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
se = sc.sequence_editor_create()
# Blender 5.x: se.strips.new_movie(name, path, channel, frame_start) — channel and
# frame_start are REQUIRED keyword args; 4.x used se.sequences_all and new_movie(name, path)
strip = se.strips.new_movie("clip", src, channel=1, frame_start=1)

el = strip.elements[0]
sc.render.resolution_x = el.orig_width
sc.render.resolution_y = el.orig_height
sc.render.resolution_percentage = 50       # half size → long side ~<= 768 px
sc.render.engine = 'BLENDER_WORKBENCH'     # fast, no lighting needed for strips
sc.render.image_settings.media_type = 'IMAGE'   # 5.x: media_type must be IMAGE for JPEG
sc.render.image_settings.file_format = 'JPEG'
sc.render.image_settings.quality = 85
sc.frame_step = max(1, round(strip.fps / fps))
sc.frame_start, sc.frame_end = 1, strip.duration   # strip.duration is the 5.x property
sc.render.filepath = os.path.join(out, "frame_")
bpy.ops.render.render(animation=True)
print("FPS", strip.fps, "FRAMES", strip.duration, "STEP", sc.frame_step)
```

Notes (all verified):
- `strip.duration` (not `frame_final_duration`, which is deprecated for removal in 6.0) is the frame count in the strip's own fps.
- Saved names are `frame_0001.jpg`, `frame_0001+step.jpg`, … Timecode of file `frame_N` is `(N-1) / strip.fps` seconds.
- Audio tracks on channel 1 would be ignored; put the movie on channel 1 only.
- Movie codecs: H.264/MP4 and WebM decode fine; exotic AVI/MPEG variants may not.
- Keep the pass under ~30 frames. For long videos sample at 1 frame per 5–10 s first, then re-extract selected ranges at a higher rate.

`BLENDER_WORKBENCH` is selectable as `sc.render.engine` in 5.2; `CYCLES` needs `bpy.ops.preferences.addon_enable(module="cycles")` first (EEVEE is the only listed engine enum value but the other engines still exist).

#### C. Nothing available
If neither ffmpeg nor Blender is present, say so and offer to install ffmpeg (`winget install Gyan.FFmpeg`) — never install silently. Fall back to `analyze_video` if a video transport exists.

### 3. Inspect
1. Pick a spread: first, middle, last, plus scene changes.
2. `analyze_image({ path, question })` per frame — or read several at once if the model has native vision.
3. Answer as a timeline: `00:12 — ...`, then a short summary. Never claim to have seen frames you did not inspect.

## Limits

- `analyze_video` accepts MP4/MOV/WebM/MPEG (14 MiB inline via Gemini, 100 MiB via OpenAI-compatible video endpoint), no frame extraction.
- `analyze_audio` accepts WAV/MP3/FLAC/OGG/AAC/AIFF for `analyze_audio({ task: 'transcribe' })`.
- 768 px on the long side is plenty for vision and keeps tokens low.

## Rules
- Extract into a temp folder, not into the project; delete frames at the end unless the user wants them.
- Never upload the video anywhere — everything is local.

---
name: remotion-best-practices
description: Видео как код на Remotion (React/TypeScript → MP4) — «сделай видео на Remotion», «motion graphics», «ролик из данных», композиции, анимации, рендер. Используй при написании или правке кода Remotion.
version: 1.0.0
argument-hint: "[что за видео или файл проекта]"
metadata:
  upstream: remotion-dev/skills
---

# Remotion best practices

Remotion renders React components frame by frame into an MP4. This is a compact field guide; the upstream skill (`remotion-dev/skills`, pinned to Remotion 4.0.x) has deep reference files — `read_file` / `fetch_page` them when a task needs more than the rules below.

## Project shape

Standard Remotion 4 project (`npx create-video@latest --yes --blank --no-tailwind .` in an empty folder, or into a new subfolder if the folder is non-empty):

```
src/index.ts          registerRoot(RemotionRoot)
src/Root.tsx          <Composition id component durationInFrames fps width height defaultProps />
src/MyVideo.tsx       the composition component
remotion.config.ts    optional
package.json          remotion, @remotion/cli, react, react-dom
```

- One `<Composition>` per video. `durationInFrames`, `fps`, `width`, `height` are required; `defaultProps` must be JSON-serializable.
- `<Still>` for single-frame images. `<Folder>` groups compositions in Studio.
- Give each editable composition its own authored JSX node with a literal `id` — do not register compositions in a loop; Studio edits source per node.

## Time is frames

```tsx
import { useCurrentFrame, useVideoConfig, interpolate, spring, Easing, Sequence } from 'remotion';

const frame = useCurrentFrame();      // current frame, 0-based
const { fps, durationInFrames, width, height } = useVideoConfig();

const opacity = interpolate(frame, [0, 0.3 * fps], [0, 1], {
  extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  easing: Easing.bezier(0.16, 1, 0.3, 1),   // or Easing.spring({ damping: 200 })
});
const pop = spring({ frame, fps, config: { damping: 12, stiffness: 120 } });
```

- Never use CSS transitions/keyframes or `setTimeout` — the renderer jumps frames; everything must be a pure function of `frame`.
- `interpolate` does not clamp by default; pass `extrapolateLeft/Right: 'clamp'` unless you rely on overflow.
- Prefer individual CSS transform properties (`scale`, `translate`, `rotate`) with inline `interpolate()` so values stay editable in Studio; use `transform` strings only for `skew()`, `perspective()`, or order-sensitive chains.
- `spring({ frame, fps, delay, durationInFrames, config })` for natural motion; `interpolate` for linear/bezier.
- `Sequence` mounts children only for its duration: `<Sequence from={30} durationInFrames={60}>…</Sequence>` — children see frame 0 at the start of their sequence (use `useCurrentFrame` inside).
- Duration helpers: `durationInFrames = Math.round(seconds * fps)`.

## Assets

Static files go in `public/` and are referenced with `staticFile('logo.png')`. `@remotion/media`'s `<Video>`, `<Audio>`, `@remotion/media-utils`' `getVideoDuration`/`getAudioDuration`, and `@remotion/google-fonts`/`@remotion/lottie`/`@remotion/shapes`/`@remotion/three` are separate packages — install only what the project uses.

## Render and preview

```bash
npx remotion studio                                   # live preview (run in background, tell the user the URL)
npx remotion render src/index.ts MyVideo out.mp4      # full render
npx remotion render src/index.ts MyVideo out.mp4 --frames=0-59 --scale=0.5   # partial / preview
npx remotion still src/index.ts MyVideo out.png --frame=30
npx remotion render src/index.ts MyVideo out.mp4 --codec=h264 --crf=18 --audio-codec=aac
```

- Preview first, render only when the user explicitly asks to export: rendering a 1080p video takes minutes and lots of CPU. Studio preview is cheap.
- Render from the project root, where `package.json` and `remotion.config.ts` live.
- Transparent output: `--codec=vp8`/`prores` with `--image-format=png` for WebM/ProRes alpha.
- Rendering needs Chrome Headless Shell (Remotion downloads it on first run) and network access to `remotion.media`; if the sandbox blocks it, say so.

## Licensing

Remotion is free for individuals and small teams; companies above the revenue threshold need a company licence — check `remotion.dev/license` for current terms and mention it when the user is building for a company.

## When to look deeper

| Need | Upstream reference |
|---|---|
| New project / scaffold choices | `remotion-create/REFERENCE.md` |
| Compositions, props, metadata | `remotion-markup/compositions.md`, `calculate-metadata.md` |
| Sequencing, transitions, timing | `remotion-markup/sequencing.md`, `transitions.md`, `timing.md` |
| Text, fonts, measuring | `remotion-markup/measuring-text.md`, `google-fonts.md` |
| Audio, video, captions | `remotion-markup/audio.md`, `embedding-videos.md`, `remotion-captions/` |
| Effects, 3D, maps | `remotion-markup/effects.md`, `3d.md`, `remotion-maps/` |
| Render flags, OpenTimeline | `remotion-render/REFERENCE.md` |
| Studio interactivity | `remotion-interactivity/REFERENCE.md` |
| Upgrade | `remotion-upgrade/REFERENCE.md` |

Fetch: `https://github.com/remotion-dev/skills/blob/main/skills/remotion-best-practices/<path>`.

## Rules

- Do not create or modify a project without being asked; explain where files go and that `npm install` will run.
- Use the installed Remotion version (`npx remotion versions`); do not mix major versions across `remotion` and `@remotion/*`.
- Keep the composition deterministic: no `Math.random()` in render (use `random('seed')` from `remotion`), no `Date.now()` unless passed as a prop.
- Do not commit rendered MP4s or `node_modules`.

---
name: game-studio
description: Прототип браузерной игры по идее — «сделай игру», «прототип игры», «играбельная демка», «игра с нуля». Используй, когда пользователь хочет небольшую веб-игру, которую можно открыть в браузере, а не движковый проект.
version: 1.0.0
argument-hint: "[идея игры]"
---

# Game studio: idea → playable browser game

Turn a one-line game idea into a small, polished browser game the user can open with a double-click, play, then grow feature by feature. Inspired by the "prototype → grow → finish" studio workflow; everything here runs on Syntee's own tools (`write_file`, `run_command`, `browser_*`).

## Workflow

### 1. Brief (one round, few questions)

Ask at most 3–4 questions with a suggested default (`ask_user`), then write `design/game-brief.md`:
- Core loop in one sentence (what the player does, what they chase).
- Control scheme (keyboard/mouse/touch), camera/plane.
- Art direction in 3–5 words (palette, shapes, mood) — no copied franchises.
- Difficulty ramp and what "losing" means.
- First-minute experience and the one thing that must feel good.

If the idea is vague ("racing game"), offer two or three one-line pitches first.

### 2. First build — single-file HTML canvas

Build `prototypes/<game>/index.html` — one file, no build step, opens with a double-click (`file://` works). Rules:
- Canvas 2D (or DOM for simple puzzle/UIs); `requestAnimationFrame` with delta time; fixed-timestep update for physics.
- All art drawn in code (shapes, gradients, particles) — no emoji as art, no external images/audio, no CDNs.
- Input: keyboard (`keydown`/`keyup`), mouse, and touch; pause on `blur`/`Escape`; restart key.
- Game feel: coyote time, input buffering, screen shake, squash/stretch, particles, easing — cheap to add, big impact.
- Game states: menu → playing → win/lose → restart. Persist best score in `localStorage`.

Keep the code structured: `game state`, `update(dt)`, `render()`, `input`, `spawn`/`collision`, `ui` — so features can be added without a rewrite.

### 3. Verify in a browser (not by reading code)

- Start a static server if needed: `python -m http.server 8123` in the game folder (run in background), or open the `file://` URL directly.
- `request_access({ capability: 'browser_control' })` if browser tools are not enabled, then `browser_navigate`, `browser_snapshot`, `browser_console` (must be error-free), `browser_press_key` to play, `browser_screenshot` to judge visual quality.
- Check: no console errors, the game starts, the player moves, a hazard/obstacle reacts, score changes, win/lose and restart work, layout survives a 1280×720 and a narrow 390×844 viewport.
- Mark the brief item by item: built / missing / broken / not checked. Fix one round of the worst issues, then hand over with an honest note: what works, what is still rough, that a human has not played it yet.

### 4. Grow it (only on request)

- Tweak panel: sliders bound to gameplay constants (`speed`, `gravity`, `spawnRate`) — helps the user ask for changes precisely.
- "Next feature": add one feature at a time (enemy type, power-up, level, sound via WebAudio), verify in the browser after each, keep the game playable.
- When it outgrows one file, convert to Vite + TypeScript: `src/main.ts`, values in `src/tune.ts`, `npm run build`; keep gameplay identical.
- Ship: a clean copy without the tweak panel, works offline. Publishing (itch.io, GitHub Pages) only when the user asks.

### 5. Finish

Propose what to cut (boring/confusing parts), a short polish list (art, sound, balance), and confirm the result against the brief.

## Scope limits

- Browser games only. Godot/Unity/Unreal projects are out of scope for this skill — say so plainly, or ask whether a browser prototype is acceptable.
- Sound: WebAudio synthesis in-code by default (no asset files); bigger audio → `create-sound` skill can produce WAV effects.
- 3D: possible with three.js but adds a CDN dependency — ask before using; for 3D assets see `blender-skills`.
- Assets: no copyrighted sprites, names, music or characters.

## Rules

- Always verify by playing in a real browser; never report a game as working from reading the code.
- Keep the prototype dependency-free (one HTML file) unless the user asks to grow it.
- Ask before creating files in a non-empty project folder that is not the user's game project.
- Report honestly: what was played, what was only inspected, what was not tested.

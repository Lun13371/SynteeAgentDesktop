---
name: blender-skills
description: Работа в Blender через mcp-for-blender — «сделай модель в Blender», «построй сцену», «отрендерь», «запеки/оптимизируй», модельные ассеты. Используй при любых задачах 3D/Blender, когда доступен MCP blender.
version: 1.0.0
argument-hint: "[что построить или изменить]"
---

# Blender workflows

Blender is driven live through the `mcp-for-blender` MCP server (`blender`), which runs Python in the open Blender session. Blender 5.2 LTS is installed at `C:\Program Files\Blender Foundation\Blender 5.2\blender.exe`; the MCP server is `uvx mcp-for-blender` with the Blender addon listening on its socket.

## First: check the connection

- `list_extensions({ query: 'blender' })` → the `blender` MCP entry must be connected. If it is switched off, `request_access({ capability: 'mcp', id })`.
- `get_scene_info` — the scene must answer. If the tool call fails, Blender is closed or its addon is not started: ask the user to open Blender and enable the MCP addon; do not pretend to work on the scene.

## Tools you will use

| Tool | Purpose |
|---|---|
| `get_scene_info` | one-line-per-object summary, scale and units — always start here |
| `execute_blender_code` | run `bpy` Python in the live session — the main tool |
| `look` | screenshot the viewport / camera view / multi-angle sheet / render — check your work |
| `get_guide` | load a workflow guide before rigging, retopology, animation, level design, materials, `bpy` |
| `search_assets` / `import_asset` | Poly Haven, Sketchfab, Poly Pizza models, textures, HDRIs |
| `generate_3d` | Meshy / Tripo / Hunyuan3D / Rodin model generation |
| `render_cloud` | final Cycles render on cloud GPUs (paid service) |

Load a guide first for any non-trivial area: `get_guide(topic="scene"|"animation"|"rigging"|"retopology"|"materials"|"level-design"|"bpy")`. Guides encode Blender-version pitfalls; skipping them is how scripts break.

## Loop that works

1. `get_scene_info` — what exists, what units/scale.
2. Plan in a few concrete steps (blockout → detail → materials → camera/light).
3. `execute_blender_code` in **small** steps — one operation per call, check `bpy.context` results. Prefer `bpy.ops.mesh.primitive_*_add`, modifiers, and direct data API (`bpy.data.meshes`, `bmesh`) over fragile context-dependent operators.
4. After every meaningful change, `look` and inspect the image yourself. Fix floating, clipping, mis-scaled or hidden parts before moving on.
5. Render/export only when asked; report the output path.

## Verified Blender 5.2 facts (don't guess)

- Version check: `bpy.app.version_string`. Engine: default `BLENDER_EEVEE`; `CYCLES` needs `bpy.ops.preferences.addon_enable(module="cycles")` first; `BLENDER_WORKBENCH` is selectable without enabling.
- Render a still: set `scene.camera`, `scene.render.resolution_x/y`, `scene.render.image_settings.media_type = 'IMAGE'`, `file_format = 'PNG'`, `filepath = ...`, then `bpy.ops.render.render(write_still=True)`.
- Export: `bpy.ops.export_scene.gltf(filepath=..., export_format='GLB')`, `fbx`, `bpy.ops.wm.obj_export`.
- Clean scene: `bpy.ops.wm.read_factory_settings(use_empty=True)`. Principled BSDF inputs in 5.x: `Base Color`, `Metallic`, `Roughness`, `IOR`, `Emission Color`, `Emission Strength` (not `Emission`).
- `bpy.ops` needs the right context: set `view_layer.objects.active` and select the object first, or use the data API.
- For headless/batch scripts, run `blender.exe --background --factory-startup --python script.py` and read stdout; never assume the GUI is needed.

## Measuring results

- Units: 1 BU = 1 m by default — keep real-world scale for props/characters.
- Use `look` after each stage and compare with the reference (image via `analyze_image`).
- Keep object names meaningful (`SM_Chair`, `Floor_Wood`) — they become glTF node names.

## Rules

- One visible, verified change at a time; never dump a 300-line script and hope.
- Do not save over the user's `.blend` without asking; `bpy.ops.wm.save_as_mainfile(filepath=...)` to a new path.
- Do not install addons or change Blender preferences silently unless the task requires Cycles; say what you changed.
- `generate_3d`, `render_cloud` may send the prompt/frames to external services — tell the user before using them.
- If the MCP is unavailable, fall back to headless `blender.exe --background --python` through `run_command`, using the same bpy rules.

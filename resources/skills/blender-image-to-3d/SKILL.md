---
name: blender-image-to-3d
description: 3D-модель из изображения в Blender — «сделай 3D из этой картинки», «преврати концепт в модель», «референс → ассет для игры». Используй, когда есть концепт-арт, рендер или фото и нужна готовая модель (glTF/FBX).
version: 1.0.0
argument-hint: "[путь к изображению] [что за объект]"
---

# Image → 3D asset (Blender)

Turn one or more reference images (concept art, photo, turnaround sheet) into a modelled, textured, export-ready asset in Blender. The reference is the spec: proportions, silhouette, main features, material look.

## 0. Look at the reference first

- `analyze_image({ path, question })` — or read the image directly when the model has native vision. State what you see: object category, proportions, distinctive parts, materials/colours, any text.
- If the image is ambiguous (one view of a character/vehicle), ask for the missing view or assume a symmetric design and say so.
- Write a short **spec** before modelling: overall size (e.g. 1.8 m tall), 5–10 named parts, materials, silhouette notes. Use it as the checklist at the end.

## 1. Choose the pipeline

| Route | When | How |
|---|---|---|
| Procedural `bpy` modelling | hard-surface, props, simple characters, anything geometric | build from primitives, modifiers (`BEVEL`, `SUBSURF`, `MIRROR`, `SOLIDIFY`, `ARRAY`), `bmesh` — precise and small |
| Blockout → sculpt-like refinement | organic shapes from a single image | metaballs or subdivided cage + `DISPLACE`/`SHRINKWRAP` to the reference silhouette |
| Image-to-3D generator | complex organic/hero assets where a generated base is fine | `generate_3d` MCP tool (Meshy/Tripo/Hunyuan3D/Rodin) if the `blender` server is connected; outside Blender use whatever image-to-3D tool the user has, then import the mesh |
| Library asset | generic prop already in Poly Haven / Sketchfab | `search_assets` + `import_asset`, then retexture to the reference |

State which route you take and why. For most props the procedural route beats a generated mesh: predictable topology, real scale, clean export.

## 2. Build in Blender

Use the `blender` MCP (`execute_blender_code`, `look`, `get_scene_info`, `get_guide(topic="bpy"|"materials"|"retopology")`) when it is connected; otherwise `blender.exe --background --factory-startup --python script.py` through `run_command` — Blender 5.2 LTS is at `C:\Program Files\Blender Foundation\Blender 5.2\blender.exe`.

Protocol (MCP or batch):

1. Clear the scene; set units and real scale.
2. Blockout with primitives at correct proportions — compare `look` against the reference before adding detail.
3. Shape: bevels, loops, subdivision; keep the silhouette readable at thumbnail size.
4. Materials: Principled BSDF (5.x inputs `Base Color`, `Metallic`, `Roughness`, `IOR`, `Emission Color/Strength`). Sample colours from the reference; textures only if needed.
5. UVs and baking if the user wants a game-ready asset (`get_guide(topic="retopology")`).
6. Camera + light + render a preview (`look` / `render.render(write_still=True)`) and compare side by side with the reference.

Then check the spec item by item: each part present, proportions, materials. Fix what differs — do not stop at "looks roughly right".

## 3. Publish

- Save the `.blend` to a new path (`bpy.ops.wm.save_as_mainfile`), never over the user's file.
- Export: `bpy.ops.export_scene.gltf(filepath=..., export_format='GLB')` (default for games/web), or `fbx` for Unity/Unreal.
- Report: output paths, triangle count, dimensions, materials, and what was assumed (occluded sides, symmetry).
- Deliver a preview PNG rendered from the final model so the user can judge without opening Blender.

## Limits

- A single image gives no back side: assume symmetry or ask for more views; say what was assumed.
- Generated meshes (`generate_3d`) need retopology for games — always check triangle count and UVs.
- External generators (`generate_3d`, cloud renders) send data to a service: tell the user before using them.
- If Blender is not installed or the MCP is off, say so; do not claim a model was created.

## Rules

- Do not download arbitrary models from the internet; use the MCP asset search or the user's files.
- Check with `look` after every stage; keep the reference visible.
- Never fabricate triangle counts, dimensions or file paths — read them back.

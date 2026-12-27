/**
 * Resolve the folder with bundled resources (skills/, commands/ …).
 *
 * Packaged: electron-builder copies resources/ to process.resourcesPath, so the
 * folder is right there.
 * Dev: Electron runs from node_modules/electron — process.resourcesPath points at
 * the Electron distribution (…/electron/dist/resources) and has no skills/commands.
 * app.isPackaged is false there and the repo root is reached through candidates:
 *   - appPath/resources          — electron-vite dev (appPath = project root)
 *   - dirname/../../resources    — npm start: electron out/main/index.js
 *   - dirname/../resources       — bundlers that nest output one level deeper
 *   - cwd/resources              — run from the project root
 *
 * The resolver is pure (injected context and existence check), so core loaders
 * stay free of Electron imports and unit-testable in plain Node.
 */
import { existsSync } from 'fs'
import { join } from 'path'

export interface BundledResourcesContext {
  isPackaged?: boolean
  resourcesPath?: string
  appPath?: string
  dirname?: string
  cwd?: string
}

/** Candidate roots for bundled resources, in priority order. */
export function bundledResourceCandidates(ctx: BundledResourcesContext, ...segments: string[]): string[] {
  if (ctx.isPackaged && ctx.resourcesPath) {
    return [join(ctx.resourcesPath, ...segments)]
  }
  const out: string[] = []
  if (ctx.appPath) out.push(join(ctx.appPath, 'resources', ...segments))
  if (ctx.dirname) {
    out.push(join(ctx.dirname, '..', '..', 'resources', ...segments))
    out.push(join(ctx.dirname, '..', 'resources', ...segments))
  }
  if (ctx.cwd) out.push(join(ctx.cwd, 'resources', ...segments))
  if (ctx.resourcesPath) out.push(join(ctx.resourcesPath, ...segments))
  return out
}

/** First existing candidate (or '' when none exists). `exists` is injectable for tests. */
export function findBundledResourceDir(
  ctx: BundledResourcesContext,
  segments: string[],
  exists: (path: string) => boolean = existsSync,
): string {
  const candidates = bundledResourceCandidates(ctx, ...segments)
  if (ctx.isPackaged) {
    // Packaged builds ship exactly one location — never fall back to a cwd
    // folder, which could be a stray directory next to the user's install.
    return candidates[0] && exists(candidates[0]) ? candidates[0] : ''
  }
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  return ''
}

/**
 * Ask Electron for the app mode, tolerating plain Node: outside Electron the
 * `electron` package resolves to the binary path (a string), not to `app`.
 */
function detectElectronApp(): { isPackaged: boolean; appPath?: string } | null {
  try {
    // Lazy require: this module is also loaded by workers and Node tests.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as unknown as { app?: { isPackaged?: unknown; getAppPath?: () => string } }
    if (electron && typeof electron === 'object' && electron.app && typeof electron.app.isPackaged === 'boolean') {
      return {
        isPackaged: electron.app.isPackaged,
        appPath: typeof electron.app.getAppPath === 'function' ? electron.app.getAppPath() : undefined,
      }
    }
  } catch { /* not inside Electron */ }
  return null
}

/** Runtime context: Electron mode when available, plain Node otherwise. */
export function currentBundledResourcesContext(overrides: Partial<BundledResourcesContext> = {}): BundledResourcesContext {
  const detected = detectElectronApp()
  return {
    isPackaged: detected?.isPackaged ?? false,
    appPath: detected?.appPath,
    resourcesPath: process.resourcesPath,
    dirname: typeof __dirname === 'string' ? __dirname : undefined,
    cwd: process.cwd(),
    ...overrides,
  }
}

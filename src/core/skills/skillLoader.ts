/** Recursive discovery of skill packages and legacy standalone Markdown skills. */
import { existsSync, statSync, readdirSync, readFileSync } from 'fs'
import { join, relative, dirname, basename, resolve } from 'path'
import type { Skill, SkillSource } from '../../shared/types'
import { currentBundledResourcesContext, findBundledResourceDir } from '../../shared/bundledResources'
import {
  detectSkillFormat,
  isSkillEntrypoint,
  normalizeSkillFrontmatter,
  parseFrontmatter,
  parseYamlSubset,
  stripSkillExtension,
  unquote,
} from './skillFormat'

/** Folders that hold package payload, never skill entrypoints. */
const IGNORED_DIRS = new Set([
  'node_modules', 'assets', 'agents', 'scripts', 'dist', 'out', '__pycache__',
  'commands', '.git', '.svn', '.hg', '.claude-plugin', '.cursor',
])

/** Read optional Codex metadata (agents/openai.yaml): display_name / short_description. */
function readCodexMetadata(dir: string): Record<string, string> | undefined {
  const file = join(dir, 'agents', 'openai.yaml')
  if (!existsSync(file)) return undefined
  try {
    const data = parseYamlSubset(readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''))
    const out: Record<string, string> = {}
    const display = typeof data.display_name === 'string' ? unquote(data.display_name) : ''
    const short = typeof data.short_description === 'string' ? unquote(data.short_description) : ''
    if (display) out['codex.displayName'] = display
    if (short) out['codex.shortDescription'] = short
    return Object.keys(out).length ? out : undefined
  } catch {
    return undefined
  }
}

export function parseSkillFile(filePath: string, rootDir: string, source: SkillSource, inPackage: boolean): Skill | null {
  try {
    const content = readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '')
    const filename = basename(filePath)
    const format = detectSkillFormat(filename)
    const parsed = parseFrontmatter(content)
    const fm = normalizeSkillFrontmatter(parsed.data)
    if (!isSkillEntrypoint(filename, fm, inPackage)) return null
    const instructions = parsed.body.trim()
    if (!instructions) return null
    const relativePath = relative(rootDir, filePath).replace(/\\/g, '/')
    const segments = relativePath.split('/')
    const packageName = segments.length > 1 ? segments[0] : undefined
    const nameNoExt = stripSkillExtension(filename)
    const entrypoint = format === 'skill-md'
    const name = fm.name?.trim()
      || (entrypoint ? basename(dirname(filePath)) : nameNoExt)
    const description = fm.description?.trim()
      || fm.applyTo
      || instructions.split(/\r?\n/).find(ln => ln.trim())?.trim()
      || name
    const applyHint = fm.globs ?? fm.applyTo
    const codexMetadata = format === 'skill-md' ? readCodexMetadata(dirname(filePath)) : undefined
    const metadata = { ...(fm.metadata ?? {}), ...(codexMetadata ?? {}) }
    return {
      // Keep old global root-file IDs; nested files are unique by relative path.
      id: `${source}::${stripSkillExtension(relativePath)}`,
      name,
      description,
      instructions,
      source,
      filePath,
      rootDir,
      baseDir: dirname(filePath),
      relativePath,
      packageName,
      packageDir: packageName ? join(rootDir, packageName) : undefined,
      format,
      version: fm.version,
      license: fm.license,
      compatibility: fm.compatibility,
      argumentHint: fm.argumentHint,
      allowedTools: fm.allowedTools,
      userInvocable: fm.userInvocable,
      disableModelInvocation: fm.disableModelInvocation,
      metadata: Object.keys(metadata).length ? metadata : undefined,
      applyHint,
      unknownKeys: fm.unknownKeys.length ? fm.unknownKeys : undefined,
      legacyId: relativePath.includes('/') || format !== 'plain-md' ? undefined : `${source}::${nameNoExt}`,
      mtimeMs: statSync(filePath).mtimeMs,
    }
  } catch {
    return null
  }
}

/** Symlinks/junctions are not followed, avoiding cycles and escaping the skills root. */
export function scanSkillDirectory(dir: string, source: SkillSource): Skill[] {
  if (!existsSync(dir)) return []
  const rootDir = resolve(dir)
  const skills: Skill[] = []
  const visit = (current: string, parentIsPackage: boolean) => {
    try {
      const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      const inPackage = parentIsPackage || entries.some(e => e.isFile() && /^(skill|reference)\.md$/i.test(e.name))
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const full = join(current, entry.name)
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name.toLowerCase())) continue
          visit(full, inPackage)
        } else if (entry.isFile() && /\.(md|mdc)$/i.test(entry.name)) {
          if (/\.prompt\.md$/i.test(entry.name)) continue
          const skill = parseSkillFile(full, rootDir, source, inPackage)
          if (skill) skills.push(skill)
        }
      }
    } catch { /* Unreadable folders do not hide the rest of the collection. */ }
  }
  visit(rootDir, false)
  return skills
}

export function loadAllSkills(userDataPath: string, projectWorkdir?: string, builtinDir?: string): Skill[] {
  const out: Skill[] = []
  // Packaged: resources/ is copied to process.resourcesPath. Dev: Electron runs
  // from node_modules/electron, where resourcesPath has no skills/ — resolve
  // the repo resources folder through the shared candidate list.
  const builtinPath = builtinDir ?? findBundledResourceDir(currentBundledResourcesContext(), ['skills'])
  if (builtinPath && existsSync(builtinPath)) out.push(...scanSkillDirectory(builtinPath, 'builtin'))
  out.push(...scanSkillDirectory(join(userDataPath, 'skills'), 'user'))
  if (projectWorkdir) out.push(...scanSkillDirectory(join(projectWorkdir, '.syntee', 'skills'), 'project'))
  return out
}

/** Include project identity BEFORE looking up state, preventing collisions between projects. */
export function tagProjectSkills(skills: Skill[], projectId: string): Skill[] {
  return skills.map(s => s.source === 'project' ? {
    ...s,
    projectId,
    id: `project:${projectId}:${stripSkillExtension(s.relativePath ?? basename(s.filePath))}`,
  } : s)
}

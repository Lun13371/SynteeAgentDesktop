/**
 * Pure command parsing/scanning helpers (no Electron imports) shared by the
 * command loader and node:test:
 *   - Markdown commands (Syntee / Claude Code: frontmatter + prompt template)
 *   - Gemini CLI TOML commands (prompt + description)
 *   - GitHub Copilot *.prompt.md templates
 *   - argument substitution: $ARGUMENTS, $ARGS, $1..$9
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import type { Dirent } from 'fs'
import { basename, join, relative } from 'path'
import type { CommandArgument, SlashCommandMode } from '../../shared/slashCommands'
import { hasArgPlaceholders, renderCommandTemplate } from '../../shared/slashCommands'
import {
  normalizeSkillFrontmatter,
  parseFrontmatter,
  parseYamlSubset,
  stripSkillExtension,
  unquote,
} from '../skills/skillFormat'

export interface ParsedCommandFrontmatter {
  name?: string
  description?: string
  icon?: string
  argumentHint?: string
  placeholder?: string
  mode?: SlashCommandMode
  /** Ссылка на скилл (имя или id) для one-shot активации. */
  skill?: string
  allowedTools?: string[]
  arguments?: CommandArgument[]
  userInvocable?: boolean
  disableModelInvocation?: boolean
  version?: string
  /** Формат исходника — для карточки команды. */
  formatLabel?: string
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

function asCsvList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(asString).filter((v): v is string => !!v)
  const text = asString(value)
  if (!text) return []
  return text.split(',').map(item => unquote(item).trim()).filter(Boolean)
}

/** YAML `arguments:` normalisation (array of name/description/choices/default/required). */
export function normalizeCommandArguments(value: unknown): CommandArgument[] | undefined {
  if (!Array.isArray(value)) return undefined
  const args: CommandArgument[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    const name = asString(row.name)
    if (!name) continue
    const choices = asCsvList(row.choices)
    const required = typeof row.required === 'boolean'
      ? row.required
      : /^(true|yes|1)$/i.test(asString(row.required) ?? '')
    args.push({
      name,
      description: asString(row.description),
      choices: choices.length ? choices : undefined,
      default: asString(row.default),
      required: required || undefined,
    })
  }
  return args.length ? args : undefined
}

export function parseCommandFrontmatter(data: Record<string, unknown>): ParsedCommandFrontmatter {
  const shared = normalizeSkillFrontmatter(data)
  const modeRaw = asString(data.mode)
  const mode = modeRaw === 'ask' || modeRaw === 'plan' || modeRaw === 'code' ? modeRaw : undefined
  return {
    name: shared.name,
    description: shared.description,
    icon: asString(data.icon),
    argumentHint: shared.argumentHint,
    placeholder: asString(data.placeholder),
    mode,
    skill: asString(data.skill) ?? asString(data.skillId),
    allowedTools: shared.allowedTools,
    arguments: normalizeCommandArguments(data.arguments),
    userInvocable: shared.userInvocable,
    disableModelInvocation: shared.disableModelInvocation,
    version: shared.version,
  }
}

export interface ParsedCommandDocument {
  frontmatter: ParsedCommandFrontmatter
  template: string
  hasFrontmatter: boolean
  body: string
}

/** Markdown command: YAML frontmatter + prompt template body. */
export function parseCommandDocument(content: string): ParsedCommandDocument {
  const text = content.replace(/^\uFEFF/, '')
  const parsed = parseFrontmatter(text)
  let template = parsed.body
  let frontmatter: ParsedCommandFrontmatter = {}
  if (parsed.hasFrontmatter) {
    frontmatter = parseCommandFrontmatter(parsed.data)
  } else {
    // Без frontmatter: первая непустая строка = описание.
    const first = text.split(/\r?\n/).map(line => line.trim()).find(Boolean)
    frontmatter = { description: first }
    template = text.trim()
  }
  return { frontmatter, template: template.trim(), hasFrontmatter: parsed.hasFrontmatter, body: parsed.body }
}

function unescapeTomlBasic(value: string): string {
  return value
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
}

/** Minimal TOML top-level `key = "value"` reader (Gemini CLI commands). */
export function parseTomlTopLevel(content: string): Record<string, string> {
  const lines = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const out: Record<string, string> = {}
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    index++
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(trimmed)
    if (!match) continue
    const key = match[1]
    let value = match[2].trim()
    const triple = /^("""|''')/.exec(value)
    if (triple) {
      const quote = triple[1]
      const rest = value.slice(3)
      const closeAt = rest.indexOf(quote)
      if (closeAt >= 0) {
        out[key] = quote === '"""' ? unescapeTomlBasic(rest.slice(0, closeAt)) : rest.slice(0, closeAt)
        continue
      }
      const collected = [rest]
      while (index < lines.length) {
        const next = lines[index]
        index++
        const end = next.indexOf(quote)
        if (end >= 0) {
          collected.push(next.slice(0, end))
          break
        }
        collected.push(next)
      }
      const joined = collected.join('\n')
      out[key] = quote === '"""' ? unescapeTomlBasic(joined) : joined
      continue
    }
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      out[key] = unescapeTomlBasic(value.slice(1, -1))
      continue
    }
    if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      out[key] = value.slice(1, -1)
      continue
    }
    // Strip trailing comment on bare values.
    const hash = value.search(/\s#/)
    if (hash >= 0) value = value.slice(0, hash).trim()
    out[key] = value
  }
  return out
}

/** Gemini CLI `.toml` command: description + prompt template. */
export function parseTomlCommand(content: string): { description?: string; prompt: string } | null {
  const data = parseTomlTopLevel(content)
  const prompt = (data.prompt ?? '').trim()
  if (!prompt) return null
  return { description: data.description?.trim() || undefined, prompt }
}

export { hasArgPlaceholders, renderCommandTemplate }

/** Basename without command extension (.md / .prompt.md / .toml). */
export function commandBaseName(filePath: string): string {
  return stripSkillExtension(basename(filePath))
}

/** Slug for namespacing: latin/digit/underscore/dash, lowercase. */
export function commandSlug(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
}

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'out', '__pycache__', 'references', 'assets', 'scripts',
])

export type CommandScanMode = 'classic' | 'skills'

/**
 * Collects command files under a root.
 *   classic — every .md / .toml under a dedicated commands directory;
 *   skills  — only files inside a `commands/` subfolder plus Copilot
 *             `*.prompt.md` anywhere in a skills tree.
 * Returns paths relative to the root (POSIX separators), sorted.
 */
export function collectCommandFiles(rootDir: string, mode: CommandScanMode): string[] {
  if (!existsSync(rootDir)) return []
  const out: string[] = []
  const visit = (current: string, depth: number) => {
    if (depth > 8) return
    let entries: Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name.toLowerCase())) continue
        visit(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      const rel = relative(rootDir, full).replace(/\\/g, '/')
      const isPrompt = /\.prompt\.md$/i.test(entry.name)
      const isToml = /\.toml$/i.test(entry.name)
      const isMd = /\.md$/i.test(entry.name)
      if (mode === 'classic') {
        if (isMd || isToml) out.push(rel)
        continue
      }
      const inCommandsDir = rel.split('/').slice(0, -1).includes('commands')
      if (inCommandsDir && (isMd || isToml)) out.push(rel)
      else if (isPrompt) out.push(rel)
    }
  }
  visit(rootDir, 0)
  return out.sort()
}

/** Read a command file as text; null when unreadable or not a file. */
export function readCommandText(filePath: string): string | null {
  try {
    if (!statSync(filePath).isFile()) return null
    return readFileSync(filePath, 'utf-8')
  } catch {
    return null
  }
}

/** Parse a `.toml` command source text (used by tests). */
export function parseTomlSource(content: string): ReturnType<typeof parseTomlCommand> {
  return parseTomlCommand(content)
}

/** parseYamlSubset re-export for callers that only need commands. */
export { parseYamlSubset }

/**
 * Pure helpers for skill discovery: a YAML-subset frontmatter parser, format
 * detection and normalisation of the fields used by different agent
 * ecosystems (Agent Skills SKILL.md, Claude Code commands/skills, Codex,
 * Cursor .mdc rules, GitHub Copilot .instructions.md).
 *
 * No Electron / fs imports, so node:test can exercise it directly.
 */

import type { SkillFormat } from '../../shared/types/skill'
import { SKILL_FORMAT_LABELS } from '../../shared/types/skill'

export type { SkillFormat }
export { SKILL_FORMAT_LABELS }

export interface SkillFrontmatter {
  name?: string
  description?: string
  version?: string
  license?: string
  compatibility?: string
  argumentHint?: string
  allowedTools?: string[]
  userInvocable?: boolean
  disableModelInvocation?: boolean
  metadata?: Record<string, string>
  /** Cursor rule globs, e.g. "**\/*.ts". */
  globs?: string
  alwaysApply?: boolean
  /** GitHub Copilot instruction scope (`applyTo`). */
  applyTo?: string
  raw: Record<string, unknown>
  /** Keys Syntee does not understand: surfaced as compatibility notes, never silently applied. */
  unknownKeys: string[]
}

export interface ParsedFrontmatter {
  data: Record<string, unknown>
  body: string
  hasFrontmatter: boolean
}

export function unquote(input: string): string {
  const value = input.trim()
  if (value.length >= 2
    && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1)
  }
  return value
}

/** Remove a trailing ` # comment` that is outside quotes. */
function stripInlineComment(value: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '#' && i > 0 && /\s/.test(value[i - 1])) return value.slice(0, i).trimEnd()
  }
  return value
}

function splitInlineList(inner: string): string[] {
  const items: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (const ch of inner) {
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue }
    if (ch === ',') { items.push(current.trim()); current = ''; continue }
    current += ch
  }
  if (current.trim()) items.push(current.trim())
  return items
}

type Scalar = string | number | boolean | string[]

function parseScalar(input: string): Scalar {
  const value = input.trim()
  if (!value) return ''
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitInlineList(value.slice(1, -1)).map(item => unquote(item))
  }
  const unquoted = unquote(value)
  if (unquoted !== value) return unquoted
  if (/^(true|yes)$/i.test(value)) return true
  if (/^(false|no)$/i.test(value)) return false
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return value
}

function foldLines(lines: string[]): string {
  let out = ''
  for (const line of lines) {
    if (!line) { out += '\n'; continue }
    if (out && !out.endsWith('\n')) out += ' '
    out += line
  }
  return out.trim()
}

/**
 * YAML subset parser: flat keys, nested maps (metadata: / arguments:),
 * sequences (inline `[a, b]` or `- item`), `- key: value` objects and
 * folded/literal block scalars (`>`, `|`, with `-`/`+` chomping).
 */
export function parseYamlSubset(text: string): Record<string, unknown> {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let index = 0
  const indentOf = (line: string) => (line.match(/^[ \t]*/)?.[0].replace(/\t/g, '  ').length ?? 0)
  const isBlankOrComment = (line: string) => !line.trim() || /^\s*#/.test(line)

  const readBlockScalar = (style: '|' | '>', parentIndent: number, header: string): string => {
    const collected: string[] = []
    let blockIndent: number | null = null
    while (index < lines.length) {
      const line = lines[index]
      if (!line.trim()) { collected.push(''); index++; continue }
      const indent = indentOf(line)
      if (indent <= parentIndent) break
      if (blockIndent === null) blockIndent = indent
      collected.push(line.slice(Math.min(blockIndent, indent)))
      index++
    }
    while (collected.length && collected[collected.length - 1] === '' && !header.endsWith('+')) collected.pop()
    return style === '>' ? foldLines(collected) : collected.join('\n').trim()
  }

  const readValue = (rest: string, indent: number): unknown => {
    if (/^[|>][+-]?$/.test(rest)) return readBlockScalar(rest[0] as '|' | '>', indent, rest)
    if (rest === '') {
      const save = index
      while (index < lines.length && isBlankOrComment(lines[index])) index++
      if (index < lines.length && indentOf(lines[index]) > indent) {
        const next = lines[index]
        if (/^\s*-(\s|$)/.test(next)) return parseSequence(indent)
        return parseMap(indent)
      }
      index = save
      return ''
    }
    return parseScalar(rest)
  }

  const parseSequence = (parentIndent: number): unknown[] => {
    const items: unknown[] = []
    while (index < lines.length) {
      const line = lines[index]
      if (isBlankOrComment(line)) { index++; continue }
      if (indentOf(line) <= parentIndent) break
      const match = /^\s*-\s*(.*)$/.exec(line)
      if (!match) break
      index++
      const rest = stripInlineComment(match[1]).trim()
      if (!rest) { items.push(readValue('', indentOf(line))); continue }
      const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(rest)
      if (kv) {
        const item: Record<string, unknown> = {}
        item[kv[1]] = readValue(stripInlineComment(kv[2]).trim(), indentOf(line))
        Object.assign(item, parseMap(indentOf(line)))
        items.push(item)
      } else {
        items.push(parseScalar(rest))
      }
    }
    return items
  }

  const parseMap = (parentIndent: number): Record<string, unknown> => {
    const map: Record<string, unknown> = {}
    while (index < lines.length) {
      const line = lines[index]
      if (isBlankOrComment(line)) { index++; continue }
      const indent = indentOf(line)
      if (indent <= parentIndent) break
      const match = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line)
      if (!match) { index++; continue }
      index++
      map[match[1]] = readValue(stripInlineComment(match[2]).trim(), indent)
    }
    return map
  }

  return parseMap(-1)
}

/** Splits a markdown document into YAML frontmatter data and body. */
export function parseFrontmatter(content: string): ParsedFrontmatter {
  const text = content.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text)
  if (!match) return { data: {}, body: text.trim(), hasFrontmatter: false }
  return { data: parseYamlSubset(match[1]), body: match[2].trim(), hasFrontmatter: true }
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (/^(true|yes|1|on)$/i.test(value.trim())) return true
    if (/^(false|no|0|off)$/i.test(value.trim())) return false
  }
  return undefined
}

function asList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const items = value.map(item => asString(item)).filter((item): item is string => !!item)
    return items.length ? items : undefined
  }
  const text = asString(value)
  if (!text) return undefined
  const items = text.split(/[,\s]+/).map(item => unquote(item).trim()).filter(Boolean)
  return items.length ? items : undefined
}

const KNOWN_KEYS = new Set([
  'name', 'description', 'version', 'license', 'compatibility',
  'allowed-tools', 'allowedTools', 'allowed_tools',
  'argument-hint', 'argumentHint', 'argument_hint',
  'user-invocable', 'userInvocable', 'user_invocable',
  'disable-model-invocation', 'disableModelInvocation', 'disable_model_invocation',
  'metadata', 'globs', 'alwaysApply', 'always-apply', 'always_apply',
  'applyTo', 'apply-to', 'apply_to',
])

/** Normalises raw frontmatter keys into SkillFrontmatter (kebab + camel spellings). */
export function normalizeSkillFrontmatter(data: Record<string, unknown>): SkillFrontmatter {
  const pick = (...keys: string[]): unknown => {
    for (const key of keys) if (data[key] !== undefined && data[key] !== '') return data[key]
    return undefined
  }
  const rawMetadata = data.metadata
  let metadata: Record<string, string> | undefined
  if (rawMetadata && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata)) {
    const entries = Object.entries(rawMetadata as Record<string, unknown>)
      .map(([key, value]) => [key, asString(value) ?? ''] as const)
      .filter(([, value]) => !!value)
    if (entries.length) metadata = Object.fromEntries(entries)
  }
  const unknownKeys = Object.keys(data).filter(key => !KNOWN_KEYS.has(key))
  return {
    name: asString(data.name),
    description: asString(data.description),
    version: asString(data.version),
    license: asString(data.license),
    compatibility: asString(data.compatibility),
    argumentHint: asString(pick('argument-hint', 'argumentHint', 'argument_hint')),
    allowedTools: asList(pick('allowed-tools', 'allowedTools', 'allowed_tools')),
    userInvocable: asBoolean(pick('user-invocable', 'userInvocable', 'user_invocable')),
    disableModelInvocation: asBoolean(pick('disable-model-invocation', 'disableModelInvocation', 'disable_model_invocation')),
    metadata,
    globs: asList(pick('globs'))?.join(', '),
    alwaysApply: asBoolean(pick('alwaysApply', 'always-apply', 'always_apply')),
    applyTo: asString(pick('applyTo', 'apply-to', 'apply_to')),
    raw: data,
    unknownKeys,
  }
}

/** Format derived from the file name; contents only matter for plain Markdown. */
export function detectSkillFormat(fileName: string): SkillFormat {
  if (/^skill\.md$/i.test(fileName)) return 'skill-md'
  if (/\.mdc$/i.test(fileName)) return 'cursor-rule'
  if (/\.instructions\.md$/i.test(fileName)) return 'copilot-instructions'
  return 'plain-md'
}

const DOC_NAMES = /^(readme|changelog|license|reference|technique)\.md$/i

/**
 * Should this file become a skill?
 *   - SKILL.md is always an entrypoint (Agent Skills).
 *   - Cursor rules (.mdc) need rule metadata (description/globs/alwaysApply).
 *   - Copilot .instructions.md are instruction files by convention.
 *   - Plain .md: with name+description anywhere; legacy loose .md only outside packages.
 *   - Reference documents inside a package never become skills.
 */
export function isSkillEntrypoint(
  fileName: string,
  frontmatter: SkillFrontmatter,
  inPackage: boolean,
): boolean {
  const format = detectSkillFormat(fileName)
  if (format === 'skill-md') return true
  if (/\.prompt\.md$/i.test(fileName)) return false
  if (format === 'cursor-rule') {
    return !!(frontmatter.description || frontmatter.globs || frontmatter.alwaysApply)
  }
  if (format === 'copilot-instructions') return true
  if (frontmatter.name && frontmatter.description) return true
  if (inPackage) return false
  return !DOC_NAMES.test(fileName)
}

/** Strip a skill/command file extension: .md, .mdc, .instructions.md, .prompt.md. */
export function stripSkillExtension(fileName: string): string {
  return fileName
    .replace(/\.instructions\.md$/i, '')
    .replace(/\.prompt\.md$/i, '')
    .replace(/\.(md|mdc|toml)$/i, '')
}

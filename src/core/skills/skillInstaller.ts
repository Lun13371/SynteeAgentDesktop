/**
 * Установка пакетов скиллов без участия агента.
 *
 * Правило Skills 2.0: один устанавливаемый пакет — одна папка с его именем.
 *   skills/superpowers/SKILL.md, skills/<скилл>/SKILL.md, commands/, scripts/…
 * Содержимое сохраняет структуру; одиночный скилл из .md получает свою
 * папку с SKILL.md. Симлинки и служебные папки (.git, node_modules) не
 * копируются, размеры ограничены, установка атомарна (staging → rename).
 *
 * Модуль не зависит от Electron: пути и источник передаются снаружи,
 * поэтому проверяется в node:test.
 */

import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'fs'
import { basename, join, relative, resolve, sep } from 'path'
import type { Dirent } from 'fs'
import AdmZip from 'adm-zip'
import type { SkillPackageSummary, SkillSource } from '../../shared/types/skill'
import { parseFrontmatter, normalizeSkillFrontmatter } from './skillFormat'
import { scanSkillDirectory } from './skillLoader'
import { collectCommandFiles } from '../commands/commandFormat'

export const MAX_PACKAGE_FILES = 5000
export const MAX_PACKAGE_BYTES = 100 * 1024 * 1024

const IGNORED_NAMES = new Set([
  '.git', '.svn', '.hg', 'node_modules', '__pycache__', '.DS_Store', 'Thumbs.db', '.idea', '.vscode',
])
/** Единственную вложенную папку с таким именем не разворачиваем: это раскладка пакета. */
const STRUCTURE_DIRS = new Set(['skills', 'commands', 'agents', 'scripts', 'references', 'assets', 'templates'])
const SCRIPT_EXT = /\.(sh|ps1|psm1|py|js|mjs|cjs|ts|bat|cmd)$/i

export interface InstallResult {
  ok: boolean
  /** Сколько скиллов установлено. */
  installed: number
  packageName?: string
  /** Абсолютный путь установленной папки пакета. */
  dir?: string
  /** Команд из пакета (commands/*.md, *.toml, *.prompt.md). */
  commands?: string[]
  error?: string
}

/** Безопасное имя папки пакета (одна папка, без путей и спецсимволов). */
export function sanitizePackageName(input: string): string {
  const raw = basename(String(input ?? '').trim().replace(/\\/g, '/'))
    .replace(/\.(git|zip|skill)$/i, '')
    .replace(/[^\p{L}\p{N}_.-]+/gu, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 64)
  if (!raw || raw === '.' || raw === '..') return ''
  // Windows: зарезервированные имена устройств
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(raw)) return `${raw}-pkg`
  return raw
}

/** Путь внутри root? Защита от выхода за пределы папки скиллов. */
export function isInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return !!rel && !rel.startsWith('..') && !rel.startsWith(sep)
}

interface WalkStats {
  totalFiles: number
  sizeBytes: number
  scripts: number
  references: number
}

/** Обход папки без симлинков и служебных каталогов. */
function walkStats(dir: string): WalkStats {
  const stats: WalkStats = { totalFiles: 0, sizeBytes: 0, scripts: 0, references: 0 }
  const visit = (current: string, depth: number): void => {
    if (depth > 12) return
    let entries: Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (IGNORED_NAMES.has(entry.name)) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        visit(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      stats.totalFiles += 1
      try { stats.sizeBytes += statSync(full).size } catch { /* ignore */ }
      if (SCRIPT_EXT.test(entry.name)) stats.scripts += 1
      if (entry.name.toLowerCase().endsWith('.md')) stats.references += 1
    }
  }
  visit(dir, 0)
  return stats
}

/**
 * Содержимое пакета: если источник — обёртка с единственной вложенной папкой
 * (типичный zip/repo-архив), берём её содержимое; папки раскладки
 * (skills/, commands/, …) не разворачиваем.
 */
export function resolveContentRoot(sourceDir: string): string {
  try {
    const entries = readdirSync(sourceDir, { withFileTypes: true })
      .filter(entry => !IGNORED_NAMES.has(entry.name) && !entry.name.startsWith('.'))
    if (entries.length === 1 && entries[0].isDirectory() && !STRUCTURE_DIRS.has(entries[0].name.toLowerCase())) {
      return join(sourceDir, entries[0].name)
    }
  } catch { /* ignore */ }
  return sourceDir
}

/** Команды пакета: commands/**.{md,toml} и Copilot *.prompt.md. */
function packageCommandFiles(contentDir: string): string[] {
  const skillsLayout = collectCommandFiles(contentDir, 'skills')
  const classic = collectCommandFiles(contentDir, 'classic')
    .filter(rel => rel.split('/').slice(0, -1).includes('commands') || /\.prompt\.md$/i.test(rel))
  return [...new Set([...skillsLayout, ...classic])].sort()
}

/** Сводка содержимого папки пакета (для предпросмотра установки). */
export function summarizePackage(contentDir: string, packageName: string): SkillPackageSummary {
  const skills = scanSkillDirectory(contentDir, 'user' as SkillSource)
  const commands = packageCommandFiles(contentDir)
  const stats = walkStats(contentDir)
  return {
    packageName,
    skills: skills.map(skill => ({ name: skill.name, description: skill.description, format: skill.format })),
    commands,
    scripts: stats.scripts,
    references: stats.references,
    totalFiles: stats.totalFiles,
    sizeBytes: stats.sizeBytes,
  }
}

/** Имя пакета по источнику: папка/архив/репозиторий либо единственный скилл. */
export function suggestPackageName(hint: string, contentDir: string): string {
  const fromHint = sanitizePackageName(hint)
  const skills = scanSkillDirectory(contentDir, 'user' as SkillSource)
  const hasCommands = packageCommandFiles(contentDir).length > 0
  if (skills.length === 1 && !hasCommands) {
    const fromSkill = sanitizePackageName(skills[0].packageName ?? skills[0].name)
    // Для zip-архивов GitHub («repo-main») предпочитаем имя скилла.
    if (fromSkill && (!fromHint || /-(main|master|dev)$/i.test(fromHint))) return fromSkill
  }
  if (fromHint) return fromHint
  if (skills.length) {
    const fromPackage = sanitizePackageName(skills[0].packageName ?? skills[0].name)
    if (fromPackage) return fromPackage
  }
  return 'skill-package'
}

/** Имя скилла из сырого .md (frontmatter name или имя файла). */
export function rawSkillPackageName(content: string, fileHint: string): string {
  const fm = normalizeSkillFrontmatter(parseFrontmatter(content).data)
  const fromName = sanitizePackageName(fm.name ?? '')
  if (fromName) return fromName
  return sanitizePackageName(fileHint.replace(/\.md$/i, '')) || 'skill'
}

function copyFilter(src: string): boolean {
  const name = basename(src)
  if (IGNORED_NAMES.has(name)) return false
  try {
    if (lstatSync(src).isSymbolicLink()) return false
  } catch {
    return false
  }
  return true
}

/**
 * Устанавливает пакет из папки в <targetRoot>/<packageName>.
 * Атомарно: копия во временную папку → проверка → rename на место.
 */
export function installPackageFromDirectory(
  sourceDir: string,
  targetRoot: string,
  packageName: string,
  options: { overwrite?: boolean } = {},
): InstallResult {
  const name = sanitizePackageName(packageName)
  if (!name) return { ok: false, installed: 0, error: 'Некорректное имя пакета' }
  const contentRoot = resolveContentRoot(sourceDir)
  if (!existsSync(contentRoot)) return { ok: false, installed: 0, error: 'Источник не найден' }

  const summary = summarizePackage(contentRoot, name)
  if (!summary.skills.length && !summary.commands.length) {
    return { ok: false, installed: 0, error: 'В источнике не найдено скиллов или команд' }
  }
  if (summary.totalFiles > MAX_PACKAGE_FILES) {
    return { ok: false, installed: 0, error: `Слишком много файлов: ${summary.totalFiles} (лимит ${MAX_PACKAGE_FILES})` }
  }
  if (summary.sizeBytes > MAX_PACKAGE_BYTES) {
    return { ok: false, installed: 0, error: 'Пакет слишком большой (лимит 100 МБ)' }
  }

  mkdirSync(targetRoot, { recursive: true })
  const dest = join(targetRoot, name)
  if (!isInside(targetRoot, dest)) return { ok: false, installed: 0, error: 'Некорректный путь установки' }
  if (existsSync(dest) && !options.overwrite) {
    return { ok: false, installed: 0, packageName: name, error: `Пакет «${name}» уже установлен. Включи перезапись, чтобы обновить его.` }
  }

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const staging = join(targetRoot, `.tmp-install-${name}-${stamp}`)
  let backup: string | null = null
  try {
    cpSync(contentRoot, staging, { recursive: true, filter: copyFilter })
    // Проверяем, что после копирования пакет читаем (структура не потерялась).
    const installedSkills = scanSkillDirectory(staging, 'user' as SkillSource)
    if (!installedSkills.length && !summary.commands.length) {
      throw new Error('После копирования скиллы не найдены')
    }
    if (existsSync(dest)) {
      backup = join(targetRoot, `.tmp-backup-${name}-${stamp}`)
      renameSync(dest, backup)
    }
    renameSync(staging, dest)
    if (backup) { try { rmSync(backup, { recursive: true, force: true }) } catch { /* ignore */ } }
    return {
      ok: true,
      installed: installedSkills.length,
      packageName: name,
      dir: dest,
      commands: summary.commands,
    }
  } catch (error) {
    try { rmSync(staging, { recursive: true, force: true }) } catch { /* ignore */ }
    if (backup && existsSync(backup) && !existsSync(dest)) {
      try { renameSync(backup, dest) } catch { /* ignore */ }
    }
    return { ok: false, installed: 0, packageName: name, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Безопасная распаковка ZIP в пустую папку: без абсолютных путей, `..`,
 * симлинков, с лимитами на число файлов и суммарный размер.
 */
export function extractZipSafely(zipPath: string, destDir: string): { ok: boolean; error?: string } {
  let zip: AdmZip
  try {
    zip = new AdmZip(zipPath)
  } catch {
    return { ok: false, error: 'Не удалось открыть архив' }
  }
  const root = resolve(destDir)
  mkdirSync(root, { recursive: true })
  let totalBytes = 0
  let files = 0
  for (const entry of zip.getEntries()) {
    const rawName = entry.entryName.replace(/\\/g, '/')
    if (!rawName || rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
      return { ok: false, error: `Недопустимый путь в архиве: ${rawName}` }
    }
    const segments = rawName.split('/').filter(Boolean)
    if (segments.some(segment => segment === '..' || segment === '.')) {
      return { ok: false, error: `Недопустимый путь в архиве: ${rawName}` }
    }
    // Симлинки в ZIP (unix mode в старших битах external attributes) пропускаем.
    const mode = (entry.header.attr >>> 16) & 0xF000
    if (mode === 0xA000) continue
    const target = join(root, ...segments)
    if (!isInsideOrEqual(root, target)) return { ok: false, error: `Недопустимый путь в архиве: ${rawName}` }
    if (entry.isDirectory) {
      mkdirSync(target, { recursive: true })
      continue
    }
    files += 1
    if (files > MAX_PACKAGE_FILES) return { ok: false, error: 'В архиве слишком много файлов' }
    const declared = entry.header.size
    if (declared > MAX_PACKAGE_BYTES || totalBytes + declared > MAX_PACKAGE_BYTES) {
      return { ok: false, error: 'Архив слишком большой после распаковки' }
    }
    const data = entry.getData()
    totalBytes += data.length
    if (totalBytes > MAX_PACKAGE_BYTES) return { ok: false, error: 'Архив слишком большой после распаковки' }
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, data)
  }
  return { ok: true }
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return !rel.startsWith('..') && !rel.startsWith(sep)
}

/** Сырой .md как одиночный скилл: пишет <contentDir>/SKILL.md и возвращает имя пакета. */
export function stageRawSkillMarkdown(content: string, fileHint: string, contentDir: string): { packageName: string } {
  mkdirSync(contentDir, { recursive: true })
  writeFileSync(join(contentDir, 'SKILL.md'), content, 'utf-8')
  return { packageName: rawSkillPackageName(content, fileHint) }
}

/** Читает локальный файл как UTF-8 (для raw .md). */
export function readUtf8File(filePath: string): string {
  return readFileSync(filePath, 'utf-8')
}

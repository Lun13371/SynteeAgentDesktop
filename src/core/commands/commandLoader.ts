/**
 * Загрузчик slash-команд — markdown-файлов с YAML frontmatter, Gemini
 * TOML-команд и Copilot *.prompt.md, включая команды внутри пакетов скиллов.
 *
 * Источники (приоритет возрастает — проектные перекрывают пользовательские,
 * пользовательские — встроенные):
 *   1. builtin  — resources/commands/ + resources/skills/ (вшиты в дистрибутив)
 *   2. user     — {userData}/commands/ + {userData}/skills/<пакет>/commands/
 *   3. project  — {workdir}/.syntee/commands/ + .syntee/skills/<пакет>/commands/
 *
 * Пакетные команды (commands/**.md, commands/**.toml, *.prompt.md) получают
 * packageName; при конфликте имён с системными/классическими командами или
 * между пакетами имя становится `<пакет>:<команда>`.
 *
 * Формат файла команды:
 *   ---
 *   name: review
 *   description: Режим код-ревьюера
 *   argument-hint: файл или модуль
 *   mode: ask                    # 'ask' | 'plan' | 'code'
 *   skill: code-review           # id/имя скилла для one-shot активации
 *   allowed-tools: read_file, search_code
 *   ---
 *   Шаблон systemPrompt; $ARGUMENTS, $ARGS, $1..$9 подставляются аргументами.
 */

import { existsSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { currentBundledResourcesContext, findBundledResourceDir } from '../../shared/bundledResources'
import type { SlashCommand, SlashCommandSource } from '../../shared/slashCommands'
import { SLASH_COMMANDS } from '../../shared/slashCommands'
import {
  collectCommandFiles,
  commandBaseName,
  commandSlug,
  parseCommandDocument,
  parseTomlCommand,
  readCommandText,
} from './commandFormat'
import { hasArgPlaceholders, renderCommandTemplate } from '../../shared/slashCommands'

interface ParseOptions {
  packageName?: string
}

/** Нормализует имя команды: lowercase, допустимы [a-z0-9_-:] (namespace через ':' ). */
function normalizeCommandName(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_:-]/g, '')
    .replace(/^[:-]+|[:-]+$/g, '')
}

/**
 * Разбирает файл команды (.md / .toml / .prompt.md) в SlashCommand.
 */
export function parseCommandFile(filePath: string, source: SlashCommandSource, options: ParseOptions = {}): SlashCommand | null {
  const content = readCommandText(filePath)
  if (content === null) return null
  const fileName = filePath.split(/[\\/]/).pop() ?? filePath
  const isToml = /\.toml$/i.test(fileName)
  const baseName = commandBaseName(filePath)

  let rawName = baseName
  let description = ''
  let icon = isToml ? 'terminal' : 'command'
  let argumentHint: string | undefined
  let placeholder: string | undefined
  let mode: SlashCommand['mode']
  let skill: string | undefined
  let allowedTools: string[] | undefined
  let cmdArguments: SlashCommand['arguments']
  let version: string | undefined
  let template = ''
  const formatLabel = isToml ? 'Gemini TOML' : /\.prompt\.md$/i.test(fileName) ? 'Copilot prompt' : 'Markdown'

  if (isToml) {
    const parsed = parseTomlCommand(content)
    if (!parsed) return null
    template = parsed.prompt.trim()
    description = parsed.description ?? ''
  } else {
    const doc = parseCommandDocument(content)
    const fm = doc.frontmatter
    if (fm.name) rawName = fm.name
    description = fm.description ?? ''
    if (fm.icon) icon = fm.icon
    argumentHint = fm.argumentHint
    placeholder = fm.placeholder
    mode = fm.mode
    skill = fm.skill
    allowedTools = fm.allowedTools
    cmdArguments = fm.arguments
    version = fm.version
    template = doc.template
  }
  if (!template) return null

  const name = normalizeCommandName(rawName)
  if (!name) return null

  return {
    name,
    label: `/${name}`,
    description: description || name,
    icon,
    argumentHint,
    placeholder,
    systemPrompt: (args: string) => renderCommandTemplate(template, args),
    // Транспортные поля для IPC: renderer восстанавливает systemPrompt
    // через hydrateCommands() (функции не клонируются structured clone).
    promptTemplate: template,
    hasArgsPlaceholder: hasArgPlaceholders(template),
    source,
    filePath,
    allowedTools,
    mode,
    skill,
    arguments: cmdArguments,
    custom: true,
    origin: 'command',
    packageName: options.packageName,
    version,
    formatLabel,
  }
}

/**
 * Сканирует папку команд.
 *   classic — все .md/.toml рекурсивно (папка специально для команд);
 *   skills  — только commands/**.{md,toml} и *.prompt.md внутри дерева скиллов.
 */
function scanDir(dir: string, source: SlashCommandSource, mode: 'classic' | 'skills'): SlashCommand[] {
  if (!existsSync(dir)) return []
  const cmds: SlashCommand[] = []
  for (const rel of collectCommandFiles(dir, mode)) {
    const segments = rel.split('/')
    const packageName = mode === 'skills' && segments.length > 1 ? segments[0] : undefined
    const cmd = parseCommandFile(join(dir, rel), source, { packageName })
    if (cmd) cmds.push(cmd)
  }
  return cmds
}

function userDataPath(...segments: string[]): string {
  try {
    return join(app.getPath('userData'), ...segments)
  } catch {
    return ''
  }
}

function builtinResourcesPath(...segments: string[]): string {
  try {
    return findBundledResourceDir(
      currentBundledResourcesContext({ isPackaged: app.isPackaged, appPath: app.getAppPath() }),
      segments,
    )
  } catch {
    return findBundledResourceDir(currentBundledResourcesContext(), segments)
  }
}

/**
 * Загружает ВСЕ кастомные команды из всех источников.
 *
 * @param projectWorkdir — workdir текущего проекта (для проектных команд).
 *   Если undefined — проектные команды не загружаются.
 * @param builtinDir — переопределять только в тестах.
 */
export function loadAllCommands(projectWorkdir?: string, builtinDir?: string): SlashCommand[] {
  const classic: SlashCommand[] = []

  // 1. builtin — вшитые команды. В packed-приложении лежат в resources/commands.
  const builtinPath = builtinDir ?? builtinResourcesPath('commands')
  if (builtinPath && existsSync(builtinPath)) classic.push(...scanDir(builtinPath, 'builtin', 'classic'))

  // 2. user — глобальная папка пользователя.
  const userCommandsDir = userDataPath('commands')
  if (userCommandsDir) classic.push(...scanDir(userCommandsDir, 'user', 'classic'))

  // 3. project — .syntee/commands/ в workdir.
  if (projectWorkdir) classic.push(...scanDir(join(projectWorkdir, '.syntee', 'commands'), 'project', 'classic'))

  // Dedup классических команд по name: при совпадении остаётся более высокий
  // приоритет (project > user > builtin) — массив уже в порядке возрастания.
  const byName = new Map<string, SlashCommand>()
  for (const cmd of classic) byName.set(cmd.name, cmd)

  // Команды из пакетов скиллов: commands/**.md, Gemini .toml, Copilot *.prompt.md.
  const result = new Map<string, SlashCommand>(byName)
  const taken = new Set<string>([...SLASH_COMMANDS.map(c => c.name), ...byName.keys()])
  const skillRoots: Array<{ dir: string; source: SlashCommandSource }> = []
  const builtinSkills = builtinResourcesPath('skills')
  if (builtinSkills && existsSync(builtinSkills)) skillRoots.push({ dir: builtinSkills, source: 'builtin' })
  const userSkills = userDataPath('skills')
  if (userSkills) skillRoots.push({ dir: userSkills, source: 'user' })
  if (projectWorkdir) skillRoots.push({ dir: join(projectWorkdir, '.syntee', 'skills'), source: 'project' })

  for (const { dir, source } of skillRoots) {
    for (const cmd of scanDir(dir, source, 'skills')) {
      let name = cmd.name
      if (taken.has(name)) {
        const prefix = commandSlug(cmd.packageName ?? source)
        const qualified = prefix ? `${prefix}:${cmd.name}` : cmd.name
        name = qualified
        let suffix = 2
        while (taken.has(name)) name = `${qualified}-${suffix++}`
      }
      taken.add(name)
      result.set(name, { ...cmd, name, label: `/${name}` })
    }
  }

  return Array.from(result.values())
}

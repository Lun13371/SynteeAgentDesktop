/**
 * Снимок источников проекта для настроек (вкладка «Источники»).
 *
 * Только чтение: ничего не меняет и не запускает. Источники берутся из тех же
 * менеджеров, что использует агент (McpManager / SkillManager / CommandManager /
 * PluginManager) — второго независимого состояния не создаём.
 */

import { existsSync, statSync } from 'fs'
import { join } from 'path'
import { getProjectById } from '../db'
import { getMcpManager } from '../mcp/McpManager'
import { getSkillManager } from '../skills/skillManager'
import { getPluginManager } from '../plugins/pluginManager'
import { getCommandManager } from '../commands/commandManager'
import { PROJECT_INSTRUCTION_FILES } from '../../shared/projectInstructionFiles'
import type {
  ProjectCommandEntry,
  ProjectGlobalEntry,
  ProjectInstructionEntry,
  ProjectMcpServerEntry,
  ProjectMcpToolEntry,
  ProjectPluginEntry,
  ProjectSkillEntry,
  ProjectSourceRoot,
  ProjectSourcesSnapshot,
} from '../../shared/types/projectSources'
import { DEFAULT_PROJECT_SOURCES_TRUST } from '../../shared/types/projectSources'

/** Относительные пути источников внутри workdir. */
export const PROJECT_SOURCE_PATHS = {
  mcp: '.mcp.json',
  skills: '.syntee/skills',
  commands: '.syntee/commands',
  plugins: '.syntee/plugins',
} as const

function fileSize(path: string): number | undefined {
  try {
    const st = statSync(path)
    return st.isFile() ? st.size : undefined
  } catch {
    return undefined
  }
}

function sourceRoot(workdir: string, relPath: string): ProjectSourceRoot {
  const absPath = join(workdir, ...relPath.split('/'))
  return { relPath, absPath, exists: existsSync(absPath) }
}

/** Оценка токенов по размеру файла (≈ 4 байта на токен для ASCII/смешанного текста). */
function estimateTokens(size: number | undefined): number | undefined {
  return size === undefined ? undefined : Math.max(1, Math.round(size / 4))
}

function buildInstructions(
  workdir: string,
  contextFiles: string[],
  autoDiscover: boolean,
  disabledDiscoveryFiles: string[],
): ProjectInstructionEntry[] {
  const entries: ProjectInstructionEntry[] = []
  for (const relPath of PROJECT_INSTRUCTION_FILES) {
    const size = fileSize(join(workdir, ...relPath.split('/')))
    if (size === undefined) continue
    entries.push({
      relPath,
      origin: 'auto',
      enabled: autoDiscover && !disabledDiscoveryFiles.includes(relPath),
      exists: true,
      size,
      tokens: estimateTokens(size),
      active: autoDiscover && !disabledDiscoveryFiles.includes(relPath),
    })
  }
  for (const relPath of contextFiles) {
    // Стандартный файл, уже показанный выше как auto, не дублируем.
    if (PROJECT_INSTRUCTION_FILES.includes(relPath)) continue
    const size = fileSize(join(workdir, ...relPath.split('/')))
    entries.push({
      relPath,
      origin: 'custom',
      enabled: true,
      exists: size !== undefined,
      size,
      tokens: estimateTokens(size),
      active: size !== undefined,
    })
  }
  return entries
}

function buildMcpServers(workdir: string, projectId: string): ProjectMcpServerEntry[] {
  const all = getMcpManager().getAllServers({ projectWorkdir: workdir, projectId })
  return all
    .filter(s => s.source === 'project')
    .map(server => {
      const tools: ProjectMcpToolEntry[] = (server.tools ?? []).map(tool => {
        const state = server.toolStates?.[tool.name]
        return {
          fullName: tool.name,
          shortName: tool.shortName,
          enabled: state?.enabled ?? true,
          requireApproval: state?.requireApproval ?? true,
        }
      })
      const detail = server.transport === 'stdio'
        ? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')
        : (server.url ?? '')
      return {
        id: server.id,
        name: server.name,
        transport: server.transport,
        enabled: server.enabled,
        status: server.status,
        error: server.error,
        toolCount: tools.length,
        tools,
        detail,
      }
    })
}

function buildSkills(workdir: string, projectId: string): ProjectSkillEntry[] {
  const rows = getSkillManager().getAllWithState({ projectWorkdir: workdir, projectId })
  return rows
    .filter(s => s.source === 'project')
    .map(s => ({
      id: s.id,
      name: s.name,
      description: s.description,
      enabled: s.state.enabled,
      format: s.format,
      packageName: s.packageName,
      relPath: s.relativePath || s.name,
      state: s.state,
    }))
}

function buildCommands(workdir: string): ProjectCommandEntry[] {
  const mgr = getCommandManager()
  return mgr.loadProjectCommands(workdir).map(cmd => ({
    name: cmd.name,
    description: cmd.description,
    origin: cmd.packageName ? 'skill-package' : 'commands',
    enabled: mgr.isCommandEnabled(workdir, cmd.name),
    relPath: cmd.packageName ? `${cmd.packageName}/${cmd.name}` : undefined,
  }))
}

function buildPlugins(workdir: string, projectId: string): ProjectPluginEntry[] {
  const rows = getPluginManager().getAllWithState({ projectWorkdir: workdir, projectId })
  return rows
    .filter(p => p.source === 'project')
    .map(p => {
      const permissions = (p.manifest.permissions ?? []).map(String)
      return {
        id: p.id,
        name: p.manifest.name || p.id,
        version: p.manifest.version || '',
        description: p.manifest.description || '',
        enabled: p.state.enabled,
        status: p.status,
        error: p.error,
        requiresConsent: permissions.length > 0 && !p.state.consented,
        permissions,
        consented: p.state.consented === true,
      }
    })
}

function buildGlobals(workdir: string, projectId: string): ProjectSourcesSnapshot['globals'] {
  const mcp: ProjectGlobalEntry[] = []
  try {
    for (const server of getMcpManager().getAllServers({ projectWorkdir: workdir, projectId })) {
      if (server.source !== 'global') continue
      mcp.push({
        id: server.id,
        name: server.name,
        enabled: server.enabled,
        detail: server.status === 'connected'
          ? `${server.tools.length} инстр.`
          : server.status === 'error' ? 'ошибка' : 'не подключён',
      })
    }
  } catch { /* менеджер не инициализирован */ }

  const skills: ProjectGlobalEntry[] = []
  try {
    for (const s of getSkillManager().getAllWithState({ projectWorkdir: workdir, projectId })) {
      if (s.source === 'project') continue
      skills.push({
        id: s.id,
        name: s.name,
        enabled: s.state.enabled,
        detail: s.source === 'builtin' ? 'встроенный' : 'глобальный',
      })
    }
  } catch { /* менеджер не инициализирован */ }

  const plugins: ProjectGlobalEntry[] = []
  try {
    for (const p of getPluginManager().getAllWithState({ projectWorkdir: workdir, projectId })) {
      if (p.source === 'project') continue
      plugins.push({
        id: p.id,
        name: p.manifest.name || p.id,
        enabled: p.state.enabled,
        detail: p.status === 'running' ? 'запущен' : p.manifest.version ? `v${p.manifest.version}` : 'установлен',
      })
    }
  } catch { /* менеджер не инициализирован */ }

  return { mcp, skills, plugins }
}

/** Собирает полный снимок источников проекта. undefined — проект не найден. */
export function buildProjectSourcesSnapshot(projectId: string): ProjectSourcesSnapshot | undefined {
  const project = getProjectById(projectId)
  if (!project) return undefined
  const workdir = project.workdir
  const trust = project.sourcesTrust ?? { ...DEFAULT_PROJECT_SOURCES_TRUST }

  const safe = <T,>(fn: () => T, fallback: T): T => {
    try { return fn() } catch (e) {
      console.warn('[projectSources] snapshot part failed:', (e as Error).message)
      return fallback
    }
  }

  return {
    projectId,
    workdir,
    trust,
    instructions: {
      autoDiscover: project.autoDiscoverInstructions !== false,
      entries: safe(
        () => buildInstructions(
          workdir,
          project.contextFiles ?? [],
          project.autoDiscoverInstructions !== false,
          project.disabledDiscoveryFiles ?? [],
        ),
        [],
      ),
    },
    mcp: {
      root: sourceRoot(workdir, PROJECT_SOURCE_PATHS.mcp),
      servers: safe(() => buildMcpServers(workdir, projectId), []),
    },
    skills: {
      root: sourceRoot(workdir, PROJECT_SOURCE_PATHS.skills),
      items: safe(() => buildSkills(workdir, projectId), []),
    },
    commands: {
      root: sourceRoot(workdir, PROJECT_SOURCE_PATHS.commands),
      items: safe(() => buildCommands(workdir), []),
    },
    plugins: {
      root: sourceRoot(workdir, PROJECT_SOURCE_PATHS.plugins),
      items: safe(() => buildPlugins(workdir, projectId), []),
    },
    globals: safe(() => buildGlobals(workdir, projectId), { mcp: [], skills: [], plugins: [] }),
  }
}

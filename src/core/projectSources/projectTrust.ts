/**
 * Политика доверия к источникам проекта.
 *
 * Решает, что делать с НОВЫМИ источниками (MCP-серверы из .mcp.json, скиллы
 * из .syntee/skills, команды из .syntee/commands, плагины из .syntee/plugins),
 * появившимися в папке проекта уже после того, как проект наблюдался:
 *
 *   trust.<категория> = true  → новый источник используется автоматически
 *                               (как раньше: MCP/скиллы/команды включаются);
 *   trust.<категория> = false → новый источник регистрируется ВЫКЛЮЧЕННЫМ
 *                               и ждёт явного включения в настройках проекта.
 *
 * Отдельный реестр «известных» источников (electron-store, projectSourcesKnown)
 * нужен, чтобы отличить новый источник от старого: состояние в менеджерах
 * (mcpProjectState / skillsState / pluginsState) появляется только после первого
 * переключения и для старых проектов пустое — его нельзя использовать как
 * признак «новизны». Первый проход по проекту только заполняет реестр
 * (seeding) — существующие источники не трогаются и уведомлений не дают.
 */

import type Store from 'electron-store'
import { getProjectById } from '../db'
import { getMcpManager } from '../mcp/McpManager'
import { getSkillManager } from '../skills/skillManager'
import { getPluginManager } from '../plugins/pluginManager'
import { getCommandManager } from '../commands/commandManager'
import {
  DEFAULT_PROJECT_SOURCES_TRUST,
  type ProjectSourcesTrust,
  type ProjectSourceKind,
} from '../../shared/types/projectSources'

export interface FreshProjectSource {
  kind: ProjectSourceKind
  name: string
}

interface KnownSources {
  seeded: boolean
  mcp: string[]
  skills: string[]
  commands: string[]
  plugins: string[]
}

interface KnownRegistry {
  [projectId: string]: KnownSources
}

const KNOWN_KEY = 'projectSourcesKnown'

let _store: Store | null = null

export function initProjectTrust(store: Store): void {
  _store = store
}

/** Политика доверия проекта (из БД, с дефолтами для старых записей). */
export function getProjectTrust(projectId?: string): ProjectSourcesTrust {
  const project = projectId ? getProjectById(projectId) : undefined
  return project?.sourcesTrust ?? { ...DEFAULT_PROJECT_SOURCES_TRUST }
}

function readRegistry(): KnownRegistry {
  if (!_store) return {}
  return (_store.get(KNOWN_KEY) as KnownRegistry | undefined) ?? {}
}

function writeRegistry(registry: KnownRegistry): void {
  if (!_store) return
  _store.set(KNOWN_KEY, registry)
}

/** Ключ скилла для реестра: путь внутри .syntee/skills (стабильнее имени). */
function skillKey(skill: { relativePath?: string; filePath: string; name: string }): string {
  return skill.relativePath || skill.name || skill.filePath
}

/** Сбрасывает реестр известных источников проекта (напр. после перепривязки папки). */
export function resetProjectSourcesKnown(projectId: string): void {
  const registry = readRegistry()
  if (!(projectId in registry)) return
  delete registry[projectId]
  writeRegistry(registry)
}

/**
 * Обнаруживает новые источники проекта и применяет к ним политику доверия.
 * Возвращает список новых источников (для уведомления пользователя).
 *
 * Идемпотентна: повторный вызов без изменений в папке вернёт пустой список.
 */
export async function applyProjectTrustPolicy(projectId: string, workdir: string): Promise<FreshProjectSource[]> {
  if (!workdir) return []
  const trust = getProjectTrust(projectId)
  const registry = readRegistry()
  const known: KnownSources = registry[projectId] ?? { seeded: false, mcp: [], skills: [], commands: [], plugins: [] }
  const seeded = known.seeded

  const fresh: FreshProjectSource[] = []
  const nextKnown: KnownSources = { seeded: true, mcp: [], skills: [], commands: [], plugins: [] }

  // ── MCP: {workdir}/.mcp.json ─────────────────────────────────────────
  try {
    const mgr = getMcpManager()
    const servers = mgr.getAllServers({ projectWorkdir: workdir, projectId }).filter(s => s.source === 'project')
    nextKnown.mcp = servers.map(s => s.name)
    if (seeded) {
      const knownSet = new Set(known.mcp)
      for (const server of servers) {
        if (knownSet.has(server.name)) continue
        fresh.push({ kind: 'mcp', name: server.name })
        // trust ON → сервер и так включён по умолчанию (явное состояние не пишем);
        // trust OFF → фиксируем выключенное состояние, чтобы он не подключился.
        if (!trust.mcp) mgr.setServerEnabled(server, false)
      }
    }
  } catch (e) {
    nextKnown.mcp = known.mcp
    console.warn('[projectTrust] mcp scan failed:', (e as Error).message)
  }

  // ── Skills: {workdir}/.syntee/skills ─────────────────────────────────
  try {
    const mgr = getSkillManager()
    const projectSkills = mgr.getAllWithState({ projectWorkdir: workdir, projectId }).filter(s => s.source === 'project')
    nextKnown.skills = projectSkills.map(skillKey)
    const freshKeys = new Set<string>()
    if (seeded) {
      const knownSet = new Set(known.skills)
      for (const skill of projectSkills) {
        const key = skillKey(skill)
        if (knownSet.has(key)) continue
        freshKeys.add(key)
        fresh.push({ kind: 'skills', name: skill.name })
      }
    }
    // Регистрируем скиллы, для которых ещё нет состояния: новые — по политике
    // доверия, уже существующие (первый проход) — как раньше, включёнными.
    mgr.autoEnableProjectSkills(projectId, workdir, skill => {
      const key = skillKey(skill)
      return freshKeys.has(key) ? trust.skills : true
    })
  } catch (e) {
    nextKnown.skills = known.skills
    console.warn('[projectTrust] skills scan failed:', (e as Error).message)
  }

  // ── Commands: {workdir}/.syntee/commands (+ команды пакетов скиллов) ──
  try {
    const mgr = getCommandManager()
    const discovered = mgr.loadProjectCommands(workdir).map(c => c.name)
    nextKnown.commands = discovered
    if (seeded) {
      const knownSet = new Set(known.commands)
      for (const name of discovered) {
        if (knownSet.has(name)) continue
        fresh.push({ kind: 'commands', name })
        // trust ON → команда остаётся доступной; OFF → выключаем до явного включения.
        if (!trust.commands) mgr.setCommandEnabled(workdir, name, false)
      }
    }
  } catch (e) {
    nextKnown.commands = known.commands
    console.warn('[projectTrust] commands scan failed:', (e as Error).message)
  }

  // ── Plugins: {workdir}/.syntee/plugins ───────────────────────────────
  try {
    const mgr = getPluginManager()
    const plugins = mgr.getAllWithState({ projectWorkdir: workdir, projectId }).filter(p => p.source === 'project')
    nextKnown.plugins = plugins.map(p => p.id)
    if (seeded) {
      const knownSet = new Set(known.plugins)
      for (const plugin of plugins) {
        if (knownSet.has(plugin.id)) continue
        fresh.push({ kind: 'plugins', name: plugin.manifest.name || plugin.id })
        const scope = { type: 'projects' as const, projectIds: [projectId] }
        // Регистрируем состояние (по умолчанию выключен) — чтобы плагин не
        // считался новым на каждом следующем скане.
        mgr.setState(plugin.id, { ...mgr.getState(plugin.id), enabled: false, scope })
        if (!trust.plugins) continue
        try {
          await mgr.setEnabled(plugin.id, true, workdir, projectId)
        } catch (e) {
          // Плагин с permissions требует подтверждения прав — остаётся выключенным.
          mgr.setState(plugin.id, { ...mgr.getState(plugin.id), enabled: false, scope })
          console.warn('[projectTrust] plugin auto-enable skipped:', plugin.id, (e as Error).message)
        }
      }
    }
  } catch (e) {
    nextKnown.plugins = known.plugins
    console.warn('[projectTrust] plugins scan failed:', (e as Error).message)
  }

  registry[projectId] = nextKnown
  writeRegistry(registry)

  return fresh
}

/** Была ли эта функция уже знакома с проектом (реестр заполнен). */
export function isProjectSourcesSeeded(projectId: string): boolean {
  return readRegistry()[projectId]?.seeded === true
}

/** Экспорт для тестов/диагностики: снимок реестра. */
export function getProjectSourcesKnown(projectId: string): KnownSources | undefined {
  return readRegistry()[projectId]
}

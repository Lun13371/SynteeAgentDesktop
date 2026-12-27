import * as path from 'path'
import { app } from 'electron'
import { getAllProjects, getChatWorkdirContext } from '../../core/db'
import {
  formatCatalogSearch,
  summarizeCatalog,
  type CatalogEntry,
} from '../../core/extensions/catalog'
import { isExtensionGranted } from '../../core/extensions/grants'
import { canLoad, needsApproval, resolvePolicy, type ExtensionPolicy } from '../../core/extensions/policy'
import { log } from '../../core/logger'
import { getMcpManager } from '../../core/mcp/McpManager'
import { getPluginManager } from '../../core/plugins/pluginManager'
import { getSkillInstructions } from '../../core/skills/skillInstructions'
import { getSkillManager } from '../../core/skills/skillManager'
import { formatSkillSearch } from '../../core/skills/skillSearch'
import { isModelInvocable } from '../../shared/skillInvocation'
import { buildInstallPathsReference } from '../../core/prompts/sections/mcpSection'
import type { Skill, SkillState } from '../../shared/types'

type ExtensionListOptions = {
  scope?: string
  query?: string
  offset?: number
  limit?: number
}
type ExtensionContext = { projectWorkdir?: string; projectId?: string }
type WorkerMessage = Record<string, unknown>
type SkillWithState = Skill & { state: SkillState }

/** Resolve against the owning chat, never the synthetic ID from a subagent worker. */
export function extensionToolReply(chatId: string, message: WorkerMessage): WorkerMessage {
  const { type, replyId } = message
  const reply = { type: `${type}_reply`, replyId }
  try {
    if (type === 'list_extensions') {
      return { ...reply, report: buildExtensionsReport(chatId, message.options as ExtensionListOptions | undefined) }
    }
    if (type === 'get_skill' && typeof message.skillName === 'string') {
      const section = typeof message.section === 'string' && message.section.trim() ? message.section.trim() : undefined
      return { ...reply, instructions: readSkill(chatId, message.skillName, section) }
    }
    return { ...reply, error: 'Invalid extension tool request' }
  } catch (error) {
    return { ...reply, error: error instanceof Error ? error.message : String(error) }
  }
}

function resolveExtensionContext(chatId: string): ExtensionContext {
  const { workdir } = getChatWorkdirContext(chatId)
  const projectId = workdir ? getAllProjects().find(p => path.resolve(p.workdir) === path.resolve(workdir))?.id : undefined
  return { projectWorkdir: workdir, projectId }
}

/** §extensions-policy: включённое — auto/always, выключенное — ask (по запросу). */
function skillPolicy(skill: SkillWithState): ExtensionPolicy {
  return resolvePolicy({ enabled: !!skill.state?.enabled, always: skill.source === 'builtin' })
}

/**
 * §extensions-catalog: единый снимок всех расширений чата с политикой доступа.
 * Инструкции скиллов, схемы тулов и env сюда НЕ попадают — только то, по чему
 * можно искать и что не жалко показать модели.
 */
export function collectExtensionCatalog(context: ExtensionContext, chatId?: string): CatalogEntry[] {
  const entries: CatalogEntry[] = []
  // Подтверждённое в этом чате расширение снова доступно напрямую.
  const effective = (kind: 'skill' | 'mcp' | 'plugin', id: string, policy: ExtensionPolicy): ExtensionPolicy =>
    needsApproval(policy) && isExtensionGranted(chatId, kind, id) ? 'auto' : policy

  try {
    for (const skill of getSkillManager().getAllWithState(context)) {
      // manual-only скиллы (disable-model-invocation) агент вызывать не должен:
      // они доступны пользователю как /команды и в каталог модели не попадают.
      if (!isModelInvocable(skill, skill.state)) continue
      entries.push({
        kind: 'skill',
        id: skill.id,
        name: skill.name,
        summary: (skill.description ?? '').replace(/\s+/g, ' ').trim(),
        policy: effective('skill', skill.id, skillPolicy(skill)),
        source: skill.source,
        keywords: [skill.packageName ?? '', skill.format ?? '', 'skill'].filter(Boolean),
      })
    }
  } catch (e) {
    log('[extensions] skills:', (e as Error).message)
  }

  try {
    const manager = getMcpManager()
    for (const server of manager.getAllServers(context)) {
      if (!manager.isScopeApplicable(server.scope, context.projectId)) continue
      entries.push({
        kind: 'mcp',
        id: server.id,
        name: server.name,
        summary: server.error
          ? `error: ${server.error.replace(/\s+/g, ' ').trim()}`
          : `${server.transport} server from ${server.source}`,
        policy: effective('mcp', server.id, resolvePolicy({
          enabled: server.enabled,
          always: server.source === 'global',
        })),
        source: server.source,
        status: server.status,
        tools: server.tools.map(tool => tool.shortName),
        keywords: [server.transport, 'mcp'],
      })
    }
  } catch (e) {
    log('[extensions] mcp:', (e as Error).message)
  }

  try {
    for (const plugin of getPluginManager().getAllWithState(context)) {
      const manifest = plugin.manifest
      entries.push({
        kind: 'plugin',
        id: plugin.id,
        name: manifest.name,
        summary: (manifest.promptDescription ?? manifest.description ?? '').replace(/\s+/g, ' ').trim(),
        policy: effective('plugin', plugin.id, resolvePolicy({
          enabled: !!plugin.state?.enabled,
          always: plugin.source === 'global',
        })),
        source: plugin.source,
        status: plugin.error ? 'error' : plugin.status,
        tools: plugin.tools.map(tool => tool.shortName),
        keywords: ['plugin', ...(manifest.permissions ?? [])],
      })
    }
  } catch (e) {
    log('[extensions] plugins:', (e as Error).message)
  }

  return entries
}

/**
 * list_extensions — поиск по каталогу, а не дамп. `scope="installation"` отдаёт
 * справку по установке, `skills` — прежний построчный поиск по скиллам,
 * всё остальное — каталог с фильтром по виду и страницей.
 */
function buildExtensionsReport(chatId: string, options?: ExtensionListOptions): string {
  const context = resolveExtensionContext(chatId)
  if (options?.scope === 'installation') {
    let skillsDir = ''
    let pluginsDir = ''
    try { skillsDir = path.join(app.getPath('userData'), 'skills') } catch { /* app may be unavailable */ }
    try { pluginsDir = path.join(app.getPath('userData'), 'plugins') } catch { /* app may be unavailable */ }
    return buildInstallPathsReference(context.projectWorkdir, skillsDir, pluginsDir)
  }
  if (options?.scope === 'skills') return buildSkillsReport(context, options)

  const entries = collectExtensionCatalog(context, chatId)
  const query = (options?.query ?? '').slice(0, 200)
  const kind = options?.scope === 'mcp' ? 'mcp'
    : options?.scope === 'plugins' || options?.scope === 'plugin' ? 'plugin'
    : undefined
  if (!query && !kind) return summarizeCatalog(entries)
  return formatCatalogSearch(entries, query, {
    kind,
    offset: options?.offset,
    limit: options?.limit,
  })
}

/** Построчный поиск по скиллам (пагинация по offset) — совместимый путь. */
function buildSkillsReport(context: ExtensionContext, options: ExtensionListOptions): string {
  const skills = getSkillManager().getAllWithState(context)
    .filter(skill => isModelInvocable(skill, skill.state))
  const searchable = skills.map(skill => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    state: { enabled: !needsApproval(skillPolicy(skill)) },
  }))
  const report = formatSkillSearch(searchable, (options.query ?? '').slice(0, 200), options.offset ?? 0)
  const askCount = searchable.filter(skill => !skill.state.enabled).length
  if (!askCount) return report
  return `${report}\n${askCount} ${askCount === 1 ? 'skill is' : 'skills are'} switched off in settings and marked inactive; they stay loadable through request_access (capability "skill", id from the list).`
}

/**
 * get_skill: выключенный скилл не отдаётся молча — агент получает адресный
 * ответ «нужен request_access», а подтверждённый в чате скилл читается.
 */
function readSkill(chatId: string, nameOrId: string, section?: string): string {
  const context = resolveExtensionContext(chatId)
  const all = getSkillManager().getAllWithState(context)
  const byId = all.find(skill => skill.id === nameOrId)
  const rawMatches = byId ? [byId] : all.filter(skill => skill.name === nameOrId)
  if (!rawMatches.length) {
    return `Скилл "${nameOrId}" не найден. Найди подходящий через list_extensions({ query: "…" }).`
  }
  const matches = rawMatches.filter(skill => isModelInvocable(skill, skill.state))
  if (!matches.length) {
    return `Скилл «${rawMatches[0].name}» вызывается только вручную пользователем (disable-model-invocation) и недоступен агенту. Попроси пользователя вызвать его слеш-командой.`
  }
  const allowed = matches.filter(skill => canLoad(skillPolicy(skill), isExtensionGranted(chatId, 'skill', skill.id)))
  if (!allowed.length) {
    const target = matches[0]
    return `Скилл «${target.name}» выключен в настройках и требует подтверждения пользователя. Если он нужен для задачи, вызови request_access с capability="skill" и id="${target.id}", коротко объясни причину в reason — и после согласия повтори get_skill.`
  }
  return getSkillInstructions(allowed, nameOrId, section)
}

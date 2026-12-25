import * as path from 'path'
import { app } from 'electron'
import { getAllProjects, getChatWorkdirContext } from '../../core/db'
import { log } from '../../core/logger'
import { getMcpManager } from '../../core/mcp/McpManager'
import { getPluginManager } from '../../core/plugins/pluginManager'
import { getSkillInstructions } from '../../core/skills/skillInstructions'
import { getSkillManager } from '../../core/skills/skillManager'
import { formatSkillSearch } from '../../core/skills/skillSearch'
import { buildInstallPathsReference } from '../../core/prompts/sections/mcpSection'

type ExtensionListOptions = { scope?: string; query?: string; offset?: number }
type WorkerMessage = Record<string, unknown>

/** Resolve against the owning chat, never the synthetic ID from a subagent worker. */
export function extensionToolReply(chatId: string, message: WorkerMessage): WorkerMessage {
  const { type, replyId } = message
  const reply = { type: `${type}_reply`, replyId }
  try {
    if (type === 'list_extensions') {
      return { ...reply, report: buildExtensionsReport(chatId, message.options as ExtensionListOptions | undefined) }
    }
    if (type === 'get_skill' && typeof message.skillName === 'string') {
      const skills = getSkillManager().getAllWithState(resolveExtensionContext(chatId))
      return { ...reply, instructions: getSkillInstructions(skills, message.skillName) }
    }
    return { ...reply, error: 'Invalid extension tool request' }
  } catch (error) {
    return { ...reply, error: error instanceof Error ? error.message : String(error) }
  }
}

function resolveExtensionContext(chatId: string) {
  const { workdir } = getChatWorkdirContext(chatId)
  const projectId = workdir ? getAllProjects().find(p => path.resolve(p.workdir) === path.resolve(workdir))?.id : undefined
  return { projectWorkdir: workdir, projectId }
}

/**
 * Строит текстовый отчёт об установленных расширениях для агента
 * (тул list_extensions). Включает MCP-серверы (статус, тулы) и skills.
 */
function buildExtensionsReport(chatId: string, options?: ExtensionListOptions): string {
    if (options?.scope === 'installation') {
      let skillsDir = ''
      let pluginsDir = ''
      try { skillsDir = path.join(app.getPath('userData'), 'skills') } catch { /* app may be unavailable */ }
      try { pluginsDir = path.join(app.getPath('userData'), 'plugins') } catch { /* app may be unavailable */ }
      return buildInstallPathsReference(getChatWorkdirContext(chatId)?.workdir, skillsDir, pluginsDir)
    }
    if (options?.scope === 'skills') {
      const skills = getSkillManager().getAllWithState(resolveExtensionContext(chatId))
      return formatSkillSearch(skills, options.query, options.offset)
    }
    const lines: string[] = []

    // MCP-серверы
    try {
      const mgr = getMcpManager()
      const context = resolveExtensionContext(chatId)
      const servers = mgr.getAllServers(context)
        .filter(s => s.enabled && mgr.isScopeApplicable(s.scope, context.projectId))
      lines.push('## MCP-серверы')
      if (servers.length === 0) {
        lines.push('MCP-серверы не установлены.')
      } else {
        for (const srv of servers) {
          const statusIcon = srv.status === 'connected' ? '✓' : srv.status === 'connecting' ? '⏳' : srv.status === 'error' ? '✗' : '○'
          lines.push(`- ${statusIcon} **${srv.name}** (${srv.status})${srv.enabled ? '' : ' [отключён]'}${srv.source === 'global' ? '' : ' [проект]'}`)
          if (srv.error) lines.push(`  Ошибка: ${srv.error.slice(0, 200)}`)
          if (srv.tools.length > 0) {
            lines.push(`  Тулы: ${srv.tools.map(t => t.shortName).join(', ')}`)
          } else if (srv.status === 'connected') {
            lines.push('  Тулы: (нет)')
          }
        }
      }
    } catch (e) {
      const msg = (e as Error).message
      log('[list_extensions] MCP error:', msg)
      lines.push('## MCP-серверы')
      lines.push(`MCP недоступен: ${msg}`)
    }

    // Skills
    lines.push('')
    lines.push('## Skills')
    lines.push('Skills — инструкции для подходящих задач. Сначала вызови get_skill(name или точный id), затем следуй инструкциям. Папки содержат вложенные скиллы и связанные материалы; get_skill возвращает базовую папку для относительных ссылок.')
    try {
      // Показываем ВСЕ skills с состоянием — не только активные.
      const allSkills = getSkillManager().getAllWithState(resolveExtensionContext(chatId))
      if (allSkills.length === 0) {
        lines.push('Скиллы не установлены. Создайте .md-файл в .syntee/skills/ проекта или userData/skills/.')
      } else {
        const active = allSkills.filter(s => s.state.enabled)
        const inactive = allSkills.filter(s => !s.state.enabled)
        if (active.length > 0) {
          lines.push(`Активные (${active.length}):`)
          for (const s of active) {
            lines.push(`- **${s.name}** [${s.source}] (id: ${s.id}; путь: ${s.relativePath ?? s.filePath}): ${s.description || '(без описания)'}`)
          }
        }
        if (inactive.length > 0) {
          lines.push(`Неактивные (${inactive.length}, можно включить в Настройки → Расширения):`)
          for (const s of inactive) {
            lines.push(`- ${s.name} [${s.source}] (id: ${s.id}; путь: ${s.relativePath ?? s.filePath}): ${s.description || '(без описания)'}`)
          }
        }
      }
    } catch (e) {
      const msg = (e as Error).message
      log('[list_extensions] Skills error:', msg)
      lines.push(`Ошибка загрузки скиллов: ${msg}`)
    }

    // Plugins
    lines.push('')
    lines.push('## Плагины')
    lines.push('Плагины — локальные расширения с кодом (utilityProcess). Их тулы имеют формат plugin__{pluginId}__{toolName} и вызываются как обычные тулы.')
    try {
      const allPlugins = getPluginManager().getAllWithState(resolveExtensionContext(chatId))
      if (allPlugins.length === 0) {
        lines.push('Плагины не установлены. Папка плагина: plugin.json + entry (см. секцию Where to install extensions).')
      } else {
        for (const p of allPlugins) {
          const statusIcon = p.status === 'running' ? '✓' : p.status === 'error' ? '✗' : '○'
          lines.push(`- ${statusIcon} **${p.manifest.name}** (id: ${p.id}, v${p.manifest.version}, ${p.status})${p.state.enabled ? '' : ' [отключён]'}${p.source === 'global' ? '' : ' [проект]'}`)
          if (p.error) lines.push(`  Ошибка: ${p.error.slice(0, 200)}`)
          if (p.manifest.description) lines.push(`  ${p.manifest.description}`)
          if (p.tools.length > 0) {
            lines.push(`  Тулы: ${p.tools.map(t => t.shortName).join(', ')}`)
          }
          if (p.manifest.permissions?.length) {
            lines.push(`  Права: ${p.manifest.permissions.join(', ')}`)
          }
        }
      }
    } catch (e) {
      const msg = (e as Error).message
      log('[list_extensions] Plugins error:', msg)
      lines.push(`Ошибка загрузки плагинов: ${msg}`)
    }

    return lines.join('\n')
}

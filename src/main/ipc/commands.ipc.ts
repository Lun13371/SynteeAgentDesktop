/**
 * IPC для кастомных slash-команд.
 *
 *   commands:list  — список команд для UI: файловые (.md/.toml/.prompt.md),
 *                    команды плагинов и автоматические команды скиллов
 *                    (builtin из SLASH_COMMANDS renderer добавляет сам).
 *                    Параметр: { projectWorkdir?: string, chatId?: string }.
 *   commands:reload — сброс кэша (после правки .md-файлов или установки скиллов).
 *   commands:setEnabled — включить/выключить отдельную ПРОЕКТНУЮ команду
 *                    (состояние в commandsProjectState по workdir проекта).
 */
import { ipcMain, BrowserWindow } from 'electron'
import { getCommandManager } from '../../core/commands/commandManager'
import { getPluginManager } from '../../core/plugins/pluginManager'
import { getSkillManager } from '../../core/skills/skillManager'
import { getAllProjects, getChatWorkdirContext, getProjectById } from '../../core/db'
import { SLASH_COMMANDS } from '../../shared/slashCommands'
import type { SlashCommand } from '../../shared/slashCommands'
import { buildSkillCommands } from '../../shared/skillCommands'

/**
 * Стрипает функции из команды перед отправкой через IPC (structured clone
 * не переносит функции). systemPrompt восстанавливается в renderer через
 * hydrateCommands() из promptTemplate + hasArgsPlaceholder.
 */
function stripForIPC(cmd: SlashCommand): Omit<SlashCommand, 'systemPrompt'> {
  const { systemPrompt, ...rest } = cmd
  void systemPrompt
  return rest
}

export function registerCommandsIPC(): void {
  ipcMain.handle('commands:list', (_, params?: { projectWorkdir?: string; chatId?: string }) => {
    try {
      const custom = getCommandManager().getAllForUI({ projectWorkdir: params?.projectWorkdir })
      // Команды плагинов (registerCommand) — из запущенных плагинов.
      // chatId надёжнее projectWorkdir: резолвит проект из БД.
      let pluginCommands: SlashCommand[] = []
      let projectWorkdir = params?.projectWorkdir
      let projectId: string | undefined
      try {
        if (!projectWorkdir && params?.chatId) {
          const ctx = getChatWorkdirContext(params.chatId)
          if (ctx.workdir) {
            projectWorkdir = ctx.workdir
            projectId = getAllProjects().find(p => p.workdir === ctx.workdir)?.id
          }
        } else if (projectWorkdir) {
          projectId = getAllProjects().find(p => p.workdir === projectWorkdir)?.id
        }
        pluginCommands = getPluginManager().getCommandsForUI({ projectWorkdir, projectId })
      } catch {
        // Плагины недоступны — работаем без них.
      }

      // Автоматические команды скиллов: включённые user-invocable скиллы
      // (режим both/manual). Имена не пересекаются с системными, файловыми
      // и плагинными командами — конфликты получают namespace пакета.
      let skillCommands: SlashCommand[] = []
      try {
        const skills = getSkillManager().getUserInvocableSkills({ projectWorkdir, projectId })
        const reservedNames = [
          ...SLASH_COMMANDS.map(cmd => cmd.name),
          ...custom.map(cmd => cmd.name),
          ...pluginCommands.map(cmd => cmd.name),
        ]
        skillCommands = buildSkillCommands(skills, { reservedNames })
      } catch (e) {
        console.error('[commands:list] skills:', (e as Error).message)
      }

      return [...custom, ...pluginCommands, ...skillCommands].map(stripForIPC)
    } catch (e) {
      console.error('[commands:list] error:', (e as Error).message)
      return []
    }
  })

  ipcMain.handle('commands:reload', () => {
    try {
      getCommandManager().invalidate()
      return true
    } catch (e) {
      console.error('[commands:reload] error:', (e as Error).message)
      return false
    }
  })

  // Включение/выключение проектной команды. Команда существует только внутри
  // папки проекта, поэтому состояние пишется по workdir (резолвим из projectId).
  // После изменения шлём skills:updated — слеш-меню перечитает список команд.
  ipcMain.handle('commands:setEnabled', (_, params: {
    projectId?: string
    projectWorkdir?: string
    name: string
    enabled: boolean
  }) => {
    try {
      const workdir = params.projectWorkdir || (params.projectId ? getProjectById(params.projectId)?.workdir : undefined)
      if (!workdir) return { ok: false, error: 'Проект не найден' }
      const name = (params.name ?? '').trim()
      if (!name) return { ok: false, error: 'Не указано имя команды' }
      getCommandManager().setCommandEnabled(workdir, name, params.enabled !== false)
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('skills:updated', {})
      }
      return { ok: true, name, enabled: params.enabled !== false }
    } catch (e) {
      console.error('[commands:setEnabled] error:', (e as Error).message)
      return { ok: false, error: (e as Error).message }
    }
  })
}

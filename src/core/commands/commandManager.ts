/**
 * CommandManager — синглтон в main-процессе.
 *
 * Отвечает за:
 *   - загрузку всех кастомных slash-команд (builtin-pkg + user + project)
 *   - per-command состояние проектных команд (включена/выключена)
 *   - селекцию команд для UI (объединение с builtin из SLASH_COMMANDS
 *     происходит в renderer через filterCommands/builtin+custom)
 *
 * Состояние проектных команд хранится в electron-store (ключ
 * commandsProjectState): { [workdirLower]: { disabled: string[] } }.
 * Проектная команда существует только в контексте папки проекта, поэтому
 * ключ — workdir. Что считать «новой» командой, решает политика доверия
 * проекта (core/projectSources/projectTrust.ts) — она и вызывает
 * setCommandEnabled для новых команд.
 */

import type Store from 'electron-store'
import { loadAllCommands } from './commandLoader'
import type { SlashCommand } from '../../shared/slashCommands'

interface ProjectCommandState {
  /** Имена команд, выключенных пользователем (или политикой доверия). */
  disabled: string[]
}

type StateMap = Record<string, ProjectCommandState>

export class CommandManager {
  /** workdir → cached custom commands. Инвалидируется по mtime папки. */
  private projectCache = new Map<string, { mtimeMs: number; commands: SlashCommand[] }>()
  /** Глобальные (builtin-pkg + user) — кэшируем один раз. */
  private globalCommands: SlashCommand[] | null = null

  constructor(private store?: Store) {}

  /** Сбросить весь кэш — вызывается при явной перезагрузке из UI. */
  invalidate(): void {
    this.globalCommands = null
    this.projectCache.clear()
  }

  // ── Состояние проектных команд ────────────────────────────────────────

  private stateKey(workdir: string): string {
    return workdir.toLowerCase()
  }

  private readStates(): StateMap {
    if (!this.store) return {}
    return (this.store.get('commandsProjectState') as StateMap | undefined) ?? {}
  }

  private writeStates(map: StateMap): void {
    if (!this.store) return
    this.store.set('commandsProjectState', map)
  }

  /** Выключенные проектные команды папки. */
  getDisabledCommands(workdir: string): string[] {
    return this.readStates()[this.stateKey(workdir)]?.disabled ?? []
  }

  /** Выключена ли проектная команда для этой папки. */
  isCommandEnabled(workdir: string, name: string): boolean {
    return !this.getDisabledCommands(workdir).includes(name)
  }

  /** Включает/выключает отдельную проектную команду. */
  setCommandEnabled(workdir: string, name: string, enabled: boolean): void {
    if (!this.store) return
    const map = this.readStates()
    const key = this.stateKey(workdir)
    const current = map[key] ?? { disabled: [] }
    const disabled = enabled
      ? current.disabled.filter(n => n !== name)
      : Array.from(new Set([...current.disabled, name]))
    map[key] = { disabled }
    this.writeStates(map)
  }

  // ── Загрузка команд ───────────────────────────────────────────────────

  /** Проектные команды папки без учёта состояния (то, что реально лежит на диске). */
  loadProjectCommands(projectWorkdir: string): SlashCommand[] {
    // Простая инвалидация: проверяем .syntee/commands/ каждый раз.
    // Файлов немного, парсинг дешёвый — без mtime-трекинга на уровне файла.
    return loadAllCommands(projectWorkdir).filter(c => c.source === 'project')
  }

  /**
   * Загружает все кастомные команды: глобальные + проектные для workdir.
   * Возвращает только custom-команды — builtin из SLASH_COMMANDS renderer
   * добавляет сам через filterCommands(builtin + custom).
   * Выключенные пользователем проектные команды отфильтрованы.
   */
  loadCommands(projectWorkdir?: string): SlashCommand[] {
    if (this.globalCommands === null) {
      this.globalCommands = loadAllCommands(undefined)
    }
    let projectCommands: SlashCommand[] = []
    if (projectWorkdir) {
      projectCommands = this.loadProjectCommands(projectWorkdir).filter(c => this.isCommandEnabled(projectWorkdir, c.name))
    }
    return [...this.globalCommands, ...projectCommands]
  }

  /**
   * Возвращает все кастомные команды для UI. projectWorkdir — чтобы включить
   * проектные команды в список.
   */
  getAllForUI(opts: { projectWorkdir?: string } = {}): SlashCommand[] {
    return this.loadCommands(opts.projectWorkdir)
  }
}

// Синглтон создаётся в main-процессе при инициализации (см. main/index.ts).
let commandManagerInstance: CommandManager | null = null

export function initCommandManager(store?: Store): CommandManager {
  commandManagerInstance = new CommandManager(store)
  return commandManagerInstance
}

export function getCommandManager(): CommandManager {
  if (!commandManagerInstance) {
    throw new Error('CommandManager не инициализирован. Вызови initCommandManager() в main.')
  }
  return commandManagerInstance
}

// ── Источники проекта ──────────────────────────────────────────────────
// Единое описание всего, что Syntee берёт из папки проекта: инструкции,
// MCP-серверы, скиллы, команды и плагины. Используется настройками проекта
// (вкладка «Источники») и уведомлениями о новых источниках.

import type { McpConnectionStatus, McpTransport } from './mcp'
import type { SkillFormat, SkillState } from './skill'

/** Категории источников проекта. */
export type ProjectSourceKind = 'instructions' | 'mcp' | 'skills' | 'commands' | 'plugins'

/**
 * Политика доверия к проекту: «автоматически использовать новые источники».
 * Применяется только к НОВЫМ источникам, появившимся после того, как проект
 * уже наблюдался. Отключённая категория → новые источники приходят выключенными
 * и ждут явного включения пользователем.
 */
export interface ProjectSourcesTrust {
  mcp: boolean
  skills: boolean
  commands: boolean
  plugins: boolean
  /** Показывать уведомление, когда в проекте появились новые источники. */
  notify: boolean
}

/** Дефолт совпадает с текущим поведением: MCP/скиллы/команды активны, плагины — opt-in. */
export const DEFAULT_PROJECT_SOURCES_TRUST: Readonly<ProjectSourcesTrust> = {
  mcp: true,
  skills: true,
  commands: true,
  plugins: false,
  notify: true,
}

/** Приводит произвольное значение из БД к валидной политике доверия. */
export function normalizeProjectSourcesTrust(value: unknown): ProjectSourcesTrust {
  const src = (value && typeof value === 'object' ? value : {}) as Partial<ProjectSourcesTrust>
  return {
    mcp: typeof src.mcp === 'boolean' ? src.mcp : DEFAULT_PROJECT_SOURCES_TRUST.mcp,
    skills: typeof src.skills === 'boolean' ? src.skills : DEFAULT_PROJECT_SOURCES_TRUST.skills,
    commands: typeof src.commands === 'boolean' ? src.commands : DEFAULT_PROJECT_SOURCES_TRUST.commands,
    plugins: typeof src.plugins === 'boolean' ? src.plugins : DEFAULT_PROJECT_SOURCES_TRUST.plugins,
    notify: typeof src.notify === 'boolean' ? src.notify : DEFAULT_PROJECT_SOURCES_TRUST.notify,
  }
}

/** Инструкция/контекстный файл из папки проекта. */
export interface ProjectInstructionEntry {
  relPath: string
  /** auto — найден авто-дискавери; custom — добавлен вручную в настройках. */
  origin: 'auto' | 'custom'
  /** Участвует ли файл в системном промпте. */
  enabled: boolean
  exists: boolean
  size?: number
  /** Оценка токенов (≈ chars / 4). */
  tokens?: number
  /** Попадает ли в промпт при текущих настройках. */
  active: boolean
}

/** Инструмент проектного MCP-сервера. */
export interface ProjectMcpToolEntry {
  fullName: string
  shortName: string
  enabled: boolean
  requireApproval: boolean
}

/** Проектный MCP-сервер из {workdir}/.mcp.json. */
export interface ProjectMcpServerEntry {
  id: string
  name: string
  transport: McpTransport
  enabled: boolean
  status: McpConnectionStatus
  error?: string
  toolCount: number
  tools: ProjectMcpToolEntry[]
  /** Команда или URL для отображения. */
  detail: string
}

/** Проектный скилл из {workdir}/.syntee/skills/. */
export interface ProjectSkillEntry {
  id: string
  name: string
  description: string
  enabled: boolean
  format?: SkillFormat
  packageName?: string
  relPath: string
  /** Полное состояние скилла (scope/invocation) — чтобы переключатель не терял настройки. */
  state: SkillState
}

/** Проектная slash-команда. */
export interface ProjectCommandEntry {
  /** Имя без слэша. */
  name: string
  description: string
  /** 'commands' — из .syntee/commands/, 'skill-package' — команда пакета скиллов. */
  origin: 'commands' | 'skill-package'
  enabled: boolean
  relPath?: string
}

/** Проектный плагин из {workdir}/.syntee/plugins/. */
export interface ProjectPluginEntry {
  id: string
  name: string
  version: string
  description: string
  enabled: boolean
  status: string
  error?: string
  /** Требует подтверждения прав (permissions) перед включением. */
  requiresConsent: boolean
  permissions: string[]
  /** Пользователь уже подтвердил права плагина. */
  consented: boolean
}

/** Глобальный источник, доступный проекту (вторая вкладка «Доступно проекту»). */
export interface ProjectGlobalEntry {
  id: string
  name: string
  enabled: boolean
  detail: string
}

/** Файл/папка, из которой загружается категория. */
export interface ProjectSourceRoot {
  relPath: string
  /** Абсолютный путь — для кнопки «показать в папке». */
  absPath: string
  exists: boolean
}

/** Полный снимок источников проекта для UI настроек. */
export interface ProjectSourcesSnapshot {
  projectId: string
  workdir: string
  trust: ProjectSourcesTrust
  instructions: {
    autoDiscover: boolean
    entries: ProjectInstructionEntry[]
  }
  mcp: {
    root: ProjectSourceRoot
    servers: ProjectMcpServerEntry[]
  }
  skills: {
    root: ProjectSourceRoot
    items: ProjectSkillEntry[]
  }
  commands: {
    root: ProjectSourceRoot
    items: ProjectCommandEntry[]
  }
  plugins: {
    root: ProjectSourceRoot
    items: ProjectPluginEntry[]
  }
  /** Глобальные источники, которые может использовать проект. */
  globals: {
    mcp: ProjectGlobalEntry[]
    skills: ProjectGlobalEntry[]
    plugins: ProjectGlobalEntry[]
  }
}

/** Уведомление о новых источниках проекта (push из main). */
export interface ProjectSourcesNewEvent {
  projectId: string
  projectName: string
  workdir: string
  ts: number
  items: Array<{ kind: ProjectSourceKind; name: string }>
}

/** Человекочитаемые подписи категорий (для уведомлений и настроек). */
export const PROJECT_SOURCE_LABELS: Record<ProjectSourceKind, { one: string; many: string }> = {
  instructions: { one: 'инструкция', many: 'инструкции' },
  mcp: { one: 'MCP-сервер', many: 'MCP-сервера' },
  skills: { one: 'скилл', many: 'скиллов' },
  commands: { one: 'команда', many: 'команд' },
  plugins: { one: 'плагин', many: 'плагинов' },
}

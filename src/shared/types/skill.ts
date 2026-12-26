// ── Skills ───────────────────────────────────────────────────────────────

import type { ExtensionScope } from './mcp'

/** Источник скилла. */
export type SkillSource = 'builtin' | 'user' | 'project'

/**
 * Формат, из которого загружен скилл.
 *   skill-md             — SKILL.md (Agent Skills: Claude Code, Codex, Syntee и др.)
 *   cursor-rule          — .mdc (Cursor Rules)
 *   copilot-instructions — .instructions.md (GitHub Copilot)
 *   plain-md             — отдельный .md с name/description (старые скиллы Syntee)
 */
export type SkillFormat = 'skill-md' | 'cursor-rule' | 'copilot-instructions' | 'plain-md'

/** Подписи форматов для карточки команды и менеджера скиллов. */
export const SKILL_FORMAT_LABELS: Record<SkillFormat, string> = {
  'skill-md': 'Agent Skill',
  'cursor-rule': 'Cursor rule',
  'copilot-instructions': 'Copilot instructions',
  'plain-md': 'Markdown',
}

/**
 * Скилл = markdown-инструкция, инжектищаяся в system prompt когда включён.
 * Загружается из .md-файла с YAML frontmatter. Пакет — папка с названием
 * скилла/сборника: всё содержимое (references, scripts, assets, commands)
 * лежит внутри и сохраняет структуру.
 */
export interface Skill {
  /** Стабильный id: source + relativePath без расширения. */
  id: string
  name: string
  description: string
  /** Тело файла (инструкции) — попадает в system prompt. */
  instructions: string
  source: SkillSource
  /** Абсолютный путь к файлу. */
  filePath: string
  /** Путь от корня skills, с '/' независимо от платформы. */
  relativePath?: string
  /** Корень skills и папка файла — для дерева и разрешения относительных ссылок. */
  rootDir?: string
  baseDir?: string
  /** Папка установленного пакета (первый сегмент relativePath), если скилл лежит в пакете. */
  packageName?: string
  /** Абсолютный путь к папке пакета. */
  packageDir?: string
  /** Формат исходного файла (по умолчанию plain-md). */
  format?: SkillFormat
  /** Версия пакета/скилла из frontmatter. */
  version?: string
  license?: string
  compatibility?: string
  /** Подсказка аргументов для слеш-команды (/name <argument-hint>). */
  argumentHint?: string
  /** Ограничение инструментов для one-shot запуска скилла. */
  allowedTools?: string[]
  /** Можно ли вызвать скилл через слеш-команду (frontmatter: user-invocable). */
  userInvocable?: boolean
  /** Запрет самостоятельного вызова агентом (frontmatter: disable-model-invocation). */
  disableModelInvocation?: boolean
  /** Дополнительные метаданные пакета (author, tags, codex и т.п.). */
  metadata?: Record<string, string>
  /** Условия применения (Cursor globs / Copilot applyTo) — показываются в карточке. */
  applyHint?: string
  /** Неизвестные ключи frontmatter — обозначаются в UI, а не молча теряются. */
  unknownKeys?: string[]
  /** Старый id одиночного файла — только для миграции сохранённого состояния. */
  legacyId?: string
  /** Для проектных — id проекта. */
  projectId?: string
  /** mtime файла для инвалидации кэша. */
  mtimeMs: number
}

/** Режим вызова скилла: агент сам, только вручную (/), только агент, оба способа. */
export type SkillInvocation = 'both' | 'manual' | 'model'

/** Per-skill состояние (включён + область применения + режим вызова). */
export interface SkillState {
  enabled: boolean
  scope: ExtensionScope
  /**
   * Режим вызова. Не задан — выводится из frontmatter:
   * disable-model-invocation → manual, user-invocable: false → model, иначе both.
   */
  invocation?: SkillInvocation
}

/** Групповая операция. Папка задаётся относительно skills, '' — весь источник. */
export interface SkillFolderUpdate {
  source: SkillSource
  folderPath: string
  projectId?: string
  chatId?: string
  patch: Partial<SkillState>
}

/** Сводка содержимого пакета перед установкой (предпросмотр). */
export interface SkillPackageSummary {
  packageName: string
  skills: Array<{ name: string; description: string; format?: SkillFormat }>
  commands: string[]
  scripts: number
  references: number
  totalFiles: number
  sizeBytes: number
}

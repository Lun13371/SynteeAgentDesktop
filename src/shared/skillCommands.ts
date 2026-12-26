/**
 * Автоматическая регистрация скиллов как слеш-команд.
 *
 * Правила:
 *   - команда появляется для каждого включённого user-invocable скилла
 *     (режим both или manual, не model);
 *   - короткое имя = slug названия скилла; если оно занято системной
 *     командой, файловой командой или совпадает с другим скиллом —
 *     используется `<пакет>:<имя>` (затем `-2`, `-3` при повторе);
 *   - системные команды Syntee не перекрываются никогда;
 *   - режим вызова и точный id скилла передаются в команду, поэтому
 *     one-shot запуск не зависит от совпадения имён.
 *
 * Модуль чистый (только типы и shared-константы) — проверяется в node:test.
 */

import type { Skill, SkillState } from './types/skill'
import { SKILL_FORMAT_LABELS } from './types/skill'
import type { SlashCommand } from './slashCommands'
import { SLASH_COMMANDS, resolveCommandPrompt } from './slashCommands'
import { isUserInvocable, skillInvocation } from './skillInvocation'

export type SkillCommandInput = Partial<Skill> & Pick<Skill, 'id' | 'name' | 'description' | 'source'> & {
  state?: SkillState
}

export interface SkillCommandOptions {
  /** Имена, занятые плагинами и файловыми командами (дополнительно к SLASH_COMMANDS). */
  reservedNames?: Iterable<string>
}

function slug(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** Короткий стабильный хеш для имён без латиницы (кириллица и т.п.). */
function shortHash(input: string): string {
  let hash = 5381
  for (let i = 0; i < input.length; i++) hash = ((hash * 33) ^ input.charCodeAt(i)) >>> 0
  return hash.toString(36).slice(0, 6)
}

/** Базовое имя команды скилла (без namespace). */
export function skillCommandBaseName(skill: Pick<Skill, 'name' | 'id'> & Partial<Pick<Skill, 'relativePath' | 'filePath'>>): string {
  const direct = slug(skill.name ?? '')
  if (direct) return direct
  const pathSource = skill.relativePath ?? skill.filePath ?? ''
  const segment = pathSource.split(/[\\/]/).filter(Boolean).slice(-2, -1)[0] ?? ''
  const pathSlug = slug(segment.replace(/\.(md|mdc)$/i, ''))
  if (pathSlug) return pathSlug
  return `skill-${shortHash(skill.id)}`
}

function skillNamespace(skill: SkillCommandInput): string {
  return slug(skill.packageName ?? '') || skill.source
}

/**
 * Строит слеш-команды для скиллов. Уникальность имён гарантируется:
 * занятые имена квалифицируются namespace'ом пакета.
 */
export function buildSkillCommands(skills: SkillCommandInput[], options: SkillCommandOptions = {}): SlashCommand[] {
  const taken = new Set<string>([
    ...SLASH_COMMANDS.map(cmd => cmd.name),
    ...(options.reservedNames ?? []),
  ])
  const eligible = skills.filter(skill => skill.state?.enabled !== false && isUserInvocable(skill, skill.state))
  const bases = eligible.map(skill => skillCommandBaseName(skill))
  const counts = new Map<string, number>()
  for (const base of bases) counts.set(base, (counts.get(base) ?? 0) + 1)

  const commands: SlashCommand[] = []
  eligible.forEach((skill, index) => {
    const base = bases[index]
    const duplicated = (counts.get(base) ?? 0) > 1
    let name = base
    const qualify = () => {
      const prefix = skillNamespace(skill)
      let candidate = prefix ? `${prefix}:${base}` : base
      let suffix = 2
      while (taken.has(candidate)) candidate = `${prefix ? `${prefix}:` : ''}${base}-${suffix++}`
      return candidate
    }
    if (taken.has(base) || duplicated) {
      name = qualify()
    } else {
      let suffix = 2
      while (taken.has(name)) name = `${base}-${suffix++}`
    }
    taken.add(name)
    const invocation = skillInvocation(skill, skill.state)
    const displayName = skill.name || name
    commands.push({
      name,
      label: `/${name}`,
      description: skill.description || displayName,
      icon: 'puzzle',
      placeholder: skill.argumentHint,
      argumentHint: skill.argumentHint,
      systemPrompt: (args: string) => args.trim() || `Примени скилл «${displayName}» к этому запросу.`,
      promptTemplate: '',
      hasArgsPlaceholder: false,
      custom: true,
      origin: 'skill',
      source: skill.source,
      skill: skill.id,
      skillId: skill.id,
      skillName: displayName,
      packageName: skill.packageName,
      version: skill.version,
      invocation,
      allowedTools: skill.allowedTools,
      formatLabel: skill.format ? SKILL_FORMAT_LABELS[skill.format] : undefined,
      applyHint: skill.applyHint,
      filePath: skill.filePath,
    })
  })
  return commands
}

/** Текст запроса для /-команды скилла (для тестов и вызовов в обход hydrate). */
export function skillCommandPrompt(command: SlashCommand, args: string): string {
  return resolveCommandPrompt(command, args)
}

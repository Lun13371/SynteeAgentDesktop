/**
 * Skills blocks — active skills list and one-shot skill injection.
 */

import type { Skill } from '../../../shared/types'
import type { OneShotSkill } from './_shared'

/**
 * One-shot skill block — instructions are temporarily injected for this run
 * (without persisting to skillsState). Used by commands like /review.
 * Unlike active skills, instructions go directly into the prompt,
 * not via get_skill. If no skill — empty string.
 */
export function buildOneShotSkillBlock(skill?: OneShotSkill): string {
  if (!skill?.instructions) return ''
  const baseDir = skill.baseDir
    ? `\nSkill base directory: ${skill.baseDir}\nResolve relative links in these instructions from that directory (read related files by absolute path only when needed).\n`
    : ''
  return `## Active mode: ${skill.name}
${baseDir}
Follow these instructions in the current task:

${skill.instructions}`
}

/**
 * Active skills block in the system prompt. Only a list of names — NOT instructions.
 * The agent must use get_skill(name) to get a specific skill's instructions
 * when they are needed. If no skills — empty string.
 *
 * §prompt-cache: порядок списка НЕ зависит от текущего запроса — статичный
 * префикс должен быть побайтно одинаковым между ходами, иначе слетает
 * prompt cache. Подсказка о релевантных запросу скиллах вынесена в
 * динамический хвост (buildRelevantSkillsBlock). Остальные скиллы, включая
 * не попавшие в первые 12, доступны через list_extensions(scope="skills") и
 * get_skill — инструкции никуда не исчезают.
 */
export function buildSkillsBlock(skills?: Skill[], query?: string): string {
  void query // оставлен для совместимости сигнатуры; на статичный блок не влияет
  if (!skills?.length) return ''
  const label = skillLabeler(skills)
  const names = skills.slice(0, 12).map(s => `- ${label(s)}${s.description ? `: ${s.description.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`).join('\n')
  const nameCounts = countNames(skills)
  const more = skills.length > 12 ? ' For other skills or duplicate names, search list_extensions with scope="skills".' : ''
  const duplicateNote = [...nameCounts.values()].some(count => count > 1)
    ? ' Duplicate names from different packages: pass the exact id to get_skill.'
    : ''
  return `## Active skills (${skills.length})

Read applicable skills with get_skill before using them. Resolve links from the returned base directory.${more}${duplicateNote}

${names}`
}

function countNames(skills: Skill[]): Map<string, number> {
  const nameCounts = new Map<string, number>()
  for (const skill of skills) nameCounts.set(skill.name, (nameCounts.get(skill.name) ?? 0) + 1)
  return nameCounts
}

/** Одинаковые имена из разных пакетов показываем как «пакет/имя». */
function skillLabeler(skills: Skill[]): (skill: Skill) => string {
  const nameCounts = countNames(skills)
  return (skill: Skill) => {
    const name = (nameCounts.get(skill.name) ?? 0) > 1 && skill.packageName
      ? `${skill.packageName}/${skill.name}`
      : skill.name
    return name.slice(0, 100)
  }
}

function skillHits(skill: Skill, words: string[]): number {
  const hay = `${skill.name} ${skill.description ?? ''} ${skill.packageName ?? ''}`.toLowerCase()
  return words.length ? words.filter(word => hay.includes(word)).length : 0
}

/**
 * Динамическая подсказка: какие из активных скиллов совпадают с текущим
 * запросом. Только имена (данные), без инструкций — сами инструкции
 * по-прежнему выдаёт get_skill по статичному правилу выше.
 */
export function buildRelevantSkillsBlock(skills?: Skill[], query?: string): string {
  if (!skills?.length || !query?.trim()) return ''
  const words = query.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(word => word.length > 2)
  if (!words.length) return ''
  const matched = skills
    .map((skill, index) => ({ skill, index, hits: skillHits(skill, words) }))
    .filter(entry => entry.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.index - b.index)
    .map(entry => entry.skill)
  if (!matched.length) return ''
  const label = skillLabeler(skills)
  const names = matched.slice(0, 5).map(skill => `- ${label(skill)}`).join('\n')
  return `## Possibly relevant active skills for this request
${names}`
}

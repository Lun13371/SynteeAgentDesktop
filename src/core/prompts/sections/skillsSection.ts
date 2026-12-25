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
  return `## Active mode: ${skill.name}

Follow these instructions in the current task:

${skill.instructions}`
}

/**
 * Active skills block in the system prompt. Only a list of names — NOT instructions.
 * The agent must use get_skill(name) to get a specific skill's instructions
 * when they are needed. If no skills — empty string.
 *
 * §prompt-skills: модель чаще всего берёт скилл, если он попал в первые строки
 * списка. Раньше это были просто первые 12 по порядку; теперь при известном
 * запросе вперёд выносятся скиллы, совпадающие с ним по словам. Остальные
 * остаются доступны через list_extensions(scope="skills").
 */
export function buildSkillsBlock(skills?: Skill[], query?: string): string {
  if (!skills?.length) return ''
  const words = (query ?? '').toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(w => w.length > 2)
  const ranked = skills.map((skill, index) => {
    const hay = `${skill.name} ${skill.description ?? ''}`.toLowerCase()
    const hits = words.length ? words.filter(w => hay.includes(w)).length : 0
    return { skill, index, hits }
  }).sort((a, b) => b.hits - a.hits || a.index - b.index).map(entry => entry.skill)

  const names = ranked.slice(0, 12).map(s => `- ${s.name.slice(0, 100)}${s.description ? `: ${s.description.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`).join('\n')
  const search = skills.length > 12 ? ' For other skills or duplicate names, search list_extensions with scope="skills".' : ''
  return `## Active skills (${skills.length})

Read applicable skills with get_skill before using them. Resolve links from the returned base directory.${search}

${names}`
}

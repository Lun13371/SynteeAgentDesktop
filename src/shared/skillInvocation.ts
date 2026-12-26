/**
 * Skill invocation modes — единая логика для main, renderer и тестов.
 *
 *   both   — агент вызывает сам (get_skill) и пользователь через /команду;
 *   manual — только вручную через /команду (frontmatter: disable-model-invocation);
 *   model  — только агент (frontmatter: user-invocable: false).
 *
 * Явная настройка invocation в SkillState перекрывает frontmatter.
 */

import type { Skill, SkillInvocation, SkillState } from './types/skill'

type InvocationFacts = Pick<Skill, 'disableModelInvocation' | 'userInvocable'>
type InvocationState = Pick<SkillState, 'invocation'>

export function skillInvocation(skill: InvocationFacts, state?: InvocationState): SkillInvocation {
  if (state?.invocation) return state.invocation
  if (skill.userInvocable === false) return 'model'
  if (skill.disableModelInvocation) return 'manual'
  return 'both'
}

/** Может ли агент вызвать скилл сам (get_skill / активный список в промпте). */
export function isModelInvocable(skill: InvocationFacts, state?: InvocationState): boolean {
  return skillInvocation(skill, state) !== 'manual'
}

/** Показывать ли скилл как слеш-команду пользователю. */
export function isUserInvocable(skill: InvocationFacts, state?: InvocationState): boolean {
  return skill.userInvocable !== false && skillInvocation(skill, state) !== 'model'
}

export const INVOCATION_LABELS: Record<SkillInvocation, string> = {
  both: 'Пользователь + AI',
  manual: 'Только вручную (/)',
  model: 'Только агент',
}

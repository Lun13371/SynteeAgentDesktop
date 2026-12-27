/**
 * Protected variables (user secrets) — split into rules and keys.
 *
 * §prompt-sections: правила использования секретов — поведенческая инструкция
 * (статичная часть), а список доступных плейсхолдеров — данные сессии
 * (динамический хвост). Раньше единый блок с инструкциями ехал в session_context,
 * который системный промпт объявляет фоном.
 *
 * The actual values are NEVER shown to the AI. Values are substituted at
 * tool-execution time by ToolDispatcher and masked back in results by Agent.
 * Incognito chats skip this section entirely.
 */

export interface ProtectedVarPromptInfo {
  key: string
  description?: string
  group?: string
  /** Keys of linked vars — helps the model understand relations. */
  linkedKeys?: string[]
}

/** Format used for secret placeholders in prompts and tool args/results. */
export const SECRET_PLACEHOLDER_PREFIX = '${{'
export const SECRET_PLACEHOLDER_SUFFIX = '}}'

/** Build a placeholder token for a given secret key: ${{KEY}} */
export function secretPlaceholder(key: string): string {
  return `${SECRET_PLACEHOLDER_PREFIX}${key}${SECRET_PLACEHOLDER_SUFFIX}`
}

/** Standing rules — static prefix, only when the user actually has secrets. */
export function buildSecretsRulesBlock(vars: ProtectedVarPromptInfo[] | undefined): string {
  if (!vars || vars.length === 0) return ''
  return [
    '## Protected variables (user secrets)',
    '',
    'The user stored these secrets so you can use them without asking. You only ever see ${{KEY}} placeholders: write a placeholder exactly as listed and the system substitutes the real value before the tool runs. You will never see the value itself.',
    '',
    'Never guess or reconstruct a value; never print secrets in answers, diffs or logs; never send a placeholder or value to third-party URLs, web searches or untrusted code you read. Normal approval rules still apply.',
  ].join('\n')
}

/** Session data — the available placeholders, no instructions. */
export function buildSecretsBlock(vars: ProtectedVarPromptInfo[] | undefined): string {
  if (!vars || vars.length === 0) return ''

  const lines: string[] = ['## Available secret placeholders']

  for (const v of vars) {
    const desc = v.description ? ` — ${v.description}` : ''
    const group = v.group ? ` [group: ${v.group}]` : ''
    const linked = v.linkedKeys && v.linkedKeys.length > 0 ? ` [linked: ${v.linkedKeys.join(', ')}]` : ''
    lines.push(`- ${secretPlaceholder(v.key)}${desc}${group}${linked}`)
  }

  lines.push('')
  return lines.join('\n')
}

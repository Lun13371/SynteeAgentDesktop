/**
 * §extensions-policy — как агент получает доступ к расширению.
 *
 * Три состояния, без пользовательской настройки:
 *  always — включённое встроенное расширение/глобальный сервер: рекламируется
 *           агенту сразу;
 *  auto   — включённое расширение: агент находит его в каталоге и использует
 *           без вопросов;
 *  ask    — выключенное пользователем расширение: агент его находит, но перед
 *           использованием делает обычный запрос request_access, и доступ
 *           открывается только после подтверждения в чате.
 *
 * Так «выключено» означает «не загружено по умолчанию», а не «запрещено
 * навсегда»: агенту не нужно, чтобы что-то настраивали вручную — он просто
 * просит то, что понадобилось для задачи.
 *
 * Модуль чистый (без Electron/main), проверяется в node:test.
 */

export type ExtensionPolicy = 'always' | 'auto' | 'ask'

export type ExtensionKind = 'skill' | 'mcp' | 'plugin'

export interface PolicyFacts {
  /** Тумблер «включено» (или состояние файла/манифеста). */
  enabled: boolean
  /** Доверенный источник: встроенный скилл, глобальный MCP/плагин. */
  always?: boolean
}

/** Политика выводится из состояния расширения — настраивать её не нужно. */
export function resolvePolicy(facts: PolicyFacts): ExtensionPolicy {
  if (!facts.enabled) return 'ask'
  return facts.always ? 'always' : 'auto'
}

/** Нужно ли подтверждение пользователя перед использованием. */
export function needsApproval(policy: ExtensionPolicy): boolean {
  return policy === 'ask'
}

/**
 * Можно ли расширение загрузить (прочитать скилл / подключить MCP) сейчас.
 * `approved` — пользователь подтвердил доступ в этом чате.
 */
export function canLoad(policy: ExtensionPolicy, approved = false): boolean {
  return !needsApproval(policy) || approved
}

/** Приоритет в рекомендациях: доступное сразу выше того, что надо просить. */
export function policyRank(policy: ExtensionPolicy): number {
  return policy === 'always' ? 0 : policy === 'auto' ? 1 : 2
}

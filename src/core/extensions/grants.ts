/**
 * §extensions-grants — подтверждения пользователя на расширения с политикой
 * 'ask' в пределах одного чата.
 *
 * Грант живёт в памяти main-процесса: он действует до конца чата (и до
 * перезапуска приложения). Постоянное разрешение — это переключатель
 * политики расширения в настройках, а не молчаливое «запомнить навсегда»
 * после одного клика в диалоге.
 *
 * Модуль чистый (без Electron), чтобы проверяться в node:test.
 */

import type { ExtensionKind } from './policy'

const grants = new Map<string, Set<string>>()
/** Предохранитель от утечки: чатов много, каждый — несколько строк. */
const MAX_CHATS = 200

function key(kind: ExtensionKind, id: string): string {
  return `${kind}:${id}`
}

function bucket(chatId: string): Set<string> | undefined {
  return grants.get(chatId)
}

/** Пользователь подтвердил доступ к расширению в этом чате. */
export function grantExtension(chatId: string, kind: ExtensionKind, id: string): void {
  if (!chatId || !id) return
  let set = grants.get(chatId)
  if (!set) {
    if (grants.size >= MAX_CHATS) {
      const oldest = grants.keys().next().value
      if (oldest !== undefined) grants.delete(oldest)
    }
    set = new Set()
    grants.set(chatId, set)
  }
  set.add(key(kind, id))
}

/** Подтверждено ли расширение для этого чата. */
export function isExtensionGranted(chatId: string | undefined, kind: ExtensionKind, id: string): boolean {
  if (!chatId) return false
  return bucket(chatId)?.has(key(kind, id)) ?? false
}

export function revokeExtension(chatId: string, kind: ExtensionKind, id: string): void {
  const set = bucket(chatId)
  if (!set) return
  set.delete(key(kind, id))
  if (!set.size) grants.delete(chatId)
}

export function clearChatGrants(chatId: string): void {
  grants.delete(chatId)
}

export function clearAllGrants(): void {
  grants.clear()
}

/** Для диагностики и тестов: какие гранты есть у чата. */
export function listChatGrants(chatId: string): string[] {
  return [...(bucket(chatId) ?? [])]
}

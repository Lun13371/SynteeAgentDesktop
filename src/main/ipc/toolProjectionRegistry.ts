/**
 * Регистрация загрузчика AI-проекций без жёсткой связи конвертера с БД.
 * Это позволяет messageToContextMessages оставаться чистым и тестируемым без
 * Electron/SQLite, а main регистрирует реальное хранилище при загрузке.
 */

import type { Message } from '../../shared/types'
import type { StoredToolProjection } from '../../shared/toolProjection'

export type ToolProjectionResolver = (messages: Message[]) => Map<string, StoredToolProjection>

let resolver: ToolProjectionResolver | null = null

export function setToolProjectionResolver(next: ToolProjectionResolver | null): void {
  resolver = next
}

export function resolveToolProjections(messages: Message[]): ReadonlyMap<string, StoredToolProjection> | undefined {
  if (!resolver || !messages.length) return undefined
  try {
    return resolver(messages)
  } catch {
    return undefined
  }
}

/**
 * Доступ к контракту переносимого чата (.syntee-chat) из renderer.
 *
 * Типы берутся из preload (Window['syntee']['chat'] → SynteeAPI), который в
 * свою очередь импортирует формы из shared/chatTransfer. Renderer не
 * дублирует контракт и не прячет его за приведением `unknown` — если метод
 * пропал из preload, ошибка всплывёт здесь при type-check.
 */
import type {
  ChatImportPreview,
  ChatImportResult,
  ChatImportTarget,
} from '../../../shared/chatTransfer'

export type { ChatImportPreview, ChatImportResult, ChatImportTarget }

/** Четыре метода переноса чата, объявленные в preload (window.syntee.chat). */
export type ChatTransferApi = Pick<
  Window['syntee']['chat'],
  'exportPortable' | 'pickPortableImport' | 'importPortable' | 'discardPortableImport'
>

export function chatTransferApi(): ChatTransferApi {
  return window.syntee.chat
}

/** Текст ошибки из throw (IPC отдаёт Error с message). */
export function errorMessage(e: unknown, fallback: string): string {
  if (e instanceof Error && e.message) return e.message
  if (typeof e === 'string' && e) return e
  return fallback
}
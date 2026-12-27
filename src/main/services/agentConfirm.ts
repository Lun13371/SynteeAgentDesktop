/**
 * Универсальный запрос подтверждения пользователя через AgentConfirmDialog.
 *
 * Переиспользует существующий пайплайн `agent:confirm` (тот же, что у
 * подтверждений тулов и браузерных операций): main → renderer → ответ по
 * каналу `agent:confirm:response:<reqId>`. Таймаут и отмена сигналом
 * трактуются как отказ.
 *
 * Выделено из BrowserManager, чтобы request_access для расширений (skills/MCP)
 * и браузерные подтверждения шли через один и тот же путь.
 */
import { ipcMain, type BrowserWindow } from 'electron'

const CONFIRM_TIMEOUT_MS = 90_000

export function confirmWithUser(
  win: BrowserWindow | null,
  options: {
    toolName: string
    args: Record<string, unknown>
    title: string
    chatId?: string
    dangerLevel?: 'warn' | 'danger' | 'info'
    timeoutMs?: number
    signal?: AbortSignal
  },
): Promise<boolean> {
  const { toolName, args, title, chatId, dangerLevel = 'warn', signal } = options
  const timeoutMs = options.timeoutMs ?? CONFIRM_TIMEOUT_MS
  return new Promise(resolve => {
    if (!win || win.isDestroyed()) return resolve(false)
    const reqId = `browser-confirm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    let settled = false
    const finish = (approved: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ipcMain.removeListener('agent:confirm:response:' + reqId, listener)
      signal?.removeEventListener('abort', abort)
      resolve(approved)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const listener = (_e: Electron.IpcMainEvent, approved: boolean) => finish(!!approved)
    const abort = () => finish(false)
    ipcMain.once('agent:confirm:response:' + reqId, listener)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) { finish(false); return }
    win.webContents.send('agent:confirm', {
      reqId,
      toolName,
      args: { ...args, _title: title, chatId },
      dangerLevel,
    })
  })
}

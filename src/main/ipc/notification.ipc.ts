import { ipcMain } from 'electron'
import type { OverlayManager } from '../overlay/OverlayManager'
import type { MainWindow } from '../windows/MainWindow'
import { IPC_EVENTS } from '../../shared/constants'
import type { NotificationPayload, NotificationModeState } from '../../shared/types'

/**
 * Мост к NotificationManager: IPC-хендлеры не импортируют менеджер напрямую,
 * чтобы не замыкать цикл NotificationManager → notification.ipc → NotificationManager.
 */
export interface NotificationBridge {
  handleAction(payload: { id: string; actionId: string; type: string; chatId?: string; reqId?: string }): void
  /** Текущий способ показа уведомлений (для страницы настроек). */
  getState(): NotificationModeState
  /** Показать тестовое уведомление выбранным способом. */
  test(): NotificationModeState
}

/**
 * registerNotificationIPC — IPC-хендлеры overlay-хаба (уведомления + activity).
 *
 * Мышь: hit-testing происходит в RENDERER hub-окна (elementFromPoint на
 * каждый mousemove, троттлинг rAF). Renderer шлёт overlay:setInteractive
 * ТОЛЬКО на смену состояния → OverlayManager переключает click-through.
 * Main процесс не поллит курсор и не хранит bounds карточек — ноль таймеров.
 */
export function registerNotificationIPC(
  overlayManager: OverlayManager,
  mainWindow: MainWindow,
  bridge: NotificationBridge,
): void {
  ipcMain.handle('notification:show', () => {
    overlayManager.showHub()
  })

  ipcMain.handle('notification:hide', () => {
    overlayManager.hideHub()
  })

  // Способ показа: состояние + тестовое уведомление (страница настроек).
  ipcMain.handle('notification:state', () => bridge.getState())
  ipcMain.handle('notification:test', () => bridge.test())

  // Единая политика мыши overlay-хаба: renderer hit-testing → click-through toggle
  ipcMain.on('overlay:setInteractive', (_, v: boolean) => {
    overlayManager.setInteractive(v)
  })

  // Блюр-фон карточки: отдаём КЭШ (синхронно). Захват экрана выполняется
  // фоном (прогрев при старте + после скрытия хаба) — в момент показа карточки
  // DXGI Desktop Duplication стопорил композитор и лагал курсор.
  ipcMain.handle('notification:captureScreen', () => {
    return overlayManager.captureHubScreen()
  })

  ipcMain.on(IPC_EVENTS.NOTIFICATION_ACTION, (_, payload: { id: string; actionId: string; type: string; chatId?: string; reqId?: string }) => {
    if (payload.actionId === 'open' || payload.actionId === 'expand') {
      mainWindow.show()
    }
    bridge.handleAction(payload)
  })
}

/**
 * Отправить уведомление в overlay-хаб (показ окна + push в renderer).
 * Используется ТОЛЬКО overlay-режимом NotificationManager.
 */
export function pushNotification(
  overlayManager: OverlayManager,
  payload: NotificationPayload,
): void {
  overlayManager.showHub()
  overlayManager.sendHub(IPC_EVENTS.NOTIFICATION_PUSH, payload)
}

// ── Notification overlay ────────────────────────────────────────────────

export type NotificationType =
  | 'ai_response'
  | 'agent_done'
  | 'permission'
  | 'ask_user'
  | 'messenger'
  | 'updates'
  | 'system'
  | 'git_sync'

export type NotificationPriority = 'info' | 'success' | 'warning' | 'urgent'

/**
 * Способ показа уведомлений.
 *
 *  native  — системные уведомления ОС (Windows Action Center / Linux libnotify).
 *            Стандарт для обеих платформ, дефолт.
 *  overlay — собственный overlay-хаб Syntee (полноэкранное прозрачное окно с
 *            карточками, блюром и кнопками действий). Только Windows:
 *            на Linux click-through прозрачное окно поверх всех рабочих столов
 *            работает нестабильно, поэтому там всегда native.
 */
export type NotificationMode = 'native' | 'overlay'

/** Runtime-состояние уведомлений (для страницы настроек). */
export interface NotificationModeState {
  /** process.platform: 'win32' | 'linux' | 'darwin' | ... */
  platform: string
  /** Что выбрано в настройках (может не совпадать с effectiveMode). */
  configuredMode: NotificationMode
  /** Что реально используется с учётом платформы и поддержки ОС. */
  effectiveMode: NotificationMode
  /** Доступен ли overlay-режим на этой платформе (только Windows). */
  overlayAvailable: boolean
  /** Поддерживает ли ОС нативные уведомления. */
  nativeSupported: boolean
}

export interface NotificationAction {
  id: string
  label: string
  icon?: string
}

/**
 * NotificationPayload — данные уведомления, отправляемые из main-процесса
 * в overlay-окно через IPC_EVENTS.NOTIFICATION_PUSH.
 */
export interface NotificationPayload {
  id: string
  type: NotificationType
  title: string
  body?: string
  icon?: string
  priority: NotificationPriority
  actions: NotificationAction[]
  chatId?: string
  /** Авто-закрытие через N мс (0 = без авто-закрытия). По умолчанию по priority. */
  duration?: number
  /** reqId для permission/ask_user — маппинг ответа обратно к agent flow */
  reqId?: string
}

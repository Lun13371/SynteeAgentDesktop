import type Store from 'electron-store'
import type { MainWindow } from '../windows/MainWindow'
import type { OverlayManager } from '../overlay/OverlayManager'
import { pushNotification } from '../ipc/notification.ipc'
import { resolveConfirm } from '../ipc/chatShared'
import { NativeNotificationManager } from './NativeNotificationManager'
import type {
  NotificationPayload,
  NotificationType,
  NotificationPriority,
  NotificationMode,
  NotificationModeState,
} from '../../shared/types'

interface NotificationTypeConfig {
  enabled: boolean
  showWhen: 'inactive' | 'always' | 'minimized'
}

interface NotificationsConfig {
  enabled: boolean
  /** 'native' (дефолт) — системные тосты ОС, 'overlay' — хаб Syntee (Windows). */
  mode: NotificationMode
  types: Record<NotificationType, NotificationTypeConfig>
}

const DEFAULT_DURATION: Record<NotificationPriority, number> = {
  info: 6000,
  success: 6000,
  warning: 10000,
  urgent: 0, // без авто-закрытия (до клика)
}

let notificationCounter = 0

/**
 * NotificationManager — централизованный менеджер уведомлений.
 *
 * Решает показывать ли уведомление на основе:
 *  1. Глобального флага notifications.enabled
 *  2. Per-type конфига (enabled + showWhen)
 *  3. Состояния главного окна (активно/свёрнуто/неактивно)
 *
 * Если решение положительное — отдаёт уведомление выбранным способом:
 *  - mode 'native'  → системный тост (NativeNotificationManager) для Windows
 *    и Linux. Дефолт: стандартные уведомления рабочего стола.
 *  - mode 'overlay' → полноэкранный overlay-хаб Syntee (только Windows).
 *
 * Дебаунс: если 5+ уведомлений за 2 сек — показывает только первое
 * + "ещё N уведомлений".
 */
export class NotificationManager {
  private recentTimestamps: number[] = []
  private listenersAttached = false
  private native = new NativeNotificationManager()

  constructor(
    private store: Store,
    private mainWindow: MainWindow,
    private overlay: OverlayManager,
  ) {}

  // ── Способ показа ────────────────────────────────────────────────────

  /**
   * Реально используемый способ с учётом платформы и поддержки ОС.
   *
   * Overlay — self-made поверхность на прозрачном always-on-top окне,
   * работает только на Windows. На Linux (X11/Wayland) click-through окно
   * поверх всех рабочих столов и захват экрана для блюра нестабильны,
   * поэтому там всегда стандартные системные уведомления.
   */
  getEffectiveMode(config?: NotificationsConfig): NotificationMode {
    if (process.platform !== 'win32') return 'native'
    if (config?.mode !== 'overlay') return 'native'
    // Windows без поддержки тостов (редко: урезанные сборки) — overlay,
    // чтобы уведомления не терялись совсем.
    return this.native.isSupported() ? 'overlay' : 'native'
  }

  /** Показываются ли уведомления через overlay-хаб (нужен прогрев окна). */
  usesOverlayNotifications(): boolean {
    return this.getEffectiveMode(this.getConfig()) === 'overlay'
  }

  /** Состояние для страницы настроек. */
  getState(): NotificationModeState {
    const config = this.getConfig()
    const effectiveMode = this.getEffectiveMode(config)
    return {
      platform: process.platform,
      configuredMode: config.mode,
      // На не-Windows настройка игнорируется — в UI это подписано.
      effectiveMode: process.platform === 'win32' ? effectiveMode : 'native',
      overlayAvailable: process.platform === 'win32',
      nativeSupported: this.native.isSupported(),
    }
  }

  /**
   * Применить смену режима без перезапуска приложения.
   * Вызывается из settings:set. Переход на overlay требует прогретого
   * hub-окна (первое уведомление не должно теряться, пока оно грузится),
   * переход на native — закрыть уже показанные overlay-тосты.
   */
  refreshMode(): void {
    if (this.getEffectiveMode(this.getConfig()) === 'overlay') {
      this.overlay.warmupHub()
      return
    }
    // Ушли с оверлея на системные уведомления: карточки больше не нужны,
    // закрываем их. Информер активности живёт отдельной настройкой и остаётся.
    this.overlay.sendHub('notification:dismissAll', {})
  }

  /** Тестовое уведомление из настроек: показывает выбранным способом. */
  test(): NotificationModeState {
    this.deliver({
      type: 'system',
      title: 'Уведомления Syntee',
      body: 'Так будет выглядеть уведомление агента.',
      priority: 'info',
      actions: [{ id: 'open', label: 'Открыть' }],
    })
    return this.getState()
  }

  /** Прикрепить listeners на главное окно. Вызывается ПОСЛЕ создания окна
   * (mainWindow.create()), т.к. в конструкторе окно ещё не создано.
   *
   * Фокус/restore/show главного окна → OverlayManager.hideAll() —
   * координированное скрытие ВСЕХ overlay-поверхностей (уведомления,
   * activity, plugin overlay, внешние окна). Нативные тосты не трогаем:
   * их закрывает пользователь или система (история в Action Center).
   */
  attachWindowListeners(): void {
    if (this.listenersAttached) return
    const win = this.mainWindow.getWindow()
    if (!win) return

    win.on('focus', () => this.overlay.hideAll())
    win.on('restore', () => this.overlay.hideAll())
    win.on('show', () => {
      setTimeout(() => this.overlay.hideAll(), 100)
    })
    this.listenersAttached = true
  }

  /**
   * Скрыть все уведомления (с анимацией в renderer).
   * Узкий вариант: трогает ТОЛЬКО уведомления — activity-виджет может быть
   * жив (агент работает). Для скрытия всего использовать overlay.hideAll().
   */
  dismissAll(): void {
    // Не закрываем если есть pending permission/ask_user уведомления —
    // они требуют ответа и не должны исчезать при фокусе главного окна.
    // (showWhen: 'always' означает они показываются даже когда окно активно)
    this.overlay.sendHub('notification:dismissAll', {})
    // Нативные тосты не авто-скрываем: их история живёт в системном центре
    // уведомлений, пользователь сам решает когда её чистить.
  }

  /**
   * Главная точка входа. Вызывается из event sources (chat.ipc, messenger, и т.д.)
   */
  push(payload: Omit<NotificationPayload, 'id'> & { id?: string }): void {
    const config = this.getConfig()
    if (!config.enabled) return

    const typeConfig = config.types[payload.type]
    if (!typeConfig?.enabled) return

    // Проверка состояния окна
    if (!this.shouldShow(typeConfig.showWhen)) return

    this.deliver(payload, config)
  }

  /**
   * Дебаунс/агрегация + выбор способа показа.
   * Отделено от push(), потому что тестовое уведомление из настроек
   * показывается всегда — минуя гейты enabled/showWhen.
   */
  private deliver(
    payload: Omit<NotificationPayload, 'id'> & { id?: string },
    config: NotificationsConfig = this.getConfig(),
  ): void {
    const now = Date.now()
    this.recentTimestamps = this.recentTimestamps.filter(ts => now - ts < 2000)
    this.recentTimestamps.push(now)

    if (this.recentTimestamps.length > 5) {
      // Спам — показываем агрегированное
      const count = this.recentTimestamps.length - 1
      this.send({
        id: `notif-${++notificationCounter}`,
        type: payload.type,
        title: payload.title,
        body: `Ещё ${count} уведомлений…`,
        priority: 'info',
        actions: [{ id: 'open', label: 'Открыть' }],
        duration: 6000,
      }, config)
      return
    }

    const id = payload.id ?? `notif-${++notificationCounter}`
    const duration = payload.duration ?? DEFAULT_DURATION[payload.priority]

    this.send({
      ...payload,
      id,
      duration,
    }, config)
  }

  /** Отдать готовое уведомление выбранному транспорту. */
  private send(payload: NotificationPayload, config: NotificationsConfig): void {
    if (this.getEffectiveMode(config) === 'overlay') {
      pushNotification(this.overlay, payload)
      return
    }

    const shown = this.native.show(payload, (actionId) => {
      this.handleAction({
        id: payload.id,
        actionId,
        type: payload.type,
        chatId: payload.chatId,
        reqId: payload.reqId,
      })
    })
    // ОС не поддерживает тосты — не теряем уведомление, показываем в overlay.
    if (!shown) pushNotification(this.overlay, payload)
  }

  /**
   * Обработка action клика по уведомлению (из notification.ipc.ts —
   * кнопки overlay-карточки; из NativeNotificationManager — клик по тосту).
   */
  handleAction(payload: { id: string; actionId: string; type: string; chatId?: string; reqId?: string }): void {
    switch (payload.type) {
      case 'ai_response':
      case 'agent_done':
        this.mainWindow.show()
        if (payload.chatId) {
          const win = this.mainWindow.getWindow()
          if (win) {
            // kebab-case: App.tsx слушает 'nav:open-chat' (Spotlight шлёт тот же).
            const chatId = payload.chatId
            const sendOpenChat = () => {
              if (!win.isDestroyed()) win.webContents.send('nav:open-chat', chatId)
            }
            // Если окно пересоздаётся/перезагружается — иначе send уйдёт до
            // подписки App.tsx и клик по уведомлению просто потеряется.
            if (win.webContents.isLoadingMainFrame()) {
              win.webContents.once('did-finish-load', sendOpenChat)
            } else {
              sendOpenChat()
            }
          }
        }
        break
      case 'permission': {
        // Клик по системному тосту приходит как 'open': показываем диалог
        // подтверждения, но НЕ решаем за пользователя. Раньше любое действие
        // кроме 'approve' уходило в resolveConfirm(reqId, false), т.е. клик
        // по плашке молча ОТКЛОНЯЛ запрос агента.
        if (payload.actionId !== 'approve' && payload.actionId !== 'deny') {
          this.mainWindow.show()
          break
        }
        const approved = payload.actionId === 'approve'
        if (payload.reqId) {
          resolveConfirm(payload.reqId, approved)
          // Закрыть диалог в главном окне — рендерер не знает что разрешение
          // уже обработано через notification overlay.
          this.mainWindow.getWindow()?.webContents.send('agent:confirm:dismiss', payload.reqId)
        }
        this.overlay.sendHub('notification:dismissAll', {})
        break
      }
      case 'ask_user': {
        // Только "Открыть" — разворачиваем приложение, ответ в самом UI
        this.mainWindow.show()
        this.overlay.sendHub('notification:dismissAll', {})
        break
      }
      case 'messenger':
        this.mainWindow.show()
        this.mainWindow.getWindow()?.webContents.send('nav:openMessenger', {})
        break
      case 'updates': {
        const win = this.mainWindow.getWindow()
        if (win?.isMinimized()) win.restore()
        this.mainWindow.show()
        win?.webContents.send('nav:open-update')
        break
      }
      case 'git_sync':
        // Клик по тосту тоже должен приводить в приложение: у Git Sync
        // действия ('apply'/'later'/'open-git') выполняются в UI.
        this.mainWindow.show()
        void import('./GitSyncManager').then(({ getGitSyncManager }) => {
          void getGitSyncManager()?.handleNotificationAction(payload.id, payload.actionId)
        })
        break
      case 'system':
        // Действия плагинов: actionId вида plugin:{pluginId}:{command} —
        // выполняет слэш-команду плагина (notifications.show с actions).
        // plugin-panel:{pluginId}:{panelId} — открывает панель плагина.
        if (payload.actionId?.startsWith('plugin-panel:')) {
          const rest = payload.actionId.slice('plugin-panel:'.length)
          const sep = rest.indexOf(':')
          if (sep > 0) {
            const pluginId = rest.slice(0, sep)
            const panelId = rest.slice(sep + 1)
            void import('../../core/plugins/pluginManager').then(m => {
              m.getPluginManager().panelAction(pluginId, 'open', panelId)
            })
          }
        } else if (payload.actionId?.startsWith('plugin:')) {
          const rest = payload.actionId.slice('plugin:'.length)
          const sep = rest.indexOf(':')
          if (sep > 0) {
            const pluginId = rest.slice(0, sep)
            const command = rest.slice(sep + 1)
            void import('../../core/plugins/pluginManager').then(m => {
              m.getPluginManager().executeCommand(pluginId, command, '').catch(() => { /* ignore */ })
            })
          }
        }
        this.mainWindow.show()
        break
    }
  }

  private shouldShow(showWhen: NotificationTypeConfig['showWhen']): boolean {
    const win = this.mainWindow.getWindow()
    if (!win) return true // нет окна — показываем

    const isVisible = win.isVisible()
    const isFocused = win.isFocused()
    const isMinimized = win.isMinimized()

    switch (showWhen) {
      case 'always':
        return true
      case 'minimized':
        return isMinimized || !isVisible
      case 'inactive':
        return !isFocused || isMinimized || !isVisible
      default:
        return true
    }
  }

  private getConfig(): NotificationsConfig {
    const raw = this.store.get('notifications') as Partial<NotificationsConfig> | undefined
    // Дефолты для каждого типа — если в сохранённых настройках нет какого-то
    // типа (добавлен позже), он получает дефолтное значение.
    const DEFAULT_TYPES: Record<NotificationType, NotificationTypeConfig> = {
      ai_response: { enabled: true, showWhen: 'inactive' },
      agent_done: { enabled: true, showWhen: 'inactive' },
      permission: { enabled: true, showWhen: 'always' },
      ask_user: { enabled: true, showWhen: 'always' },
      messenger: { enabled: true, showWhen: 'always' },
      updates: { enabled: true, showWhen: 'always' },
      system: { enabled: true, showWhen: 'inactive' },
      // Git Sync — важные обновления показываются сразу, даже если окно активно.
      git_sync: { enabled: true, showWhen: 'always' },
    }
    if (!raw || typeof raw !== 'object') {
      return { enabled: true, mode: 'native', types: DEFAULT_TYPES }
    }
    // Мержим: для каждого типа берём сохранённое значение или дефолт
    const merged: Record<NotificationType, NotificationTypeConfig> = { ...DEFAULT_TYPES }
    for (const key of Object.keys(DEFAULT_TYPES) as NotificationType[]) {
      if (raw.types?.[key]) {
        merged[key] = raw.types[key] as NotificationTypeConfig
      }
    }
    // У существующих пользователей поля mode нет — им достаются системные
    // уведомления (дефолт), остальные настройки не сбрасываются.
    return {
      enabled: raw.enabled ?? true,
      mode: raw.mode === 'overlay' ? 'overlay' : 'native',
      types: merged,
    }
  }
}

// ── Global singleton ──────────────────────────────────────────────────
// Паттерн как agentManager: глобальный инстанс, инициализируется в
// main/index.ts через init(). Доступ из других модулей (chat.ipc, и т.д.)
// через getNotificationManager().

let globalInstance: NotificationManager | null = null

export function initNotificationManager(
  store: Store,
  mainWindow: MainWindow,
  overlay: OverlayManager,
): NotificationManager {
  globalInstance = new NotificationManager(store, mainWindow, overlay)
  return globalInstance
}

export function getNotificationManager(): NotificationManager | null {
  return globalInstance
}

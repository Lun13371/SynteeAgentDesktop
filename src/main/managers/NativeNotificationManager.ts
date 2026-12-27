import { Notification, nativeImage, app } from 'electron'
import { join } from 'path'
import type { NotificationPayload, NotificationPriority } from '../../shared/types'

/**
 * Уровень срочности libnotify (Linux). На Windows параметр игнорируется —
 * срочность там задаётся самим тостом и настройками «Не беспокоить».
 */
const URGENCY: Record<NotificationPriority, 'low' | 'normal' | 'critical'> = {
  info: 'low',
  success: 'normal',
  warning: 'normal',
  urgent: 'critical',
}

/** Сколько системных тостов держим «живыми» одновременно. */
const MAX_LIVE = 5

export type NativeActionHandler = (actionId: string) => void

/**
 * NativeNotificationManager — системные уведомления Windows и Linux.
 *
 * Использует встроенный Electron Notification (никаких доп. зависимостей):
 *  - Windows 10/11 → Action Center. Требует AppUserModelID, совпадающий с
 *    appId установщика (см. src/main/index.ts + electron-builder.windows.yml),
 *    иначе оболочка не находит приложение и тост молча не показывается.
 *  - Linux → org.freedesktop.Notifications через libnotify (зависимость уже
 *    объявлена в packaging/arch/PKGBUILD), иконка и имя приложения берутся
 *    из desktop-файла (app.setDesktopName в main/index.ts).
 *
 * Кнопки действий Electron отдаёт только macOS (actions), поэтому на
 * Windows/Linux клик по тосту = основное действие уведомления
 * (primaryActionId), а полный набор кнопок остаётся в overlay-режиме.
 *
 * Ограничение dev-запуска: Windows показывает тосты по AppUserModelID,
 * зарегистрированному ярлыком. При `npm run dev` (electron.exe без ярлыка)
 * тост может не появиться — это ожидаемо, проверять в установленной сборке.
 */
export class NativeNotificationManager {
  private live = new Map<string, Notification>()
  private icon: Electron.NativeImage | null = null
  private iconResolved = false

  /** Поддерживает ли ОС системные уведомления (в контейнерах/CI — нет). */
  isSupported(): boolean {
    try {
      return Notification.isSupported()
    } catch {
      return false
    }
  }

  /**
   * Показать системное уведомление.
   * Возвращает false, если ОС не поддерживает тосты — вызывающий код может
   * откатиться на overlay, чтобы уведомление не потерялось.
   */
  show(payload: NotificationPayload, onAction: NativeActionHandler): boolean {
    if (!this.isSupported()) return false
    // Дедупликация по id: повторный push с тем же id закрывает прежний тост,
    // иначе в Action Center остаются два одинаковых.
    this.close(payload.id)
    try {
      const notification = new Notification({
        title: payload.title,
        body: payload.body ?? '',
        urgency: URGENCY[payload.priority],
        // urgent приходит с duration: 0 — на Linux это тост без авто-скрытия,
        // на Windows его держит Action Center.
        timeoutType: payload.duration === 0 ? 'never' : 'default',
        icon: this.getIcon() ?? undefined,
        silent: false,
      })
      notification.on('click', () => {
        this.live.delete(payload.id)
        onAction(primaryActionId(payload))
      })
      notification.on('close', () => {
        this.live.delete(payload.id)
      })
      notification.on('failed', (_event, error) => {
        this.live.delete(payload.id)
        console.warn(`[native-notification] ${payload.type} failed: ${error}`)
      })
      notification.show()
      this.live.set(payload.id, notification)
      this.trim()
      return true
    } catch (error) {
      console.warn('[native-notification] show failed:', (error as Error).message)
      return false
    }
  }

  /** Закрыть конкретный тост (например, при фокусе главного окна). */
  close(id: string): void {
    const notification = this.live.get(id)
    if (!notification) return
    this.live.delete(id)
    try {
      notification.close()
    } catch {
      /* тост уже закрыт системой */
    }
  }

  /** Закрыть все живые тосты (смена режима на overlay, выход). */
  closeAll(): void {
    for (const id of [...this.live.keys()]) this.close(id)
  }

  private trim(): void {
    while (this.live.size > MAX_LIVE) {
      const oldest = this.live.keys().next().value as string | undefined
      if (!oldest) break
      this.close(oldest)
    }
  }

  /**
   * Иконка приложения: packaged — resources/ (extraResources), dev — <repo>/resources.
   * Windows берёт .ico (тост в Action Center), Linux — .png (libnotify).
   */
  private getIcon(): Electron.NativeImage | null {
    if (this.iconResolved) return this.icon
    this.iconResolved = true
    try {
      const base = app.isPackaged ? process.resourcesPath : join(__dirname, '../../resources')
      const image = nativeImage.createFromPath(
        join(base, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
      )
      this.icon = image.isEmpty() ? null : image
    } catch {
      this.icon = null
    }
    return this.icon
  }
}

/**
 * Основное действие уведомления для клика по системному тосту.
 *
 * permission/ask_user: только «Открыть» — разрешение НЕ должно выдаваться
 * кликом по тосту (иначе клик по плашке молча исполнял бы действие агента).
 * system: «Открыть» — плагинные команды выполняются только из overlay,
 * где пользователь видит точную подпись кнопки.
 * git_sync: «Открыть Git», если действие есть в payload.
 */
export function primaryActionId(payload: Pick<NotificationPayload, 'type' | 'actions'>): string {
  const has = (id: string): boolean => payload.actions?.some(a => a.id === id) ?? false
  switch (payload.type) {
    case 'permission':
    case 'ask_user':
    case 'system':
      return 'open'
    case 'git_sync':
      return has('open-git') ? 'open-git' : 'open'
    default:
      return has('open') ? 'open' : (payload.actions?.[0]?.id ?? 'open')
  }
}

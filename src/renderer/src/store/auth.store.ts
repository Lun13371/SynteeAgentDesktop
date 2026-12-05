import { create } from 'zustand'

export interface GatewayUser {
  id: string
  email: string
  username?: string | null
  username_is_auto?: boolean
  role: string
  display_name?: string | null
  avatar_url?: string | null
}

export type AuthAvailability = 'unknown' | 'authenticated' | 'unavailable' | 'unauthenticated'

/** Почему профиль недоступен: нет сети или gateway не отвечает. */
export type AuthUnavailableReason = 'offline' | 'gateway' | null

/**
 * Паузы между фоновыми попытками (мс). Последнее значение повторяется,
 * чтобы при упавшем сервисе не долбить его каждую секунду, но и не ждать
 * минутами, когда он поднимется.
 */
const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000]
/** Пока сети нет — редкий поллинг как страховка к событию `online`. */
const OFFLINE_RETRY_MS = 20_000

interface AuthStore {
  user: GatewayUser | null
  loading: boolean
  error: string | null
  availability: AuthAvailability
  /** Причина недоступности — определяет текст плашки. */
  reason: AuthUnavailableReason
  /** Момент следующей фоновой попытки (timestamp) или null. */
  nextRetryAt: number | null
  /** Номер текущей фоновой попытки (0 — попыток не было). */
  attempt: number
  load: (opts?: { silent?: boolean }) => Promise<void>
  retryNow: () => Promise<void>
  markUnavailable: () => void
  logout: () => Promise<void>
  clearError: () => void
}

// ── Фоновый реконнект ────────────────────────────────────────────────────
// Живёт вне стора: таймер — это побочный эффект, ему не место в state.
let retryTimer: ReturnType<typeof setTimeout> | null = null
let inFlight: Promise<void> | null = null

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false
}

function clearRetryTimer(): void {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

function scheduleRetry(delayMs: number): void {
  clearRetryTimer()
  useAuthStore.setState({ nextRetryAt: Date.now() + delayMs })
  retryTimer = setTimeout(() => {
    retryTimer = null
    void useAuthStore.getState().load({ silent: true })
  }, delayMs)
}

function retryDelay(attempt: number): number {
  if (isOffline()) return OFFLINE_RETRY_MS
  return RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]
}

/** Совместимость со старым preload, где auth:me возвращал просто профиль. */
function normalizeMeResult(result: unknown): {
  user: GatewayUser | null
  status: AuthAvailability
} {
  if (result && typeof result === 'object' && 'status' in (result as Record<string, unknown>)) {
    const r = result as { user?: GatewayUser | null; status: AuthAvailability }
    return { user: r.user ?? null, status: r.status }
  }
  const user = (result as GatewayUser | null) ?? null
  return { user, status: user ? 'authenticated' : 'unauthenticated' }
}

export const useAuthStore = create<AuthStore>((set, get) => ({
  user: null,
  loading: false,
  error: null,
  availability: 'unknown',
  reason: null,
  nextRetryAt: null,
  attempt: 0,

  load: async (opts = {}) => {
    const silent = opts.silent === true
    // Одна проверка за раз: ручной клик во время фоновой попытки не должен
    // порождать второй параллельный запрос.
    if (inFlight) return inFlight
    if (!silent) set({ loading: true, error: null })

    const task = (async () => {
      try {
        const normalized = normalizeMeResult(await window.syntee.auth.me())

        if (normalized.status === 'authenticated') {
          clearRetryTimer()
          set({
            user: normalized.user,
            loading: false,
            availability: 'authenticated',
            reason: null,
            nextRetryAt: null,
            attempt: 0,
          })
          return
        }

        if (normalized.status === 'unauthenticated') {
          // Сессии нет по-настоящему: токены стёрты main-процессом.
          clearRetryTimer()
          set({
            user: null,
            loading: false,
            availability: 'unauthenticated',
            reason: null,
            nextRetryAt: null,
            attempt: 0,
          })
          return
        }

        // unavailable — сеть/сервис. Профиль НЕ затираем: обрыв связи это не
        // logout, чаты и локальные функции продолжают работать.
        const attempt = get().attempt + 1
        set(state => ({
          user: normalized.user ?? state.user,
          loading: false,
          availability: 'unavailable',
          reason: isOffline() ? 'offline' : 'gateway',
          attempt,
        }))
        scheduleRetry(retryDelay(attempt - 1))
      } catch (err) {
        // Упал сам IPC — тоже временная проблема, а не выход из аккаунта.
        const attempt = get().attempt + 1
        set(state => ({
          user: state.user,
          loading: false,
          availability: 'unavailable',
          reason: isOffline() ? 'offline' : 'gateway',
          attempt,
          error: err instanceof Error ? err.message : 'Failed to load user',
        }))
        scheduleRetry(retryDelay(attempt - 1))
      } finally {
        inFlight = null
      }
    })()

    inFlight = task
    return task
  },

  /** Ручной повтор: сбрасывает backoff и проверяет сразу. */
  retryNow: async () => {
    clearRetryTimer()
    set({ attempt: 0, nextRetryAt: null })
    await get().load()
  },

  markUnavailable: () => {
    if (get().availability === 'unauthenticated') return
    set({ availability: 'unavailable', reason: 'offline' })
    scheduleRetry(OFFLINE_RETRY_MS)
  },

  logout: async () => {
    clearRetryTimer()
    await window.syntee.auth.logout()
    set({
      user: null,
      error: null,
      availability: 'unauthenticated',
      reason: null,
      nextRetryAt: null,
      attempt: 0,
    })
  },

  clearError: () => set({ error: null }),
}))

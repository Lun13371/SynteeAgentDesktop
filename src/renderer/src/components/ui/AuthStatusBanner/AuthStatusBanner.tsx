import { useEffect, useState } from 'react'
import AppIcon from '../AppIcon/AppIcon'
import { useAuthStore } from '../../../store/auth.store'
import './AuthStatusBanner.css'

/**
 * Показывает, почему профиль временно недоступен, но не маскирует это под logout.
 * Реконнект идёт в фоне по таймеру (backoff в auth.store), плашка лишь
 * показывает причину и сколько осталось до следующей попытки.
 */
export default function AuthStatusBanner() {
  const availability = useAuthStore(s => s.availability)
  const loading = useAuthStore(s => s.loading)
  const reason = useAuthStore(s => s.reason)
  const nextRetryAt = useAuthStore(s => s.nextRetryAt)
  const hasUser = useAuthStore(s => Boolean(s.user))
  const retryNow = useAuthStore(s => s.retryNow)

  const [online, setOnline] = useState(() => navigator.onLine)
  // 0 — «ещё не тикнуло»: до первого тика показываем текст без цифр,
  // чтобы не мелькало завышенное значение из устаревшего now.
  const [now, setNow] = useState(0)

  // Пересчёт обратного отсчёта только пока попытка запланирована.
  // Первый тик — через setTimeout(0), а не синхронно: setState прямо в теле
  // эффекта даёт каскадный рендер (запрещено линтером), а без немедленного
  // тика в первые полсекунды показывалось бы число из прошлого цикла.
  useEffect(() => {
    if (!nextRetryAt) return
    const tick = () => setNow(Date.now())
    const kick = setTimeout(tick, 0)
    const id = setInterval(tick, 500)
    return () => {
      clearTimeout(kick)
      clearInterval(id)
    }
  }, [nextRetryAt])

  useEffect(() => {
    const handleOnline = () => {
      setOnline(true)
      // Сеть вернулась — не ждём остаток backoff, проверяем сразу.
      // Если сессия и так жива, лишний запрос не нужен.
      const state = useAuthStore.getState()
      if (state.availability === 'authenticated' || state.availability === 'unknown') return
      void state.retryNow()
    }
    const handleOffline = () => {
      setOnline(false)
      useAuthStore.getState().markUnavailable()
    }
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])

  if (availability !== 'unavailable') return null

  const secondsLeft = nextRetryAt && now
    ? Math.max(0, Math.ceil((nextRetryAt - now) / 1000))
    : 0
  const countdown = secondsLeft > 0 ? secondsLeft : null
  const offline = !online || reason === 'offline'

  return (
    <div className="auth-status-banner" role="status" aria-live="polite">
      <AppIcon name={offline ? 'wifiOff' : 'cloudFog'} tone="warning" size="sm" />
      <span>
        {loading ? (
          <>Проверяем подключение к сервису авторизации…</>
        ) : offline ? (
          <>
            Нет интернета. Сессия сохранена, приложение работает локально
            {hasUser ? ', данные аккаунта на месте' : ''}.
            {countdown ? ` Реконнект в фоне через ${countdown} с.` : ' Реконнект в фоне.'}
          </>
        ) : (
          <>
            Сервис авторизации не отвечает. Сессия сохранена, работа продолжается локально.
            {countdown ? ` Повторная попытка через ${countdown} с.` : ' Переподключаемся в фоне.'}
          </>
        )}
      </span>
      <button
        type="button"
        className="auth-status-banner__retry"
        onClick={() => void retryNow()}
        disabled={loading}
      >
        {loading ? 'Проверка…' : 'Повторить сейчас'}
      </button>
    </div>
  )
}

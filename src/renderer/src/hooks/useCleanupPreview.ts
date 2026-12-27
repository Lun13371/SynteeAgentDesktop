import { useEffect, useState } from 'react'
import type { CleanupPreview } from '../../../shared/compactPreview'

interface UseCleanupPreviewArgs {
  chatId: string | null | undefined
  /** Токенов в следующем запросе: после сжатия/нового хода меняется → перезапрос. */
  tokens: number
  /** Счётчик сжатий сессии: плашка очистки меняет историю, даже если токены совпали. */
  compactCount: number
  enabled: boolean
}

/**
 * Предпросмотр лёгкой очистки инструментов (P2-24).
 *
 * Значение приходит из main (`chat:compactPreview`) — тот же анализ, что у
 * самой очистки. Запрос дебаунсится и перезапускается при смене чата, объёма
 * контекста или числа сжатий; всё остальное время кнопка и плитки показывают
 * последний известный результат. Ошибка IPC не ломает панель: просто нет
 * предпросмотра, и подпись кнопки считается по порогам.
 */
export function useCleanupPreview({
  chatId,
  tokens,
  compactCount,
  enabled,
}: UseCleanupPreviewArgs): CleanupPreview | null {
  const [state, setState] = useState<{ chatId: string | null; value: CleanupPreview | null }>({
    chatId: null,
    value: null,
  })

  useEffect(() => {
    if (!enabled || !chatId) return
    // Старый preload без метода предпросмотра не должен ронять панель.
    const api = window.syntee?.chat?.compactPreview
    if (typeof api !== 'function') return
    let alive = true
    const timer = setTimeout(() => {
      api(chatId)
        .then(preview => { if (alive && preview) setState({ chatId, value: preview }) })
        .catch(() => { /* предпросмотр необязателен */ })
    }, 600)
    return () => { alive = false; clearTimeout(timer) }
  }, [chatId, tokens, compactCount, enabled])

  return state.chatId === chatId ? state.value : null
}

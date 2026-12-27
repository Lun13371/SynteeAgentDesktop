import { useCallback, useEffect, useRef, useState } from 'react'
import type { Virtualizer } from '@tanstack/react-virtual'
import type { Message } from '../../../shared/types'

// ── useMessageJump — переход к сообщению из навигатора (миникарта/поиск) ────
// Раньше прыжок делался «в лоб»: unpin() + virtualizer.scrollToIndex(). Это не
// работало, потому что unpin() запоминает текущий якорь чтения, а якорь-гард
// автоскролла на первом же scroll-тике возвращает ленту на старое место (или
// прямо откатывает движение вниз). Здесь прыжок идёт через beginJump/endJump
// движка (окно подавления гарда) + доводка позиции по фактическому DOM-ряду
// (виртуализатор мог ещё не перемерить высоту) + подсветка цели.
//
// Прыжок ставит сообщение к ВЕРХНЕМУ краю (align: 'start'): длинный ответ надо
// читать с начала, а не с середины.
//
// Дополнительно хранится «место чтения» до прыжка — для кнопки «Вернуться».

/** Сколько держится подсветка целевого сообщения. */
const FLASH_MS = 1800
/** Сколько живёт кнопка «Вернуться» (потом сама убирается). */
const RETURN_TTL_MS = 20000
/** Отступ цели от верхнего края вьюпорта. */
const TOP_PAD = 8
/** Сколько максимум доводим позицию после scrollToIndex (перемеры высот). */
const ALIGN_TIMEOUT_MS = 600

export interface MessageJumpReturnTarget {
  id: string
  label: string
}

export interface MessageJump {
  /** Прыжок к сообщению по индексу ПОЛНОГО массива displayMessages. */
  jumpToIndex: (origIndex: number) => void
  /** id подсвеченного сообщения (или null). */
  flashId: string | null
  /** Куда вернуться после прыжка (кнопка «Вернуться»). */
  returnTarget: MessageJumpReturnTarget | null
  /** Вернуться к месту чтения до последнего прыжка. */
  returnToPrevious: () => void
}

interface UseMessageJumpOptions {
  virtualizer: Virtualizer<HTMLDivElement, Element>
  scrollContainerRef: React.RefObject<HTMLDivElement | null>
  /** displayMessages (включая псевдо-сообщения). */
  messages: Message[]
  /** Начать программную навигацию (движок автоскролла). */
  beginJump: () => void
  /** Завершить программную навигацию (движок автоскролла). */
  endJump: () => void
  /** Идёт ли ещё навигация (false — пользователь перехватил скролл). */
  isJumping: () => boolean
  /** Смена чата — сбрасываем подсветку и «вернуться». */
  chatId?: string | null
}

function roleLabel(role: Message['role']): string {
  if (role === 'user') return 'Вы'
  if (role === 'assistant') return 'Syntee'
  return 'Система'
}

function shortText(text: string | undefined): string {
  if (!text) return '[вложение]'
  const clean = text
    .replace(/```[\s\S]*?```/g, '[код]')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length > 60 ? `${clean.slice(0, 60)}…` : clean
}

function findRow(el: HTMLElement, msgId: string): HTMLElement | null {
  const rows = el.querySelectorAll<HTMLElement>('[data-msg-id]')
  for (const row of rows) {
    if (row.dataset.msgId === msgId) return row
  }
  return null
}

/** Первый ряд, реально видимый в контейнере (верхняя граница вьюпорта). */
function firstVisibleRow(el: HTMLElement): { id: string; top: number } | null {
  const boxTop = el.getBoundingClientRect().top
  const rows = el.querySelectorAll<HTMLElement>('[data-msg-id]')
  for (const row of rows) {
    const r = row.getBoundingClientRect()
    if (r.bottom > boxTop + 4 && row.dataset.msgId) {
      return { id: row.dataset.msgId, top: r.top - boxTop }
    }
  }
  return null
}

export function useMessageJump({
  virtualizer,
  scrollContainerRef,
  messages,
  beginJump,
  endJump,
  isJumping,
  chatId,
}: UseMessageJumpOptions): MessageJump {
  // Состояние помечается chatId: после смены чата «старое» просто перестаёт
  // отдаваться (дериват), без setState в эффекте (react-hooks/set-state-in-effect).
  const [flash, setFlash] = useState<{ chatId: string | null | undefined; id: string } | null>(null)
  const [ret, setRet] = useState<{
    chatId: string | null | undefined
    target: MessageJumpReturnTarget
  } | null>(null)

  const flashId = flash && flash.chatId === chatId ? flash.id : null
  const returnTarget = ret && ret.chatId === chatId ? ret.target : null

  // Свежие данные без пересоздания jumpToIndex (React Compiler не любит
  // самоссылки useCallback — ref-обёртки снимают вопрос). Пишем ref в эффекте,
  // а не в рендере (react-hooks/refs).
  const messagesRef = useRef(messages)
  useEffect(() => {
    messagesRef.current = messages
  }, [messages])
  const returnTargetRef = useRef<MessageJumpReturnTarget | null>(null)
  useEffect(() => {
    returnTargetRef.current = returnTarget
  }, [returnTarget])

  // Токен прыжка: новый прыжок отменяет доводку предыдущего.
  const tokenRef = useRef(0)
  const rafRef = useRef<number | null>(null)
  const flashTimerRef = useRef(0)
  const returnTimerRef = useRef(0)

  const clearTimers = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    clearTimeout(flashTimerRef.current)
    clearTimeout(returnTimerRef.current)
  }, [])

  useEffect(() => clearTimers, [clearTimers])

  // Смена чата — отменяем незавершённую доводку и таймеры (состояние «сбрасывает»
  // дериват по chatId выше, setState здесь не нужен).
  useEffect(() => {
    tokenRef.current++
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    clearTimeout(flashTimerRef.current)
    clearTimeout(returnTimerRef.current)
  }, [chatId])

  const jumpToIndex = useCallback((origIndex: number) => {
    const el = scrollContainerRef.current
    const list = messagesRef.current
    const target = list[origIndex]
    if (!el || !target) return

    const token = ++tokenRef.current
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    clearTimeout(flashTimerRef.current)

    // 1) Запомнить место чтения ДО прыжка (для кнопки «Вернуться»).
    const prev = firstVisibleRow(el)
    if (prev && prev.id !== target.id) {
      const prevMsg = list.find(m => m.id === prev.id)
      setRet({
        chatId,
        target: {
          id: prev.id,
          label: prevMsg
            ? `${roleLabel(prevMsg.role)}: ${shortText(prevMsg.content)}`
            : 'место чтения'
        }
      })
      clearTimeout(returnTimerRef.current)
      returnTimerRef.current = window.setTimeout(() => setRet(null), RETURN_TTL_MS)
    }

    // 2) Программный режим: отлип + подавление якорь-гарда.
    setFlash(null)
    beginJump()

    // 3) Прыжок к НАЧАЛУ сообщения.
    virtualizer.scrollToIndex(origIndex, { align: 'start', behavior: 'auto' })

    // 4) Доводка: виртуализатор мог ещё не знать реальную высоту ряда, а
    //    сообщение выше могло перемериться (KaTeX/картинки/код) — выравниваем
    //    цель по верхнему краю, пока не встанет ровно (или не выйдет таймаут).
    const startedAt = performance.now()
    const flashTarget = (): void => {
      setFlash({ chatId, id: target.id })
      flashTimerRef.current = window.setTimeout(() => setFlash(null), FLASH_MS)
    }
    const settle = (): void => {
      rafRef.current = null
      if (token !== tokenRef.current) return
      // Пользователь сам взялся за скролл — не мешаем ему, только подсветим цель.
      if (!isJumping()) {
        flashTarget()
        return
      }
      const row = findRow(el, target.id)
      let aligned = false
      if (row) {
        const delta =
          row.getBoundingClientRect().top - el.getBoundingClientRect().top - TOP_PAD
        if (Math.abs(delta) > 2) el.scrollTop += delta
        else aligned = true
      }
      if (!aligned && performance.now() - startedAt < ALIGN_TIMEOUT_MS) {
        rafRef.current = requestAnimationFrame(settle)
        return
      }
      // 5) Финал: якорь — по фактической позиции, цель подсвечиваем.
      endJump()
      flashTarget()
    }
    rafRef.current = requestAnimationFrame(settle)
  }, [beginJump, chatId, endJump, isJumping, scrollContainerRef, virtualizer])

  const returnToPrevious = useCallback(() => {
    const target = returnTargetRef.current
    if (!target) return
    const idx = messagesRef.current.findIndex(m => m.id === target.id)
    if (idx < 0) {
      setRet(null)
      return
    }
    // jumpToIndex сам перезапишет «вернуться» текущей позицией → кнопка
    // работает как переключатель между двумя местами.
    jumpToIndex(idx)
  }, [jumpToIndex])

  return { jumpToIndex, flashId, returnTarget, returnToPrevious }
}

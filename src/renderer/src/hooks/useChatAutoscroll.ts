import { useCallback, useEffect, useRef } from 'react'
import { useSmartScroll } from './useSmartScroll'

// ── useChatAutoscroll — адаптер чата над Smart Scroll ───────────────────────
// Раньше здесь жила отдельная 559-строчная реализация «прилип/отлип» с
// пофреймовым шагом (зависел от герцовки монитора), постоянным опросом
// геометрии и ручным управлением кнопкой «вниз» из десятка мест — из-за
// этого кнопка появлялась, когда пользователь уже был внизу.
//
// Теперь вся логика — в едином движке (hooks/scroll/scrollEngine.ts):
//   • состояния follow / reading / navigating;
//   • догон низа по времени (exp), а не по числу кадров;
//   • магнит у низа (snap) при движении вниз;
//   • якорь чтения по стабильному id сообщения;
//   • кнопка «вниз» — производная от фактической геометрии (гистерезис).
//
// Публичный API сохранён: ChatPage и SplitChatPane не меняют логику работы
// со скроллом, только передают ref на контент ленты (виртуализированный
// контейнер), чтобы движок видел рост высоты.

export interface UseChatAutoscrollOptions {
  /** Скролл-контейнер ленты (.chat-messages). */
  scrollContainerRef: React.RefObject<HTMLDivElement | null>
  /** Контент ленты (контейнер высотой virtualizer.getTotalSize()). */
  contentRef?: React.RefObject<HTMLElement | null>
  /** Доп. логика в rAF-throttled scroll-хендлере (догрузка старых у верха). */
  onScrollExtra?: () => void
  /** Идёт ли стриминг ответа. Автодоводка работает только когда true. */
  isStreaming?: boolean
}

export interface ChatAutoscroll {
  /** true = «прилип» к низу. Читать/писать можно как обычный ref. */
  pinnedRef: React.MutableRefObject<boolean>
  showScrollDownBtn: boolean
  /** Оставлено для совместимости: видимость кнопки считает движок. */
  setShowScrollDownBtn: (v: boolean) => void
  /** Закрепить и доехать до низа. instant=true — мгновенный прыжок. */
  pin: (instant?: boolean) => void
  /** Отлепить от низа (пользователь читает). */
  unpin: () => void
  /** Начать программную навигацию к сообщению (миникарта, поиск). */
  beginJump: () => void
  /** Завершить программную навигацию. */
  endJump: () => void
  isJumping: () => boolean
  /** Мгновенный скролл к низу без смены состояния. */
  scrollToBottomInstant: () => void
  /** Перечитать геометрию после внешней записи scrollTop. */
  syncScrollState: () => void
  handleScroll: () => void
  handleWheel: (e: React.WheelEvent<HTMLDivElement>) => void
  handleMouseDown: (e: React.MouseEvent<HTMLDivElement>) => void
  handleTouchStart: (e: React.TouchEvent<HTMLDivElement>) => void
  handleTouchMove: (e: React.TouchEvent<HTMLDivElement>) => void
}

export function useChatAutoscroll({
  scrollContainerRef,
  contentRef,
  onScrollExtra,
  isStreaming = false,
}: UseChatAutoscrollOptions): ChatAutoscroll {
  const isStreamingRef = useRef(isStreaming)
  useEffect(() => {
    isStreamingRef.current = isStreaming
  })

  const onScrollExtraRef = useRef(onScrollExtra)
  useEffect(() => {
    onScrollExtraRef.current = onScrollExtra
  })

  const scroll = useSmartScroll({
    preset: 'chat',
    scrollRef: scrollContainerRef,
    contentRef,
    followGate: () => isStreamingRef.current,
    onScroll: () => onScrollExtraRef.current?.(),
  })

  const noop = useCallback((_v: boolean) => {}, [])

  return {
    pinnedRef: scroll.pinnedRef,
    showScrollDownBtn: scroll.showJumpButton,
    setShowScrollDownBtn: noop,
    pin: scroll.pinToBottom,
    unpin: scroll.unpin,
    beginJump: scroll.beginNavigate,
    endJump: scroll.endNavigate,
    isJumping: scroll.isNavigating,
    scrollToBottomInstant: scroll.scrollToBottomInstant,
    syncScrollState: scroll.syncGeometry,
    handleScroll: scroll.handleScroll,
    handleWheel: scroll.handleWheel,
    handleMouseDown: scroll.handleMouseDown,
    handleTouchStart: scroll.handleTouchStart,
    handleTouchMove: scroll.handleTouchMove,
  }
}

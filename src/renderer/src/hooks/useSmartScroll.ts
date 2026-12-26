import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ScrollEngine } from './scroll/scrollEngine'
import { SCROLL_PRESETS, type ScrollPresetName } from './scroll/scrollPresets'

// ── useSmartScroll — React-обёртка над единым движком прокрутки ─────────────
// Один и тот же хук для чата, split-чата, ToolChain, рассуждений и вывода
// команд. Компонент отдаёт свои ref'ы и правила («когда автодоводка
// разрешена», «когда можно показывать кнопку»), а состояние, физику догона,
// магнит, якорь чтения и видимость кнопки целиком считает движок.

export interface UseSmartScrollOptions {
  preset: ScrollPresetName
  /** Прокручиваемый контейнер. Если не передан — используется viewportRef. */
  scrollRef?: React.RefObject<HTMLElement | null>
  /** Внутренний контент (его рост/сжатие ловит ResizeObserver). */
  contentRef?: React.RefObject<HTMLElement | null>
  /** Разрешена ли автодоводка к низу (идёт стрим/живой прогон). */
  followGate?: () => boolean
  /** Можно ли показывать кнопку возврата к низу (по умолчанию — да). */
  buttonEnabled?: boolean
  /** Отклик на scroll (догрузка старых сообщений у верха). */
  onScroll?: () => void
}

export interface SmartScroll {
  /** Внутренний ref контейнера — если свой не передавали. */
  viewportRef: React.RefObject<HTMLDivElement | null>
  /** Кнопка «вниз»: производная от реальной геометрии и состояния. */
  showJumpButton: boolean
  isFollowing: () => boolean
  /** Совместимость: позволяет читать/менять «прилип» как флаг. */
  pinnedRef: React.MutableRefObject<boolean>
  pinToBottom: (instant?: boolean) => void
  unpin: () => void
  beginNavigate: () => void
  endNavigate: () => void
  isNavigating: () => boolean
  scrollToBottomInstant: () => void
  syncGeometry: () => void
  /** Сообщить движку, что контент изменился (области без узла-контента). */
  notifyLayout: () => void
  handleScroll: () => void
  handleWheel: (e: React.WheelEvent<HTMLDivElement>) => void
  handleMouseDown: (e: React.MouseEvent<HTMLDivElement>) => void
  handleTouchStart: (e: React.TouchEvent<HTMLDivElement>) => void
  handleTouchMove: (e: React.TouchEvent<HTMLDivElement>) => void
}

export function useSmartScroll(options: UseSmartScrollOptions): SmartScroll {
  const { preset } = options
  const internalRef = useRef<HTMLDivElement | null>(null)
  const [showJumpButton, setShowJumpButton] = useState(false)

  // Свежие опции для колбэков движка (он живёт вне рендера).
  const cfgRef = useRef(options)
  useEffect(() => {
    cfgRef.current = options
  })

  // Движок создаётся один раз. Геттеры ref'ов привязываются ниже, в эффекте:
  // обращаться к ref во время рендера нельзя (react-hooks/refs).
  const [engine] = useState(
    () =>
      new ScrollEngine({
        preset: SCROLL_PRESETS[preset],
        getElement: () => null,
        onButtonChange: setShowJumpButton,
      }),
  )

  // Опции + дожидание контейнера. Без массива зависимостей: каждый рендер
  // обновляем гейты и пробуем прикрепиться (контейнер может монтироваться
  // позже — условный рендер ленты, раскрытие окна ToolChain, открытие reasoning).
  useEffect(() => {
    cfgRef.current = options
    engine.setOptions({
      preset: SCROLL_PRESETS[preset],
      followGate: options.followGate,
      buttonEnabled: options.buttonEnabled,
      onScroll: () => cfgRef.current.onScroll?.(),
      getElement: () => cfgRef.current.scrollRef?.current ?? internalRef.current,
      getContent: () => cfgRef.current.contentRef?.current ?? null,
    })
    engine.ensure()
  })

  // Подписки живут столько же, сколько компонент.
  useEffect(() => {
    engine.attach()
    return () => engine.detach()
  }, [engine])

  const pinToBottom = useCallback((instant?: boolean) => engine.pin(instant), [engine])
  const unpin = useCallback(() => engine.unpin(), [engine])
  const beginNavigate = useCallback(() => engine.beginNavigate(), [engine])
  const endNavigate = useCallback(() => engine.endNavigate(), [engine])
  const isNavigating = useCallback(() => engine.isNavigating(), [engine])
  const isFollowing = useCallback(() => engine.isFollowing(), [engine])
  const scrollToBottomInstant = useCallback(() => engine.scrollToBottomInstant(), [engine])
  const syncGeometry = useCallback(() => engine.syncGeometry(), [engine])
  const notifyLayout = useCallback(() => engine.notifyLayout(), [engine])
  const handleScroll = useCallback(() => engine.handleScroll(), [engine])
  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => engine.wheelIntent(e.deltaY, e.target as EventTarget),
    [engine],
  )
  const handleMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => engine.pointerDownIntent(e.button),
    [engine],
  )
  const handleTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => engine.touchStartIntent(e.touches[0]?.clientY ?? null),
    [engine],
  )
  const handleTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => engine.touchMoveIntent(e.touches[0]?.clientY ?? null),
    [engine],
  )

  const pinnedRef = useMemo<React.MutableRefObject<boolean>>(
    () => ({
      get current() {
        return engine.isFollowing()
      },
      set current(v: boolean) {
        if (v) engine.pin(false)
        else engine.unpin()
      },
    }),
    [engine],
  )

  return {
    viewportRef: internalRef,
    showJumpButton,
    isFollowing,
    pinnedRef,
    pinToBottom,
    unpin,
    beginNavigate,
    endNavigate,
    isNavigating,
    scrollToBottomInstant,
    syncGeometry,
    notifyLayout,
    handleScroll,
    handleWheel,
    handleMouseDown,
    handleTouchStart,
    handleTouchMove,
  }
}

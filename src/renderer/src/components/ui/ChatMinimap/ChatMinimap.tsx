import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Search, ArrowUp, ArrowDown, Undo2 } from 'lucide-react'
import type { Virtualizer } from '@tanstack/react-virtual'
import type { Message } from '../../../../../shared/types'
import { useSettingsStore } from '../../../store/settings.store'
import {
  PSEUDO_IDS,
  snippet,
  roleLabel,
  formatTime,
  messageWeight,
  hasCode,
  isError,
  toolCount
} from './minimapShared'
import { ChatMinimapPanel } from './ChatMinimapPanel'
import './ChatMinimap.css'

// ── ChatMinimap — миникарта сообщений (полоса слева по центру чата) ─────────
// Одна палочка = сообщение (или группа соседних, если лента длинная).
// Раскладка РАВНОМЕРНАЯ по индексам сообщений: шаг между палочками одинаковый,
// поэтому карта читается как ровная линейка, а индикатор вьюпорта (считается по
// индексам видимых сообщений) точно совпадает с палочками. Полоса больше не
// скроллится сама — она всегда показывает весь диалог целиком.
//
// Клик — переход к сообщению (pages делают прыжок через useMessageJump:
// beginJump → scrollToIndex → доводка → подсветка). Ховер — превью «окно ±1»
// (строки кликабельны). Лупа / Ctrl+Shift+M — панель «все сообщения» (поиск,
// фильтры, сортировка). Автооткрытие панели по наведению убрано: оно мешало
// выбирать сообщения и перекрывало ленту.
//
// Показывается только когда есть скролл и сообщений >= MIN_MESSAGES.
// Включается/выключается в настройках ('chatMinimap', по умолчанию вкл).

const MIN_MESSAGES = 3
/** Максимальная высота полосы — доля от высоты контейнера. */
const STRIP_MAX_RATIO = 0.45
/** Абсолютный потолок высоты полосы (px) — на огромных мониторах. */
const MAX_TRACK_H = 320
/** Минимальный шаг между палочками (px) — ниже него начинаем группировать. */
const MIN_SLOT_H = 4
/** Максимальный шаг (px) — выше него полоса не растягивается (короткий чат). */
const MAX_SLOT_H = 14
const BAR_MIN = 6
const BAR_MAX = 14
/** Grace превью — успеть с точки дойти до строки соседа. */
const HOVER_GRACE = 150

interface Dot {
  origIndex: number
  role: Message['role']
  id: string
  isPinned: boolean
  hasCode: boolean
  isError: boolean
  weight: number
}

interface Slot {
  key: string
  firstOrigIndex: number
  lastOrigIndex: number
  count: number
  role: Message['role']
  isPinned: boolean
  hasCode: boolean
  isError: boolean
  hasUser: boolean
  weight: number
  /** Центр слота по вертикали, доля 0..1 от высоты полосы. */
  center: number
}

interface ChatMinimapProps {
  /** Виртуализатор ленты — для scrollToIndex и активного индекса. */
  virtualizer: Virtualizer<HTMLDivElement, Element>
  /** displayMessages страницы (включая псевдо — они отфильтровываются). */
  messages: Message[]
  scrollContainerRef: React.RefObject<HTMLDivElement | null>
  /** Переход к сообщению (индекс в displayMessages). Прыжок делает страница
   *  через useMessageJump — с подавлением якорь-гарда автоскролла. */
  onJumpIndex?: (origIndex: number) => void
  /** Есть ещё не загруженные старые сообщения → поиск не по всей истории. */
  historyPartial?: boolean
  /** Всего сообщений в чате по БД (для подсказки об охвате поиска). */
  totalCount?: number
  /** Подпись места чтения для кнопки «Вернуться» (null — кнопки нет). */
  returnLabel?: string | null
  onReturn?: () => void
}

/** Позиция индикатора видимой области: прямая запись в style (без ре-рендера
 *  списка точек на каждый кадр скролла).
 *
 *  Индикатор считается ПО ИНДЕКСАМ реально видимых сообщений, а не по пикселям
 *  scrollTop/scrollHeight: полоса — это список сообщений, разложенный равномерно
 *  по индексам, поэтому только индексный расчёт совпадает с палочками. Пиксельный
 *  давал индикатор «не там» (высоты сообщений в чате не пропорциональны их
 *  количеству — один длинный ответ занимает пол-экрана). */
function applyViewport(
  view: HTMLElement,
  el: HTMLElement,
  items: Array<{ index: number; start: number; end: number }>,
  slots: Slot[]
): void {
  if (slots.length === 0 || items.length === 0) return
  const st = el.scrollTop
  const ch = el.clientHeight
  // Реально видимые ряды (без overscan-запаса виртуализатора).
  let firstOrig = -1
  let lastOrig = -1
  for (const it of items) {
    if (it.end <= st || it.start >= st + ch) continue
    if (firstOrig < 0) firstOrig = it.index
    lastOrig = it.index
  }
  if (firstOrig < 0) return

  let firstSlot = 0
  for (let i = 0; i < slots.length; i++) {
    if (slots[i].lastOrigIndex >= firstOrig) {
      firstSlot = i
      break
    }
  }
  let lastSlot = slots.length - 1
  for (let i = slots.length - 1; i >= 0; i--) {
    if (slots[i].firstOrigIndex <= lastOrig) {
      lastSlot = i
      break
    }
  }

  const total = slots.length
  const top = (firstSlot / total) * 100
  const h = Math.max(((lastSlot - firstSlot + 1) / total) * 100, 3)
  view.style.top = `${Math.max(0, Math.min(top, 100 - h))}%`
  view.style.height = `${h}%`
}

function ChatMinimap({
  virtualizer,
  messages,
  scrollContainerRef,
  onJumpIndex,
  historyPartial = false,
  totalCount,
  returnLabel = null,
  onReturn
}: ChatMinimapProps) {
  const enabled = useSettingsStore(s => (s.settings['chatMinimap'] as boolean | undefined) ?? true)

  // Точки по реальным сообщениям с исходными индексами в displayMessages
  // (прыжок работает по индексу ПОЛНОГО массива, включая псевдо).
  const dots = useMemo<Dot[]>(() => {
    const result: Dot[] = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (PSEUDO_IDS.has(m.id)) continue
      result.push({
        origIndex: i,
        role: m.role,
        id: m.id,
        isPinned: !!m.isPinned,
        hasCode: hasCode(m),
        isError: isError(m),
        weight: messageWeight(m)
      })
    }
    return result
  }, [messages])

  const [activeOrigIndex, setActiveOrigIndex] = useState(-1)
  const [hasOverflow, setHasOverflow] = useState(false)
  const [containerH, setContainerH] = useState(0)
  const [hover, setHover] = useState<{ origIndex: number; count: number; top: number } | null>(null)
  const [panelOpen, setPanelOpen] = useState(false)
  const [panelAnchorTop, setPanelAnchorTop] = useState(0)
  const [panelHostH, setPanelHostH] = useState(0)
  const [panelAutoFocus, setPanelAutoFocus] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<HTMLDivElement>(null)

  const tHover = useRef(0)
  const clearTimers = useCallback(() => {
    clearTimeout(tHover.current)
  }, [])
  useEffect(() => clearTimers, [clearTimers])

  const onJumpRef = useRef(onJumpIndex)
  useEffect(() => {
    onJumpRef.current = onJumpIndex
  })

  // Высота полосы: доля контейнера, но не больше потолка И не больше, чем нужно
  // под сами палочки (иначе в коротком чате они висят с огромными промежутками).
  const trackH = useMemo(() => {
    const byContainer = Math.min(Math.round(containerH * STRIP_MAX_RATIO), MAX_TRACK_H)
    const byContent = dots.length * MAX_SLOT_H
    return Math.max(60, Math.min(byContainer, byContent, MAX_TRACK_H))
  }, [containerH, dots.length])

  // ── Слоты: РАВНОМЕРНАЯ сетка по индексам сообщений ──────────────────────
  // Раньше раскладка шла по «весу» сообщения (длина текста) — палочки
  // сбивались в кучи и промежутки выглядели случайными, карта не читалась.
  // Теперь шаг между палочками одинаковый, а в длинной ленте сообщения
  // равномерно объединяются в группы по количеству.
  const slots = useMemo<Slot[]>(() => {
    if (dots.length === 0) return []
    const maxSlots = Math.max(8, Math.floor(trackH / MIN_SLOT_H))
    const groupSize = Math.max(1, Math.ceil(dots.length / maxSlots))
    const groups: Dot[][] = []
    for (let i = 0; i < dots.length; i += groupSize) {
      groups.push(dots.slice(i, i + groupSize))
    }
    const n = groups.length
    return groups.map((g, i) => ({
      key: g[0].id,
      firstOrigIndex: g[0].origIndex,
      lastOrigIndex: g[g.length - 1].origIndex,
      count: g.length,
      role: g[0].role,
      isPinned: g.some(d => d.isPinned),
      hasCode: g.some(d => d.hasCode),
      isError: g.some(d => d.isError),
      hasUser: g.some(d => d.role === 'user'),
      weight: g.reduce((x, d) => x + d.weight, 0),
      center: (i + 0.5) / n
    }))
  }, [dots, trackH])

  // Свежий список слотов для скролл-хендлера (без переподписки листенера).
  const slotsRef = useRef<Slot[]>([])
  useEffect(() => {
    slotsRef.current = slots
  }, [slots])

  // ── Скролл ленты: активное сообщение + индикатор вьюпорта + overflow ──────
  useEffect(() => {
    let raf = 0
    let cancelled = false
    let ro: ResizeObserver | undefined
    let el: HTMLElement | null = null
    const update = () => {
      if (cancelled) return
      const e = scrollContainerRef.current
      if (!e) return
      const sh = e.scrollHeight
      const ch = e.clientHeight
      const st = e.scrollTop
      setHasOverflow(sh - ch > 24)
      setContainerH(ch)

      const items = virtualizer.getVirtualItems()

      // Индикатор видимой области — по индексам видимых сообщений.
      const view = viewRef.current
      if (view) applyViewport(view, e, items, slotsRef.current)

      const center = st + ch / 2
      let idx = items.length ? items[items.length - 1].index : -1
      for (const it of items) {
        if (it.end >= center) {
          idx = it.index
          break
        }
      }
      setActiveOrigIndex(idx)
    }
    const onScroll = () => {
      if (raf) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(update)
    }
    const attach = () => {
      if (cancelled) return
      el = scrollContainerRef.current
      if (!el) {
        raf = requestAnimationFrame(attach)
        return
      }
      update()
      ro = new ResizeObserver(update)
      ro.observe(el)
      el.addEventListener('scroll', onScroll, { passive: true })
    }
    attach()
    return () => {
      cancelled = true
      if (raf) cancelAnimationFrame(raf)
      ro?.disconnect()
      el?.removeEventListener('scroll', onScroll)
    }
  }, [virtualizer, scrollContainerRef, messages.length])

  // Индикатор смонтировался позже первого замера (миникарта появляется только
  // при наличии скролла) — ставим его на место сразу, не дожидаясь скролла.
  // Также пересчитываем при изменении числа сообщений/высоты полосы: слоты
  // перестроились — индикатор должен совпадать с новой сеткой.
  useEffect(() => {
    const e = scrollContainerRef.current
    const view = viewRef.current
    if (e && view) applyViewport(view, e, virtualizer.getVirtualItems(), slotsRef.current)
  }, [hasOverflow, trackH, messages.length, slots, scrollContainerRef, virtualizer])

  // Геометрия «хоста» (содержащего блока .chat-main): панель и превью —
  // position: absolute, т.к. .chat-main имеет contain: layout и всё равно
  // становится containing block для fixed-потомков. Раньше координаты считались
  // от окна и панель/превью уезжали по вертикали.
  const hostMetrics = useCallback(() => {
    const host = (rootRef.current?.offsetParent as HTMLElement | null) ?? null
    const r = host?.getBoundingClientRect() ?? scrollContainerRef.current?.getBoundingClientRect()
    if (!r) return { top: 0, height: window.innerHeight }
    return { top: r.top, height: r.height }
  }, [scrollContainerRef])

  const handleClick = useCallback((origIndex: number) => {
    onJumpRef.current?.(origIndex)
  }, [])

  // Панель закрывается по Esc, крестику, клику ВНЕ неё и после перехода.
  // Раньше она закрывалась через 250 мс после ухода курсора — поиск и чтение
  // списка обрывались, стоило увести мышь (например, к ленте).
  useEffect(() => {
    if (!panelOpen) return
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null
      if (t?.closest('.chat-minimap-panel, .chat-minimap')) return
      setPanelOpen(false)
    }
    window.addEventListener('pointerdown', onDown, true)
    return () => window.removeEventListener('pointerdown', onDown, true)
  }, [panelOpen])

  // Ctrl+Shift+M — открыть/закрыть навигатор.
  useEffect(() => {
    if (!enabled) return
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.shiftKey || e.key.toLowerCase() !== 'm') return
      e.preventDefault()
      setPanelOpen(prev => {
        if (prev) return false
        const host = hostMetrics()
        setPanelAnchorTop(host.height / 2)
        setPanelHostH(host.height)
        setPanelAutoFocus(true)
        return true
      })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [enabled, hostMetrics])

  const handleDotEnter = (slot: Slot, clientY: number) => {
    clearTimeout(tHover.current)
    const host = hostMetrics()
    const maxTop = Math.max(host.height - 250, 8)
    setHover({
      origIndex: slot.firstOrigIndex,
      count: slot.count,
      top: Math.min(Math.max(clientY - host.top - 70, 8), maxTop)
    })
  }
  const handleDotLeave = () => {
    clearTimeout(tHover.current)
    tHover.current = window.setTimeout(() => setHover(null), HOVER_GRACE)
  }
  const handlePreviewEnter = () => {
    clearTimeout(tHover.current)
  }
  const handlePreviewLeave = () => {
    setHover(null)
  }
  const handleMenuClick = (e: React.MouseEvent) => {
    clearTimers()
    if (panelOpen) {
      setPanelOpen(false)
      return
    }
    const host = hostMetrics()
    setPanelAnchorTop(e.clientY - host.top)
    setPanelHostH(host.height)
    setPanelAutoFocus(true)
    setPanelOpen(true)
  }

  if (!enabled || dots.length < MIN_MESSAGES || !hasOverflow) return null

  // Активный слот — тот, что содержит сообщение в центре вьюпорта.
  let activeSlotIdx = -1
  for (let i = 0; i < slots.length; i++) {
    if (slots[i].firstOrigIndex <= activeOrigIndex) activeSlotIdx = i
    else break
  }

  const hoverMsg = hover ? messages[hover.origIndex] : null

  // Соседи для превью «окно ±1»: ближайшее реальное сообщение в направлении
  // (между ними могут быть псевдо-сообщения — их пропускаем).
  const nearestReal = (from: number, dir: -1 | 1) => {
    let i = from + dir
    while (i >= 0 && i < messages.length) {
      if (!PSEUDO_IDS.has(messages[i].id)) return { origIndex: i, msg: messages[i] }
      i += dir
    }
    return null
  }
  const prevReal = hover ? nearestReal(hover.origIndex, -1) : null
  const nextReal = hover ? nearestReal(hover.origIndex, 1) : null

  return (
    <>
      <div className="chat-minimap" ref={rootRef}>
        {/* Кнопка-лупа: панель «все сообщения» (поиск, фильтры, сортировка). */}
        <button
          type="button"
          className={[
            'chat-minimap-menu-btn',
            panelOpen ? 'chat-minimap-menu-btn--active' : ''
          ]
            .filter(Boolean)
            .join(' ')}
          onClick={handleMenuClick}
          aria-label="Все сообщения (поиск и фильтры)"
          title="Все сообщения — поиск и фильтры (Ctrl+Shift+M)"
        >
          <Search size={11} strokeWidth={2.5} />
        </button>

        {/* Полоса: равномерная карта всей ленты (без собственного скролла). */}
        <div className="chat-minimap-track" style={{ height: `${trackH}px` }}>
          <div className="chat-minimap-view" ref={viewRef} />
          {slots.map((slot, i) => {
            // Длина штриха — по СРЕДНЕМУ весу сообщений слота (в группе иначе
            // сумма всегда упиралась бы в максимум и все палочки были бы равны).
            const avgWeight = slot.count > 0 ? slot.weight / slot.count : 1
            const barLen = Math.round(
              Math.max(BAR_MIN, Math.min(BAR_MAX, BAR_MIN + Math.min(avgWeight, 5) * 1.4))
            )
            return (
              <button
                key={slot.key}
                type="button"
                className={[
                  'chat-minimap-dot',
                  `chat-minimap-dot--${slot.role}`,
                  slot.hasUser && slot.role !== 'user' ? 'chat-minimap-dot--mixed' : '',
                  slot.isPinned ? 'chat-minimap-dot--pinned' : '',
                  slot.hasCode ? 'chat-minimap-dot--code' : '',
                  slot.isError ? 'chat-minimap-dot--error' : '',
                  i === activeSlotIdx ? 'chat-minimap-dot--active' : ''
                ]
                  .filter(Boolean)
                  .join(' ')}
                style={{
                  top: `${slot.center * 100}%`,
                  '--bar-len': `${barLen}px`
                } as React.CSSProperties}
                onClick={() => handleClick(slot.firstOrigIndex)}
                onMouseEnter={e => handleDotEnter(slot, e.clientY)}
                onMouseLeave={handleDotLeave}
                aria-label={
                  slot.count > 1
                    ? `Группа из ${slot.count} сообщений`
                    : `Сообщение ${i + 1} из ${slots.length}`
                }
              />
            )
          })}
        </div>

        {/* Начало / конец чата — быстрый переход без прокрутки полосы. */}
        <div className="chat-minimap-nav">
          <button
            type="button"
            className="chat-minimap-nav-btn"
            onClick={() => handleClick(slots[0].firstOrigIndex)}
            aria-label="В начало чата"
            title="В начало чата"
          >
            <ArrowUp size={10} strokeWidth={2.5} />
          </button>
          <button
            type="button"
            className="chat-minimap-nav-btn"
            onClick={() => handleClick(slots[slots.length - 1].lastOrigIndex)}
            aria-label="В конец чата"
            title="В конец чата"
          >
            <ArrowDown size={10} strokeWidth={2.5} />
          </button>
        </div>

        {/* Кнопка «Вернуться к месту чтения» — после прыжка по карте. */}
        {returnLabel && onReturn && (
          <button
            type="button"
            className="chat-minimap-return"
            onClick={onReturn}
            title={`Вернуться: ${returnLabel}`}
            aria-label="Вернуться к месту чтения"
          >
            <Undo2 size={11} strokeWidth={2.5} />
          </button>
        )}
      </div>

      {/* Превью «окно ±1» при ховере на палочку (панель открыта — превью скрыто).
          Рендерим ВНЕ .chat-minimap: у контейнера transform — absolute-потомок
          считался бы от него. Здесь ближайший positioned-предок — .chat-main. */}
      {hover && hoverMsg && !panelOpen && (
        <div
          key={hover.origIndex}
          className="chat-minimap-preview"
          style={{ top: hover.top }}
          onMouseEnter={handlePreviewEnter}
          onMouseLeave={handlePreviewLeave}
        >
          {prevReal && (
            <button
              type="button"
              className="chat-minimap-preview-sibling"
              onClick={() => handleClick(prevReal.origIndex)}
            >
              <span
                className={`chat-minimap-preview-role chat-minimap-preview-role--${prevReal.msg.role}`}
              >
                {roleLabel(prevReal.msg.role)}
              </span>
              <span className="chat-minimap-preview-sibling-text">
                {snippet(prevReal.msg.content) || '[вложение]'}
              </span>
            </button>
          )}
          <button
            type="button"
            className="chat-minimap-preview-main"
            onClick={() => handleClick(hover.origIndex)}
          >
            <span className="chat-minimap-preview-head">
              <span className={`chat-minimap-preview-role chat-minimap-preview-role--${hoverMsg.role}`}>
                {roleLabel(hoverMsg.role)}
              </span>
              <span className="chat-minimap-preview-meta">
                {toolCount(hoverMsg) > 0 && (
                  <span className="chat-minimap-preview-chip">⌘ {toolCount(hoverMsg)}</span>
                )}
                {formatTime(hoverMsg.createdAt) && (
                  <span className="chat-minimap-preview-time">
                    {formatTime(hoverMsg.createdAt)}
                  </span>
                )}
              </span>
            </span>
            <span className="chat-minimap-preview-text">
              {snippet(hoverMsg.content) || '[вложение]'}
            </span>
            {hover.count > 1 && (
              <span className="chat-minimap-preview-group">
                Группа из {hover.count} сообщений — клик покажет первое
              </span>
            )}
          </button>
          {nextReal && (
            <button
              type="button"
              className="chat-minimap-preview-sibling"
              onClick={() => handleClick(nextReal.origIndex)}
            >
              <span
                className={`chat-minimap-preview-role chat-minimap-preview-role--${nextReal.msg.role}`}
              >
                {roleLabel(nextReal.msg.role)}
              </span>
              <span className="chat-minimap-preview-sibling-text">
                {snippet(nextReal.msg.content) || '[вложение]'}
              </span>
            </button>
          )}
        </div>
      )}

      {/* Панель «все сообщения»: поиск, фильтры, сортировка, список. */}
      {panelOpen && (
        <ChatMinimapPanel
          messages={messages}
          activeOrigIndex={activeOrigIndex}
          anchorTop={panelAnchorTop}
          hostHeight={panelHostH}
          onJump={origIndex => {
            handleClick(origIndex)
            setPanelOpen(false)
          }}
          onClose={() => {
            clearTimers()
            setPanelOpen(false)
          }}
          autoFocus={panelAutoFocus}
          historyPartial={historyPartial}
          totalCount={totalCount}
        />
      )}
    </>
  )
}

export default memo(ChatMinimap)

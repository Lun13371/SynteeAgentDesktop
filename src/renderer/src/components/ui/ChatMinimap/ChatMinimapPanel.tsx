import { memo, useEffect, useMemo, useRef, useState, useDeferredValue } from 'react'
import { Search, X, Star, Code2, Paperclip, TriangleAlert } from 'lucide-react'
import type { Message } from '../../../../../shared/types'
import {
  PSEUDO_IDS,
  snippetAround,
  roleLabel,
  formatTime,
  dayLabel,
  toolCount,
  hasCode,
  hasAttachments,
  isError
} from './minimapShared'

// ── ChatMinimapPanel — навигатор по сообщениям ─────────────────────────────
// Открывается кнопкой-лупой (или Ctrl+Shift+M). Внутри: поиск по тексту,
// фильтры (мои / Syntee / закреплённые / с кодом / с вложениями / с ошибкой),
// переключатель порядка, список всех сообщений с нумерацией и группировкой по
// дням. Клик — переход к сообщению; ↑/↓ + Enter — с клавиатуры; Esc — закрыть.
//
// Поиск идёт по ЗАГРУЖЕННОЙ истории: в больших чатах (> LARGE_CHAT_THRESHOLD)
// старые сообщения подгружаются при прокрутке вверх, поэтому панель честно
// показывает охват («загружено N из M»), а не молча ищет по части чата.

type RoleFilter = 'all' | 'user' | 'assistant'

interface ChatMinimapPanelProps {
  /** displayMessages страницы (включая псевдо — фильтруются внутри). */
  messages: Message[]
  /** Активное сообщение (в центре вьюпорта) — подсветка и стартовый скролл. */
  activeOrigIndex: number
  /** Y-якорь ОТНОСИТЕЛЬНО .chat-main (px) — панель раскрывается рядом. */
  anchorTop: number
  /** Высота .chat-main (px) — чтобы панель не вылезала за пределы чата. */
  hostHeight: number
  /** Прыжок к сообщению по индексу ПОЛНОГО массива displayMessages. */
  onJump: (origIndex: number) => void
  onClose: () => void
  /** Ховеры для grace-закрытия (курсор ушёл с панели — закрываем с задержкой). */
  onMouseEnter?: () => void
  onMouseLeave?: () => void
  /** Автофокус в поиск — только при открытии кнопкой/хоткеем. */
  autoFocus?: boolean
  /** Есть ещё не загруженные старые сообщения (поиск не по всей истории). */
  historyPartial?: boolean
  /** Всего сообщений в чате по БД (необязательно). */
  totalCount?: number
}

interface Row {
  origIndex: number
  ordinal: number
  msg: Message
}

function Highlighted({ text, query }: { text: string; query: string }) {
  const q = query.trim()
  if (!q) return <>{text}</>
  const lower = text.toLowerCase()
  const ql = q.toLowerCase()
  const out: React.ReactNode[] = []
  let i = 0
  let key = 0
  while (i < text.length) {
    const at = lower.indexOf(ql, i)
    if (at < 0) {
      out.push(text.slice(i))
      break
    }
    if (at > i) out.push(text.slice(i, at))
    out.push(
      <mark key={key++} className="chat-minimap-mark">
        {text.slice(at, at + q.length)}
      </mark>
    )
    i = at + q.length
  }
  return <>{out}</>
}

function ChatMinimapPanelInner({
  messages,
  activeOrigIndex,
  anchorTop,
  hostHeight,
  onJump,
  onClose,
  onMouseEnter,
  onMouseLeave,
  autoFocus = false,
  historyPartial = false,
  totalCount
}: ChatMinimapPanelProps) {
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [role, setRole] = useState<RoleFilter>('all')
  const [onlyPinned, setOnlyPinned] = useState(false)
  const [onlyCode, setOnlyCode] = useState(false)
  const [onlyAttachments, setOnlyAttachments] = useState(false)
  const [onlyErrors, setOnlyErrors] = useState(false)
  const [asc, setAsc] = useState(true)
  const [cursor, setCursor] = useState<number | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  // Esc — закрыть панель.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus()
  }, [autoFocus])

  // Реальные сообщения + фильтры + поиск + сортировка.
  const { list, total } = useMemo(() => {
    const real: Row[] = []
    let ordinal = 0
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]
      if (PSEUDO_IDS.has(msg.id)) continue
      real.push({ origIndex: i, ordinal: ++ordinal, msg })
    }
    const q = deferredQuery.trim().toLowerCase()
    const filtered = real.filter(it => {
      const m = it.msg
      if (role !== 'all' && m.role !== role) return false
      if (onlyPinned && !m.isPinned) return false
      if (onlyCode && !hasCode(m)) return false
      if (onlyAttachments && !hasAttachments(m)) return false
      if (onlyErrors && !isError(m)) return false
      if (q && !(m.content ?? '').toLowerCase().includes(q)) return false
      return true
    })
    const sorted = asc ? filtered : [...filtered].reverse()
    return { list: sorted, total: real.length }
  }, [messages, deferredQuery, role, onlyPinned, onlyCode, onlyAttachments, onlyErrors, asc])

  const isFiltered =
    deferredQuery.trim().length > 0 ||
    role !== 'all' ||
    onlyPinned ||
    onlyCode ||
    onlyAttachments ||
    onlyErrors

  // Скролл списка к строке (ручной расчёт — scrollIntoView дёргал бы и чат).
  const scrollRowIntoView = (origIndex: number) => {
    const box = listRef.current
    const row = box?.querySelector(`[data-orig="${origIndex}"]`) as HTMLElement | null
    if (!box || !row) return
    const lb = box.getBoundingClientRect()
    const rb = row.getBoundingClientRect()
    if (rb.top < lb.top + 4) box.scrollTop -= lb.top + 4 - rb.top
    else if (rb.bottom > lb.bottom - 4) box.scrollTop += rb.bottom - lb.bottom + 4
  }

  // При открытии — сразу к текущему сообщению (раньше список всегда был
  // прокручен в начало, и приходилось искать «где я» вручную).
  useEffect(() => {
    if (activeOrigIndex >= 0) scrollRowIntoView(activeOrigIndex)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const moveCursor = (dir: 1 | -1) => {
    if (list.length === 0) return
    const at = cursor === null ? -1 : list.findIndex(it => it.origIndex === cursor)
    const next = at < 0 ? (dir > 0 ? 0 : list.length - 1) : Math.min(Math.max(at + dir, 0), list.length - 1)
    const target = list[next].origIndex
    setCursor(target)
    scrollRowIntoView(target)
  }

  const handlePanelKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveCursor(1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveCursor(-1)
    } else if (e.key === 'Enter') {
      const target = cursor ?? list[0]?.origIndex
      if (target !== undefined && target !== null) {
        e.preventDefault()
        onJump(target)
      }
    }
  }

  // Панель не должна вылезать за чат: высоту ограничиваем контейнером
  // (в сплит-панели он вдвое ниже, чем в основном чате).
  const maxH = hostHeight > 0 ? Math.min(Math.max(hostHeight - 16, 180), 520) : 520
  const top = Math.min(Math.max(anchorTop - 40, 8), Math.max(hostHeight - maxH - 8, 8))

  const firstReal = list.length ? list[0].origIndex : null
  const lastReal = list.length ? list[list.length - 1].origIndex : null

  // Группировка по дням в порядке отображения.
  let lastDay = ''

  return (
    <div
      className="chat-minimap-panel"
      style={{ top, maxHeight: maxH }}
      role="dialog"
      aria-label="Навигация по сообщениям"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onKeyDown={handlePanelKey}
    >
      <div className="chat-minimap-panel-head">
        <span className="chat-minimap-panel-title">
          Сообщения
          <span className="chat-minimap-panel-count">
            {isFiltered ? `${list.length} из ${total}` : total}
          </span>
        </span>
        <button
          type="button"
          className="chat-minimap-panel-close"
          onClick={onClose}
          aria-label="Закрыть"
        >
          <X size={13} />
        </button>
      </div>

      <div className="chat-minimap-panel-search">
        <Search size={12} className="chat-minimap-panel-search-icon" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Поиск по сообщениям…"
          spellCheck={false}
        />
        {query && (
          <button
            type="button"
            className="chat-minimap-panel-search-clear"
            onClick={() => {
              setQuery('')
              inputRef.current?.focus()
            }}
            aria-label="Очистить поиск"
          >
            <X size={11} />
          </button>
        )}
      </div>

      {/* Фильтры */}
      <div className="chat-minimap-panel-filters">
        <div className="chat-minimap-seg">
          <button
            type="button"
            className={`chat-minimap-chip ${role === 'all' ? 'chat-minimap-chip--active' : ''}`}
            onClick={() => setRole('all')}
            title="Все сообщения"
          >
            Все
          </button>
          <button
            type="button"
            className={`chat-minimap-chip ${role === 'user' ? 'chat-minimap-chip--active' : ''}`}
            onClick={() => setRole('user')}
            title="Только мои запросы"
          >
            Мои
          </button>
          <button
            type="button"
            className={`chat-minimap-chip ${role === 'assistant' ? 'chat-minimap-chip--active' : ''}`}
            onClick={() => setRole('assistant')}
            title="Только ответы Syntee"
          >
            Syntee
          </button>
        </div>
        <div className="chat-minimap-panel-flags">
          <button
            type="button"
            className={`chat-minimap-flag ${onlyPinned ? 'chat-minimap-flag--active' : ''}`}
            onClick={() => setOnlyPinned(v => !v)}
            title="Только закреплённые"
            aria-label="Только закреплённые"
          >
            <Star size={10} />
          </button>
          <button
            type="button"
            className={`chat-minimap-flag ${onlyCode ? 'chat-minimap-flag--active' : ''}`}
            onClick={() => setOnlyCode(v => !v)}
            title="Только с кодом"
            aria-label="Только с кодом"
          >
            <Code2 size={10} />
          </button>
          <button
            type="button"
            className={`chat-minimap-flag ${onlyAttachments ? 'chat-minimap-flag--active' : ''}`}
            onClick={() => setOnlyAttachments(v => !v)}
            title="Только с вложениями"
            aria-label="Только с вложениями"
          >
            <Paperclip size={10} />
          </button>
          <button
            type="button"
            className={`chat-minimap-flag ${onlyErrors ? 'chat-minimap-flag--active' : ''}`}
            onClick={() => setOnlyErrors(v => !v)}
            title="Только с ошибкой"
            aria-label="Только с ошибкой"
          >
            <TriangleAlert size={10} />
          </button>
          <button
            type="button"
            className="chat-minimap-flag chat-minimap-flag--order"
            onClick={() => setAsc(v => !v)}
            title={asc ? 'Старые сверху — нажмите, чтобы инвертировать' : 'Новые сверху — нажмите, чтобы инвертировать'}
          >
            {asc ? '↑' : '↓'}
          </button>
        </div>
      </div>

      {historyPartial && (
        <div className="chat-minimap-panel-hint">
          Загружено {total}
          {totalCount && totalCount > total ? ` из ${totalCount}` : ''} сообщений — поиск по
          загруженной части. Старые подгрузятся при прокрутке вверх.
        </div>
      )}

      <div className="chat-minimap-panel-list" ref={listRef}>
        {list.length === 0 ? (
          <div className="chat-minimap-panel-empty">Ничего не найдено</div>
        ) : (
          list.map(it => {
            const day = dayLabel(it.msg.createdAt)
            const showDay = !!day && day !== lastDay
            if (day) lastDay = day
            const tools = toolCount(it.msg)
            return (
              <div key={it.msg.id}>
                {showDay && <div className="chat-minimap-panel-day">{day}</div>}
                <button
                  type="button"
                  data-orig={it.origIndex}
                  className={[
                    'chat-minimap-panel-row',
                    it.origIndex === activeOrigIndex ? 'chat-minimap-panel-row--active' : '',
                    it.origIndex === cursor ? 'chat-minimap-panel-row--cursor' : ''
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => onJump(it.origIndex)}
                >
                  <span className="chat-minimap-panel-row-head">
                    <span className="chat-minimap-panel-row-who">
                      <span className="chat-minimap-panel-row-num">#{it.ordinal}</span>
                      <span
                        className={`chat-minimap-panel-row-role chat-minimap-panel-row-role--${it.msg.role}`}
                      >
                        {roleLabel(it.msg.role)}
                      </span>
                    </span>
                    <span className="chat-minimap-panel-row-meta">
                      {!!it.msg.isPinned && <Star size={9} />}
                      {hasAttachments(it.msg) && <Paperclip size={9} />}
                      {hasCode(it.msg) && <Code2 size={9} />}
                      {isError(it.msg) && (
                        <TriangleAlert size={9} className="chat-minimap-panel-row-err" />
                      )}
                      {tools > 0 && <span className="chat-minimap-panel-row-tools">⌘ {tools}</span>}
                      <span className="chat-minimap-panel-row-time">
                        {formatTime(it.msg.createdAt)}
                      </span>
                    </span>
                  </span>
                  <span className="chat-minimap-panel-row-text">
                    <Highlighted
                      text={snippetAround(it.msg.content, deferredQuery) || '[вложение]'}
                      query={deferredQuery}
                    />
                  </span>
                  {it.origIndex === activeOrigIndex && (
                    <span className="chat-minimap-panel-row-here">вы здесь</span>
                  )}
                </button>
              </div>
            )
          })
        )}
      </div>

      <div className="chat-minimap-panel-foot">
        <button
          type="button"
          className="chat-minimap-foot-btn"
          onClick={() => firstReal !== null && onJump(firstReal)}
          disabled={firstReal === null}
          title="К началу загруженной истории"
        >
          ↑ Начало
        </button>
        <button
          type="button"
          className="chat-minimap-foot-btn"
          onClick={() => activeOrigIndex >= 0 && onJump(activeOrigIndex)}
          disabled={activeOrigIndex < 0}
          title="К текущему сообщению"
        >
          ◎ Текущее
        </button>
        <button
          type="button"
          className="chat-minimap-foot-btn"
          onClick={() => lastReal !== null && onJump(lastReal)}
          disabled={lastReal === null}
          title="К последнему сообщению"
        >
          ↓ Конец
        </button>
      </div>
    </div>
  )
}

export const ChatMinimapPanel = memo(ChatMinimapPanelInner)

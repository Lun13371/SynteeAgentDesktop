import { useState, useEffect, useRef, useCallback, useMemo, memo, type ReactNode } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import AppIcon, { type IconName } from '../AppIcon/AppIcon'
import AgentOrb from '../AgentOrb/AgentOrb'
import ToolChain from '../ToolChain/ToolChain'
import { getSubagentRole } from '../../../../../shared/subagent-roles'
import { getToolMeta } from '../../../../../shared/toolMeta'
import { normalizeMathDelimiters } from '@shared/mathNormalize'
import { whileHoverSm, whileTapSm, springHover } from '../../../utils/motionPresets'
import '../MessageBubble/MessageBubble.css'
import './AgentPanel.css'

interface AgentStep {
  id: string
  type: 'tool_call' | 'tool_result' | 'thought'
  toolName?: string
  toolArgs?: Record<string, unknown>
  content: string
  success?: boolean
  timestamp: number
  imageUrl?: string
}

interface AgentRecord {
  id: string
  parentId: string | null
  chatId: string
  task: string
  status: 'pending' | 'running' | 'done' | 'error' | 'cancelled'
  model: string
  steps: AgentStep[]
  result: string
  summary: string
  createdAt: number
  finishedAt?: number
  error?: string
  role?: string
  thinking?: string
  thinkingMs?: number
  statusText?: string
}

interface AgentPanelProps {
  focusAgentId?: string | null
  /** Монотонный счётчик «намерения фокуса». Позволяет повторно
   *  сфокусировать того же агента (повторный клик по карточке саб-агента):
   *  focusAgentId не меняется, а focusRequestId растёт. */
  focusRequestId?: number
  currentChatId?: string | null
  /** Видим ли таб агентов — если false, приостанавливаем подписку IPC */
  isVisible?: boolean
}

const STATUS_LABEL: Record<string, string> = {
  pending: 'Запускается', running: 'Работает', done: 'Готово',
  error: 'Ошибка', cancelled: 'Отменён',
}

// ── Группы: активные (включая запуск) / завершены ───────────────────────
type GroupKey = 'working' | 'completed'

const GROUPS: Array<{ key: GroupKey; label: string; statuses: AgentRecord['status'][] }> = [
  { key: 'working', label: 'Активные', statuses: ['pending', 'running'] },
  { key: 'completed', label: 'Завершены', statuses: ['done', 'error', 'cancelled'] },
]

function groupKeyOf(status: AgentRecord['status']): GroupKey {
  return status === 'pending' || status === 'running' ? 'working' : 'completed'
}

const REMARK_PLUGINS = [remarkGfm, remarkMath] as const
const REHYPE_PLUGINS = [[rehypeKatex, { errorColor: 'var(--danger, #e5484d)' }]] as const

// Memoized ReactMarkdown — не перерендериваем если текст не изменился.
// Текст нормализуем (\(...\) / \[...\] → $ / $$) — remark-math понимает
// только долларовые разделители.
const MemoizedResult = memo(function MemoizedResult({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS as never}
      rehypePlugins={REHYPE_PLUGINS as never}
    >
      {normalizeMathDelimiters(text)}
    </ReactMarkdown>
  )
}, (prev, next) => prev.text === next.text)

function elapsed(a: AgentRecord) {
  const ms = (a.finishedAt ?? Date.now()) - a.createdAt
  return ms < 60000 ? (ms / 1000).toFixed(1) + 'с' : (ms / 60000).toFixed(1) + 'м'
}

function pluralSteps(n: number): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return `${n} шаг`
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${n} шага`
  return `${n} шагов`
}

export default function AgentPanel({
  focusAgentId,
  focusRequestId,
  currentChatId,
  isVisible = true,
}: AgentPanelProps) {
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [collapsedGroups, setCollapsedGroups] = useState<Set<GroupKey>>(new Set())
  const scrollRef = useRef<HTMLDivElement>(null)
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map())

  const registerCard = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) cardRefs.current.set(id, el)
    else cardRefs.current.delete(id)
  }, [])

  // ── Подписка на обновления агентов ───────────────────────────────────
  // Приостанавливаем когда таб скрыт (isVisible=false) или чат не выбран.
  // Важно: асинхронный list() может резолвиться ПОСЛЕ того как эффект уже
  // размонтирован (isVisible→false / смена чата) или после того как пришли
  // live-обновления — поэтому результат применяем только если эффект жив
  // и за это время не было свежих событий (иначе мержим, не затирая их).
  useEffect(() => {
    if (!isVisible || !currentChatId) return

    let disposed = false
    let gotUpdates = false
    const pending = new Map<string, AgentRecord>()
    let timer: ReturnType<typeof setTimeout> | null = null

    const flush = () => {
      timer = null
      if (disposed || pending.size === 0) return
      gotUpdates = true
      const updates = new Map(pending)
      pending.clear()
      setAgents(prev => {
        const next = [...prev]
        for (const [id, u] of updates) {
          const idx = next.findIndex(a => a.id === id)
          if (idx === -1) next.push(u)
          else next[idx] = u
        }
        return next
      })
    }

    const off = window.syntee.on('agent:update', (updated: unknown) => {
      const u = updated as AgentRecord | undefined
      if (!u || typeof u.id !== 'string') return
      // Держим в состоянии только агентов активного чата — панель их и
      // показывает, остальные лишь занимали бы память и ре-рендеры.
      if (u.chatId !== currentChatId) return
      pending.set(u.id, u)
      if (!timer) timer = setTimeout(flush, 150)
    })

    window.syntee.agent.list().then((list: unknown) => {
      if (disposed) return
      const forChat = (Array.isArray(list) ? (list as AgentRecord[]) : [])
        .filter(a => a && a.chatId === currentChatId)
      if (!gotUpdates) {
        setAgents(forChat)
        return
      }
      // Пока резолвился list() уже пришли live-события — они свежее.
      setAgents(prev => {
        const seen = new Set(prev.map(a => a.id))
        const merged = [...prev]
        for (const a of forChat) if (!seen.has(a.id)) merged.push(a)
        return merged
      })
    }).catch(() => { /* список недоступен — оставляем текущее состояние */ })

    return () => {
      disposed = true
      off()
      if (timer) clearTimeout(timer)
    }
  }, [isVisible, currentChatId])

  // ── Фокус на конкретном агенте (клик по карточке в чате) ─────────────
  // Только явный фокус: раскрываем карточку + её группу и скроллим
  // ВНУТРИ панели. Никакого авто-раскрытия и авто-скролла по live-событиям.
  const lastFocusKeyRef = useRef<string>('')
  const focusedAgent = agents.find(a => a.id === focusAgentId && a.chatId === currentChatId)
  const gk = focusedAgent ? groupKeyOf(focusedAgent.status) : null
  useEffect(() => {
    if (!isVisible || !focusAgentId || !gk) return
    const key = `${focusAgentId}:${focusRequestId ?? 0}`
    if (lastFocusKeyRef.current === key) return
    lastFocusKeyRef.current = key

    setExpanded(prev => (prev.has(focusAgentId) ? prev : new Set(prev).add(focusAgentId)))
    setCollapsedGroups(prev => {
      if (!prev.has(gk)) return prev
      const next = new Set(prev)
      next.delete(gk)
      return next
    })

    // Двойной rAF: сначала React коммитит раскрытую группу/карточку,
    // затем меряем позицию — иначе карточки ещё нет в DOM.
    let raf2 = 0
    const raf = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const el = cardRefs.current.get(focusAgentId)
        const container = scrollRef.current
        if (!el || !container) return
        const cRect = container.getBoundingClientRect()
        const eRect = el.getBoundingClientRect()
        if (eRect.top < cRect.top || eRect.bottom > cRect.bottom) {
          container.scrollTo({
            top: container.scrollTop + (eRect.top - cRect.top) - 8,
            behavior: 'smooth',
          })
        }
      })
    })
    return () => {
      cancelAnimationFrame(raf)
      if (raf2) cancelAnimationFrame(raf2)
    }
  }, [focusAgentId, focusRequestId, gk, isVisible])

  // ВСЕГДА фильтруем по currentChatId — показываем только агентов активного чата
  const filteredAgents = useMemo(
    () => (currentChatId ? agents.filter(a => a.chatId === currentChatId) : []),
    [agents, currentChatId]
  )

  // ── Группировка + дерево внутри группы ───────────────────────────────
  // Дочерний агент вкладывается под родителя, только если они в одной
  // группе. Если статусы разъехались (родитель завершён, ребёнок ещё
  // работает) — ребёнок показывается корнем своей группы с пометкой
  // «суб-агент» и тултипом родительской задачи. Никто не скрывается.
  const grouped = useMemo(() => {
    return GROUPS.map(g => {
      const items = filteredAgents
        .filter(a => g.statuses.includes(a.status))
        .sort((a, b) => (g.key === 'completed' ? b.createdAt - a.createdAt : a.createdAt - b.createdAt))
      const ids = new Set(items.map(a => a.id))
      const childrenMap = new Map<string, AgentRecord[]>()
      const roots: AgentRecord[] = []
      for (const a of items) {
        if (a.parentId && ids.has(a.parentId)) {
          const arr = childrenMap.get(a.parentId)
          if (arr) arr.push(a)
          else childrenMap.set(a.parentId, [a])
        } else {
          roots.push(a)
        }
      }
      return { key: g.key, label: g.label, items, roots, childrenMap }
    })
  }, [filteredAgents])

  const toggleExpand = useCallback((id: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const toggleGroup = useCallback((key: GroupKey) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const handleCancel = useCallback(async (id: string) => {
    await window.syntee.agent.cancel(id)
  }, [])

  const parentTaskOf = useCallback(
    (a: AgentRecord): string | undefined =>
      a.parentId ? agents.find(p => p.id === a.parentId)?.task : undefined,
    [agents]
  )

  // Empty: чат не выбран
  if (!currentChatId) {
    return (
      <div className="agent-panel agent-panel--tab-content">
        <div className="agent-panel__empty">
          <AppIcon name="git-branch" size="lg" tone="muted" />
          <p>Откройте чат</p>
          <p className="agent-panel__empty-hint">Агенты привязаны к активному чату</p>
        </div>
      </div>
    )
  }

  // Empty: нет агентов в чате
  if (filteredAgents.length === 0) {
    return (
      <div className="agent-panel agent-panel--tab-content">
        <div className="agent-panel__empty">
          <AppIcon name="git-branch" size="lg" tone="muted" />
          <p>В этом чате нет агентов</p>
          <p className="agent-panel__empty-hint">Агенты запускаются через spawn_agent в основном чате</p>
        </div>
      </div>
    )
  }

  const renderNode = (
    childrenMap: Map<string, AgentRecord[]>,
    agent: AgentRecord,
    parentTask?: string,
  ): ReactNode => {
    const kids = childrenMap.get(agent.id) ?? []
    return (
      <div key={agent.id} className="agent-panel__node">
        <div
          className="agent-panel__node-card"
          ref={(el) => { registerCard(agent.id, el) }}
        >
          <AgentStreamCard
            agent={agent}
            expanded={expanded.has(agent.id)}
            onToggle={() => toggleExpand(agent.id)}
            onCancel={handleCancel}
            parentTask={parentTask}
          />
        </div>
        {kids.map(k => renderNode(childrenMap, k, undefined))}
      </div>
    )
  }

  return (
    <div className="agent-panel agent-panel--tab-content">
      <div className="agent-panel__stream" ref={scrollRef}>
        {grouped.map(g => {
          if (g.items.length === 0) return null
          const isCollapsed = collapsedGroups.has(g.key)
          return (
            <section key={g.key} className={`agent-group agent-group--${g.key}`}>
              <button
                type="button"
                className="agent-group__header"
                onClick={() => toggleGroup(g.key)}
                title={isCollapsed ? 'Развернуть' : 'Свернуть'}
              >
                <AppIcon
                  name="chevronDown"
                  size="xs"
                  tone="muted"
                  className={`agent-group__chevron${isCollapsed ? ' agent-group__chevron--closed' : ''}`}
                />
                <span className={`agent-group__dot agent-group__dot--${g.key}`} />
                <span className="agent-group__label">{g.label}</span>
                <span className="agent-group__count">{g.items.length}</span>
              </button>
              {!isCollapsed && (
                <div className="agent-group__items">
                  {g.roots.map(a => renderNode(g.childrenMap, a, parentTaskOf(a)))}
                </div>
              )}
            </section>
          )
        })}
      </div>
    </div>
  )
}

// ── Карточка агента в потоке ────────────────────────────────────────────
const AgentStreamCard = memo(function AgentStreamCard({ agent, expanded, onToggle, onCancel, parentTask }: {
  agent: AgentRecord
  expanded: boolean
  onToggle: () => void
  onCancel: (id: string) => void
  parentTask?: string
}) {
  const isLive = agent.status === 'running' || agent.status === 'pending'
  const steps = agent.steps ?? []
  const toolSteps = steps.filter(s => s.type === 'tool_call' || s.type === 'tool_result')
  const lastTool = steps.filter(s => s.type === 'tool_call').slice(-1)[0]
  const currentTool = lastTool?.toolName
  const toolMeta = currentTool ? getToolMeta(currentTool) : null
  const roleMeta = agent.role ? getSubagentRole(agent.role) : null
  const hasThinking = !!(agent.thinking && agent.thinking.trim())

  // Показывать live-статус ("Думаю...", "Rate limit...") в хедере когда агент работает
  const statusText = isLive ? agent.statusText : null
  // Короткая сводка для завершённых — читается без раскрытия карточки.
  const preview = !isLive
    ? (agent.error || agent.summary || '').trim()
    : ''

  return (
    <div className={`agent-stream-card agent-stream-card--${agent.status}${isLive ? ' agent-stream-card--live' : ''}`}>
      <div className={`agent-stream-card__stripe agent-stream-card__stripe--${agent.status}`} />
      <div className="agent-stream-card__main">
        {/* Заголовок — всегда виден */}
        <div className="agent-stream-card__header" onClick={onToggle}>
          <div className="agent-stream-card__status-icon">
            <AgentOrb role={agent.role} status={agent.status} size={18} />
          </div>

          <div className="agent-stream-card__head-main">
            <span className="agent-stream-card__task" title={agent.task}>{agent.task}</span>
            <div className="agent-stream-card__sub">
              {statusText ? (
                <span className="agent-stream-card__status-text">{statusText}</span>
              ) : currentTool && isLive ? (
                <span className="agent-stream-card__current-tool" title={currentTool}>
                  <AppIcon name={(toolMeta?.icon ?? 'wrench') as IconName} size="xs" style={{ color: toolMeta?.color }} />
                  {currentTool}
                </span>
              ) : null}
              {toolSteps.length > 0 && (
                <span className="agent-stream-card__steps-count">{pluralSteps(toolSteps.length)}</span>
              )}
              <span className="agent-stream-card__elapsed">{elapsed(agent)}</span>
              {parentTask && (
                <span className="agent-stream-card__parent" title={`Родитель: ${parentTask}`}>
                  <AppIcon name="git-branch" size="xs" tone="muted" />
                  суб-агент
                </span>
              )}
            </div>
          </div>

          <div className="agent-stream-card__tail">
            {roleMeta && (
              <span className="agent-stream-card__role-badge" style={{ color: roleMeta.color }}>
                {roleMeta.nameEn}
              </span>
            )}
            <span className={`agent-stream-card__badge agent-stream-card__badge--${agent.status}`}>
              {STATUS_LABEL[agent.status]}
            </span>
            <AppIcon
              name="chevronDown"
              size="xs"
              tone="muted"
              className={expanded ? 'agent-stream-card__chevron' : 'agent-stream-card__chevron agent-stream-card__chevron--closed'}
            />
          </div>
        </div>

        {/* Превью итога/ошибки — одна строка, без раскрытия */}
        {preview && !expanded && (
          <div
            className={`agent-stream-card__preview${agent.error ? ' agent-stream-card__preview--error' : ''}`}
            title={preview}
          >
            {preview}
          </div>
        )}

        {/* Раскрытое тело — только по явному клику */}
        <AnimatePresence initial={false}>
          {expanded && (
            <motion.div
              className="agent-stream-card__body"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.22, ease: [0.4, 0, 0.2, 1] }}
            >
              {/* Задача — что было запрошено у агента */}
              <div className="agent-stream-card__task-block">
                <div className="agent-stream-card__section-label">Задача</div>
                <div className="agent-stream-card__task-text">{agent.task}</div>
              </div>

              {/* Мета-строка */}
              <div className="agent-stream-card__meta">
                <span className="agent-stream-card__meta-model">{agent.model}</span>
                <span className="agent-stream-card__meta-dot">·</span>
                <span>{pluralSteps(toolSteps.length)}</span>
                <span className="agent-stream-card__meta-dot">·</span>
                <span>{elapsed(agent)}</span>
                {hasThinking && agent.thinkingMs ? (
                  <>
                    <span className="agent-stream-card__meta-dot">·</span>
                    <span className="agent-stream-card__meta-thinking">
                      <AppIcon name="brain" size="xs" tone="muted" />
                      {(agent.thinkingMs / 1000).toFixed(1)}с
                    </span>
                  </>
                ) : null}
              </div>

              {/* Thinking / Мышление — рассуждения агента. Пока агент работает
                  (и когда тулов нет) — отдельным блоком; после финиша
                  рассуждение уезжает первой строкой в ленту ToolChain, чтобы
                  вместе с ходом работы сворачивалось в одну строку. */}
              {hasThinking && (isLive || toolSteps.length === 0) && (
                <ThinkingBlock
                  text={agent.thinking!}
                  isLive={isLive}
                  thinkingMs={agent.thinkingMs}
                />
              )}

              {/* Live-индикатор "Думаю..." когда running и нет steps и нет thinking */}
              {isLive && toolSteps.length === 0 && !hasThinking && (
                <div className="agent-stream-card__waiting">
                  <div className="agent-stream-card__shimmer-line" />
                  <div className="agent-stream-card__shimmer-line agent-stream-card__shimmer-line--short" />
                </div>
              )}

              {/* ToolChain — тул-вызовы с diff, аргументами, результатами */}
              {toolSteps.length > 0 && (
                <div className="agent-stream-card__steps">
                  <ToolChain
                    steps={toolSteps as never}
                    mode="detailed"
                    isRunning={agent.status === 'running'}
                    thinkingText={isLive ? undefined : agent.thinking}
                    thinkingMs={isLive ? undefined : agent.thinkingMs}
                  />
                </div>
              )}

              {/* Итог — markdown-рендеринг (стримится live) */}
              {agent.result && (
                <div className="agent-stream-card__result">
                  <div className="agent-stream-card__result-label">
                    Итог
                    {isLive && <span className="agent-stream-card__result-streaming">пишет…</span>}
                  </div>
                  <div className="agent-stream-card__result-text selectable">
                    <MemoizedResult text={agent.result} />
                  </div>
                </div>
              )}

              {/* Ошибка */}
              {agent.error && (
                <div className="agent-stream-card__error">{agent.error}</div>
              )}

              {/* Отмена */}
              {agent.status === 'running' && (
                <motion.button
                  className="agent-stream-card__cancel"
                  onClick={(e) => { e.stopPropagation(); onCancel(agent.id) }}
                  whileHover={whileHoverSm}
                  whileTap={whileTapSm}
                  transition={springHover}
                >
                  <AppIcon name="x" size="xs" />
                  Остановить
                </motion.button>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}, (prev, next) => {
  // Кастомный comparator: перерендериваем только если реально что-то изменилось
  return prev.agent.id === next.agent.id
    && prev.agent.status === next.agent.status
    && prev.agent.task === next.agent.task
    && prev.agent.parentId === next.agent.parentId
    && prev.agent.createdAt === next.agent.createdAt
    && prev.agent.finishedAt === next.agent.finishedAt
    && (prev.agent.steps?.length ?? 0) === (next.agent.steps?.length ?? 0)
    && prev.agent.result === next.agent.result
    && prev.agent.thinking === next.agent.thinking
    && prev.agent.statusText === next.agent.statusText
    && prev.agent.summary === next.agent.summary
    && prev.agent.error === next.agent.error
    && prev.agent.thinkingMs === next.agent.thinkingMs
    && prev.expanded === next.expanded
    && prev.parentTask === next.parentTask
})

// ── Thinking-блок — рассуждения агента (раскрываемый) ────────────────────
const ThinkingBlock = memo(function ThinkingBlock({ text, isLive, thinkingMs }: {
  text: string
  isLive: boolean
  thinkingMs?: number
}) {
  const [showThinking, setShowThinking] = useState(true)

  // При live — всегда раскрыто. При завершении — авто-сворачивание через 2с
  const wasLiveRef = useRef(false)
  useEffect(() => {
    if (isLive) {
      wasLiveRef.current = true
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setShowThinking(true)
    } else if (wasLiveRef.current && !isLive) {
      const t = setTimeout(() => setShowThinking(false), 2000)
      return () => clearTimeout(t)
    }
    return undefined
  }, [isLive])

  return (
    <div className="agent-stream-card__thinking">
      <button
        className="agent-stream-card__thinking-toggle"
        onClick={(e) => { e.stopPropagation(); setShowThinking(s => !s) }}
      >
        <AppIcon
          name="chevronDown"
          size="xs"
          tone="muted"
          className={showThinking ? 'agent-stream-card__thinking-chevron' : 'agent-stream-card__thinking-chevron agent-stream-card__thinking-chevron--closed'}
        />
        <AppIcon name="brain" size="xs" tone="muted" />
        <span>Мышление</span>
        {isLive && <span className="agent-stream-card__thinking-live">думаю…</span>}
        {!isLive && thinkingMs ? <span className="agent-stream-card__thinking-time">{(thinkingMs / 1000).toFixed(1)}с</span> : null}
      </button>
      <AnimatePresence initial={false}>
        {showThinking && (
          <motion.div
            className="agent-stream-card__thinking-body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.4, 0, 0.2, 1] }}
          >
            <div className={`agent-stream-card__thinking-text selectable${isLive ? ' agent-stream-card__thinking-text--live' : ''}`}>
              {text}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}, (prev, next) => prev.text === next.text && prev.isLive === next.isLive && prev.thinkingMs === next.thinkingMs)

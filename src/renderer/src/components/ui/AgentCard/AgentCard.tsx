import { useState, useEffect, useRef, memo, useMemo, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import AppIcon, { type IconName } from '../AppIcon/AppIcon'
import AgentOrb from '../AgentOrb/AgentOrb'
import FileChip from '../ToolChain/FileChip'
import { describeActivity } from '../ToolChain/describeTool'
import { getSubagentRole } from '../../../../../shared/subagent-roles'
import './AgentCard.css'

export type AgentStatus = 'pending' | 'running' | 'done' | 'error' | 'cancelled'

export interface AgentCardStep {
  id?: string
  type: string
  toolName?: string
  toolArgs?: Record<string, unknown>
  content?: string
  success?: boolean
  timestamp?: number
  callId?: string
}

/** Итерация прогона суб-агента: рассуждение раунда + его тулы.
 *  Рассуждения живут ТОЛЬКО здесь — в плоский steps (legacy) они не попадают
 *  (см. SubagentRunState.normalizeStep: thought отбрасывается). */
export interface AgentCardIteration {
  textBefore?: string
  thinking?: string
  thinkingMs?: number
  steps?: AgentCardStep[]
}

export interface AgentCardData {
  id: string
  task: string
  status: AgentStatus
  model: string
  stepsCount: number
  currentStep?: string
  summary?: string
  error?: string
  createdAt: number
  finishedAt?: number
  role?: string
  steps?: AgentCardStep[]
  iterations?: AgentCardIteration[]
  /** Текущее (ещё не закоммиченное) рассуждение — стримится live. */
  thinking?: string
  thinkingMs?: number
  /** true — модель прямо сейчас стримит рассуждение. */
  isThinkingLive?: boolean
}

interface AgentCardProps {
  agent: AgentCardData
  onClick?: () => void
  /** Live-режим — принудительно развёрнут, крутит shimmer. */
  live?: boolean
}

function truncate(s: string, n: number): string {
  const clean = s.replace(/\s+/g, ' ').trim()
  return clean.length > n ? clean.slice(0, n) + '…' : clean
}

// Длительность рассуждения — те же единицы, что у ленты («480мс», «2.3с»).
function formatThinkingMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}мс`
  if (ms < 10000) return `${(ms / 1000).toFixed(1)}с`
  return `${Math.round(ms / 1000)}с`
}

type FeedItem =
  | { kind: 'thought'; key: string; text: string; ms?: number; live?: boolean }
  | { kind: 'tool'; key: string; name: string; args?: Record<string, unknown>; done: boolean; failed: boolean; running: boolean }

/** Пары tool_call → tool_result внутри набора шагов. В итерациях есть callId
 *  (точная пара, параллельные тулы не путаются), в legacy-steps его нет —
 *  там пара по имени тула. */
function pairTools(steps: AgentCardStep[], keyPrefix: string): FeedItem[] {
  const items: FeedItem[] = []
  const results = steps.filter(s => s.type === 'tool_result')
  const used = new Set<number>()
  steps.forEach((s, i) => {
    if (s.type !== 'tool_call') return
    let done = false
    let failed = false
    for (let j = 0; j < results.length; j++) {
      if (used.has(j)) continue
      const r = results[j]
      const same = s.callId && r.callId ? s.callId === r.callId : r.toolName === s.toolName
      if (!same) continue
      used.add(j)
      done = true
      failed = r.success === false
      break
    }
    items.push({
      kind: 'tool',
      key: `${keyPrefix}-${i}`,
      name: s.toolName ?? 'tool',
      args: s.toolArgs,
      done,
      failed,
      running: false,
    })
  })
  return items
}

// Лента действий: сначала итерации (рассуждение раунда + его тулы), иначе —
// плоский legacy-steps. В конце — текущее стримящееся рассуждение и признак
// «выполняется» у последнего незавершённого тула.
function buildFeed(agent: AgentCardData, isLive: boolean): FeedItem[] {
  const items: FeedItem[] = []
  const iters = agent.iterations
  if (iters?.length) {
    iters.forEach((it, ii) => {
      const th = it.thinking?.trim()
      if (th) items.push({ kind: 'thought', key: `th-${ii}`, text: th, ms: it.thinkingMs })
      if (it.steps?.length) items.push(...pairTools(it.steps, `tc-${ii}`))
    })
  } else if (agent.steps?.length) {
    // Legacy-запись (до итераций): шаги идут плоско, пары call/result — по
    // имени тула. Порядок строк сохраняем как пришёл.
    const steps = agent.steps
    const results = steps.filter(s => s.type === 'tool_result')
    const used = new Set<number>()
    steps.forEach((s, i) => {
      if (s.type === 'thought') {
        if (s.content?.trim()) items.push({ kind: 'thought', key: `th-${i}`, text: s.content })
        return
      }
      if (s.type !== 'tool_call') return
      let done = false
      let failed = false
      for (let j = 0; j < results.length; j++) {
        if (used.has(j)) continue
        if (results[j].toolName === s.toolName) {
          used.add(j)
          done = true
          failed = results[j].success === false
          break
        }
      }
      items.push({
        kind: 'tool',
        key: `tc-${i}`,
        name: s.toolName ?? 'tool',
        args: s.toolArgs,
        done,
        failed,
        running: false,
      })
    })
  }
  // Текущее рассуждение (стримится, ещё не закоммичено в итерацию).
  if (isLive && agent.thinking?.trim()) {
    items.push({ kind: 'thought', key: 'th-live', text: agent.thinking, ms: agent.thinkingMs, live: true })
  }
  if (isLive) {
    for (let k = items.length - 1; k >= 0; k--) {
      const it = items[k]
      if (it.kind === 'tool') {
        if (!it.done) it.running = true
        break
      }
    }
  }
  return items
}

// Единицы — как у ленты хода работы: «12с», «1м 05с» (а не «12s»).
function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}с`
  return `${Math.floor(s / 60)}м ${String(s % 60).padStart(2, '0')}с`
}

// Тикающий статус — перерисовывается раз в секунду только сам span, а не
// карточка и лента.
const LiveStatus = memo(function LiveStatus({ status, createdAt, finishedAt }: {
  status: AgentStatus
  createdAt: number
  finishedAt?: number
}) {
  const [, setTick] = useState(0)
  useEffect(() => {
    if (status !== 'running' && status !== 'pending') return
    const id = setInterval(() => setTick(t => t + 1), 1000)
    return () => clearInterval(id)
  }, [status])
  const t = formatElapsed((finishedAt ?? Date.now()) - createdAt)
  if (status === 'running') return <span className="agent-c__status">Работает {t}</span>
  if (status === 'pending') return <span className="agent-c__status">Запускается…</span>
  if (status === 'done') return <span className="agent-c__status">Работал {t}</span>
  if (status === 'error') return <span className="agent-c__status agent-c__status--error">Ошибка</span>
  return <span className="agent-c__status">Отменён</span>
})

const FeedRow = memo(function FeedRow({ item }: { item: FeedItem }) {
  const [openThought, setOpenThought] = useState(false)

  if (item.kind === 'thought') {
    const preview = truncate(item.text, 120)
    // Текст обрезан → его можно раскрыть целиком (клик по строке).
    const expandable = item.text.replace(/\s+/g, ' ').trim().length > preview.length
    return (
      <>
        <div className={`agent-c__frow agent-c__frow--think${item.live ? ' agent-c__frow--running' : ''}`}>
          <div className="agent-c__frail">
            {item.live
              ? <span className="agent-c__fspin" />
              : <AppIcon name="sparkles" size="xs" />}
          </div>
          <div className="agent-c__fbody">
            <button
              type="button"
              className="agent-c__fthink-head"
              aria-expanded={expandable ? openThought : undefined}
              disabled={!expandable}
              title={item.text}
              onClick={() => { if (expandable) setOpenThought(v => !v) }}
            >
              <span className="agent-c__flabel">{item.live ? 'Размышляет' : 'Размышлял'}</span>
              {item.ms ? <span className="agent-c__fmore">{formatThinkingMs(item.ms)}</span> : null}
              <span className="agent-c__fsep">·</span>
              <span className="agent-c__fpreview">{preview}</span>
              {expandable && <AppIcon name={openThought ? 'chevronUp' : 'chevronDown'} size="xs" />}
            </button>
          </div>
        </div>
        {openThought && (
          <div className="agent-c__fthink-text">{item.text}</div>
        )}
      </>
    )
  }

  // Описание действия — тот же словарь, что у ленты (describeTool):
  // «Прочитал [TS] ToolChain.tsx», «Искал в коде handleSubmit»,
  // «Выполнил команду npm run build». Глагол в настоящем, пока вызов идёт.
  const d = describeActivity(item.name, item.args)
  const verb = item.running ? d.present : d.verb
  return (
    <div className={`agent-c__frow${item.running ? ' agent-c__frow--running' : ''}${item.failed ? ' agent-c__frow--failed' : ''}`}>
      <div className="agent-c__frail">
        {item.running
          ? <span className="agent-c__fspin" />
          : <AppIcon name={d.icon as IconName} size="xs" />}
      </div>
      <div className="agent-c__fbody">
        <span className="agent-c__flabel">{verb}</span>
        {d.file ? (
          <>
            <FileChip path={d.file} showDir={false} isDir={d.fileIsDir || undefined} />
            {d.more ? <span className="agent-c__fmore">+{d.more}</span> : null}
          </>
        ) : d.text ? (
          <span className={`agent-c__fpreview${d.textMono ? ' agent-c__fpreview--mono' : ''}`} title={d.text}>
            {truncate(d.text, 90)}
          </span>
        ) : null}
        {item.failed && <span className="agent-c__fbadge">ошибка</span>}
      </div>
    </div>
  )
})

const AgentCard = memo(function AgentCard({ agent, onClick }: AgentCardProps) {
  const isLive = agent.status === 'running' || agent.status === 'pending'
  const [expanded, setExpanded] = useState(isLive)
  const roleName = agent.role ? getSubagentRole(agent.role).nameEn : 'Sub-agent'

  // Auto-expand while live; collapse shortly after the agent settles so the
  // finished card reads as a single tidy line (reference collapsed state).
  const wasLiveRef = useRef(isLive)
  useEffect(() => {
    if (isLive) {
      wasLiveRef.current = true
      setExpanded(true)
    } else if (wasLiveRef.current) {
      wasLiveRef.current = false
      const t = setTimeout(() => setExpanded(false), 1600)
      return () => clearTimeout(t)
    }
    return undefined
  }, [isLive])

  const feed = useMemo(
    () => buildFeed(agent, isLive),
    [agent.iterations, agent.steps, agent.thinking, agent.thinkingMs, isLive],
  )

  // ── Скролл внутри карточки ──
  // Лента действий не растёт бесконечно: видно последние ~4 строки, остальное
  // уходит в скролл. Пока агент работает — держимся хвоста; если пользователь
  // отлистал вверх, его не дёргаем.
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const [scrolled, setScrolled] = useState(false)

  useEffect(() => {
    if (expanded) stickRef.current = true
  }, [expanded])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || !stickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [feed, expanded, agent.thinking])

  const onScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8
    setScrolled(el.scrollTop > 2)
  }, [])

  return (
    <div className={`agent-c agent-c--${agent.status}${isLive ? ' agent-c--live' : ''}`} role="group">
      <div className="agent-c__head">
        <button
          type="button"
          className="agent-c__toggle"
          aria-expanded={expanded}
          aria-label={`${roleName}: ${agent.task}`}
          onClick={() => setExpanded(v => !v)}
        >
          <AgentOrb role={agent.role} status={agent.status} size={18} />
          <span className="agent-c__name">{roleName}</span>
          <span className="agent-c__dot">·</span>
          <span className="agent-c__task" title={agent.task}>{agent.task}</span>
          <span className="agent-c__dot">·</span>
          <LiveStatus status={agent.status} createdAt={agent.createdAt} finishedAt={agent.finishedAt} />
          <AppIcon
            name="chevronDown"
            size="xs"
            className={`agent-c__chevron${expanded ? '' : ' agent-c__chevron--closed'}`}
          />
        </button>
        {onClick && (
          <button
            type="button"
            className="agent-c__open"
            title="Открыть в панели агентов"
            aria-label="Открыть в панели агентов"
            onClick={(e) => { e.stopPropagation(); onClick() }}
          >
            <AppIcon name="externalLink" size="xs" />
          </button>
        )}
      </div>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            className="agent-c__feed"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{
              height: { duration: 0.32, ease: [0.4, 0, 0.2, 1] },
              opacity: { duration: 0.22, ease: 'easeOut' },
            }}
            style={{ overflow: 'hidden' }}
          >
            {/* Строки действий — в собственном скролле с ограничением высоты
                (4 строки). «Итог» и ошибка — ниже, вне скролла: их видно всегда. */}
            <div
              ref={scrollRef}
              onScroll={onScroll}
              className={`agent-c__feed-scroll${scrolled ? ' agent-c__feed-scroll--scrolled' : ''}`}
            >
              <div className="agent-c__feed-inner">
                {feed.map(item => <FeedRow key={item.key} item={item} />)}

                {isLive && feed.length === 0 && (
                  <div className="agent-c__waiting">
                    <span className="agent-c__fspin" />
                    <span>Анализирую задачу…</span>
                  </div>
                )}
              </div>
            </div>

            {(agent.status === 'error' && agent.error) || (agent.status === 'done' && agent.summary) ? (
              <div className="agent-c__feed-foot">
                {agent.status === 'error' && agent.error && (
                  <div className="agent-c__error">{agent.error}</div>
                )}
                {agent.status === 'done' && agent.summary && (
                  <div className="agent-c__result">
                    <span className="agent-c__result-label">Итог</span>
                    <span className="agent-c__result-text">{agent.summary}</span>
                  </div>
                )}
              </div>
            ) : null}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
})

export default AgentCard

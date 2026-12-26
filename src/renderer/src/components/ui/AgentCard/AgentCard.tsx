import { useState, useEffect, useRef, memo, useMemo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import AppIcon, { type IconName } from '../AppIcon/AppIcon'
import AgentOrb from '../AgentOrb/AgentOrb'
import FileChip from '../ToolChain/FileChip'
import { describeActivity } from '../ToolChain/describeTool'
import { getSubagentRole } from '../../../../../shared/subagent-roles'
import './AgentCard.css'

export type AgentStatus = 'pending' | 'running' | 'done' | 'error' | 'cancelled'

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
  steps?: Array<{ type: string; toolName?: string; toolArgs?: Record<string, unknown>; content: string; success?: boolean; timestamp: number }>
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

type FeedItem =
  | { kind: 'thought'; key: string; text: string }
  | { kind: 'tool'; key: string; name: string; args?: Record<string, unknown>; done: boolean; failed: boolean; running: boolean }

// Pair tool_result back to its tool_call (sub-agents run tools sequentially,
// steps arrive in order) so each row knows whether it finished / failed / is
// still running. Thoughts pass through as their own rows.
function buildFeed(steps: AgentCardData['steps'], isLive: boolean): FeedItem[] {
  if (!steps?.length) return []
  const items: FeedItem[] = []
  const results = steps.filter(s => s.type === 'tool_result')
  const used = new Set<number>()
  steps.forEach((s, i) => {
    if (s.type === 'thought') {
      if (s.content?.trim()) items.push({ kind: 'thought', key: `th-${i}`, text: s.content })
    } else if (s.type === 'tool_call') {
      let done = false, failed = false
      for (let j = 0; j < results.length; j++) {
        if (used.has(j)) continue
        if (results[j].toolName === s.toolName) {
          used.add(j); done = true; failed = results[j].success === false
          break
        }
      }
      items.push({ kind: 'tool', key: `tc-${i}`, name: s.toolName ?? 'tool', args: s.toolArgs, done, failed, running: false })
    }
  })
  if (isLive) {
    for (let k = items.length - 1; k >= 0; k--) {
      const it = items[k]
      if (it.kind === 'tool') { if (!it.done) it.running = true; break }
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
  if (item.kind === 'thought') {
    return (
      <div className="agent-c__frow agent-c__frow--think">
        <div className="agent-c__frail"><AppIcon name="sparkles" size="xs" /></div>
        <div className="agent-c__fbody">
          <span className="agent-c__flabel">Размышлял</span>
          <span className="agent-c__fsep">·</span>
          <span className="agent-c__fpreview" title={item.text}>{truncate(item.text, 120)}</span>
        </div>
      </div>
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

  const feed = useMemo(() => buildFeed(agent.steps, isLive), [agent.steps, isLive])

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
            <div className="agent-c__feed-inner">
              {feed.map(item => <FeedRow key={item.key} item={item} />)}

              {isLive && feed.length === 0 && (
                <div className="agent-c__waiting">
                  <span className="agent-c__fspin" />
                  <span>Анализирую задачу…</span>
                </div>
              )}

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
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
})

export default AgentCard

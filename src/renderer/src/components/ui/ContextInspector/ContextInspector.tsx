import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ContextCategoryKey, ContextDetailGroup, ContextDetailItem,
  ContextDetailSnapshot, ContextHistoryPoint,
} from '../../../../../shared/types/contextDetail'
import { getCompactThresholds } from '../../../utils/compactThresholds'
import { useSettingsStore } from '../../../store/settings.store'
import AppIcon from '../AppIcon/AppIcon'
import ContextManager from '../ContextManager/ContextManager'
import {
  buildObservations, categoryColor, categoryIcon, categoryLabel, computeGrowthSummary,
  computeTreemap, formatMoney, formatTokensCompact, formatTokensFull, isActionableItem,
} from './contextDetailUtils'
import './ContextInspector.css'

type TabMode = 'overview' | 'manage'
type ChartMode = 'added' | 'total' | 'cache' | 'cost'
type SnapshotMode = 'last' | 'next'

const SESSION_KEYS: ContextCategoryKey[] = ['codeMode', 'terminal', 'messages', 'files', 'summary', 'reasoning']
const ENV_KEYS: ContextCategoryKey[] = ['tools', 'skills', 'memory', 'system']

interface TooltipData {
  x: number
  y: number
  title: string
  lines: Array<{ label: string; value: string; color?: string }>
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export default function ContextInspector({ chatId }: { chatId: string }) {
  const [mode, setMode] = useState<TabMode>('overview')
  const [snapMode, setSnapMode] = useState<SnapshotMode>('last')
  const [snapshot, setSnapshot] = useState<ContextDetailSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyAction, setBusyAction] = useState(false)
  const [compactActive, setCompactActive] = useState(false)
  const [actionNote, setActionNote] = useState('')

  const requestSeq = useRef(0)
  const modeRef = useRef(mode)
  const snapModeRef = useRef(snapMode)
  useEffect(() => { modeRef.current = mode }, [mode])
  useEffect(() => { snapModeRef.current = snapMode }, [snapMode])

  const loadDetail = useCallback(async (targetMode: SnapshotMode) => {
    if (!chatId) return
    const seq = ++requestSeq.current
    try {
      const data = await window.syntee.context.getDetail(chatId, targetMode)
      if (seq !== requestSeq.current) return
      setSnapshot(data)
      setError('')
      setLoading(false)
    } catch (err) {
      if (seq !== requestSeq.current) return
      setError(err instanceof Error ? err.message : String(err))
      setLoading(false)
    }
  }, [chatId])

  const switchSnapMode = (next: SnapshotMode) => {
    setLoading(true)
    setActionNote('')
    setSnapMode(next)
  }

  useEffect(() => {
    let cancelled = false
    const seq = ++requestSeq.current
    window.syntee.context.getDetail(chatId, snapMode).then(data => {
      if (cancelled || seq !== requestSeq.current) return
      setSnapshot(data)
      setError('')
      setLoading(false)
    }).catch((err: unknown) => {
      if (cancelled || seq !== requestSeq.current) return
      setError(err instanceof Error ? err.message : String(err))
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [chatId, snapMode])

  // Живые push-события разбивки, сжатия и ручного обновления.
  useEffect(() => {
    const offDetail = window.syntee.context.onDetail?.((payload) => {
      if (!payload || payload.chatId !== chatId) return
      setCompactActive(false)
      if (modeRef.current === 'overview') void loadDetail(snapModeRef.current)
    })
    const onRefresh = (e: Event) => {
      const custom = e as CustomEvent<{ chatId?: string }>
      if (custom.detail?.chatId && custom.detail.chatId !== chatId) return
      void loadDetail(snapModeRef.current)
    }
    const onBackToOverview = (e: Event) => {
      const custom = e as CustomEvent<{ chatId?: string }>
      if (custom.detail?.chatId && custom.detail.chatId !== chatId) return
      setMode('overview')
      setSnapMode('next')
      void loadDetail('next')
    }
    const onOpenMode = (e: Event) => {
      const custom = e as CustomEvent<{ mode?: TabMode }>
      const next = custom.detail?.mode === 'manage' ? 'manage' : 'overview'
      setMode(next)
      if (next === 'overview') void loadDetail(snapModeRef.current)
    }
    const offCompact = window.syntee.chat.onCompactState?.((data) => {
      if (data?.chatId === chatId) {
        setCompactActive(Boolean(data.active))
        if (!data.active) setTimeout(() => void loadDetail(snapModeRef.current), 350)
      }
    })
    window.addEventListener('syntee:context-detail-refresh', onRefresh)
    window.addEventListener('syntee:context-back-overview', onBackToOverview)
    window.addEventListener('syntee:context-open-mode', onOpenMode)
    return () => {
      offDetail?.()
      offCompact?.()
      window.removeEventListener('syntee:context-detail-refresh', onRefresh)
      window.removeEventListener('syntee:context-back-overview', onBackToOverview)
      window.removeEventListener('syntee:context-open-mode', onOpenMode)
    }
  }, [chatId, loadDetail])

  // Автообновление при завершении раундов агента и пересчёте стоимости.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      if (modeRef.current !== 'overview') return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void loadDetail(snapModeRef.current), snapModeRef.current === 'next' ? 500 : 800)
    }
    const offUsage = window.syntee.on('context:usage', (data: unknown) => {
      const d = data as { chatId?: string } | undefined
      if (d?.chatId === chatId) schedule()
    })
    const offCost = window.syntee.on('context:cost', (data: unknown) => {
      const d = data as { chatId?: string } | undefined
      if (d?.chatId === chatId) schedule()
    })
    return () => {
      offUsage?.()
      offCost?.()
      if (timer) clearTimeout(timer)
    }
  }, [chatId, loadDetail])

  const handleJump = useCallback((messageId?: string) => {
    if (!messageId || !chatId) return
    window.dispatchEvent(new CustomEvent('syntee:jump-to-message', { detail: { chatId, messageId } }))
  }, [chatId])

  const mutateMessage = useCallback(async (item: ContextDetailItem, action: 'hide' | 'pin') => {
    if (!item.messageId || busyAction) return
    setBusyAction(true)
    setActionNote('')
    try {
      const ok = action === 'hide'
        ? await window.syntee.context.setMessageHidden(chatId, item.messageId, !item.isHidden)
        : await window.syntee.context.setMessagePinned(chatId, item.messageId, !item.isPinned)
      if (!ok) throw new Error('Изменение не сохранено')
      setActionNote(
        action === 'hide'
          ? (item.isHidden ? 'Сообщение возвращено в контекст' : 'Сообщение исключено из следующего запроса (в ленте осталось)')
          : (item.isPinned ? 'Закрепление снято' : 'Сообщение закреплено в контексте'),
      )
      setSnapMode('next')
      await loadDetail('next')
      void window.syntee.context.calculate?.(chatId)
    } catch (err) {
      setActionNote(err instanceof Error ? err.message : 'Ошибка')
    } finally {
      setBusyAction(false)
    }
  }, [chatId, busyAction, loadDetail])

  const handleCompact = useCallback(() => {
    if (!chatId || compactActive) return
    setActionNote('')
    window.dispatchEvent(new CustomEvent('syntee:context-compact-request', {
      detail: { chatId, suggested: true },
    }))
    setCompactActive(true)
  }, [chatId, compactActive])

  const viewSnapshot = snapshot && snapshot.chatId === chatId
    && (mode === 'manage' || snapshot.scope === (snapMode === 'next' ? 'next_request' : 'request'))
    ? snapshot
    : null

  if (!chatId) return <div className="ci-empty">Откройте чат, чтобы увидеть анализ его контекста.</div>

  return (
    <div className="ci-root">
      <div className="ci-top-tabs" role="tablist" aria-label="Разделы инспектора контекста">
        <button type="button" role="tab" aria-selected={mode === 'overview'} className={mode === 'overview' ? 'is-active' : ''} onClick={() => setMode('overview')}>
          Обзор
        </button>
        <button type="button" role="tab" aria-selected={mode === 'manage'} className={mode === 'manage' ? 'is-active' : ''} onClick={() => setMode('manage')}>
          Управление
        </button>
        {mode === 'overview' && (
          <div className="ci-top-actions">
            <button
              type="button"
              className={`ci-snap-pill ${snapMode === 'next' ? 'is-next' : ''}`}
              title={snapMode === 'last' ? 'Показан последний отправленный запрос (факт API). Нажмите для прогноза следующего.' : 'Показан прогноз следующего запроса с учётом текущих настроек, сжатий и исключений.'}
              onClick={() => switchSnapMode(snapMode === 'last' ? 'next' : 'last')}
            >
              <span className={`ci-dot ${viewSnapshot?.source === 'real' && snapMode === 'last' ? 'is-real' : 'is-est'}`} />
              {snapMode === 'last' ? 'Последний' : 'Следующий'}
            </button>
            <button type="button" className="ci-icon-btn" title="Обновить замер" aria-label="Обновить замер" onClick={() => void loadDetail(snapMode)}>
              <AppIcon name="refreshCw" size="xs" tone="muted" />
            </button>
          </div>
        )}
      </div>

      {mode === 'manage' ? (
        <div className="ci-manage-scroll">
          <ContextManager chatId={chatId} />
        </div>
      ) : (
        <div className="ci-scroll">
          {loading && !viewSnapshot && (
            <div className="ci-skeleton" aria-hidden="true">
              <div className="ci-skel-box" style={{ height: 92 }} />
              <div className="ci-skel-box" style={{ height: 156 }} />
              <div className="ci-skel-box" style={{ height: 120 }} />
            </div>
          )}
          {error && <div className="ci-error" role="alert">{error}</div>}
          {viewSnapshot && (
            <SnapshotOverview
              snapshot={viewSnapshot}
              compactActive={compactActive}
              busyAction={busyAction}
              actionNote={actionNote}
              onJump={handleJump}
              onToggleHidden={item => void mutateMessage(item, 'hide')}
              onTogglePinned={item => void mutateMessage(item, 'pin')}
              onCompact={handleCompact}
              onSwitchToManage={() => { setSnapMode('next'); setMode('manage') }}
            />
          )}
        </div>
      )}

      {mode === 'overview' && (
        <div className="ci-footer">
          <button type="button" className="ci-footer-compact" disabled={compactActive} onClick={handleCompact}>
            {compactActive ? 'Сжатие…' : (viewSnapshot?.insights.cleanup?.available ? 'Очистить контекст' : 'Сжать контекст')}
          </button>
        </div>
      )}
    </div>
  )
}

export function SnapshotOverview({
  snapshot, compactActive, busyAction, actionNote,
  onJump, onToggleHidden, onTogglePinned, onCompact, onSwitchToManage,
}: {
  snapshot: ContextDetailSnapshot
  compactActive: boolean
  busyAction: boolean
  actionNote: string
  onJump: (messageId?: string) => void
  onToggleHidden: (item: ContextDetailItem) => void
  onTogglePinned: (item: ContextDetailItem) => void
  onCompact: () => void
  onSwitchToManage: () => void
}) {
  const [chartMode, setChartMode] = useState<ChartMode>('added')
  const [expandedGroups, setExpandedGroups] = useState<Set<ContextCategoryKey>>(() => new Set(['codeMode']))
  const [itemLimits, setItemLimits] = useState<Record<string, number>>({})
  const [expandedItem, setExpandedItem] = useState<string | null>(null)
  const [selectedCategory, setSelectedCategory] = useState<ContextCategoryKey | null>(null)
  const [hoveredCategory, setHoveredCategory] = useState<ContextCategoryKey | null>(null)
  const [tooltip, setTooltip] = useState<TooltipData | null>(null)
  const [treemapSize, setTreemapSize] = useState({ width: 360, height: 148 })

  const treemapRef = useRef<HTMLDivElement>(null)
  const groupRefs = useRef<Partial<Record<ContextCategoryKey, HTMLDivElement | null>>>({})
  const settingsRaw = useSettingsStore(s => s.settings)

  useEffect(() => {
    const el = treemapRef.current
    if (!el) return
    const update = () => {
      const w = Math.max(200, Math.round(el.getBoundingClientRect().width))
      setTreemapSize(prev => (prev.width === w ? prev : { width: w, height: w < 320 ? 168 : 148 }))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const limit = snapshot.limit
  const thresholds = useMemo(() => {
    if (!limit) return { recommendAt: 0, repeatAt: 0, lightAt: 0, autoAt: 0 }
    return getCompactThresholds(limit, settingsRaw)
  }, [limit, settingsRaw])

  const groupsByKey = useMemo(() => {
    const map = new Map<ContextCategoryKey, ContextDetailGroup>()
    for (const g of snapshot.groups) map.set(g.key, g)
    return map
  }, [snapshot.groups])

  const sessionGroups = SESSION_KEYS.map(k => groupsByKey.get(k)).filter((g): g is ContextDetailGroup => Boolean(g))
  const envGroups = ENV_KEYS.map(k => groupsByKey.get(k)).filter((g): g is ContextDetailGroup => Boolean(g))

  const treemapRects = useMemo(() => computeTreemap(
    snapshot.categories.map(c => ({ key: c.key, value: c.tokens })),
    treemapSize.width - 8,
    treemapSize.height - 6,
  ), [snapshot.categories, treemapSize])

  const pct = snapshot.limit > 0 ? Math.min(100, (snapshot.total / snapshot.limit) * 100) : 0
  const freeTokens = Math.max(0, snapshot.limit - snapshot.total)
  const cacheTotal = (snapshot.cacheReadTokens ?? 0) + (snapshot.cacheWriteTokens ?? 0)
  const cachePct = cacheTotal > 0 ? Math.round(((snapshot.cacheReadTokens ?? 0) / Math.max(1, snapshot.total)) * 100) : null
  const requestCount = snapshot.history.filter(p => p.source === 'real').length
  const growth = useMemo(() => computeGrowthSummary(snapshot.history), [snapshot.history])
  const observations = useMemo(() => buildObservations(snapshot), [snapshot])

  const toggleGroup = (key: ContextCategoryKey) => {
    setExpandedGroups(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const selectCategoryFromMap = (key: ContextCategoryKey) => {
    setSelectedCategory(prev => (prev === key ? null : key))
    setExpandedGroups(prev => new Set(prev).add(key))
    groupRefs.current[key]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  return (
    <>
      <section className="ci-hero">
        <div className="ci-hero-main">
          <div className="ci-hero-ring">
            <svg width="54" height="54" viewBox="0 0 54 54">
              <circle cx="27" cy="27" r="22" fill="none" stroke="var(--overlay-3, rgba(255,255,255,0.09))" strokeWidth="5" />
              <circle
                cx="27" cy="27" r="22" fill="none"
                stroke={pct >= 85 ? '#ef4444' : pct >= 60 ? '#eab308' : '#8b9cf9'}
                strokeWidth="5" strokeLinecap="round"
                strokeDasharray={2 * Math.PI * 22}
                strokeDashoffset={2 * Math.PI * 22 * (1 - pct / 100)}
                transform="rotate(-90 27 27)"
                style={{ transition: 'stroke-dashoffset .5s ease, stroke .3s ease' }}
              />
            </svg>
            <span className="ci-hero-pct">{Math.round(pct)}%</span>
          </div>
          <div className="ci-hero-nums">
            <div className="ci-hero-tokens">
              {snapshot.source === 'estimate' ? '≈' : ''}{formatTokensCompact(snapshot.total)}
              <span className="ci-hero-limit"> / {formatTokensCompact(snapshot.limit)}</span>
            </div>
            <div className="ci-hero-sub">
              Свободно {formatTokensCompact(freeTokens)}
              {snapshot.modelId ? <span className="ci-model-tag" title={snapshot.modelId}> · {snapshot.modelId.split('/').pop()?.slice(0, 24)}</span> : null}
            </div>
          </div>
        </div>

        <div className="ci-window-bar-wrap">
          <div className="ci-window-bar">
            {snapshot.categories.map(cat => {
              const w = snapshot.limit > 0 ? (cat.tokens / snapshot.limit) * 100 : 0
              return (
                <span
                  key={cat.key}
                  className="ci-window-seg"
                  style={{ width: `${Math.max(w, cat.tokens > 0 ? 0.3 : 0)}%`, background: categoryColor(cat.key) }}
                  onMouseEnter={(e) => {
                    const r = e.currentTarget.getBoundingClientRect()
                    setTooltip({
                      x: r.left + r.width / 2, y: r.top - 6,
                      title: categoryLabel(cat.key),
                      lines: [{ label: 'Токены', value: formatTokensFull(cat.tokens), color: categoryColor(cat.key) }],
                    })
                  }}
                  onMouseLeave={() => setTooltip(null)}
                />
              )
            })}
            {thresholds.autoAt > 0 && thresholds.autoAt <= snapshot.limit && (
              <span className="ci-window-threshold" style={{ left: `${(thresholds.autoAt / snapshot.limit) * 100}%` }} title={`Автосжатие при ${formatTokensCompact(thresholds.autoAt)} токенов`} />
            )}
          </div>
          {thresholds.autoAt > 0 && thresholds.autoAt <= snapshot.limit && (
            <div className="ci-threshold-caption">
              <span style={{ left: `${Math.min(86, Math.max(0, (thresholds.autoAt / snapshot.limit) * 100))}%` }}>↑ Автосжатие</span>
            </div>
          )}
        </div>

        <div className="ci-metrics-row">
          <div className="ci-metric" title={`Кэш: чтение ${formatTokensFull(snapshot.cacheReadTokens ?? 0)}, запись ${formatTokensFull(snapshot.cacheWriteTokens ?? 0)}`}>
            <span className="ci-metric-label">Кеш</span>
            <span className="ci-metric-val">{cachePct != null ? `${Math.min(100, cachePct)}%` : '—'}</span>
            {snapshot.cacheReadTokens ? <small>↓{formatTokensCompact(snapshot.cacheReadTokens)}</small> : null}
          </div>
          <div className="ci-metric" title="Точных запросов к API, записанных в динамике">
            <span className="ci-metric-label">Запросов</span>
            <span className="ci-metric-val">{requestCount || snapshot.history.length}</span>
            {growth.delta !== 0 && (
              <small className={growth.delta > 0 ? 'ci-growth-pos' : 'ci-growth-neg'} title={`Изменение за последние запросы (${growth.percent.toFixed(0)}%)`}>
                {growth.delta > 0 ? '+' : ''}{formatTokensCompact(growth.delta)}
              </small>
            )}
          </div>
          <div className="ci-metric" title="Оценка стоимости последнего запроса">
            <span className="ci-metric-label">Стоимость</span>
            <span className="ci-metric-val">{formatMoney(snapshot.lastRequestCostCents)}</span>
            {snapshot.compactCount > 0 && <small title={`Экономия за сжатия: ${formatTokensCompact(snapshot.compactTokensSaved)}`}>сжатий {snapshot.compactCount}</small>}
          </div>
        </div>
      </section>

      <section className="ci-section">
        <div className="ci-sec-head">
          <span className="ci-sec-title">Состав контекста</span>
          <span className="ci-sec-hint">Нажмите на блок</span>
        </div>
        <div className="ci-treemap" ref={treemapRef} style={{ height: treemapSize.height }}>
          {treemapRects.map(rect => {
            const color = categoryColor(rect.key)
            const active = selectedCategory === rect.key || hoveredCategory === rect.key
            const dimmed = selectedCategory !== null && selectedCategory !== rect.key
            const showLabel = rect.w > 56 && rect.h > 34
            const showSub = rect.w > 66 && rect.h > 52
            const group = groupsByKey.get(rect.key)
            return (
              <button
                type="button"
                key={rect.key}
                className={`ci-treemap-cell${active ? ' is-active' : ''}${dimmed ? ' is-dimmed' : ''}`}
                style={{
                  left: rect.x + 4, top: rect.y + 2,
                  width: Math.max(0, rect.w - 2), height: Math.max(0, rect.h - 2),
                  background: `color-mix(in srgb, ${color} ${active ? 32 : 20}%, transparent)`,
                  borderColor: `color-mix(in srgb, ${color} ${active ? 65 : 32}%, transparent)`,
                }}
                onClick={() => selectCategoryFromMap(rect.key)}
                onMouseEnter={(e) => {
                  setHoveredCategory(rect.key)
                  const r = e.currentTarget.getBoundingClientRect()
                  setTooltip({
                    x: r.left + r.width / 2, y: r.top - 6,
                    title: categoryLabel(rect.key),
                    lines: [
                      { label: 'Токены', value: `${snapshot.source === 'estimate' ? '≈' : ''}${formatTokensFull(rect.value)}`, color },
                      { label: 'Доля запроса', value: `${(rect.share * 100).toFixed(1)}%` },
                      ...(group ? [{ label: 'Элементов', value: String(group.items.length) }] : []),
                    ],
                  })
                }}
                onMouseLeave={() => { setHoveredCategory(null); setTooltip(null) }}
              >
                {showLabel && (
                  <>
                    <span className="ci-treemap-label">{categoryLabel(rect.key)}</span>
                    <span className="ci-treemap-value" style={{ color }}>{(rect.share * 100).toFixed(rect.share < 0.1 ? 1 : 0)}% · {formatTokensCompact(rect.value)}</span>
                    {showSub && group?.items[0] && <span className="ci-treemap-top">{group.items[0].label}</span>}
                  </>
                )}
              </button>
            )
          })}
        </div>
      </section>

      <section className="ci-section">
        <div className="ci-sec-head">
          <span className="ci-sec-title">Динамика</span>
          <div className="ci-seg-tabs" role="tablist" aria-label="Режим графика">
            {([['added', 'Добавлено'], ['total', 'Всего'], ['cache', 'Кеш'], ['cost', 'Цена']] as Array<[ChartMode, string]>).map(([key, label]) => (
              <button key={key} type="button" role="tab" aria-selected={chartMode === key} className={chartMode === key ? 'is-active' : ''} onClick={() => setChartMode(key)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <HistoryChart
          points={snapshot.history}
          mode={chartMode}
          compactions={snapshot.insights.compactions}
          limit={snapshot.limit}
          onHover={(point, clientX, clientY) => {
            if (!point) { setTooltip(null); return }
            const lines: TooltipData['lines'] = [
              { label: 'Добавлено', value: `${point.added >= 0 ? '+' : ''}${formatTokensFull(point.added)}` },
              { label: 'Всего', value: formatTokensFull(point.total) },
            ]
            if (point.cacheRead != null) {
              lines.push({ label: 'Кеш (чтение)', value: `${formatTokensFull(point.cacheRead)} (${Math.round((point.cacheRead / Math.max(1, point.total)) * 100)}%)` })
            }
            if (point.costCents != null) lines.push({ label: 'Стоимость', value: formatMoney(point.costCents) })
            for (const g of point.topGrowth ?? []) {
              lines.push({ label: `+ ${categoryLabel(g.kind)}`, value: formatTokensCompact(g.tokens), color: categoryColor(g.kind) })
            }
            setTooltip({
              x: clientX, y: clientY,
              title: `Запрос #${point.index} · ${formatTime(point.at)}${point.compacted ? ' · сжатие' : ''}`,
              lines,
            })
          }}
        />
      </section>

      {(snapshot.insights.cleanup?.available || observations.length > 0) && (
        <section className="ci-insights">
          {snapshot.insights.cleanup?.available && snapshot.insights.cleanup.estimatedSavings >= 1500 && (
            <div className="ci-savings-card">
              <div className="ci-savings-title">
                <AppIcon name="sparkles" size="xs" tone="accent" />
                Можно освободить ≈{formatTokensCompact(snapshot.insights.cleanup.estimatedSavings)} токенов
              </div>
              <div className="ci-savings-rows">
                {snapshot.insights.cleanup.reread + snapshot.insights.cleanup.stale > 0 && (
                  <div><span>Устаревшие и перечитанные результаты</span><strong>{snapshot.insights.cleanup.reread + snapshot.insights.cleanup.stale} действ.</strong></div>
                )}
                {snapshot.insights.cleanup.dedup > 0 && (
                  <div><span>Дублирующиеся результаты</span><strong>{snapshot.insights.cleanup.dedup} действ.</strong></div>
                )}
              </div>
              <div className="ci-savings-actions">
                <button type="button" className="ci-btn-secondary" onClick={onSwitchToManage}>Посмотреть детали</button>
                <button type="button" className="ci-btn-primary" disabled={compactActive} onClick={onCompact}>
                  {compactActive ? 'Сжатие…' : 'Очистить →'}
                </button>
              </div>
            </div>
          )}
          {observations.length > 0 && (
            <ul className="ci-observations">
              {observations.map((text, i) => <li key={i}>{text}</li>)}
            </ul>
          )}
        </section>
      )}

      {actionNote && <div className="ci-action-note" role="status">{actionNote}</div>}

      <GroupList
        title="Сессия"
        groups={sessionGroups}
        total={snapshot.total}
        expandedGroups={expandedGroups}
        itemLimits={itemLimits}
        expandedItem={expandedItem}
        selectedCategory={selectedCategory}
        hoveredCategory={hoveredCategory}
        busyAction={busyAction}
        onToggleGroup={toggleGroup}
        onMore={(groupKey, totalItems) => setItemLimits(prev => ({ ...prev, [groupKey]: Math.min(totalItems, (prev[groupKey] ?? 8) + 24) }))}
        onToggleItem={id => setExpandedItem(prev => (prev === id ? null : id))}
        onJump={onJump}
        onToggleHidden={onToggleHidden}
        onTogglePinned={onTogglePinned}
        groupRefs={groupRefs}
        onHoverGroup={setHoveredCategory}
      />
      <GroupList
        title="Инструкции и окружение"
        groups={envGroups}
        total={snapshot.total}
        expandedGroups={expandedGroups}
        itemLimits={itemLimits}
        expandedItem={expandedItem}
        selectedCategory={selectedCategory}
        hoveredCategory={hoveredCategory}
        busyAction={busyAction}
        onToggleGroup={toggleGroup}
        onMore={(groupKey, totalItems) => setItemLimits(prev => ({ ...prev, [groupKey]: Math.min(totalItems, (prev[groupKey] ?? 8) + 24) }))}
        onToggleItem={id => setExpandedItem(prev => (prev === id ? null : id))}
        onJump={onJump}
        onToggleHidden={onToggleHidden}
        onTogglePinned={onTogglePinned}
        groupRefs={groupRefs}
        onHoverGroup={setHoveredCategory}
      />

      {tooltip && (
        <div
          className="ci-tooltip"
          role="tooltip"
          style={{
            left: Math.max(8, Math.min(window.innerWidth - 258, tooltip.x - 120)),
            top: Math.max(8, tooltip.y - 8 - (54 + tooltip.lines.length * 20)),
          }}
        >
          <div className="ci-tooltip-title">{tooltip.title}</div>
          {tooltip.lines.map((line, i) => (
            <div className="ci-tooltip-row" key={i}>
              <span>{line.label}</span>
              <strong style={line.color ? { color: line.color } : undefined}>{line.value}</strong>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

interface GroupListProps {
  title: string
  groups: ContextDetailGroup[]
  total: number
  expandedGroups: Set<ContextCategoryKey>
  itemLimits: Record<string, number>
  expandedItem: string | null
  selectedCategory: ContextCategoryKey | null
  hoveredCategory: ContextCategoryKey | null
  busyAction: boolean
  onToggleGroup: (key: ContextCategoryKey) => void
  onMore: (groupKey: ContextCategoryKey, totalItems: number) => void
  onToggleItem: (id: string) => void
  onJump: (messageId?: string) => void
  onToggleHidden: (item: ContextDetailItem) => void
  onTogglePinned: (item: ContextDetailItem) => void
  groupRefs: { current: Partial<Record<ContextCategoryKey, HTMLDivElement | null>> }
  onHoverGroup: (key: ContextCategoryKey | null) => void
}

function GroupList(props: GroupListProps) {
  const {
    title, groups, total, expandedGroups, itemLimits, expandedItem, selectedCategory,
    hoveredCategory, busyAction, onToggleGroup, onMore, onToggleItem, onJump,
    onToggleHidden, onTogglePinned, groupRefs, onHoverGroup,
  } = props
  if (!groups.length) return null
  const subtotal = groups.reduce((s, g) => s + g.tokens, 0)
  const subPct = total > 0 ? Math.round((subtotal / total) * 100) : 0

  return (
    <section className="ci-section ci-groups-section">
      <div className="ci-group-header-line">
        <span>{title}</span>
        <span className="ci-group-subtotal" title={`${formatTokensFull(subtotal)} токенов (${subPct}% запроса)`}>{formatTokensCompact(subtotal)}</span>
      </div>
      {groups.map(group => {
        const open = expandedGroups.has(group.key)
        const color = categoryColor(group.key)
        const pct = total > 0 ? (group.tokens / total) * 100 : 0
        const limit = itemLimits[group.key] ?? 8
        const visibleItems = group.items.slice(0, limit)
        const remaining = Math.max(0, group.items.length - limit)
        const highlight = selectedCategory === group.key || hoveredCategory === group.key
        return (
          <div
            key={group.key}
            ref={el => { groupRefs.current[group.key] = el }}
            className={`ci-group${highlight ? ' is-highlighted' : ''}`}
          >
            <button type="button" className="ci-group-row" onClick={() => onToggleGroup(group.key)} aria-expanded={open}
              onMouseEnter={() => onHoverGroup(group.key)} onMouseLeave={() => onHoverGroup(null)}>
              <AppIcon name={open ? 'chevronDown' : 'chevronRight'} size="xs" tone="muted" />
              <AppIcon name={categoryIcon(group.key)} size="xs" />
              <span className="ci-group-name">{categoryLabel(group.key)}</span>
              <span className="ci-group-bar" aria-hidden="true">
                <span style={{ width: `${Math.min(100, Math.max(2, pct * 2.5))}%`, background: color }} />
              </span>
              <span className="ci-group-tokens" style={{ color }}>{formatTokensCompact(group.tokens)}</span>
              <span className="ci-group-pct">{pct.toFixed(pct < 1 && pct > 0 ? 1 : 0)}%</span>
            </button>
            {open && group.items.length > 0 && (
              <div className="ci-items">
                {visibleItems.map(item => {
                  const itemOpen = expandedItem === item.id
                  const actionable = isActionableItem(item)
                  return (
                    <div key={item.id} className={`ci-item-wrap${item.isHidden ? ' is-hidden-msg' : ''}`}>
                      <div className="ci-item-row">
                        <button
                          type="button"
                          className="ci-item-main"
                          onClick={() => { if (item.preview) onToggleItem(item.id) }}
                          title={item.preview ? (itemOpen ? 'Скрыть превью' : 'Показать содержимое') : item.label}
                        >
                          <span className="ci-item-dot" style={{ background: color }} />
                          <span className="ci-item-text">
                            <span className="ci-item-label">
                              {item.label}
                              {item.isPinned && <AppIcon name="pin" size="xs" tone="accent" />}
                              {item.isHidden && <em className="ci-hidden-badge">скрыто</em>}
                            </span>
                            {(item.sublabel || item.lines) && (
                              <span className="ci-item-sub">
                                {item.sublabel}
                                {item.lines ? `${item.sublabel ? ' · ' : ''}${item.lines} стр.` : ''}
                              </span>
                            )}
                          </span>
                        </button>
                        <span className="ci-item-tokens">{formatTokensCompact(item.tokens)}</span>
                        {actionable && (
                          <span className="ci-item-actions">
                            <button type="button" className="ci-item-act" title="Перейти к сообщению в чате" aria-label="Перейти к сообщению в чате" onClick={() => onJump(item.messageId)}>
                              <AppIcon name="externalLink" size="xs" tone="muted" />
                            </button>
                            <button type="button" className={`ci-item-act${item.isPinned ? ' is-active' : ''}`} title={item.isPinned ? 'Открепить от контекста' : 'Закрепить в контексте'} aria-label="Закрепить" disabled={busyAction} onClick={() => onTogglePinned(item)}>
                              <AppIcon name="pin" size="xs" tone={item.isPinned ? 'accent' : 'muted'} />
                            </button>
                            <button type="button" className="ci-item-act" title={item.isHidden ? 'Вернуть в контекст' : 'Исключить из следующего запроса (в чате останется)'} aria-label="Исключить из контекста" disabled={busyAction} onClick={() => onToggleHidden(item)}>
                              <AppIcon name={item.isHidden ? 'eye' : 'eyeOff'} size="xs" tone={item.isHidden ? 'warning' : 'muted'} />
                            </button>
                          </span>
                        )}
                      </div>
                      {itemOpen && item.preview && <pre className="ci-item-preview">{item.preview}</pre>}
                    </div>
                  )
                })}
                {remaining > 0 && (
                  <button type="button" className="ci-more-btn" onClick={() => onMore(group.key, group.items.length)}>
                    Показать ещё {remaining}
                  </button>
                )}
              </div>
            )}
          </div>
        )
      })}
    </section>
  )
}

function HistoryChart({
  points, mode, compactions, limit, onHover,
}: {
  points: ContextHistoryPoint[]
  mode: ChartMode
  compactions: ContextDetailSnapshot['insights']['compactions']
  limit: number
  onHover: (point: ContextHistoryPoint | null, clientX: number, clientY: number) => void
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const W = 360
  const H = 104

  const data = points.slice(-40)
  if (!data.length) {
    return (
      <div className="ci-chart-empty">
        История появится после первых запросов в этом чате. Каждая колонка — один запрос к модели.
      </div>
    )
  }

  const values = data.map(p => {
    if (mode === 'added') return Math.max(0, p.added)
    if (mode === 'total') return p.total
    if (mode === 'cache') return p.cacheRead ?? 0
    return p.costCents ?? 0
  })
  const maxVal = mode === 'total' ? Math.max(limit, ...values, 1) : Math.max(...values, mode === 'cost' ? 0.5 : 1000)
  const gap = 3
  const barW = Math.max(3, Math.min(14, (W - gap * (data.length - 1)) / data.length))

  const compIndices = new Set<number>()
  data.forEach((p, i) => {
    if (p.compacted || (i > 0 && p.total < data[i - 1].total * 0.65)) compIndices.add(i)
  })

  return (
    <div className="ci-chart-wrap">
      <svg
        className="ci-chart-svg"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        onMouseLeave={() => { setHoverIdx(null); onHover(null, 0, 0) }}
      >
        <defs>
          <linearGradient id="ciAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#8b9cf9" stopOpacity="0.34" />
            <stop offset="100%" stopColor="#8b9cf9" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map(t => (
          <line key={t} x1={0} x2={W} y1={H * (1 - t)} y2={H * (1 - t)} stroke="var(--overlay-3, rgba(255,255,255,0.06))" strokeWidth="1" strokeDasharray="3 4" />
        ))}
        {mode === 'total' ? (
          (() => {
            const coords = data.map((_p, i) => {
              const x = data.length === 1 ? W / 2 : (i / (data.length - 1)) * W
              const y = H - 4 - (values[i] / maxVal) * (H - 12)
              return `${x.toFixed(1)},${y.toFixed(1)}`
            })
            return (
              <>
                <polygon points={`0,${H} ${coords.join(' ')} ${W},${H}`} fill="url(#ciAreaGrad)" />
                <polyline points={coords.join(' ')} fill="none" stroke="#8b9cf9" strokeWidth="2" vectorEffect="non-scaling-stroke" />
              </>
            )
          })()
        ) : (
          data.map((p, i) => {
            const v = values[i]
            const h = maxVal > 0 ? (v / maxVal) * (H - 12) : 0
            const colW = W / data.length
            const barX = i * colW + (colW - barW) / 2
            const y = H - Math.max(1, h)
            const color = mode === 'cache' ? '#65aaa7' : mode === 'cost' ? '#c49a6c' : hoverIdx === i ? '#a5b4fc' : '#7f8ec9'
            return (
              <g key={`${p.at}-${i}`}>
                <rect x={i * colW} y={0} width={colW} height={H} fill="transparent" onMouseEnter={(e) => { setHoverIdx(i); onHover(p, e.clientX, e.clientY) }} />
                <rect x={barX} y={y} width={barW} height={Math.max(1.5, h)} rx="2" fill={color} opacity={hoverIdx === i ? 1 : 0.82} pointerEvents="none" />
              </g>
            )
          })
        )}
        {mode === 'total' && data.map((p, i) => {
          const colW = W / data.length
          const x = data.length === 1 ? W / 2 : (i / (data.length - 1)) * W
          const y = H - 4 - (values[i] / maxVal) * (H - 12)
          return (
            <g key={`hit-${p.at}-${i}`}>
              <rect x={i * colW} y={0} width={colW} height={H} fill="transparent" onMouseEnter={(e) => { setHoverIdx(i); onHover(p, e.clientX, e.clientY) }} />
              {(hoverIdx === i || compIndices.has(i)) && (
                <circle cx={x} cy={y} r={hoverIdx === i ? 3.5 : 2.5} fill={compIndices.has(i) ? '#65aaa7' : '#c7d2fe'} />
              )}
            </g>
          )
        })}
        {Array.from(compIndices).map(i => (
          <line
            key={`comp-${i}`}
            x1={data.length === 1 ? W / 2 : (i / Math.max(1, data.length - 1)) * W}
            x2={data.length === 1 ? W / 2 : (i / Math.max(1, data.length - 1)) * W}
            y1={0} y2={H}
            stroke="#65aaa7" strokeWidth="1" strokeDasharray="2 3" opacity="0.55"
          />
        ))}
      </svg>
      <div className="ci-chart-axis">
        <span>#{data[0].index}</span>
        <span className="ci-chart-legend">
          <i className="ci-dot-ci" /> Реальный запрос
          {compIndices.size > 0 && <><i className="ci-dot-comp" /> Сжатие</>}
        </span>
        <span>#{data[data.length - 1].index}</span>
      </div>
      {compactions.length > 0 && (
        <div className="ci-comp-summary" title="Сжатия за всю сессию этого чата">
          Сжатий за сессию: <strong>{compactions.length}</strong>
          {(() => {
            const before = compactions.reduce((s, c) => s + (c.tokensBefore ?? 0), 0)
            const after = compactions.reduce((s, c) => s + (c.tokensAfter ?? 0), 0)
            return before > after ? <span> · экономия ≈{formatTokensCompact(before - after)}</span> : null
          })()}
        </div>
      )}
    </div>
  )
}

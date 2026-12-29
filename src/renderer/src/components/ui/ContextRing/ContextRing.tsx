import { useState, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import type { ContextInfo } from '../../../hooks/useContextCounter'
import AppIcon from '../AppIcon/AppIcon'
import ContextManager from '../ContextManager/ContextManager'
import { chatColumnRight } from '../../../utils/popupAnchor'
import { useSettingsStore } from '../../../store/settings.store'
import { openContextInspector } from '../../../utils/contextInspectorActions'
import {
  CONTEXT_PROFILE_HINTS,
  CONTEXT_PROFILE_LABELS,
  getCompactThresholds,
  readCompactPrefs,
  suggestCompact,
  type ContextProfile,
} from '../../../utils/compactThresholds'
import type { ContextBudgetView } from '../../../utils/contextBudget'
import { COMPACT_PHASE_LABELS } from '../../../../../shared/compactState'
import './ContextRing.css'

interface ContextRingProps {
  info: ContextInfo | null
  /** Активный бюджет из core/context/contextGovernor; null — окно ещё не известно. */
  contextBudget?: ContextBudgetView | null
  compactSessionStats?: { count: number; totalTokensSaved: number }
  /** Предпросмотр лёгкой очистки (chat:compactPreview): есть ли что чистить. */
  cleanupPreview?: import('../../../../../shared/compactPreview').CleanupPreview | null
  chatId?: string
  goal?: import('../../../../../shared/types/goal').ChatGoal | null
  onGoalChange?: (goal: import('../../../../../shared/types/goal').ChatGoal | null) => void
  /** Запуск существующего /compact из панели (черновик не трогается). */
  onCompact?: (args?: string) => void | Promise<void>
  /** Отмена идущего сжатия — та же операция, что Stop и кнопка в карточке. */
  onCompactCancel?: () => void
  /** В этом чате прямо сейчас идёт сжатие (manual или фоновое). */
  compactActive?: boolean
  compactPhase?: import('../../../../../shared/compactState').CompactPhase
  compactTrigger?: import('../../../../../shared/compactState').CompactTrigger
}



function formatNum(n: number): string {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(n)
}

function formatCost(cents: number): string {
  if (cents === 0) return '$0.000'
  if (cents < 0.1) return '<$0.001'
  if (cents < 100) return `$${(cents / 100).toFixed(3)}`
  return `$${(cents / 100).toFixed(2)}`
}

const PANEL_WIDTH = 360
/** Ниже этой высоты панель уже невозможно читать — лучше прокрутка, но и
 *  верхний край окна перекрывать нельзя, поэтому это нижний предел. */
const PANEL_MIN_HEIGHT = 160
/** Зазор до кольца и отступ от краёв окна. */
const PANEL_GAP = 8
const PANEL_EDGE = 16
const TOOLTIP_HALF_MAX = 160

const PROFILE_OPTIONS: Array<{ id: ContextProfile; label: string }> = [
  { id: 'economy', label: 'Эконом' },
  { id: 'balanced', label: 'Баланс' },
  { id: 'maximum', label: 'Максимум' },
]

export default function ContextRing({
  info, contextBudget, compactSessionStats, cleanupPreview, chatId, goal, onCompact,
  onCompactCancel, compactActive, compactPhase, compactTrigger,
}: ContextRingProps) {
  const [panelOpen, setPanelOpen] = useState(false)
  const [managerChatId, setManagerChatId] = useState<string | null>(null)
  const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number } | null>(null)
  const [panelPos, setPanelPos] = useState({ bottom: 0, left: 0, maxHeight: 0 })
  const ringRef = useRef<HTMLButtonElement>(null)
  const [accountCost, setAccountCost] = useState<number | null>(null)
  const [accountLoading, setAccountLoading] = useState(false)
  // Раскрывающиеся блоки. Новые состояния добавляются В КОНЕЦ списка:
  // порядок useState — часть контракта для тестовой заглушки хуков.
  const [costDetailsOpen, setCostDetailsOpen] = useState(false)
  const [goalOpen, setGoalOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [continuityOpen, setContinuityOpen] = useState(false)
  const lastAccountFetch = useRef(0)

  // Настройки сжатия — единственный источник порогов рекомендации/авто.
  const contextSettingsRaw = useSettingsStore(s => s.settings.contextSettings)
  const compactPrefs = readCompactPrefs(contextSettingsRaw)
  const thresholds = getCompactThresholds(info?.limit ?? 0, compactPrefs)
  const totalTokens = info?.total ?? 0
  const compactRecommended = thresholds.recommendAt > 0 && totalTokens >= thresholds.recommendAt
  const compactCritical = thresholds.autoAt > 0 && totalTokens >= thresholds.autoAt
  const lightReached = thresholds.lightAt > 0 && totalTokens >= thresholds.lightAt
  const tokensToRecommend = Math.max(0, thresholds.recommendAt - totalTokens)
  const hasCompactStats = !!compactSessionStats && compactSessionStats.count > 0
  // Кнопка говорит, что именно произойдёт при текущем объёме контекста
  // (режим выбирает main по своему замеру — подпись по тем же порогам).
  // cleanupPreview добавляет второй факт: есть ли реально что чистить.
  const compactSuggestion = suggestCompact(totalTokens, thresholds, cleanupPreview)

  // Профиль и активный бюджет (из core/context/contextGovernor через ChatInput).
  // Значения не выдумываем: null означает «окно модели ещё не известно».
  const profile = compactPrefs.contextProfile
  const profileLabel = CONTEXT_PROFILE_LABELS[profile]
  const profileHint = CONTEXT_PROFILE_HINTS[profile]
  const budget = contextBudget && contextBudget.target > 0 ? contextBudget : null
  const budgetTarget = budget?.target ?? 0
  // В авторежиме без явного opt-in панель не должна подталкивать вручную:
  // показываем путь до автосжатия, а не «пора сжимать».
  const silentAuto = compactPrefs.smartAutoCompact && !compactPrefs.compactReminders

  // Кэш: фактическое использование из телеметрии, в разбивку по частям
  // запроса не входит — кэшируется весь промпт целиком. Отличаем «реально
  // нулевой кэш» (поля пришли) от «телеметрии нет» (полей нет вовсе).
  const cacheReadRaw = info?.breakdown?.cacheReadTokens
  const cacheWriteRaw = info?.breakdown?.cacheWriteTokens
  const hasCacheTelemetry = typeof cacheReadRaw === 'number' || typeof cacheWriteRaw === 'number'
  const cacheRead = typeof cacheReadRaw === 'number' && Number.isFinite(cacheReadRaw) && cacheReadRaw > 0 ? cacheReadRaw : 0
  const cacheWrite = typeof cacheWriteRaw === 'number' && Number.isFinite(cacheWriteRaw) && cacheWriteRaw > 0 ? cacheWriteRaw : 0
  const cacheShare = cacheRead > 0
    ? Math.min(100, Math.round((cacheRead / Math.max(1, info?.total ?? 0)) * 100))
    : 0

  // Восстановление после сжатия: показываем только когда main реально
  // передал измерения хотя бы одного наблюдаемого сжатия.
  const continuity = info?.continuity && info.continuity.samples > 0 ? info.continuity : null

  // Данные оптимизации — только из реальной телеметрии (preview инструментов
  // и статистика уже прошедших сжатий). Пустые значения не показываем.
  const optimizationLines: string[] = []
  if (cleanupPreview?.janitorEnabled && cleanupPreview.available) {
    const saved = cleanupPreview.estimatedSavings > 0 ? ` · ≈${formatNum(cleanupPreview.estimatedSavings)} tok` : ''
    optimizationLines.push(`Очистка: ${cleanupPreview.actions} действий${saved}`)
  } else if (cleanupPreview?.lastCleanup) {
    optimizationLines.push(`Очистка: −${formatNum(cleanupPreview.lastCleanup.saved)} tok`)
  }
  if (compactSessionStats && compactSessionStats.count > 0) {
    optimizationLines.push(`Сжатий: ${compactSessionStats.count} · −${formatNum(compactSessionStats.totalTokensSaved)} tok`)
  }

  // Сегменты полосы заполнения: только НЕпересекающиеся части запроса.
  // Результаты инструментов, протокол и кэш уже лежат внутри истории и
  // промпта — в полосу они не добавляются, иначе сумма превысила бы 100%.
  const barParts = info ? [
    { key: 'system', label: 'Системный промпт', value: info.systemPrompt },
    { key: 'history', label: 'История чата', value: info.history },
    { key: 'tools', label: 'Схемы инструментов', value: info.toolCallsTokens },
    { key: 'draft', label: 'Черновик', value: info.currentInput },
    { key: 'reserved', label: 'Резерв ответа', value: info.reserved },
  ].filter(p => p.value > 0) : []
  const barSum = barParts.reduce((sum, p) => sum + p.value, 0)
  // Знаменатель — окно модели, но не меньше самой суммы частей: при
  // переполнении полоса остаётся в пределах дорожки.
  const barDenom = Math.max(info?.limit ?? 0, barSum, 1)

  const updateContextSettings = (patch: Record<string, unknown>) => {
    const store = useSettingsStore.getState()
    const raw = (store.settings.contextSettings && typeof store.settings.contextSettings === 'object')
      ? store.settings.contextSettings as Record<string, unknown>
      : {}
    void store.set('contextSettings', { ...raw, ...patch })
  }

  const enableAutoCompact = () => updateContextSettings({ smartAutoCompact: true })

  const changeProfile = (next: ContextProfile) => {
    if (next === profile) return
    updateContextSettings({ contextProfile: next })
  }

  useEffect(() => {
    if (!panelOpen || Date.now() - lastAccountFetch.current < 30_000) return
    let active = true
    setAccountLoading(true)
    window.syntee.billing.summary({ hours: 24 }).then((summary: { total_cost?: number } | null) => {
      if (!active) return
      const cost = summary?.total_cost
      setAccountCost(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost * 100 : null)
      lastAccountFetch.current = Date.now()
    }).catch(() => { if (active) setAccountCost(null) }).finally(() => { if (active) setAccountLoading(false) })
    return () => { active = false }
  }, [panelOpen])

  const SIZE = 28
  const STROKE = 3
  const R = (SIZE - STROKE) / 2
  const CIRC = 2 * Math.PI * R
  const percent = info?.percent ?? 0
  const hasRecordedRequests = (info?.sessionRequests ?? 0) > 0
  const requestCost = hasRecordedRequests ? info?.lastRequestCostCents : info?.estimatedCostCents
  const offset = CIRC - (percent / 100) * CIRC

  const color = info?.critical
    ? 'var(--color-danger, #ef4444)'
    : info?.warning
      ? 'var(--color-warning, #f59e0b)'
      : 'var(--accent)'

  const openPanel = () => {
    if (!ringRef.current) return
    const rect = ringRef.current.getBoundingClientRect()
    const bottom = window.innerHeight - rect.top + PANEL_GAP
    // Высота ограничена свободным местом над кольцом: панель не уезжает за
    // верхний край окна, а длинное содержимое прокручивается внутри.
    const maxHeight = Math.max(PANEL_MIN_HEIGHT, rect.top - PANEL_EDGE)
    let left = rect.left - 20
    // не выезжаем за правый край колонки чата (а не окна — колонка
    // центрирована, справа от неё пустота)
    const colRight = chatColumnRight(ringRef.current)
    if (left + PANEL_WIDTH > colRight) {
      left = colRight - PANEL_WIDTH
    }
    // не уходим за левый край
    if (left < PANEL_GAP) left = PANEL_GAP
    setPanelPos({ bottom, left, maxHeight })
    setProfileOpen(false)
    setPanelOpen(true)
  }

  const handleMouseEnter = () => {
    if (panelOpen || !ringRef.current) return
    const rect = ringRef.current.getBoundingClientRect()
    const center = rect.left + rect.width / 2
    // Тултип центрирован под кольцом (translateX(-50%)); не даём ему уехать
    // за края окна на узкой ширине.
    const half = Math.min(TOOLTIP_HALF_MAX, Math.max(0, (window.innerWidth - PANEL_EDGE * 2) / 2))
    const x = Math.max(PANEL_EDGE + half, Math.min(center, window.innerWidth - PANEL_EDGE - half))
    setTooltipPos({ x, y: rect.top })
  }

  const handleMouseLeave = () => setTooltipPos(null)

  useEffect(() => {
    if (!panelOpen) return
    const handler = (e: MouseEvent) => {
      if (ringRef.current?.contains(e.target as Node)) return
      const panel = document.getElementById('ctx-panel')
      if (!panel?.contains(e.target as Node)) setPanelOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPanelOpen(false)
    }
    document.addEventListener('mousedown', handler)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', handler)
      document.removeEventListener('keydown', onKey)
    }
  }, [panelOpen])

  return (
    <>
      <button
        ref={ringRef}
        className={`ctx-ring-btn${info?.warning ? ' ctx-ring-warn' : ''}${info?.critical ? ' ctx-ring-crit' : ''}`}
        data-context-profile={profile}
        aria-label={info
          ? `Контекст: ${percent.toFixed(1)}%, ${profileLabel}${budgetTarget > 0 ? `, бюджет ${formatNum(budgetTarget)} tok` : ''}${hasCacheTelemetry ? `, кэш ${cacheShare}%` : ''}`
          : 'Контекст'}
        onClick={() => { setTooltipPos(null); if (!info && chatId) { setManagerChatId(chatId); return }; if (panelOpen) setPanelOpen(false); else openPanel() }}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        title=""
      >
        <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`}>
          <circle cx={SIZE/2} cy={SIZE/2} r={R} fill="none" stroke="rgba(255,255,255,0.1)" strokeWidth={STROKE} />
          <circle
            cx={SIZE/2} cy={SIZE/2} r={R} fill="none"
            stroke={color} strokeWidth={STROKE} strokeLinecap="round"
            strokeDasharray={CIRC} strokeDashoffset={offset}
            transform={`rotate(-90 ${SIZE/2} ${SIZE/2})`}
            style={{ transition: 'stroke-dashoffset 0.6s ease, stroke 0.3s ease' }}
          />
          <text x={SIZE/2} y={SIZE/2+4} textAnchor="middle" fontSize="7" fill={color} fontFamily="inherit">
            {info ? `${Math.round(percent)}%` : '…'}
          </text>
        </svg>
      </button>

      {/* Тултип через портал — fixed, не перекрывается инпутом */}
      {tooltipPos && info && createPortal(
        <div
          className="ctx-tooltip"
          style={{ left: tooltipPos.x, top: tooltipPos.y - 6 }}
        >
          <div className="ctx-tooltip-row">
            {info.source === 'real' ? '✓ ' : '≈ '}
            {formatNum(info.total)} / {formatNum(info.limit)} tok
            <span className="ctx-tooltip-pct"> {percent.toFixed(1)}%</span>
          </div>
          <div className="ctx-tooltip-sub">
            {profileLabel}
            {budgetTarget > 0 && <> · бюджет {formatNum(budgetTarget)} tok</>}
            {compactPrefs.contextShadow && <> · теневой расчёт</>}
          </div>
          {hasCacheTelemetry && (
            <div className="ctx-tooltip-sub">
              Кэш {cacheShare}% · ↓{formatNum(cacheRead)} ↑{formatNum(cacheWrite)} tok
            </div>
          )}
          {optimizationLines.map((line, i) => (
            <div key={i} className="ctx-tooltip-sub">{line}</div>
          ))}
        </div>,
        document.body
      )}

      {/* Панель через портал — с проверкой правого и левого края */}
      {createPortal(
        <AnimatePresence>
          {panelOpen && info && (
            <motion.div
              id="ctx-panel"
              className="ctx-panel"
              style={{ bottom: panelPos.bottom, left: panelPos.left, maxHeight: panelPos.maxHeight }}
              initial={{ opacity: 0, y: 12, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 12, scale: 0.96 }}
              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            >
              <div className="ctx-head">
                <span className="ctx-panel-title">Контекст</span>
                <span className="ctx-panel-model" title={info.modelId}>{info.modelId}</span>
                <button className="ctx-panel-close" onClick={() => setPanelOpen(false)}>✕</button>
              </div>

              {/* Заполнение — закреплено над прокручиваемой частью */}
              <div className="ctx-summary">
                <div className="ctx-fill">
                  <span className="ctx-fill-val">
                    <span className="ctx-fill-src" title="✓ — точное значение от провайдера, ≈ — оценка по токенизатору модели">
                      {info.source === 'real' ? '✓' : '≈'}
                    </span>
                    <strong>{formatNum(info.total)}</strong>
                    <span className="ctx-fill-limit">/ {formatNum(info.limit)}</span>
                    {info.source === 'estimate' && (
                      <span className="ctx-fill-est" title="Оценка по токенизатору модели; ✓ — точное значение от провайдера">оценка</span>
                    )}
                  </span>
                  <span className={`ctx-fill-pct${info.critical ? ' is-crit' : info.warning ? ' is-warn' : ''}`}>
                    {percent.toFixed(1)}%
                  </span>
                </div>
                <div className={`ctx-bar-wrap${info.warning ? ' is-warn' : ''}${info.critical ? ' is-crit' : ''}`}>
                  {barParts.map(part => (
                    <span
                      key={part.key}
                      className={`ctx-bar-seg ctx-bar-seg--${part.key}`}
                      style={{ width: `${(part.value / barDenom) * 100}%` }}
                      title={`${part.label}: ${formatNum(part.value)} tok`}
                    />
                  ))}
                </div>
                <div className="ctx-profile-block">
                  <div className="ctx-profile-line">
                    <button
                      type="button"
                      className="ctx-profile-toggle"
                      aria-expanded={profileOpen}
                      aria-controls="ctx-profile-switch"
                      onClick={() => setProfileOpen(v => !v)}
                      title={`Профиль автоконтекста: ${profileLabel}. Нажмите, чтобы сменить режим.`}
                    >
                      <span className="ctx-profile-name">{profileLabel}</span>
                      <AppIcon name={profileOpen ? 'chevronDown' : 'chevronRight'} size="xs" tone="muted" />
                    </button>
                    {budget && budgetTarget > 0 && (
                      <span
                        className="ctx-profile-budget"
                        title={[
                          `Активный рабочий бюджет профиля: ${formatNum(budget.target)} tok`,
                          `использовано ${Math.round((totalTokens / budgetTarget) * 100)}%`,
                          budget.hard > 0 ? `жёсткий предел: ${formatNum(budget.hard)} tok` : '',
                          budget.tail > 0 ? `свежий хвост: ${formatNum(budget.tail)} tok` : '',
                        ].filter(Boolean).join(' · ')}
                      >
                        Бюджет {formatNum(budget.target)} tok
                      </span>
                    )}
                    {compactPrefs.contextShadow && (
                      <span
                        className="ctx-profile-shadow"
                        title="Расширенный теневой расчёт включён: оставлены прежние пороги сжатия и прежний хвост (режим сравнения/отката)"
                      >
                        теневой расчёт
                      </span>
                    )}
                  </div>
                  <div
                    id="ctx-profile-switch"
                    className={`ctx-profile-switch${profileOpen ? ' is-open' : ''}`}
                  >
                    <div className="ctx-profile-switch-inner">
                      <div className="ctx-profile-options" role="radiogroup" aria-label="Режим автоконтекста">
                        {PROFILE_OPTIONS.map(option => (
                          <button
                            key={option.id}
                            type="button"
                            role="radio"
                            aria-checked={profile === option.id}
                            className={`ctx-profile-option${profile === option.id ? ' is-active' : ''}`}
                            onClick={() => changeProfile(option.id)}
                            title={CONTEXT_PROFILE_LABELS[option.id]}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                      <span className="ctx-profile-hint">{profileHint}</span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="ctx-scroll">
                {info.warning && (
                  <div className={`ctx-alert${info.critical ? ' ctx-alert-crit' : ''}`}>
                    {info.critical ? '⚠ Контекст почти заполнен!' : '⚠ Контекст заполнен более чем на 80%'}
                  </div>
                )}

                {/* Разбивка: две колонки, вложенные части приглушены.
                    Точные числа и пояснения — в тултипах. */}
                <div className="ctx-grid">
                  <div className="ctx-cell" title="Системный промпт — инструкции, память и контекст проекта">
                    <span className="ctx-cell-label">Системный промпт</span>
                    <span className="ctx-cell-val">{formatNum(info.systemPrompt)}</span>
                  </div>
                  {info.toolCallsTokens > 0 && (
                    <div
                      className="ctx-cell"
                      title={`Схемы инструментов${info.toolCallsCount > 0 ? ` — ${info.toolCallsCount} шт.` : ''}: описания доступных инструментов в каждом запросе`}
                    >
                      <span className="ctx-cell-label">Схемы инструментов</span>
                      <span className="ctx-cell-val">{formatNum(info.toolCallsTokens)}</span>
                    </div>
                  )}
                  <div
                    className="ctx-cell"
                    title={`История чата${info.historyMessages > 0 ? ` — ${info.historyMessages} сообщ.` : ''}`}
                  >
                    <span className="ctx-cell-label">История чата</span>
                    <span className="ctx-cell-val">{formatNum(info.history)}</span>
                  </div>
                  <div className="ctx-cell" title="Черновик — текст в поле ввода, попадёт в следующий запрос">
                    <span className="ctx-cell-label">Черновик</span>
                    <span className="ctx-cell-val">{formatNum(info.currentInput)}</span>
                  </div>
                  {/* Реальная детализация из main (breakdown) — только если
                      значение действительно пришло: нули и undefined не рисуем,
                      чтобы не показывать выдуманные цифры. Вложенные части уже
                      входят в историю/промпт. */}
                  {info.breakdown?.toolResults != null && info.breakdown.toolResults > 0 && (
                    <div className="ctx-cell ctx-cell--nested" title="Результаты инструментов — входят в историю чата">
                      <span className="ctx-cell-label">Результаты тулов</span>
                      <span className="ctx-cell-val">{formatNum(info.breakdown.toolResults)}</span>
                    </div>
                  )}
                  {info.breakdown?.protocol != null && info.breakdown.protocol > 0 && (
                    <div className="ctx-cell ctx-cell--nested" title="Протокол запроса — служебные поля сообщений, входят в историю чата">
                      <span className="ctx-cell-label">Протокол запроса</span>
                      <span className="ctx-cell-val">{formatNum(info.breakdown.protocol)}</span>
                    </div>
                  )}
                  {info.reserved > 0 && (
                    <div className="ctx-cell ctx-cell--reserved" title="Резерв ответа — место, оставляемое под ответ модели">
                      <span className="ctx-cell-label">Резерв ответа</span>
                      <span className="ctx-cell-val">{formatNum(info.reserved)}</span>
                    </div>
                  )}
                </div>

                {hasCacheTelemetry && (
                  <div
                    className="ctx-cache"
                    title="Фактическое использование prompt-кэша провайдера: чтение из кэша дешевле свежих входящих токенов"
                  >
                    <span className="ctx-cache-main">⚡ Кэш {cacheRead > 0 ? `${cacheShare}%` : '0%'}</span>
                    {typeof cacheReadRaw === 'number' && (
                      <span className="ctx-cache-item" title={`Чтение из кэша: ${formatNum(cacheRead)} tok`}>
                        ↓ {formatNum(cacheRead)}
                      </span>
                    )}
                    {typeof cacheWriteRaw === 'number' && (
                      <span className="ctx-cache-item" title={`Запись в кэш: ${formatNum(cacheWrite)} tok`}>
                        ↑ {formatNum(cacheWrite)}
                      </span>
                    )}
                  </div>
                )}

                {/* Сжатие — по тем же порогам, что и main (getCompactThresholds).
                    Числа реальные: total из push-события context:usage. */}
                {(thresholds.recommendAt > 0 || hasCompactStats || chatId) && (
                  <section className={`ctx-compact${compactCritical ? ' ctx-compact--crit' : ''}`}>
                    <div className="ctx-compact-head">
                      <AppIcon name="layers" size="xs" tone={compactCritical ? 'warning' : 'accent'} />
                      <span className="ctx-compact-title">Сжатие</span>
                      {compactPrefs.smartAutoCompact ? (
                        <span className="ctx-compact-auto" title="Авто-сжатие включено: очистка инструментов и резюме запускаются сами">
                          ● Авто
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="ctx-compact-auto ctx-compact-auto--off"
                          onClick={enableAutoCompact}
                          title="Включить авто-сжатие контекста"
                        >
                          ○ Включить авто
                        </button>
                      )}
                    </div>

                    {thresholds.recommendAt > 0 && (
                      <>
                        <div className="ctx-compact-status">
                          {compactCritical
                            ? 'Порог автосжатия достигнут'
                            : silentAuto && thresholds.autoAt > 0
                              ? `До автосжатия ${formatNum(Math.max(0, thresholds.autoAt - totalTokens))} tok`
                              : compactRecommended
                                ? 'Рекомендуем сжать контекст'
                                : `До рекомендации ${formatNum(tokensToRecommend)} tok`}
                        </div>
                        <div className="ctx-compact-steps">
                          <div
                            className={`ctx-step${lightReached ? ' is-on' : ''}`}
                            title={`С этого порога тихо сворачиваются повторные и устаревшие результаты инструментов — без вызова AI и без потери переписки (${formatNum(thresholds.lightAt)} tok)`}
                          >
                            <span className="ctx-step-label">Очистка</span>
                            <span className="ctx-step-val">{formatNum(thresholds.lightAt)}</span>
                          </div>
                          {!silentAuto && (
                            <div
                              className={`ctx-step${compactRecommended ? ' is-on' : ''}`}
                              title={`С этого порога появляется ненавязчивое напоминание о сжатии (${formatNum(thresholds.recommendAt)} tok)`}
                            >
                              <span className="ctx-step-label">Напоминание</span>
                              <span className="ctx-step-val">{formatNum(thresholds.recommendAt)}</span>
                            </div>
                          )}
                          <div
                            className={`ctx-step ctx-step--crit${compactCritical ? ' is-on' : ''}`}
                            title={`С этого порога включается полное сжатие: старая история уходит в резюме, свежий хвост остаётся дословно (${formatNum(thresholds.autoAt)} tok)`}
                          >
                            <span className="ctx-step-label">{silentAuto ? 'Авто' : 'Полное'}</span>
                            <span className="ctx-step-val">{formatNum(thresholds.autoAt)}</span>
                          </div>
                        </div>
                      </>
                    )}

                    {compactSessionStats && compactSessionStats.count > 0 && (
                      <div className="ctx-compact-stats">
                        <AppIcon name="layers" size="xs" tone="accent" />
                        <span>
                          Сжатий: <strong>{compactSessionStats.count}</strong>
                          <span className="ctx-compact-stats-sep"> · </span>
                          сэкономлено <strong>{formatNum(compactSessionStats.totalTokensSaved)}</strong> tok
                        </span>
                      </div>
                    )}

                    {/* Предпросмотр очистки инструментов: что реально можно
                        свернуть сейчас и что дала последняя очистка. */}
                    {cleanupPreview && (
                      <div
                        className="ctx-compact-clean"
                        title="Анализ повторных и устаревших результатов инструментов в активной истории"
                      >
                        {!cleanupPreview.janitorEnabled ? (
                          <span className="ctx-compact-clean-head">Очистка инструментов выключена</span>
                        ) : cleanupPreview.available ? (
                          <>
                            <span className="ctx-compact-clean-head">
                              Готово к очистке: <strong>{cleanupPreview.actions}</strong>
                              {cleanupPreview.estimatedSavings > 0 && <> · ≈{formatNum(cleanupPreview.estimatedSavings)} tok</>}
                            </span>
                            <span className="ctx-compact-clean-break">
                              дубли {cleanupPreview.byKind.dedup}
                              <span className="ctx-compact-stats-sep"> · </span>
                              перечитывания {cleanupPreview.byKind.reread}
                              <span className="ctx-compact-stats-sep"> · </span>
                              устаревшие {cleanupPreview.byKind.stale}
                            </span>
                            {cleanupPreview.scannedMessages > 0 && (
                              <span className="ctx-compact-clean-meta">
                                просмотрено {formatNum(cleanupPreview.scannedMessages)} сообщ.
                              </span>
                            )}
                          </>
                        ) : (
                          <>
                            <span className="ctx-compact-clean-head">
                              Чистить нечего
                              {cleanupPreview.lastCleanup && (
                                <> · последняя очистка −{formatNum(cleanupPreview.lastCleanup.saved)} tok</>
                              )}
                            </span>
                            {cleanupPreview.lastCleanup && (
                              <span className="ctx-compact-clean-break">
                                свёрнуто {cleanupPreview.lastCleanup.actions}
                                {cleanupPreview.lastCleanup.scannedMessages
                                  ? ` · обработано ${formatNum(cleanupPreview.lastCleanup.scannedMessages)} сообщ.`
                                  : ''}
                                <span className="ctx-compact-stats-sep"> · </span>
                                {cleanupPreview.lastCleanup.trigger === 'auto' ? 'авто' : 'вручную'}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    )}

                    {(thresholds.recommendAt > 0 || chatId) && (
                      <div className="ctx-actions">
                        {thresholds.recommendAt > 0 && (compactActive ? (
                          // Пока сжатие идёт, кнопка НЕ запускает второе: она
                          // отменяет текущее. Раньше здесь висело «Сжать сейчас»
                          // без блокировки — повторный клик отправлял второй IPC,
                          // main отвечал «сжатие уже идёт», а renderer в своём
                          // finally гасил индикатор и отмену ПЕРВОЙ операции.
                          <button
                            type="button"
                            className="context-manager-launch ctx-act-btn ctx-act-btn--cancel"
                            onClick={() => { setPanelOpen(false); onCompactCancel?.() }}
                            disabled={!onCompactCancel}
                            title="Отменить сжатие — контекст останется без изменений"
                          >
                            Отменить сжатие
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={`context-manager-launch ctx-act-btn${compactSuggestion.idle ? ' ctx-act-btn--idle' : ''}`}
                            onClick={() => { setPanelOpen(false); void onCompact?.() }}
                            disabled={!onCompact}
                            title={onCompact ? compactSuggestion.hint : 'Сжатие недоступно в этом окне'}
                          >
                            {compactSuggestion.label}
                          </button>
                        ))}
                    {chatId && (
                      <button
                        type="button"
                        className="context-manager-launch ctx-act-btn ctx-act-btn--manage"
                        onClick={() => {
                          setPanelOpen(false)
                          setManagerChatId(chatId)
                        }}
                        title="Управлять контекстом: история, архив инструментов, файлы"
                      >
                        Управление
                      </button>
                    )}
                  </div>
                )}

                {chatId && (
                  <button
                    type="button"
                    className="ctx-detail-launch"
                    onClick={() => {
                      setPanelOpen(false)
                      openContextInspector()
                    }}
                    title="Открыть полный анализ контекста во вкладке правой панели"
                  >
                    <AppIcon name="chart" size="xs" tone="muted" />
                    <span>Подробный анализ</span>
                    <AppIcon name="chevronRight" size="xs" tone="muted" />
                  </button>
                )}

                    {compactActive && (
                      // Реальный этап операции, а не выдуманный процент.
                      <div className="ctx-compact-phase">
                        <AppIcon name="refreshCw" size="xs" tone="accent" animation="spin" />
                        <span>
                          {compactTrigger === 'auto' ? 'Фоновое сжатие' : 'Сжатие'}
                          {compactPhase ? ` · ${COMPACT_PHASE_LABELS[compactPhase]}` : ''}
                        </span>
                      </div>
                    )}
                  </section>
                )}

                {/* Восстановление после сжатия: компактная строка и
                    раскрываемые измерения последней доступной сессии. */}
                {continuity && (
                  <section className="ctx-continuity">
                    <div className="ctx-continuity-head">
                      <span className="ctx-continuity-title">После сжатия</span>
                      <span className="ctx-continuity-samples" title="Число наблюдаемых сжатий">
                        сжатий: {continuity.samples}
                      </span>
                    </div>
                    <div className="ctx-continuity-summary">
                      Рабочий набор: <strong>{continuity.fragments}</strong> фрагм.
                      <span className="ctx-continuity-sep"> · </span>
                      <strong>{continuity.files}</strong> файл.
                      <span className="ctx-continuity-sep"> · </span>
                      <strong>{formatNum(continuity.tokens)}</strong> tok
                    </div>
                    <button
                      type="button"
                      className="ctx-continuity-toggle"
                      aria-expanded={continuityOpen}
                      aria-controls="ctx-continuity-details"
                      onClick={() => setContinuityOpen(v => !v)}
                    >
                      <AppIcon name={continuityOpen ? 'chevronDown' : 'chevronRight'} size="xs" tone="muted" />
                      Подробнее
                    </button>
                    <div
                      id="ctx-continuity-details"
                      className={`ctx-continuity-details${continuityOpen ? ' is-open' : ''}`}
                    >
                      <div className="ctx-continuity-details-inner">
                        <span>
                          Повторные чтения: <strong>{continuity.rereadCount}</strong>
                          <span className="ctx-continuity-sep"> · </span>
                          <strong>{formatNum(continuity.rereadTokens)}</strong> tok
                        </span>
                        <span>
                          До прогресса: <strong>{continuity.steps}</strong> шаг.
                          {continuity.timeToProgressMs != null && (
                            <>
                              <span className="ctx-continuity-sep"> · </span>
                              <strong>{(continuity.timeToProgressMs / 1000).toFixed(1)}</strong> с
                            </>
                          )}
                        </span>
                        <span className="ctx-continuity-note">
                          Измерения последней доступной сессии после сжатия; это не оценка экономии.
                        </span>
                      </div>
                    </div>
                  </section>
                )}

                {/* Цель — краткая строка + раскрытие: иначе карточка съедает
                    пол-панели текстом, который нужен редко. */}
                {goal && (
                  <section className="ctx-goal-card">
                    <button
                      type="button"
                      className="ctx-goal-head"
                      aria-expanded={goalOpen}
                      onClick={() => setGoalOpen(v => !v)}
                      title={goal.objective}
                    >
                      <span className="ctx-goal-icon">🎯</span>
                      <span className="ctx-goal-objective">{goal.objective}</span>
                      <AppIcon name={goalOpen ? 'chevronDown' : 'chevronRight'} size="xs" tone="muted" />
                    </button>
                    <div className="ctx-goal-summary">
                      <span className="ctx-goal-dot" />
                      {goal.status} · {goal.steps}{goal.maxSteps > 0 ? `/${goal.maxSteps}` : ''} раундов · ~{formatNum(goal.tokensSpent)} tok
                    </div>
                    <div className={`ctx-goal-body${goalOpen ? ' is-open' : ''}`}>
                      <div className="ctx-goal-body-inner">
                        <span>Ходов оценено: {goal.turnsEvaluated} · ~{formatNum(goal.tokensSpent)} токенов · раундов: {goal.steps}{goal.maxSteps > 0 ? `/${goal.maxSteps}` : ''}</span>
                        <span>Статус: {goal.status}{goal.lastReason ? ` · ${goal.lastReason}` : ''}</span>
                        <span>Управление целью — в карточке над полем ввода. Условие проверяет отдельная модель после каждого хода.</span>
                      </div>
                    </div>
                  </section>
                )}

                {/* Стоимость: три показателя в ряд, тарифы и пояснения — под
                    раскрытием. Неполнота суммы видна всегда, без раскрытия. */}
                <section className="ctx-cost">
                  <div className="ctx-cost-head">
                    <span className="ctx-cost-title">Стоимость</span>
                    <button
                      type="button"
                      className="ctx-cost-toggle"
                      aria-expanded={costDetailsOpen}
                      onClick={() => setCostDetailsOpen(v => !v)}
                      title="Тарифы, учёт и пояснения к оценке"
                    >
                      <AppIcon name={costDetailsOpen ? 'chevronDown' : 'chevronRight'} size="xs" tone="muted" />
                      Тарифы и подробности
                    </button>
                  </div>
                  <div className="ctx-cost-metrics">
                    <div className="ctx-metric" title="Оценка стоимости одного запроса с текущим контекстом">
                      <span className="ctx-metric-label">{hasRecordedRequests ? 'Последний вызов' : 'Следующий вызов'}</span>
                      <span className="ctx-metric-val">{requestCost != null ? `≈ ${formatCost(requestCost)}` : '—'}</span>
                    </div>
                    {info.sessionRequests > 0 && (
                      <div className="ctx-metric" title="Суммарная оценка по всем учтённым запросам этого чата">
                        <span className="ctx-metric-label">Чат · {info.sessionRequests} выз. API</span>
                        <span className="ctx-metric-val">{info.sessionCostCents != null ? `≈ ${formatCost(info.sessionCostCents)}` : '—'}</span>
                      </div>
                    )}
                    <div
                      className="ctx-metric"
                      title="Все запросы аккаунта Syntee за последние 24 часа, включая другие чаты и устройства. Данные сервера на момент открытия панели."
                    >
                      <span className="ctx-metric-label">Аккаунт · 24 ч · сервер</span>
                      <span className="ctx-metric-val">{accountLoading ? '…' : accountCost != null ? formatCost(accountCost) : '—'}</span>
                    </div>
                  </div>
                  {info.sessionRequests > 0 && info.sessionUnpricedRequests > 0 && (
                    <div className="ctx-pricing-incomplete">
                      Без цены или usage · {info.sessionUnpricedRequests} выз. Сумма неполная.
                    </div>
                  )}
                  <div className={`ctx-cost-details${costDetailsOpen ? ' is-open' : ''}`}>
                    <div className="ctx-cost-details-inner">
                      {info.pricing ? (
                        <div className="ctx-cost-rates">
                          <span>Входящие · ${(info.pricing.inputPerM / 100).toFixed(2)} / 1M</span>
                          <span>Исходящие · ${(info.pricing.outputPerM / 100).toFixed(2)} / 1M</span>
                        </div>
                      ) : (
                        <span className="ctx-pricing-nodata">Нет данных о ценах</span>
                      )}
                      {info.sessionRequests > 0 && (
                        <>
                          <div className="ctx-pricing-rates">
                            {info.sessionIncludesAuxiliary ? 'Текстовые API, субагенты и фоновая обработка.' : 'Учтённые запросы.'}
                            {info.accountingStartedAt ? ` Учёт с ${new Date(info.accountingStartedAt).toLocaleDateString()}.` : ''}
                          </div>
                          <div className="ctx-pricing-rates">
                            Аккаунт — все запросы Syntee за 24 часа, включая другие чаты и устройства. Данные сервера на момент открытия панели.
                          </div>
                        </>
                      )}
                      <div className="ctx-pricing-rates">
                        Оценка по токенам и тарифам. Медиа и неизвестные списания сверяйте с сервером.
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
      <AnimatePresence onExitComplete={() => ringRef.current?.focus()}>
        {managerChatId && managerChatId === chatId && <ContextManager
          key={managerChatId}
          chatId={managerChatId}
          onClose={() => setManagerChatId(null)}
          returnFocus={() => ringRef.current?.focus()}
        />}
      </AnimatePresence>
    </>
  )
}

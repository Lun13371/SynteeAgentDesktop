import { useState, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import type { ContextInfo } from '../../../hooks/useContextCounter'
import AppIcon from '../AppIcon/AppIcon'
import ContextManager from '../ContextManager/ContextManager'
import { chatColumnRight } from '../../../utils/popupAnchor'
import { useSettingsStore } from '../../../store/settings.store'
import { getCompactThresholds, readCompactPrefs, suggestCompact } from '../../../utils/compactThresholds'
import { COMPACT_PHASE_LABELS } from '../../../../../shared/compactState'
import './ContextRing.css'

interface ContextRingProps {
  info: ContextInfo | null
  compactSessionStats?: { count: number; totalTokensSaved: number }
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

const PANEL_WIDTH = 300

export default function ContextRing({
  info, compactSessionStats, chatId, goal, onCompact,
  onCompactCancel, compactActive, compactPhase, compactTrigger,
}: ContextRingProps) {
  const [panelOpen, setPanelOpen] = useState(false)
  const [managerChatId, setManagerChatId] = useState<string | null>(null)
  const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number } | null>(null)
  const [panelPos, setPanelPos] = useState({ bottom: 0, left: 0 })
  const ringRef = useRef<HTMLButtonElement>(null)
  const [accountCost, setAccountCost] = useState<number | null>(null)
  const [accountLoading, setAccountLoading] = useState(false)
  const lastAccountFetch = useRef(0)

  // Настройки сжатия — единственный источник порогов рекомендации/авто.
  const contextSettingsRaw = useSettingsStore(s => s.settings.contextSettings)
  const compactPrefs = readCompactPrefs(contextSettingsRaw)
  const thresholds = getCompactThresholds(info?.limit ?? 0, compactPrefs)
  const totalTokens = info?.total ?? 0
  const compactRecommended = thresholds.recommendAt > 0 && totalTokens >= thresholds.recommendAt
  const compactCritical = thresholds.autoAt > 0 && totalTokens >= thresholds.autoAt
  const tokensToRecommend = Math.max(0, thresholds.recommendAt - totalTokens)
  // Кнопка говорит, что именно произойдёт при текущем объёме контекста
  // (режим выбирает main по своему замеру — подпись по тем же порогам).
  const compactSuggestion = suggestCompact(totalTokens, thresholds)

  const enableAutoCompact = () => {
    const store = useSettingsStore.getState()
    const raw = (store.settings.contextSettings && typeof store.settings.contextSettings === 'object')
      ? store.settings.contextSettings as Record<string, unknown>
      : {}
    void store.set('contextSettings', { ...raw, smartAutoCompact: true })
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
    const bottom = window.innerHeight - rect.top + 8
    let left = rect.left - 20
    // не выезжаем за правый край колонки чата (а не окна — колонка
    // центрирована, справа от неё пустота)
    const colRight = chatColumnRight(ringRef.current)
    if (left + PANEL_WIDTH > colRight) {
      left = colRight - PANEL_WIDTH
    }
    // не уходим за левый край
    if (left < 8) left = 8
    setPanelPos({ bottom, left })
    setPanelOpen(true)
  }

  const handleMouseEnter = () => {
    if (panelOpen || !ringRef.current) return
    const rect = ringRef.current.getBoundingClientRect()
    setTooltipPos({ x: rect.left + rect.width / 2, y: rect.top })
  }

  const handleMouseLeave = () => setTooltipPos(null)

  useEffect(() => {
    if (!panelOpen) return
    const handler = (e: MouseEvent) => {
      if (ringRef.current?.contains(e.target as Node)) return
      const panel = document.getElementById('ctx-panel')
      if (!panel?.contains(e.target as Node)) setPanelOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [panelOpen])

  return (
    <>
      <button
        ref={ringRef}
        className={`ctx-ring-btn${info?.warning ? ' ctx-ring-warn' : ''}${info?.critical ? ' ctx-ring-crit' : ''}`}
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
          style={{ left: tooltipPos.x, top: tooltipPos.y - 40 }}
        >
          {info.source === 'real' ? '✓ ' : '≈ '}
          {formatNum(info.total)} / {formatNum(info.limit)} tok
          <span className="ctx-tooltip-pct"> {percent.toFixed(1)}%</span>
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
              style={{ bottom: panelPos.bottom, left: panelPos.left }}
              initial={{ opacity: 0, y: 12, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 12, scale: 0.96 }}
              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            >
              <div className="ctx-panel-header">
                <span className="ctx-panel-title">Контекст запроса</span>
                <span className="ctx-panel-model">{info.modelId}</span>
                <button className="ctx-panel-close" onClick={() => setPanelOpen(false)}>✕</button>
              </div>

              <div className="ctx-bar-wrap">
                <div
                  className={`ctx-bar-fill${info.warning ? ' warn' : ''}${info.critical ? ' crit' : ''}`}
                  style={{ width: `${Math.min(100, percent)}%` }}
                />
              </div>
              <div className="ctx-bar-label">
                {info.source === 'real' ? '✓' : '≈'} {formatNum(info.total)} / {formatNum(info.limit)} токенов ({percent.toFixed(1)}%)
                {info.source === 'estimate' && <span title="Оценка по токенизатору модели; ✓ — точное значение от провайдера"> оценка</span>}
              </div>

              <div className="ctx-rows">
                <div className="ctx-row">
                  <span className="ctx-row-label">System prompt</span>
                  <span className="ctx-row-val">{formatNum(info.systemPrompt)} tok</span>
                </div>
                <div className="ctx-row">
                  <span className="ctx-row-label">История чата</span>
                  <span className="ctx-row-val">
                    {formatNum(info.history)} tok
                    {info.historyMessages > 0 && <span className="ctx-row-sub"> ({info.historyMessages} сообщ.)</span>}
                  </span>
                </div>
                {info.toolCallsTokens > 0 && (
                  <div className="ctx-row ctx-row-indent">
                    <span className="ctx-row-label">Схемы инструментов</span>
                    <span className="ctx-row-val">
                      {formatNum(info.toolCallsTokens)} tok
                    </span>
                  </div>
                )}
                {/* Реальная детализация из main (breakdown) — только если
                    значение действительно пришло: нули и undefined не рисуем,
                    чтобы не показывать выдуманные цифры. */}
                {info.breakdown?.toolResults != null && info.breakdown.toolResults > 0 && (
                  <div className="ctx-row ctx-row-indent">
                    <span className="ctx-row-label">↳ Результаты инструментов</span>
                    <span className="ctx-row-val">{formatNum(info.breakdown.toolResults)} tok</span>
                  </div>
                )}
                {info.breakdown?.protocol != null && info.breakdown.protocol > 0 && (
                  <div className="ctx-row ctx-row-indent">
                    <span className="ctx-row-label">↳ Протокол запроса</span>
                    <span className="ctx-row-val">{formatNum(info.breakdown.protocol)} tok</span>
                  </div>
                )}
                <div className="ctx-row">
                    <span className="ctx-row-label">Черновик</span>
                  <span className="ctx-row-val">{formatNum(info.currentInput)} tok</span>
                </div>
                {info.breakdown?.cacheReadTokens != null && info.breakdown.cacheReadTokens > 0 && (
                  <div className="ctx-row ctx-row-indent">
                    <span className="ctx-row-label">↳ Кэш (чтение)</span>
                    <span className="ctx-row-val">
                      {formatNum(info.breakdown.cacheReadTokens)} tok
                    </span>
                  </div>
                )}
                {info.breakdown?.cacheWriteTokens != null && info.breakdown.cacheWriteTokens > 0 && (
                  <div className="ctx-row ctx-row-indent">
                    <span className="ctx-row-label">↳ Кэш (запись)</span>
                    <span className="ctx-row-val">
                      {formatNum(info.breakdown.cacheWriteTokens)} tok
                    </span>
                  </div>
                )}
                {info.reserved > 0 && <div className="ctx-row ctx-row-reserved">
                  <span className="ctx-row-label">Резерв ответа</span>
                  <span className="ctx-row-val">{formatNum(info.reserved)} tok</span>
                </div>}
                <div className="ctx-row ctx-row-total">
                  <span className="ctx-row-label">Итого</span>
                  <span className="ctx-row-val">{formatNum(info.total)} / {formatNum(info.limit)}</span>
                </div>
              </div>

              {goal && (
                <section className="ctx-goal-card">
                  <strong>🎯 {goal.objective}</strong>
                  <small>Ходов оценено: {goal.turnsEvaluated} · ~{goal.tokensSpent} токенов · раундов: {goal.steps}{goal.maxSteps > 0 ? `/${goal.maxSteps}` : ''}</small>
                  <small>Статус: {goal.status}{goal.lastReason ? ` · ${goal.lastReason}` : ''}</small>
                  <small>Управление целью — в карточке над полем ввода. Условие проверяет отдельная модель после каждого хода.</small>
                </section>
              )}
              {/* Рекомендация/статус сжатия — по тем же порогам, что и main
                  (getCompactThresholds). Числа реальные: total из push-события
                  context:usage, пороги — из настроек/окна модели. */}
              {thresholds.recommendAt > 0 && (
                <section className={`ctx-compact-advice${compactCritical ? ' ctx-compact-advice--crit' : ''}`}>
                  <div className="ctx-compact-advice-head">
                    <AppIcon name="layers" size="xs" tone={compactCritical ? 'warning' : 'accent'} />
                    <span>
                      {compactCritical
                        ? 'Порог авто-сжатия достигнут'
                        : compactRecommended
                          ? 'Рекомендуем сжать контекст'
                          : `До рекомендации ${formatNum(tokensToRecommend)} tok`}
                    </span>
                  </div>
                  <div className="ctx-compact-advice-sub">
                    Рекомендация — {formatNum(thresholds.recommendAt)} tok · очистка инструментов — {formatNum(thresholds.lightAt)} tok · полное сжатие — {formatNum(thresholds.autoAt)} tok
                    {compactPrefs.smartAutoCompact ? ' · авто включено' : ' · авто выключено'}
                  </div>
                  <div className="ctx-compact-advice-actions">
                    {compactActive ? (
                      // Пока сжатие идёт, кнопка НЕ запускает второе: она
                      // отменяет текущее. Раньше здесь висело «Сжать сейчас»
                      // без блокировки — повторный клик отправлял второй IPC,
                      // main отвечал «сжатие уже идёт», а renderer в своём
                      // finally гасил индикатор и отмену ПЕРВОЙ операции.
                      <button
                        type="button"
                        className="context-manager-launch ctx-compact-advice-btn ctx-compact-advice-btn--cancel"
                        onClick={() => { setPanelOpen(false); onCompactCancel?.() }}
                        disabled={!onCompactCancel}
                        title="Отменить сжатие — контекст останется без изменений"
                      >
                        Отменить сжатие
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="context-manager-launch ctx-compact-advice-btn"
                        onClick={() => { setPanelOpen(false); void onCompact?.() }}
                        disabled={!onCompact}
                        title={onCompact ? compactSuggestion.hint : 'Сжатие недоступно в этом окне'}
                      >
                        {compactSuggestion.label}
                      </button>
                    )}
                    {!compactActive && !compactPrefs.smartAutoCompact && (
                      <button
                        type="button"
                        className="ctx-compact-advice-toggle"
                        onClick={enableAutoCompact}
                        title="Включить авто-сжатие контекста"
                      >
                        Включить авто
                      </button>
                    )}
                  </div>
                  {compactActive && (
                    // Реальный этап операции, а не выдуманный процент.
                    <div className="ctx-compact-advice-phase">
                      <AppIcon name="refreshCw" size="xs" tone="accent" animation="spin" />
                      <span>
                        {compactTrigger === 'auto' ? 'Фоновое сжатие' : 'Сжатие'}
                        {compactPhase ? ` · ${COMPACT_PHASE_LABELS[compactPhase]}` : ''}
                      </span>
                    </div>
                  )}
                </section>
              )}

              {chatId && <button type="button" className="context-manager-launch" onClick={() => {
                setPanelOpen(false)
                setManagerChatId(chatId)
              }}>Управлять контекстом</button>}

              <div className="ctx-pricing">
                <div className="ctx-pricing-row">
                  <span className="ctx-pricing-label">{hasRecordedRequests ? 'Последний вызов API ≈' : 'Следующий вызов ≈'}</span>
                  <span className="ctx-pricing-val">{requestCost != null ? formatCost(requestCost) : '—'}</span>
                </div>
                {info.pricing ? (
                  <>
                    <div className="ctx-pricing-rates">
                      ${(info.pricing.inputPerM / 100).toFixed(2)}/M in · ${(info.pricing.outputPerM / 100).toFixed(2)}/M out
                    </div>
                  </>
                ) : (
                  <span className="ctx-pricing-nodata">Нет данных о ценах</span>
                )}
                {info.sessionRequests > 0 && <>
                  <div className="ctx-pricing-row">
                    <span className="ctx-pricing-label">Чат · {info.sessionRequests} выз. API ≈</span>
                    <span className="ctx-pricing-val">{info.sessionCostCents != null ? formatCost(info.sessionCostCents) : '—'}</span>
                  </div>
                  <div className="ctx-pricing-rates">
                    {info.sessionIncludesAuxiliary ? 'Текстовые API, субагенты и фоновая обработка.' : 'Учтённые запросы.'}
                    {info.accountingStartedAt ? ` Учёт с ${new Date(info.accountingStartedAt).toLocaleDateString()}.` : ''}
                  </div>
                  {info.sessionUnpricedRequests > 0 && <div className="ctx-pricing-incomplete">Без цены или usage · {info.sessionUnpricedRequests} выз. Сумма неполная.</div>}
                </>}
                <div className="ctx-pricing-rates">Оценка по токенам и тарифам. Медиа и неизвестные списания сверяйте с сервером.</div>
                <div className="ctx-pricing-row ctx-pricing-account" title="Все запросы аккаунта Syntee за последние 24 часа, включая другие чаты и устройства. Данные сервера на момент открытия панели.">
                  <span className="ctx-pricing-label">Аккаунт · 24 ч · сервер</span>
                  <span className="ctx-pricing-val">{accountLoading ? '…' : accountCost != null ? formatCost(accountCost) : '—'}</span>
                </div>
                {info.breakdown?.cacheReadTokens != null && info.breakdown.cacheReadTokens > 0 && (
                  <div className="ctx-cache-badge">
                    ⚡ Кэшировано {Math.round((info.breakdown.cacheReadTokens / Math.max(1, info.total)) * 100)}% контекста
                  </div>
                )}
              </div>

              {compactSessionStats && compactSessionStats.count > 0 && (
                <div className="ctx-compact-stats">
                  <AppIcon name="layers" size="xs" tone="accent" />
                  <span>Сжатий: <strong>{compactSessionStats.count}</strong></span>
                  <span className="ctx-compact-stats-sep">·</span>
                  <span>сэкономлено <strong>{formatNum(compactSessionStats.totalTokensSaved)}</strong> tok</span>
                </div>
              )}

              {info.warning && (
                <div className={`ctx-alert${info.critical ? ' ctx-alert-crit' : ''}`}>
                  {info.critical ? '⚠ Контекст почти заполнен!' : '⚠ Контекст заполнен более чем на 80%'}
                </div>
              )}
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

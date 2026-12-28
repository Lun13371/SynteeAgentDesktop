import { useState, useEffect, useCallback, useRef } from 'react'
import { motion } from 'framer-motion'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import type { Message } from '../../../../../shared/types'
import { normalizeMathDelimiters } from '@shared/mathNormalize'
import AppIcon from '../AppIcon/AppIcon'
import { useChatRemeasure } from './remeasure'
import { useSettingsStore } from '../../../store/settings.store'
import { readCompactPrefs } from '../../../utils/compactThresholds'
import { useToast } from '../Toast/Toast'

// Module-level кэш redo-статуса. Виртуализатор монтирует/демонтирует
// разделители при скролле — без кэша каждый remount дёргал IPC canRedo.
// Инвалидируется целиком при chat:rewound (событие редкое).
const redoStatusCache = new Map<string, boolean>()
// Кэш «можно ли откатить сжатие» (chat_compact_history в main). Тот же приём:
// разделители перемонтируются при скролле, без кэша каждый remount дёргал IPC.
// Инвалидируется целиком после любого сжатия/отката.
const restoreStatusCache = new Map<string, boolean>()
let restoreCacheSubscribed = false
/** Одна подписка на всё окно: любое сжатие/откат меняет доступность отката. */
function ensureRestoreCacheSubscription(): void {
  if (restoreCacheSubscribed) return
  restoreCacheSubscribed = true
  try {
    window.syntee.on('chat:compacted', () => { restoreStatusCache.clear() })
  } catch { /* preload недоступен (тесты/SSR) — кэш просто живёт до перезагрузки */ }
}

// Компактный формат кол-ва символов live-резюме: 850 → «850», 12340 → «12.3k».
function fmtChars(n: number): string {
  return n >= 1000 ? (Math.round(n / 100) / 10).toLocaleString('ru') + 'k' : String(n)
}

// Токены для чипа статистики сжатия: 123456 → «123.5k».
function fmtTok(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(Math.round(n))
}

// System-разделитель — полоса поперёк чата для system-сообщений (откаты,
// сжатие контекста и т.д.). Для rewind-сообщений с активной redo-точкой
// показывает кнопку "Отменить откат". Для compact-сообщений — кнопку
// "Развернуть"/"Свернуть" для раскрытия резюме (compactSummary).
export function SystemDivider({ message, isRewind, isCompact, isCompacting, timeEl, liveSummary }: {
  message: Message
  isRewind: boolean
  isCompact: boolean
  isCompacting: boolean
  timeEl: React.ReactNode
  liveSummary?: string
}) {
  const [canRedo, setCanRedo] = useState(false)
  const [redoing, setRedoing] = useState(false)
  // Начальное значение берём из кэша сразу в инициализаторе состояния: так
  // эффект не делает синхронный setState (правило set-state-in-effect), а
  // remount разделителя при скролле по-прежнему не дёргает IPC.
  const [canRestore, setCanRestore] = useState(() => {
    if (!isCompact || !message.chatId) return false
    return restoreStatusCache.get(`${message.chatId}:${message.id}`) ?? false
  })
  const [restoring, setRestoring] = useState(false)
  const [expanded, setExpanded] = useState(false)
  // showCompactResult=false скрывает ТОЛЬКО результат автоматического сжатия
  // (smart/auto). Ручной /compact остаётся видимым всегда, а из БД ничего не
  // удаляется: разделитель — граница middle|tail, без него лента «рвётся».
  const contextSettingsRaw = useSettingsStore(s => s.settings.contextSettings)
  const showCompactResult = readCompactPrefs(contextSettingsRaw).showCompactResult
  const compactArgs = message.slashCommand?.args ?? ''
  // Плашка лёгкой очистки инструментов ('light' — ручная, 'light-auto' — первая
  // ступень автосжатия). Границей истории она не является, но рисуется тем же
  // разделителем со статистикой и кнопкой отката.
  const lightDivider = message.slashCommand?.name === 'compact' && compactArgs.startsWith('light')
  const autoCompactResult = message.slashCommand?.name === 'compact'
    && (compactArgs === 'smart' || compactArgs === 'auto' || compactArgs === 'light-auto')
  const hideCompactResult = autoCompactResult && !showCompactResult
  // Перемер ряда виртуализатора после settle. Анимация height:0→'auto' ниже
  // может оставить в кэше промежуточную высоту → следующий ряд налезает на этот.
  // onAnimationComplete форсит resizeItem с финальной высотой. Вне провайдера
  // (превью/сайдчат без виртуализатора) — null, просто noop.
  const remeasure = useChatRemeasure()

  // Проверяем — доступна ли отмена отката (есть redo-точка в БД).
  useEffect(() => {
    if (!isRewind || !message.chatId) { setCanRedo(false); return }
    let cancelled = false
    const key = `${message.chatId}:${message.id}`
    const check = async () => {
      const cached = redoStatusCache.get(key)
      if (cached !== undefined) { if (!cancelled) setCanRedo(cached); return }
      const result = await window.syntee.chat.canRedo(message.chatId, message.id) as boolean
      redoStatusCache.set(key, result)
      if (!cancelled) setCanRedo(result)
    }
    check()
    // Проверяем снова при получении события CHAT_REWOUND (redo мог быть отменён).
    const off = window.syntee.on('chat:rewound', () => { redoStatusCache.clear(); if (!cancelled) check() })
    return () => { cancelled = true; off() }
  }, [isRewind, message.chatId, message.id])

  const handleRedo = useCallback(async () => {
    if (!message.chatId || redoing) return
    const confirmed = window.confirm('Отменить откат? Сообщения и файлы будут возвращены.')
    if (!confirmed) return
    setRedoing(true)
    try {
      const result = await window.syntee.chat.redo(message.chatId, message.id) as { messages?: Message[]; error?: string }
      if (result.error) {
        window.alert(result.error)
      }
      // CHAT_REWOUND event обновит messages в store
    } catch (e) {
      window.alert(String((e as Error)?.message ?? e))
    } finally {
      setRedoing(false)
    }
  }, [message.chatId, message.id, redoing])

  // ── Compacting: live-резюме ──
  // Автоскролл к концу стримящегося резюме (панель ограничена max-height,
  // без скролла хвост уходит под срез). Плюс класс is-overflow — только
  // когда контент реально выше панели (для fade-градиента снизу).
  const liveContentRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!isCompacting || !liveSummary) return
    const el = liveContentRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    el.classList.toggle('is-overflow', el.scrollHeight > el.clientHeight + 4)
  }, [isCompacting, liveSummary])

  // Отмена сжатия прямо из индикатора — не надо искать Stop в инпут-баре,
  // и работает независимо от того, какой чат открыт сейчас (chatId из
  // сообщения, а не из текущего выделения).
  //
  // cancelling — локальная обратная связь: клик обязан быть видимым сразу.
  // Раньше он не менял ничего (ответ IPC игнорировался), и пользователь жал
  // «Отменить» десятки раз подряд, пока операция не завершится сама.
  const [cancelling, setCancelling] = useState(false)
  const cancelTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (cancelTimerRef.current) window.clearTimeout(cancelTimerRef.current)
  }, [])
  const handleCancelCompact = useCallback(() => {
    if (!message.chatId || cancelling) return
    setCancelling(true)
    // Страховка: если операция почему-то не завершилась, кнопка снова станет
    // активной — повторная попытка отмены остаётся возможной.
    cancelTimerRef.current = window.setTimeout(() => setCancelling(false), 3000)
    window.syntee.chat.compactCancel(message.chatId)
      .then((res: { cancelled?: boolean; reason?: string } | undefined) => {
        if (!res || res.cancelled !== false) return // отмена принята — индикатор уйдёт сам
        if (cancelTimerRef.current) window.clearTimeout(cancelTimerRef.current)
        setCancelling(false)
        if (res.reason === 'saving') {
          useToast.getState().add('Сжатие уже сохраняется — отмена невозможна', 'info')
        }
      })
      .catch((e: unknown) => {
        if (cancelTimerRef.current) window.clearTimeout(cancelTimerRef.current)
        setCancelling(false)
        useToast.getState().add('Не удалось отменить сжатие: ' + String((e as Error)?.message ?? e), 'error')
      })
  }, [message.chatId, cancelling])

  // ── Откат сжатия ────────────────────────────────────────────────────────
  // Сообщения при сжатии не удаляются, поэтому «Вернуть контекст» возвращает
  // прежнее резюме, прежнюю границу live-истории и ужатые tool-результаты.
  // Доступность спрашиваем у main (там chat_compact_history) и кэшируем:
  // виртуализатор монтирует/демонтирует разделители при скролле.
  useEffect(() => {
    // Ранний выход без setState: состояние привязано к конкретному сообщению
    // (компонент не переиспользуется между id), а в рендере кнопка и так под
    // условием isCompact — «протухшее» true показать нечего.
    if (!isCompact || !message.chatId || !message.compactSummary) return
    ensureRestoreCacheSubscription()
    let cancelled = false
    const key = `${message.chatId}:${message.id}`
    // Уже известно (кэш прочитан в инициализаторе состояния) — IPC не нужен.
    if (restoreStatusCache.has(key)) return
    window.syntee.chat.compactCanRestore(message.chatId, message.id).then((ok: boolean) => {
      restoreStatusCache.set(key, !!ok)
      if (!cancelled) setCanRestore(!!ok)
    }).catch(() => { /* нет данных — кнопку не показываем */ })
    return () => { cancelled = true }
  }, [isCompact, message.chatId, message.id, message.compactSummary])

  const handleRestore = useCallback(async () => {
    if (!message.chatId || restoring) return
    const confirmed = window.confirm(
      lightDivider
        ? 'Вернуть результаты инструментов к состоянию до очистки?\n\n'
          + 'Свёрнутые результаты инструментов вернутся как были. Сообщения не удаляются.'
        : 'Вернуть контекст к состоянию до этого сжатия?\n\n'
          + 'Резюме, граница истории и ужатые результаты инструментов вернутся как были. '
          + 'Сообщения не удаляются.',
    )
    if (!confirmed) return
    setRestoring(true)
    try {
      const res = await window.syntee.chat.compactRestore(message.chatId, message.id) as { error?: string }
      if (res?.error) window.alert(res.error)
      // Ленту перезагрузит событие chat:compacted (trigger='restore').
    } catch (e) {
      window.alert(String((e as Error)?.message ?? e))
    } finally {
      restoreStatusCache.clear()
      setRestoring(false)
    }
  }, [message.chatId, message.id, restoring, lightDivider])

  // Скрываем результат автоматического сжатия целиком (не «свернуть»):
  // пользователь отключил показ, но boundary в БД остаётся.
  if (hideCompactResult) return null

  // % экономии — только из реальной статистики разделителя (compactStats).
  // Если main уже вписал before→after в текст — не дублируем.
  const stats = message.compactStats
  const savedPct = stats && stats.tokensBefore > 0 && stats.tokensSaved > 0
    ? Math.round((stats.tokensSaved / stats.tokensBefore) * 100)
    : null
  const showStatsChip = isCompact && !!stats && savedPct != null && !message.content.includes('→')

  const variantClass = isRewind ? 'message-system-divider--rewind'
    : isCompact ? 'message-system-divider--compact'
    : isCompacting ? 'message-system-divider--compact message-system-divider--compacting'
    : ''
  const iconName = isRewind ? 'rewind' : (isCompact || isCompacting) ? 'layers' : 'info'
  const iconTone = isRewind ? 'warning' : (isCompact || isCompacting) ? 'accent' : 'muted'

  return (
    <motion.div
      className={`message-system-divider ${variantClass}`}
      initial={{ opacity: 0, scaleY: 0 }}
      animate={{ opacity: 1, scaleY: 1 }}
      transition={{ duration: 0.25 }}
    >
      <div className="message-system-divider__line" />
      <div className="message-system-divider__badge">
        {isCompacting
          ? <AppIcon name="refreshCw" size="xs" tone="accent" animation="spin" />
          : <AppIcon name={iconName} size="xs" tone={iconTone} />}
        <span className="message-system-divider__text">
          {isCompacting && liveSummary ? 'AI пишет резюме контекста…' : message.content}
        </span>
        {(isCompacting
          ? (message as Message & { compactLiveModel?: { modelId?: string } }).compactLiveModel?.modelId
          : message.compactStats?.modelId) && (
          <span
            className="message-system-divider__model opacity-80 text-[11px] font-normal ml-1.5"
            title={(isCompacting
              ? (message as Message & { compactLiveModel?: { isFallback?: boolean } }).compactLiveModel?.isFallback
              : message.compactStats?.isFallback)
              ? 'Использована резервная модель'
              : 'Модель, выполнившая сжатие контекста'}
          >
            · {isCompacting
              ? (message as Message & { compactLiveModel?: { modelId?: string } }).compactLiveModel?.modelId
              : message.compactStats?.modelId}
            {(isCompacting
              ? (message as Message & { compactLiveModel?: { isFallback?: boolean } }).compactLiveModel?.isFallback
              : message.compactStats?.isFallback) ? ' (резерв)' : ''}
          </span>
        )}
        {isCompacting && liveSummary && (
          <span className="message-system-divider__stats" title="Символов в резюме">
            {fmtChars(liveSummary.length)} симв
          </span>
        )}
        {showStatsChip && stats && (
          <span
            className="message-system-divider__stats"
            title={`Сжатие: ${stats.tokensBefore} → ${stats.tokensAfter} токенов, удалено ${stats.removedCount} сообщ.`}
          >
            {fmtTok(stats.tokensBefore)}→{fmtTok(stats.tokensAfter)} tok · −{savedPct}%
          </span>
        )}
        {timeEl}
        {isCompacting && message.chatId && (
          <button
            className="message-system-divider__cancel"
            onClick={handleCancelCompact}
            disabled={cancelling}
            title={cancelling
              ? 'Отмена сжатия…'
              : 'Отменить сжатие — контекст останется без изменений'}
          >
            <AppIcon name="x" size="xs" />
            <span>{cancelling ? 'Отменяю…' : 'Отменить'}</span>
          </button>
        )}
        {isCompact && message.compactSummary && (
          <button
            className="message-system-divider__expand"
            onClick={() => setExpanded(v => !v)}
            title={expanded ? 'Свернуть резюме' : 'Развернуть резюме сжатия'}
          >
            <AppIcon name={expanded ? 'chevronUp' : 'chevronDown'} size="xs" />
            <span>{expanded ? 'Свернуть' : 'Развернуть'}</span>
          </button>
        )}
        {isCompact && canRestore && (
          <button
            className="message-system-divider__restore"
            onClick={handleRestore}
            disabled={restoring}
            title="Вернуть контекст к состоянию до этого сжатия (сообщения не удаляются)"
          >
            <AppIcon name="rewind" size="xs" animation={restoring ? 'spin' : 'none'} />
            <span>{restoring ? 'Возвращаю…' : 'Вернуть контекст'}</span>
          </button>
        )}
        {isRewind && canRedo && (
          <button
            className="message-system-divider__redo"
            onClick={handleRedo}
            disabled={redoing}
            title="Отменить откат — вернуть сообщения и файлы"
          >
            <AppIcon name="refreshCw" size="xs" animation={redoing ? 'spin' : 'none'} />
            <span>Отменить откат</span>
          </button>
        )}
      </div>
      <div className="message-system-divider__line" />

      {/* Шиммер-полоса «процесса» под бейджем — бегущий акцентный блик,
          визуально читается как прогресс лучше пульсации текста. */}
      {isCompacting && <div className="message-system-divider__progress" />}

      {isCompact && expanded && message.compactSummary && (
        <motion.div
          className="message-system-divider__summary"
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          transition={{ duration: 0.22, ease: 'easeOut' }}
          onAnimationComplete={() => remeasure?.()}
        >
          <div className="message-system-divider__summary-head">
            <AppIcon name="layers" size="xs" tone="accent" />
            <span>Резюме сжатого контекста</span>
          </div>
          <div className="message-system-divider__summary-content selectable">
            <ReactMarkdown
              remarkPlugins={[remarkGfm, remarkMath]}
              rehypePlugins={[[rehypeKatex, { errorColor: 'var(--danger, #e5484d)' }]]}
            >
              {normalizeMathDelimiters(message.compactSummary)}
            </ReactMarkdown>
          </div>
        </motion.div>
      )}

      {isCompacting && liveSummary && (
        <motion.div
          className="message-system-divider__summary message-system-divider__summary--live"
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          transition={{ duration: 0.18, ease: 'easeOut' }}
          onAnimationComplete={() => remeasure?.()}
        >
          <div className="message-system-divider__summary-head">
            <AppIcon name="layers" size="xs" tone="accent" animation="spin" />
            <span>AI пишет резюме контекста</span>
            {(message as Message & { compactLiveModel?: { modelId?: string; isFallback?: boolean } }).compactLiveModel?.modelId && (
              <span className="text-[11px] font-normal text-text-muted ml-1">
                · {(message as Message & { compactLiveModel?: { modelId?: string } }).compactLiveModel?.modelId}
                {(message as Message & { compactLiveModel?: { isFallback?: boolean } }).compactLiveModel?.isFallback ? ' (резерв)' : ''}
              </span>
            )}
          </div>
          <div ref={liveContentRef} className="message-system-divider__summary-content message-system-divider__summary-content--streaming selectable">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>
              {liveSummary}
            </ReactMarkdown>
          </div>
        </motion.div>
      )}
    </motion.div>
  )
}

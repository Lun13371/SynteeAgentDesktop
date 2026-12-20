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

// Module-level кэш redo-статуса. Виртуализатор монтирует/демонтирует
// разделители при скролле — без кэша каждый remount дёргал IPC canRedo.
// Инвалидируется целиком при chat:rewound (событие редкое).
const redoStatusCache = new Map<string, boolean>()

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
  const [expanded, setExpanded] = useState(false)
  // showCompactResult=false скрывает ТОЛЬКО результат автоматического сжатия
  // (smart/auto). Ручной /compact остаётся видимым всегда, а из БД ничего не
  // удаляется: разделитель — граница middle|tail, без него лента «рвётся».
  const contextSettingsRaw = useSettingsStore(s => s.settings.contextSettings)
  const showCompactResult = readCompactPrefs(contextSettingsRaw).showCompactResult
  const autoCompactResult = message.slashCommand?.name === 'compact'
    && (message.slashCommand?.args === 'smart' || message.slashCommand?.args === 'auto')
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
  const handleCancelCompact = useCallback(() => {
    if (!message.chatId) return
    window.syntee.chat.compactCancel(message.chatId).catch(() => {})
  }, [message.chatId])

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
            title="Отменить сжатие — контекст останется без изменений"
          >
            <AppIcon name="x" size="xs" />
            <span>Отменить</span>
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

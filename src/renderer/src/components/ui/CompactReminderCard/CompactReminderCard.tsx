import { motion } from 'framer-motion'
import AppIcon from '../AppIcon/AppIcon'
import type { CompactThresholds } from '../../../utils/compactThresholds'
import { suggestCompact } from '../../../utils/compactThresholds'
import {
  COMPACT_PHASE_LABELS, COMPACT_PHASE_ORDER, compactPhaseIndex,
} from '../../../../../shared/compactState'
import './CompactReminderCard.css'

/** 12345 → «12.3k». Только для отображения, никакой арифметики по этим числам. */
function fmt(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(Math.round(n))
}

export interface CompactReminderCardProps {
  /** Токенов в следующем запросе (реальный замер main либо честная оценка). */
  tokens: number
  limit: number
  percent: number
  thresholds: CompactThresholds
  /** Предпросмотр лёгкой очистки (chat:compactPreview): есть ли что чистить. */
  cleanupPreview?: import('../../../../../shared/compactPreview').CleanupPreview | null
  /** smartAutoCompact включён — карточка не предлагает «включить авто». */
  autoEnabled: boolean
  /** Фоновое smart-сжатие реально идёт (событие chat:compact-state, trigger=auto). */
  smartActive: boolean
  /** Ручное /compact идёт. */
  compacting: boolean
  /** Текущий этап операции — карточка показывает ровно его, без «процентов». */
  phase?: import('../../../../../shared/compactState').CompactPhase
  /** Можно ли запустить сжатие прямо сейчас. */
  canRun: boolean
  /** Почему нельзя (ход идёт / очередь не пуста). */
  blockedReason: string | null
  onCompact: () => void
  /** Явное полное сжатие с резюме (ручное, /compact smart). Нужно, когда
   *  чистить инструменты нечего, а контекст всё равно большой: иначе кнопка
   *  карточки предлагала бы работу, которой нет. */
  onCompactSmart?: () => void
  onCancel: () => void
  onEnableAuto: () => void
  onSnooze: () => void
  onClose: () => void
}

/**
 * Ненавязчивая карточка над полем ввода: «контекст раздулся — можно сжать».
 *
 * Правила, которые она НЕ нарушает:
 *  - не появляется в инкогнито, во время хода и при непустой очереди;
 *  - «Позже» возвращает её только на repeatAt, «✕» — только после
 *    следующего сжатия в этом чате (snooze per chat в localStorage);
 *  - кнопка запускает существующий /compact, черновик не трогается;
 *  - пока идёт реальное сжатие — показывает прогресс и отмену.
 */
export default function CompactReminderCard({
  tokens,
  limit,
  percent,
  thresholds,
  cleanupPreview,
  autoEnabled,
  smartActive,
  compacting,
  phase,
  canRun,
  blockedReason,
  onCompact,
  onCompactSmart,
  onCancel,
  onEnableAuto,
  onSnooze,
  onClose,
}: CompactReminderCardProps) {
  const busy = smartActive || compacting
  const pct = Math.max(0, Math.min(100, Math.round(percent)))
  const critical = thresholds.autoAt > 0 && tokens >= thresholds.autoAt
  // Кнопка не просто «сжать», а говорит, что именно произойдёт при текущем
  // объёме контекста. Режим всё равно выбирает main по своему замеру — подпись
  // считается по тем же порогам, поэтому разойтись с реальностью не может.
  // cleanupPreview сообщает, осталось ли что чистить после авто-очистки.
  const suggestion = suggestCompact(tokens, thresholds, cleanupPreview)
  // Реальные этапы операции вместо выдуманного прогресс-бара: какие пройдены,
  // какой идёт сейчас. Порядок задан в shared/compactState — тот же, что
  // эмитит main, поэтому карточка не может «отстать» от реальности.
  const activePhaseIdx = compactPhaseIndex(phase)

  return (
    <motion.div
      className={`compact-reminder${critical ? ' compact-reminder--crit' : ''}${busy ? ' compact-reminder--busy' : ''}`}
      initial={{ opacity: 0, y: 8, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 8, scale: 0.98 }}
      transition={{ type: 'spring', stiffness: 420, damping: 32 }}
      role="status"
      aria-live="polite"
    >
      <span className="compact-reminder__icon">
        {busy
          ? <AppIcon name="refreshCw" size="xs" tone="accent" animation="spin" />
          : <AppIcon name="layers" size="xs" tone={critical ? 'warning' : 'accent'} />}
      </span>

      <div className="compact-reminder__body">
        {busy ? (
          <>
            <span className="compact-reminder__title">
              {smartActive ? 'AI сжимает контекст…' : 'Сжатие контекста…'}
            </span>
            {phase ? (
              <ol className="compact-reminder__steps" aria-label="Этапы сжатия">
                {COMPACT_PHASE_ORDER.map((p, i) => {
                  const state = i < activePhaseIdx ? 'done' : i === activePhaseIdx ? 'active' : 'pending'
                  return (
                    <li key={p} className={`compact-reminder__step compact-reminder__step--${state}`}>
                      <span className="compact-reminder__step-dot" />
                      <span className="compact-reminder__step-label">{COMPACT_PHASE_LABELS[p]}</span>
                    </li>
                  )
                })}
              </ol>
            ) : (
              <span className="compact-reminder__sub">
                Резюме пишется в фоне — историю и черновик это не затронет.
              </span>
            )}
          </>
        ) : (
          <>
            <span className="compact-reminder__title">
              Контекст заполнен на {pct}%
              <span className="compact-reminder__tok">{fmt(tokens)} / {fmt(limit)} tok</span>
            </span>
            <span className="compact-reminder__sub">
              {critical
                ? `Достигнут порог авто-сжатия (${fmt(thresholds.autoAt)} tok) — старые сообщения уйдут в резюме.`
                : thresholds.lightAt > 0 && tokens >= thresholds.lightAt
                  ? `Результаты инструментов чистятся автоматически (с ${fmt(thresholds.lightAt)} tok), полное сжатие с резюме — с ${fmt(thresholds.autoAt)} tok.`
                  : `Сжатие уберёт лишнее из истории и освободит контекст. Рекомендация — с ${fmt(thresholds.recommendAt)} tok.`}
            </span>
          </>
        )}
      </div>

      <div className="compact-reminder__actions">
        {busy ? (
          <button type="button" className="compact-reminder__btn" onClick={onCancel} title="Отменить сжатие — контекст останется без изменений">
            Отменить
          </button>
        ) : (
          <>
            <button
              type="button"
              className="compact-reminder__btn compact-reminder__btn--primary"
              onClick={suggestion.idle && onCompactSmart ? onCompactSmart : onCompact}
              disabled={!canRun}
              title={canRun
                ? suggestion.idle && onCompactSmart
                  ? 'Чистить инструменты нечего — старая история уйдёт в резюме (платный вызов AI), свежий хвост останется дословно'
                  : `${suggestion.hint} — черновик сохранится`
                : (blockedReason ?? 'Недоступно')}
            >
              {suggestion.idle && onCompactSmart ? 'Сжать с резюме' : suggestion.label}
            </button>
            {!autoEnabled && (
              <button
                type="button"
                className="compact-reminder__btn"
                onClick={onEnableAuto}
                title="Сжимать контекст автоматически, когда он раздувается"
              >
                Включить авто
              </button>
            )}
            <button type="button" className="compact-reminder__btn compact-reminder__btn--ghost" onClick={onSnooze} title={`Напомнить позже — на ${fmt(thresholds.repeatAt)} tok`}>
              Позже
            </button>
          </>
        )}
        {!busy && (
          <button type="button" className="compact-reminder__close" onClick={onClose} title="Скрыть до следующего сжатия в этом чате">
            <AppIcon name="x" size="xs" />
          </button>
        )}
      </div>
    </motion.div>
  )
}

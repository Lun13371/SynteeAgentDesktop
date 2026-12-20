import { motion } from 'framer-motion'
import AppIcon from '../AppIcon/AppIcon'
import type { CompactThresholds } from '../../../utils/compactThresholds'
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
  /** smartAutoCompact включён — карточка не предлагает «включить авто». */
  autoEnabled: boolean
  /** Фоновое smart-сжатие реально идёт (событие onSmartCompact active). */
  smartActive: boolean
  /** Ручное /compact идёт. */
  compacting: boolean
  /** Можно ли запустить сжатие прямо сейчас. */
  canRun: boolean
  /** Почему нельзя (ход идёт / очередь не пуста). */
  blockedReason: string | null
  onCompact: () => void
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
  autoEnabled,
  smartActive,
  compacting,
  canRun,
  blockedReason,
  onCompact,
  onCancel,
  onEnableAuto,
  onSnooze,
  onClose,
}: CompactReminderCardProps) {
  const busy = smartActive || compacting
  const pct = Math.max(0, Math.min(100, Math.round(percent)))
  const critical = thresholds.autoAt > 0 && tokens >= thresholds.autoAt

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
            <span className="compact-reminder__sub">
              Резюме пишется в фоне — историю и черновик это не затронет.
            </span>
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
              onClick={onCompact}
              disabled={!canRun}
              title={canRun ? 'Сжать контекст (/compact) — черновик сохранится' : (blockedReason ?? 'Недоступно')}
            >
              Сжать сейчас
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

import { useCallback, useEffect } from 'react'
import AppIcon from '../AppIcon/AppIcon'
import { useVoiceInput } from '../../../hooks/useVoiceInput'
import './VoiceInputButton.css'

export interface VoiceInputButtonProps {
  /** Итоговый текст записи. Вызывается один раз на запись. */
  onComplete: (text: string) => void
  /** Предварительный текст в живом режиме (для собственного превью). */
  onPartial?: (text: string) => void
  /** Подпись рядом с иконкой ('wide'-вариант). */
  label?: string
  /** Визуальный вариант: круглая иконка или кнопка с подписью. */
  variant?: 'icon' | 'wide'
  size?: 'sm' | 'md' | 'lg'
  disabled?: boolean
  /** Показывать таймер записи (для wide-варианта включён по умолчанию). */
  showTimer?: boolean
  className?: string
  title?: string
}

/**
 * Универсальная кнопка голосового ввода.
 *
 * Самодостаточна: внутри — единый хук useVoiceInput (захват микрофона,
 * живая сессия, авто-стоп по паузе из настроек). Достаточно передать
 * onComplete — кнопку можно ставить в любое место приложения.
 *
 * Управление: клик — начать/остановить, правый клик или Esc — отменить
 * запись, не вставляя текст.
 */
export function VoiceInputButton({
  onComplete,
  onPartial,
  label,
  variant = 'icon',
  size = 'md',
  disabled,
  showTimer,
  className,
  title,
}: VoiceInputButtonProps) {
  const voice = useVoiceInput({ onComplete })
  const recording = voice.state === 'recording'
  const busy = voice.state === 'requesting' || voice.state === 'transcribing'
  const timerVisible = showTimer ?? variant === 'wide'

  useEffect(() => {
    onPartial?.(voice.partialText)
  }, [voice.partialText, onPartial])

  const handleClick = useCallback(() => {
    if (disabled) return
    if (recording) {
      void voice.stop()
    } else if (voice.state === 'idle' || voice.state === 'error') {
      void voice.start()
    } else {
      // requesting/transcribing — прерываем (кнопка не блокируется, иначе
      // зависший старт нельзя было бы отменить).
      voice.cancel()
    }
  }, [disabled, recording, voice])

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      if (!recording) return
      e.preventDefault()
      voice.cancel()
    },
    [recording, voice],
  )

  useEffect(() => {
    if (!recording) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') voice.cancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [recording, voice])

  const hint =
    voice.state === 'error'
      ? voice.error || 'Ошибка голосового ввода'
      : recording
        ? 'Нажмите, чтобы остановить. Esc / правый клик — отменить'
        : busy
          ? voice.progress?.message
            ? `${voice.progress.message} · нажмите, чтобы отменить`
            : voice.state === 'requesting'
              ? 'Подключение к микрофону… нажмите, чтобы отменить'
              : 'Распознавание… нажмите, чтобы отменить'
          : title || 'Голосовой ввод'

  const classes = [
    'voice-input-btn',
    `voice-input-btn--${variant}`,
    `voice-input-btn--${size}`,
    recording ? 'voice-input-btn--recording' : '',
    busy ? 'voice-input-btn--busy' : '',
    voice.state === 'error' ? 'voice-input-btn--error' : '',
    className || '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <button
      type="button"
      className={classes}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      disabled={disabled}
      title={hint}
      aria-label={label || 'Голосовой ввод'}
      aria-pressed={recording}
      style={recording ? { ['--voice-level' as string]: String(0.35 + voice.level * 0.65) } : undefined}
    >
      <span className="voice-input-btn__icon">
        {busy ? (
          <AppIcon name="loader" size={size === 'lg' ? 'md' : 'sm'} animation="spin" />
        ) : (
          <AppIcon name="mic" size={size === 'lg' ? 'md' : 'sm'} />
        )}
      </span>
      {variant === 'wide' && (
        <span className="voice-input-btn__text">
          <span className="voice-input-btn__label">
            {recording ? 'Идёт запись' : voice.state === 'error' ? 'Повторить' : busy ? 'Отменить' : (label || 'Голосовой ввод')}
          </span>
          {recording && timerVisible && (
            <span className="voice-input-btn__meta">
              {voice.recordingSec}с
              {voice.partialText ? ` · ${voice.partialText}` : ''}
            </span>
          )}
          {!recording && voice.modelLoading && (
            <span className="voice-input-btn__meta">
              {voice.progress?.message || 'Загрузка модели…'}
              {typeof voice.progress?.progress === 'number' && voice.progress.progress < 100
                ? ` ${voice.progress.progress}%`
                : ''}
            </span>
          )}
        </span>
      )}
      {recording && <span className="voice-input-btn__pulse" aria-hidden />}
    </button>
  )
}

export default VoiceInputButton

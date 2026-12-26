/**
 * useVoiceInput — единый хук голосового ввода Syntee.
 *
 * Переиспользуется везде: инпут-бар чата, голосовое окно, настройки (тест
 * распознавания), будущие плагины/оверлей. Хук не знает, какая модель
 * установлена и куда уходит звук — он лишь:
 *   1. захватывает микрофон в PCM 16 кГц mono (pcmCapture.ts);
 *   2. шлёт чанки в живую сессию движка (main: voice:stream:*);
 *   3. отдаёт наружу состояние, предварительный текст, уровень и итог.
 *
 * Стейт-машина: idle → requesting → recording → transcribing → idle.
 *
 * Итог приходит двумя путями:
 *   - `stop()` возвращает текст (ручная остановка);
 *   - `onComplete(text, { autoStop })` — для авто-стопа по паузе и для тех,
 *     кому удобнее колбэк (голосовое окно, чат). Колбэк вызывается ровно
 *     один раз на запись, поэтому потребителю не нужно ничего склеивать.
 *
 * Черновик не теряется: хук ничего не пишет в поле ввода сам, а
 * предварительный текст отдаёт отдельно (`partialText`) — потребитель сам
 * решает, как его показать.
 */
import { useState, useRef, useCallback, useEffect } from 'react'
import { useSettingsStore } from '../store/settings.store'
import { startPcmCapture, type PcmCapture } from '../voice/pcmCapture'

export type VoiceState = 'idle' | 'requesting' | 'recording' | 'transcribing' | 'error'

export interface VoiceProgress {
  stage: string
  progress?: number
  message?: string
}

export interface VoiceInputOptions {
  /** Запись завершена и есть итоговый текст. Вызывается один раз на запись. */
  onComplete?: (text: string, meta: { autoStop: boolean }) => void
}

export interface UseVoiceInputResult {
  state: VoiceState
  progress: VoiceProgress | null
  error: string | null
  recordingSec: number
  /** Фоновая загрузка/инициализация модели (кнопка показывает прогресс). */
  modelLoading: boolean
  /** Предварительный текст текущей фразы (живой режим). В итог не входит. */
  partialText: string
  /** Уровень микрофона 0…1 для индикатора. */
  level: number
  /** Включён ли живой режим в настройках. */
  live: boolean
  start: () => Promise<void>
  stop: () => Promise<string>
  cancel: () => void
}

export function useVoiceInput(opts: VoiceInputOptions = {}): UseVoiceInputResult {
  const autoStopMs = useSettingsStore(s => Number(s.settings['sttAutoStopMs']) || 0)
  const live = useSettingsStore(s => s.settings['sttLive'] !== false)

  const [state, setState] = useState<VoiceState>('idle')
  const [progress, setProgress] = useState<VoiceProgress | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [recordingSec, setRecordingSec] = useState(0)
  const [modelLoading, setModelLoading] = useState(false)
  const [partialText, setPartialText] = useState('')
  const [level, setLevel] = useState(0)

  const stateRef = useRef<VoiceState>('idle')
  const captureRef = useRef<PcmCapture | null>(null)
  const sessionIdRef = useRef<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const startTsRef = useRef(0)
  const speechSeenRef = useRef(false)
  const autoStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const autoStopMsRef = useRef(autoStopMs)
  const onCompleteRef = useRef(opts.onComplete)
  const progressClearRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  // Внутренняя остановка записи — нужна обработчику событий (авто-стоп).
  const finishRef = useRef<((auto: boolean) => Promise<string>) | null>(null)

  // Актуальные настройки/колбэки для обработчиков событий, подписанных один
  // раз при монтировании. Пишем в эффектах, а не во время рендера.
  useEffect(() => { autoStopMsRef.current = autoStopMs }, [autoStopMs])
  useEffect(() => { onCompleteRef.current = opts.onComplete }, [opts.onComplete])

  const transition = useCallback((next: VoiceState) => {
    stateRef.current = next
    if (mountedRef.current) setState(next)
  }, [])

  const clearTimers = useCallback(() => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null }
    if (autoStopTimerRef.current) { clearTimeout(autoStopTimerRef.current); autoStopTimerRef.current = null }
  }, [])

  // ── Подписки: события сессии + прогресс моделей ─────────────────────────
  useEffect(() => {
    mountedRef.current = true
    const voice = window.syntee?.voice
    if (!voice) return

    const unsubEvents = voice.stream.onEvent((ev) => {
      if (!sessionIdRef.current || ev.sessionId !== sessionIdRef.current) return
      switch (ev.type) {
        case 'partial':
          setPartialText(ev.text)
          break
        case 'final':
          setPartialText('')
          break
        case 'level':
          setLevel(ev.value)
          break
        case 'speech':
          if (ev.active) {
            speechSeenRef.current = true
            if (autoStopTimerRef.current) { clearTimeout(autoStopTimerRef.current); autoStopTimerRef.current = null }
          } else if (speechSeenRef.current && autoStopMsRef.current > 0) {
            if (autoStopTimerRef.current) clearTimeout(autoStopTimerRef.current)
            autoStopTimerRef.current = setTimeout(() => {
              autoStopTimerRef.current = null
              void finishRef.current?.(true)
            }, autoStopMsRef.current)
          }
          break
        case 'error':
          setError(ev.message)
          break
      }
    })

    const unsubProgress = voice.onProgress((p) => {
      if (progressClearRef.current) { clearTimeout(progressClearRef.current); progressClearRef.current = null }
      setProgress({ stage: p.stage, progress: p.progress, message: p.message })
      if (p.stage === 'download' || p.stage === 'verify' || p.stage === 'load') {
        setModelLoading(true)
      } else if (p.stage === 'transcribe') {
        setModelLoading(false)
      } else if (p.stage === 'done' || p.stage === 'error') {
        setModelLoading(false)
        progressClearRef.current = setTimeout(() => {
          if (mountedRef.current) setProgress(null)
        }, p.stage === 'error' ? 2500 : 800)
      }
    })

    return () => {
      mountedRef.current = false
      unsubEvents()
      unsubProgress()
      if (progressClearRef.current) clearTimeout(progressClearRef.current)
    }
  }, [])

  // ── Внутренняя остановка (ручная или по паузе) ──────────────────────────
  const finish = useCallback(async (auto: boolean): Promise<string> => {
    const sid = sessionIdRef.current
    if (!sid) return ''
    clearTimers()
    transition('transcribing')
    try { await captureRef.current?.stop() } catch { /* поток уже закрыт */ }
    captureRef.current = null
    sessionIdRef.current = null
    try {
      const res = await window.syntee.voice.stream.stop(sid)
      const text = (res.text || '').trim()
      if (mountedRef.current) {
        setPartialText('')
        setLevel(0)
        setRecordingSec(0)
        if (res.error) setError(res.error)
      }
      transition('idle')
      if (text) onCompleteRef.current?.(text, { autoStop: auto })
      return text
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (mountedRef.current) {
        setError(msg)
        setPartialText('')
        setLevel(0)
      }
      transition('error')
      return ''
    }
  }, [clearTimers, transition])

  // finish нужен обработчику событий (авто-стоп) — держим в ref.
  useEffect(() => { finishRef.current = finish }, [finish])

  const start = useCallback(async () => {
    if (stateRef.current !== 'idle' && stateRef.current !== 'error') return
    if (!window.syntee?.voice) {
      setError('Голосовой движок недоступен')
      transition('error')
      return
    }
    setError(null)
    setPartialText('')
    setLevel(0)
    speechSeenRef.current = false
    transition('requesting')
    let sid: string | null = null
    try {
      // Сначала сессия в main (модель/VAD поднимаются там), потом микрофон —
      // так первый чанк не теряется.
      const s = await window.syntee.voice.stream.start()
      sid = s.sessionId
      sessionIdRef.current = sid
      const chunkSize = 2048
      const capture = await startPcmCapture({
        chunkSamples: chunkSize,
        onChunk: (pcm) => {
          if (sessionIdRef.current) window.syntee.voice.stream.chunk(sid as string, pcm)
        },
      })
      captureRef.current = capture
      startTsRef.current = Date.now()
      setRecordingSec(0)
      timerRef.current = setInterval(() => {
        if (mountedRef.current) setRecordingSec(Math.floor((Date.now() - startTsRef.current) / 1000))
      }, 250)
      transition('recording')
    } catch (e) {
      // Микрофон не дали / сессия не поднялась — прибираем за собой.
      if (sid) void window.syntee.voice.stream.cancel(sid).catch(() => {})
      sessionIdRef.current = null
      try { await captureRef.current?.stop() } catch { /* ignore */ }
      captureRef.current = null
      const msg = e instanceof Error ? e.message : 'Не удалось начать запись'
      setError(msg)
      transition('error')
    }
  }, [transition])

  const stop = useCallback((): Promise<string> => finish(false), [finish])

  const cancel = useCallback(() => {
    const sid = sessionIdRef.current
    sessionIdRef.current = null
    clearTimers()
    const capture = captureRef.current
    captureRef.current = null
    if (capture) void capture.stop().catch(() => { /* ignore */ })
    if (sid) void window.syntee.voice.stream.cancel(sid).catch(() => { /* ignore */ })
    setPartialText('')
    setLevel(0)
    setRecordingSec(0)
    setError(null)
    setProgress(null)
    transition('idle')
  }, [clearTimers, transition])

  // Cleanup при unmount — обязательно отменяем сессию, иначе модель будет
  // ждать чанки, а микрофон останется занятым.
  useEffect(() => {
    return () => {
      clearTimers()
      const sid = sessionIdRef.current
      sessionIdRef.current = null
      if (captureRef.current) { void captureRef.current.stop().catch(() => { /* ignore */ }) }
      captureRef.current = null
      if (sid) void window.syntee.voice?.stream.cancel(sid).catch(() => { /* ignore */ })
    }
  }, [clearTimers])

  // Авто-сброс ошибки, чтобы бейдж не висел вечно.
  useEffect(() => {
    if (state !== 'error') return
    const t = setTimeout(() => {
      if (stateRef.current !== 'error') return
      setError(null)
      transition('idle')
    }, 4000)
    return () => clearTimeout(t)
  }, [state, transition])

  return {
    state,
    progress,
    error,
    recordingSec,
    modelLoading,
    partialText,
    level,
    live,
    start,
    stop,
    cancel,
  }
}

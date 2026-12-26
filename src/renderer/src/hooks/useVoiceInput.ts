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
 * Из requesting/recording/transcribing можно выйти в idle двумя путями:
 * stop() (с распознаванием) и cancel() (без него). Оба доступны в любом
 * состоянии — раньше зависший микрофон оставлял хук в requesting навсегда,
 * и кнопка переставала реагировать.
 *
 * Итог приходит двумя путями:
 *   - `stop()` возвращает текст (ручная остановка);
 *   - `onComplete(text, { autoStop })` — для авто-стопа по паузе и для тех,
 *     кому удобнее колбэк (голосовое окно, чат). Колбэк вызывается ровно
 *     один раз на запись и не вызывается после cancel().
 *
 * Защиты от «вечных» индикаторов:
 *   - старт (сессия + микрофон) ограничен таймаутом;
 *   - modelLoading снимается на 100 %, на transcribe/done/error и по
 *     страховочному таймауту;
 *   - сообщение прогресса живёт максимум несколько секунд.
 */
import { useState, useRef, useCallback, useEffect } from 'react'
import { useSettingsStore } from '../store/settings.store'
import { startPcmCapture, type PcmCapture } from '../voice/pcmCapture'
import { describeVoiceProgress } from '@shared/voice'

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
  /** Идёт запись или подготовка к ней (можно отменить). */
  start: () => Promise<void>
  stop: () => Promise<string>
  cancel: () => void
}

/** Сколько ждём запуска сессии и микрофона, прежде чем сдаться. */
const START_TIMEOUT_MS = 20_000
/** Страховка: индикатор загрузки модели не может гореть дольше. */
const MODEL_LOADING_TIMEOUT_MS = 20_000
/** Страховка: сообщение прогресса гаснет само. */
const PROGRESS_TIMEOUT_MS = 8_000

class TimeoutError extends Error {}

/** Промис с таймаутом — чтобы не залипнуть на зависшем getUserMedia/IPC. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(message)), ms)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      err => { clearTimeout(timer); reject(err) },
    )
  })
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
  const modelLoadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  /** Отмена текущей записи: результат не должен попасть в поле ввода. */
  const cancelledRef = useRef(false)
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

  const clearProgressSoon = useCallback((delayMs: number) => {
    if (progressClearRef.current) clearTimeout(progressClearRef.current)
    progressClearRef.current = setTimeout(() => {
      progressClearRef.current = null
      if (mountedRef.current) setProgress(null)
    }, delayMs)
  }, [])

  /** Включает/выключает индикатор загрузки модели со страховочным таймаутом. */
  const setModelLoadingSafe = useCallback((value: boolean) => {
    if (modelLoadingTimerRef.current) {
      clearTimeout(modelLoadingTimerRef.current)
      modelLoadingTimerRef.current = null
    }
    if (mountedRef.current) setModelLoading(value)
    if (!value) return
    modelLoadingTimerRef.current = setTimeout(() => {
      modelLoadingTimerRef.current = null
      if (mountedRef.current) setModelLoading(false)
    }, MODEL_LOADING_TIMEOUT_MS)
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
      // Правило «прогресс → индикатор» — чистая функция describeVoiceProgress:
      // 100 % любой стадии всегда гасит индикатор загрузки, а сообщение
      // прогресса гаснет само (иначе «GigaAM готова» висела вечно).
      const effect = describeVoiceProgress(p)
      if (effect.modelLoading !== null) setModelLoadingSafe(effect.modelLoading)
      clearProgressSoon(effect.clearAfterMs ?? PROGRESS_TIMEOUT_MS)
    })

    return () => {
      mountedRef.current = false
      unsubEvents()
      unsubProgress()
      if (progressClearRef.current) clearTimeout(progressClearRef.current)
      if (modelLoadingTimerRef.current) clearTimeout(modelLoadingTimerRef.current)
    }
  }, [clearProgressSoon, setModelLoadingSafe])

  // ── Внутренняя остановка (ручная или по паузе) ──────────────────────────
  const finish = useCallback(async (auto: boolean): Promise<string> => {
    const sid = sessionIdRef.current
    if (!sid) {
      // Нечего останавливать: возвращаем хук в рабочее состояние, чтобы
      // интерфейс не остался в «записи» без сессии.
      if (stateRef.current !== 'idle') transition('idle')
      return ''
    }
    clearTimers()
    transition('transcribing')
    try { await captureRef.current?.stop() } catch { /* поток уже закрыт */ }
    captureRef.current = null
    try {
      const res = await window.syntee.voice.stream.stop(sid)
      if (sessionIdRef.current === sid) sessionIdRef.current = null
      // Пока шло распознавание, пользователь мог отменить запись.
      if (cancelledRef.current) {
        transition('idle')
        return ''
      }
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
      if (sessionIdRef.current === sid) sessionIdRef.current = null
      if (cancelledRef.current) {
        transition('idle')
        return ''
      }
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
    cancelledRef.current = false
    setError(null)
    setPartialText('')
    setLevel(0)
    speechSeenRef.current = false
    setProgress(null)
    transition('requesting')
    let sid: string | null = null
    try {
      // Сначала сессия в main (модель/VAD поднимаются там), потом микрофон —
      // так первый чанк не теряется. Оба шага под таймаутом: зависший IPC или
      // неотвечающий микрофон не должны оставлять UI в «requesting».
      const pending = window.syntee.voice.stream.start()
      // Старт, который завершился уже после таймаута/отмены, не должен
      // оставлять в main бесхозную сессию — гасим её.
      let startAccepted = false
      const tracked = pending.then(s => {
        if (!startAccepted) void window.syntee.voice.stream.cancel(s.sessionId).catch(() => { /* ignore */ })
        return s
      })
      const s = await withTimeout(tracked, START_TIMEOUT_MS, 'Движок распознавания не отвечает — попробуйте ещё раз')
      startAccepted = true
      sid = s.sessionId
      // Пользователь мог отменить запись, пока поднималась сессия.
      if (cancelledRef.current) {
        void window.syntee.voice.stream.cancel(sid).catch(() => { /* ignore */ })
        return
      }
      sessionIdRef.current = sid
      const chunkSize = 2048
      const capturePromise = startPcmCapture({
        chunkSamples: chunkSize,
        onChunk: (pcm) => {
          const active = sessionIdRef.current
          if (active) window.syntee.voice.stream.chunk(active, pcm)
        },
      })
      // Микрофон, открывшийся после таймаута, сразу закрываем — иначе он
      // остался бы активным и «занятым» для следующих попыток.
      let captureAccepted = false
      void capturePromise.then(c => {
        if (!captureAccepted) void c.stop().catch(() => { /* ignore */ })
      })
      const capture = await withTimeout(
        capturePromise,
        START_TIMEOUT_MS,
        'Микрофон не отвечает — проверьте доступ к нему в системе',
      )
      captureAccepted = true
      if (cancelledRef.current) {
        void capture.stop().catch(() => { /* ignore */ })
        void window.syntee.voice.stream.cancel(sid).catch(() => { /* ignore */ })
        sessionIdRef.current = null
        return
      }
      captureRef.current = capture
      startTsRef.current = Date.now()
      setRecordingSec(0)
      timerRef.current = setInterval(() => {
        if (mountedRef.current) setRecordingSec(Math.floor((Date.now() - startTsRef.current) / 1000))
      }, 250)
      transition('recording')
    } catch (e) {
      // Микрофон не дали / сессия не поднялась / таймаут — прибираем за собой.
      if (sid) void window.syntee.voice.stream.cancel(sid).catch(() => { /* ignore */ })
      sessionIdRef.current = null
      try { await captureRef.current?.stop() } catch { /* ignore */ }
      captureRef.current = null
      if (cancelledRef.current) {
        transition('idle')
        return
      }
      const msg = e instanceof TimeoutError
        ? e.message
        : e instanceof Error ? e.message : 'Не удалось начать запись'
      setError(msg)
      transition('error')
    }
  }, [transition])

  const stop = useCallback((): Promise<string> => finish(false), [finish])

  /**
   * Отмена записи. Работает из любого состояния, включая requesting и
   * transcribing: именно этого не хватало, когда кнопка «залипала».
   */
  const cancel = useCallback(() => {
    cancelledRef.current = true
    const sid = sessionIdRef.current
    sessionIdRef.current = null
    clearTimers()
    const capture = captureRef.current
    captureRef.current = null
    if (capture) void capture.stop().catch(() => { /* ignore */ })
    if (sid) void window.syntee.voice?.stream.cancel(sid).catch(() => { /* ignore */ })
    if (mountedRef.current) {
      setPartialText('')
      setLevel(0)
      setRecordingSec(0)
      setError(null)
      setProgress(null)
    }
    setModelLoadingSafe(false)
    transition('idle')
  }, [clearTimers, setModelLoadingSafe, transition])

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

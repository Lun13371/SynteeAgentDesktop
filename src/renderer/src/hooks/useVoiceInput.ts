/**
 * useVoiceInput — единый хук голосового ввода Syntee.
 *
 * Переиспользуется везде: инпут-бар чата, голосовое окно, настройки (тест
 * распознавания), будущие плагины/оверлей. Хук не знает, какая модель
 * установлена и куда уходит звук — он лишь:
 *   1. захватывает микрофон в PCM 16 кГц mono (pcmCapture.ts);
 *   2. шлёт чанки в живую сессию движка (main: voice:stream:*);
 *   3. отдаёт наружу состояние, накопленный текст, уровень и итог.
 *
 * Стейт-машина: idle → requesting → recording → transcribing → idle.
 * Из requesting/recording/transcribing можно выйти в idle двумя путями:
 * stop() (с распознаванием) и cancel() (без него).
 *
 * Текст во время записи собирается из двух частей:
 *   - confirmedText — уже закрытые сегменты (события `final`);
 *   - partialText — предпросмотр незакрытого сегмента (события `partial`),
 *     пропущенный через PartialStabilizer, чтобы в поле не мелькала каша.
 * `transcript` = confirmed + partial: именно его показывают интерфейсы.
 * После остановки итог приходит из движка целиком и заменяет transcript.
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
 *
 * ВАЖНО про гонку старта: раньше «страховочная» отмена позднего старта
 * срабатывала и при успешном старте (флаг startAccepted выставлялся уже
 * после await), из-за чего сессия отменялась и микрофон закрывался сразу
 * после включения — таймер шёл, а текста не было. Теперь отмена позднего
 * старта живёт только в ветке ошибки/таймаута, а сам запуск привязан к
 * объекту попытки (attempt.cancelled), который не зависит от порядка
 * микрозадач.
 */
import { useState, useRef, useCallback, useEffect } from 'react'
import { useSettingsStore } from '../store/settings.store'
import { startPcmCapture, type PcmCapture } from '../voice/pcmCapture'
import { describeVoiceProgress } from '@shared/voice'
import { PartialStabilizer } from '@shared/voicePartial'
import { joinSegments } from '@shared/voiceText'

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
  /** Подтверждённые фразы текущей записи (закрытые сегменты). */
  confirmedText: string
  /** Предварительный текст незакрытого сегмента (живой режим). */
  partialText: string
  /** Текущий текст записи целиком: confirmed + partial. */
  transcript: string
  /** Уровень микрофона 0…1 для индикатора. */
  level: number
  /** Включён ли живой режим в настройках. */
  live: boolean
  /** Идёт запись или подготовка к ней (можно отменить). */
  start: () => Promise<void>
  stop: () => Promise<string>
  cancel: () => void
}

/** Сколько ждём открытия самого микрофона (без учёта скачивания модели). */
const START_TIMEOUT_MS = 20_000
/**
 * Запуск сессии может включать скачивание модели (150–300 МБ) и её загрузку
 * в память — даём до 10 минут вместо прежних 20 с, иначе скачивание обрывалось
 * по таймауту сразу после начала.
 */
const SESSION_START_TIMEOUT_MS = 10 * 60_000
/** Страховка: индикатор загрузки модели гаснет, только если 60 с нет ни прогресса, ни событий. */
const MODEL_LOADING_TIMEOUT_MS = 60_000
/** Страховка: сообщение прогресса гаснет само. */
const PROGRESS_TIMEOUT_MS = 8_000
/** Сколько держится сообщение об ошибке, не сломавшее запись. */
const ERROR_CLEAR_MS = 4_000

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

/** Состояние одной попытки запуска. Живёт независимо от порядка микрозадач. */
interface Attempt {
  cancelled: boolean
}

export function useVoiceInput(opts: VoiceInputOptions = {}): UseVoiceInputResult {
  const autoStopMs = useSettingsStore(s => Number(s.settings['sttAutoStopMs']) || 0)
  const live = useSettingsStore(s => s.settings['sttLive'] !== false)

  const [state, setState] = useState<VoiceState>('idle')
  const [progress, setProgress] = useState<VoiceProgress | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [recordingSec, setRecordingSec] = useState(0)
  const [modelLoading, setModelLoading] = useState(false)
  const [confirmedText, setConfirmedText] = useState('')
  const [partialText, setPartialText] = useState('')
  const [level, setLevel] = useState(0)

  const stateRef = useRef<VoiceState>('idle')
  const captureRef = useRef<PcmCapture | null>(null)
  const sessionIdRef = useRef<string | null>(null)
  const attemptRef = useRef<Attempt | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const startTsRef = useRef(0)
  const speechSeenRef = useRef(false)
  const autoStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const autoStopMsRef = useRef(autoStopMs)
  const onCompleteRef = useRef(opts.onComplete)
  const progressClearRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const modelLoadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const errorClearRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  /** Переживает ли текущая запись: после cancel() её результат не нужен. */
  const discardRef = useRef(false)
  // Внутренняя остановка записи — нужна обработчику событий (авто-стоп).
  const finishRef = useRef<((auto: boolean) => Promise<string>) | null>(null)

  // ── Накопление текста ───────────────────────────────────────────────────
  const confirmedRef = useRef('')
  const partialShownRef = useRef('')
  const lastFinalIndexRef = useRef(-1)
  const stabilizerRef = useRef(new PartialStabilizer())

  const setConfirmed = useCallback((next: string) => {
    confirmedRef.current = next
    if (mountedRef.current) setConfirmedText(next)
  }, [])

  const setPartialShown = useCallback((next: string) => {
    partialShownRef.current = next
    if (mountedRef.current) setPartialText(next)
  }, [])

  /** Полный сброс накопленного текста (старт новой записи / отмена). */
  const resetTranscript = useCallback(() => {
    confirmedRef.current = ''
    partialShownRef.current = ''
    lastFinalIndexRef.current = -1
    stabilizerRef.current.reset()
    if (mountedRef.current) {
      setConfirmedText('')
      setPartialText('')
    }
  }, [])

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
        case 'partial': {
          // Пустой partial не стирает показанное: сессия шлёт его при закрытии
          // сегмента, а следом придёт final (там и очистим предпросмотр).
          if (!ev.text) break
          const shown = stabilizerRef.current.push(ev.text)
          if (shown !== partialShownRef.current) setPartialShown(shown)
          break
        }
        case 'final': {
          // Индекс — защита от повторной/запоздавшей доставки финала.
          if (ev.index <= lastFinalIndexRef.current) break
          lastFinalIndexRef.current = ev.index
          if (ev.text) setConfirmed(joinSegments([confirmedRef.current, ev.text]))
          // Сегмент закрыт: предпросмотр больше не нужен, новый начнётся с чистого.
          stabilizerRef.current.reset()
          setPartialShown('')
          break
        }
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
      // Игнорируем фоновые скачивания, запущенные в настройках или другим окном,
      // когда этот экземпляр хука сейчас не готовит запись и не записывает.
      if (stateRef.current !== 'requesting' && stateRef.current !== 'recording') return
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
      if (errorClearRef.current) clearTimeout(errorClearRef.current)
    }
  }, [clearProgressSoon, setModelLoadingSafe, setConfirmed, setPartialShown])

  // ── Внутренняя остановка (ручная или по паузе) ──────────────────────────
  const finish = useCallback(async (auto: boolean): Promise<string> => {
    const sid = sessionIdRef.current
    attemptRef.current = null
    if (!sid) {
      // Нечего останавливать: возвращаем хук в рабочее состояние, чтобы
      // интерфейс не остался в «записи» без сессии.
      clearTimers()
      if (stateRef.current !== 'idle') transition('idle')
      return ''
    }
    clearTimers()
    transition('transcribing')
    const capture = captureRef.current
    captureRef.current = null
    try { await capture?.stop() } catch { /* поток уже закрыт */ }
    try {
      const res = await window.syntee.voice.stream.stop(sid)
      if (sessionIdRef.current === sid) sessionIdRef.current = null
      // Пока шло распознавание, пользователь мог отменить запись.
      if (discardRef.current) {
        transition('idle')
        return ''
      }
      const text = (res.text || '').trim()
      if (mountedRef.current) {
        setLevel(0)
        setRecordingSec(0)
        // Итог движка авторитетный: заменяем им накопленное.
        setConfirmed(text)
        stabilizerRef.current.reset()
        setPartialShown('')
        if (res.error) setError(res.error)
      }
      if (res.error && !text) {
        transition('error')
        return ''
      }
      transition('idle')
      if (text) onCompleteRef.current?.(text, { autoStop: auto })
      return text
    } catch (e) {
      if (sessionIdRef.current === sid) sessionIdRef.current = null
      if (discardRef.current) {
        transition('idle')
        return ''
      }
      const msg = e instanceof Error ? e.message : String(e)
      if (mountedRef.current) {
        setError(msg)
        stabilizerRef.current.reset()
        setPartialShown('')
        setLevel(0)
        setRecordingSec(0)
      }
      transition('error')
      return ''
    }
  }, [clearTimers, transition, setConfirmed, setPartialShown])

  // finish нужен обработчику событий (авто-стоп) — держим в ref.
  useEffect(() => { finishRef.current = finish }, [finish])

  const start = useCallback(async () => {
    if (stateRef.current !== 'idle' && stateRef.current !== 'error') return
    const voiceApi = window.syntee?.voice
    if (!voiceApi) {
      setError('Голосовой движок недоступен')
      transition('error')
      return
    }
    // Новая попытка: всё, что относилось к прошлой, больше не актуально.
    const attempt: Attempt = { cancelled: false }
    attemptRef.current = attempt
    discardRef.current = false
    resetTranscript()
    setError(null)
    setLevel(0)
    setRecordingSec(0)
    speechSeenRef.current = false
    setProgress(null)
    transition('requesting')

    let sid: string | null = null
    let capture: PcmCapture | null = null
    const isStale = (): boolean => attempt.cancelled || attemptRef.current !== attempt

    try {
      // Сначала сессия в main (модель/VAD поднимаются там), потом микрофон —
      // так первый чанк не теряется. Оба шага под таймаутом: зависший IPC или
      // неотвечающий микрофон не должны оставлять UI в «requesting».
      //
      // Поздний старт гасим ТОЛЬКО в ветке ошибки: при успешном старте
      // отменять нечего (раньше именно это и ломало запись — сессию
      // отменяли сразу после создания, а микрофон закрывали сразу после
      // открытия).
      const pendingStart = voiceApi.stream.start()
      let started: { sessionId: string }
      try {
        started = await withTimeout(
          pendingStart,
          SESSION_START_TIMEOUT_MS,
          'Загрузка модели заняла больше 10 минут — проверьте интернет и попробуйте ещё раз',
        )
      } catch (e) {
        void pendingStart
          .then(late => voiceApi.stream.cancel(late.sessionId))
          .catch(() => { /* ignore */ })
        throw e
      }
      sid = started.sessionId
      // Пользователь мог отменить запись, пока поднималась сессия.
      if (isStale()) {
        void voiceApi.stream.cancel(sid).catch(() => { /* ignore */ })
        return
      }
      sessionIdRef.current = sid

      const chunkSize = 2048
      const pendingCapture = startPcmCapture({
        chunkSamples: chunkSize,
        onChunk: (pcm) => {
          // Хвост записи досылаем даже во время finish(): последний
          // недобранный чанк уходит в pcmCapture.stop() и не должен теряться.
          if (attempt.cancelled) return
          const active = sessionIdRef.current
          if (active) voiceApi.stream.chunk(active, pcm)
        },
      })
      try {
        capture = await withTimeout(
          pendingCapture,
          START_TIMEOUT_MS,
          'Микрофон не отвечает — проверьте доступ к нему в системе',
        )
      } catch (e) {
        // Микрофон, открывшийся после таймаута, сразу закрываем — иначе он
        // остался бы активным и «занятым» для следующих попыток.
        void pendingCapture.then(c => c.stop()).catch(() => { /* ignore */ })
        throw e
      }
      if (isStale()) {
        void capture.stop().catch(() => { /* ignore */ })
        capture = null
        void voiceApi.stream.cancel(sid).catch(() => { /* ignore */ })
        if (sessionIdRef.current === sid) sessionIdRef.current = null
        return
      }
      captureRef.current = capture
      capture = null // владение перешло в ref
      startTsRef.current = Date.now()
      if (mountedRef.current) setRecordingSec(0)
      timerRef.current = setInterval(() => {
        if (mountedRef.current) setRecordingSec(Math.floor((Date.now() - startTsRef.current) / 1000))
      }, 250)
      transition('recording')
    } catch (e) {
      // Микрофон не дали / сессия не поднялась / таймаут — прибираем за собой.
      if (capture) void capture.stop().catch(() => { /* ignore */ })
      if (captureRef.current === capture) captureRef.current = null
      if (sid) void voiceApi.stream.cancel(sid).catch(() => { /* ignore */ })
      if (sessionIdRef.current === sid) sessionIdRef.current = null
      clearTimers()
      if (isStale()) {
        transition('idle')
        return
      }
      const msg = e instanceof TimeoutError
        ? e.message
        : e instanceof Error ? e.message : 'Не удалось начать запись'
      setError(msg)
      transition('error')
    }
  }, [transition, resetTranscript, clearTimers])

  const stop = useCallback((): Promise<string> => finish(false), [finish])

  /**
   * Отмена записи. Работает из любого состояния, включая requesting и
   * transcribing: именно этого не хватало, когда кнопка «залипала».
   */
  const cancel = useCallback(() => {
    discardRef.current = true
    const attempt = attemptRef.current
    attemptRef.current = null
    if (attempt) attempt.cancelled = true
    const sid = sessionIdRef.current
    sessionIdRef.current = null
    clearTimers()
    const capture = captureRef.current
    captureRef.current = null
    if (capture) void capture.stop().catch(() => { /* ignore */ })
    if (sid) void window.syntee.voice?.stream.cancel(sid).catch(() => { /* ignore */ })
    resetTranscript()
    if (mountedRef.current) {
      setLevel(0)
      setRecordingSec(0)
      setError(null)
      setProgress(null)
    }
    setModelLoadingSafe(false)
    transition('idle')
  }, [clearTimers, setModelLoadingSafe, transition, resetTranscript])

  // Cleanup при unmount — обязательно отменяем сессию, иначе модель будет
  // ждать чанки, а микрофон останется занятым.
  useEffect(() => {
    return () => {
      clearTimers()
      const attempt = attemptRef.current
      attemptRef.current = null
      if (attempt) attempt.cancelled = true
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
    }, ERROR_CLEAR_MS)
    return () => clearTimeout(t)
  }, [state, transition])

  // Ошибка сегмента, не сломавшая запись (state остался recording/idle),
  // тоже не должна висеть вечно.
  useEffect(() => {
    if (!error || state === 'error') return
    if (errorClearRef.current) clearTimeout(errorClearRef.current)
    errorClearRef.current = setTimeout(() => {
      errorClearRef.current = null
      if (mountedRef.current) setError(null)
    }, ERROR_CLEAR_MS)
    return () => {
      if (errorClearRef.current) { clearTimeout(errorClearRef.current); errorClearRef.current = null }
    }
  }, [error, state])

  const transcript = confirmedText
    ? (partialText ? joinSegments([confirmedText, partialText]) : confirmedText)
    : partialText

  return {
    state,
    progress,
    error,
    recordingSec,
    modelLoading,
    confirmedText,
    partialText,
    transcript,
    level,
    live,
    start,
    stop,
    cancel,
  }
}

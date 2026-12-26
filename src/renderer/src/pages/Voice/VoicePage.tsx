import { useState, useEffect, useRef, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import Logo from '../../components/ui/Logo/Logo'
import { useVoiceInput } from '../../hooks/useVoiceInput'
import './VoicePage.css'

type PageState = 'idle' | 'listening' | 'processing' | 'speaking' | 'error'

/**
 * Голосовое окно Syntee.
 *
 * Распознавание идёт через единый движок (useVoiceInput → VoiceEngine в main),
 * а не через браузерный Web Speech API: раньше это окно слышало хуже, чем
 * микрофон в чате, потому что использовало совершенно другой движок.
 * Осталось только то, что специфично для окна: ответ ассистента и его озвучка.
 */
export default function VoicePage() {
  const [responseText, setResponseText] = useState('')
  const [streamText, setStreamText] = useState('')
  const [queryText, setQueryText] = useState('')
  const [pageState, setPageState] = useState<'processing' | 'speaking' | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  const sendQuery = useCallback(async (text: string) => {
    setQueryText(text)
    setResponseText('')
    setStreamText('')
    setPageState('processing')
    await window.syntee.voice.sendQuery(text)
  }, [])

  const speakResponse = useCallback(async (text: string) => {
    setPageState('speaking')
    try {
      const base64 = await window.syntee.voice.tts(text)
      if (base64) {
        const audio = new Audio(`data:audio/mp3;base64,${base64}`)
        audioRef.current = audio
        audio.onended = () => setPageState(null)
        void audio.play()
      } else {
        setPageState(null)
      }
    } catch {
      setPageState(null)
    }
  }, [])

  // Итог записи уходит в чат — это единственная точка вставки текста.
  const voice = useVoiceInput({
    onComplete: (text) => {
      if (!text.trim()) return
      void sendQuery(text)
    },
  })

  const handleClose = useCallback(() => {
    voice.cancel()
    audioRef.current?.pause()
    window.syntee.window.hide()
  }, [voice])

  // Слушаем стриминг ответа из main
  useEffect(() => {
    const offToken = window.syntee.on('chat:stream:token', (raw) => {
      const data = raw as { token: string; source: string }
      if (data.source !== 'voice') return
      setStreamText(prev => prev + data.token)
    })
    const offDone = window.syntee.on('chat:stream:done', (raw) => {
      const data = raw as { text: string; source: string }
      if (data.source !== 'voice') return
      setResponseText(data.text)
      setStreamText('')
      void speakResponse(data.text)
    })
    return () => { offToken(); offDone() }
  }, [speakResponse])

  // Закрыть по Escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleClose])

  const handleMicClick = useCallback(() => {
    if (voice.state === 'recording') {
      void voice.stop()
    } else if (voice.state === 'idle' || voice.state === 'error') {
      setQueryText('')
      setResponseText('')
      setStreamText('')
      setPageState(null)
      void voice.start()
    } else if (pageState === 'speaking') {
      audioRef.current?.pause()
      setPageState(null)
    } else {
      // requesting/transcribing — прерываем, чтобы окно не залипало в «Думаю…».
      voice.cancel()
    }
  }, [voice, pageState])

  const state: PageState =
    voice.state === 'recording'
      ? 'listening'
      : voice.state === 'error'
        ? 'error'
        : voice.state === 'requesting' || voice.state === 'transcribing'
          ? 'processing'
          : (pageState ?? 'idle')

  const isAnimating = state === 'listening' || state === 'speaking'
  const displayText = voice.partialText || queryText || streamText || responseText
  const errorMsg = voice.error || ''

  return (
    <div className="voice-root" onClick={e => e.target === e.currentTarget && handleClose()}>
      <motion.div
        className="voice-container glass"
        initial={{ scale: 0.85, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: 'spring', stiffness: 380, damping: 28 }}
      >
        {/* Логотип */}
        <div className="voice-logo">
          <Logo size={32} />
          <span>Syntee</span>
        </div>

        {/* Волна */}
        <div className="voice-wave-area">
          <AnimatePresence>
            {isAnimating && (
              <motion.div
                className={`voice-wave ${state === 'speaking' ? 'voice-wave--speaking' : 'voice-wave--listening'}`}
                initial={{ opacity: 0, scale: 0.8 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.8 }}
              >
                {Array.from({ length: 7 }).map((_, i) => (
                  <motion.div
                    key={i}
                    className="voice-wave-bar"
                    animate={{
                      scaleY: [0.3, 1, 0.3],
                      opacity: [0.4, 1, 0.4],
                    }}
                    transition={{
                      duration: 0.8 + i * 0.1,
                      repeat: Infinity,
                      delay: i * 0.12,
                      ease: 'easeInOut',
                    }}
                  />
                ))}
              </motion.div>
            )}
            {!isAnimating && state !== 'processing' && (
              <motion.button
                className="voice-mic-btn"
                onClick={handleMicClick}
                whileHover={{ scale: 1.06 }}
                whileTap={{ scale: 0.93 }}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                title="Голосовой ввод"
              >
                <svg width="28" height="28" viewBox="0 0 28 28" fill="none">
                  <rect x="9" y="2" width="10" height="16" rx="5" stroke="currentColor" strokeWidth="1.8"/>
                  <path d="M4 14c0 5.52 4.48 10 10 10s10-4.48 10-10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
                  <line x1="14" y1="24" x2="14" y2="28" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
                </svg>
              </motion.button>
            )}
            {state === 'processing' && (
              <motion.div className="voice-processing" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
                <span className="voice-spinner" />
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Статус */}
        <div className="voice-status">
          {state === 'idle' && <span>Нажмите микрофон</span>}
          {state === 'listening' && <span className="voice-status--active">Слушаю...</span>}
          {state === 'processing' && <span>Думаю...</span>}
          {state === 'speaking' && <span className="voice-status--active">Отвечаю</span>}
          {state === 'error' && <span className="voice-status--error">{errorMsg || 'Ошибка распознавания'}</span>}
        </div>

        {/* Текст */}
        <AnimatePresence>
          {displayText && (
            <motion.div
              className="voice-text"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
            >
              {voice.partialText ? (
                <p className="voice-text--interim">{voice.partialText}</p>
              ) : queryText && !responseText && !streamText ? (
                <p className="voice-text--query">&ldquo;{queryText}&rdquo;</p>
              ) : (
                <p className="voice-text--response">
                  {streamText || responseText}
                  {state === 'processing' && <span className="voice-cursor">▋</span>}
                </p>
              )}
            </motion.div>
          )}
        </AnimatePresence>

        {/* Кнопка закрыть */}
        <motion.button
          className="voice-close-btn"
          onClick={handleClose}
          whileTap={{ scale: 0.88 }}
        >
          ESC — закрыть
        </motion.button>
      </motion.div>
    </div>
  )
}

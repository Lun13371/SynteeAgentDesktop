/**
 * Голосовой ввод в инпут-баре чата: связка единого хука (useVoiceInput) с
 * полем ввода.
 *
 * Что изменилось относительно первой версии:
 *  - нет анимации «печати по 55 мс на слово» — распознанный текст появляется
 *    сразу (анимация добавляла до нескольких секунд задержки и мешала
 *    править текст);
 *  - черновик фиксируется на момент старта записи и восстанавливается при
 *    ошибке/отмене — раньше текст, набранный во время распознавания, терялся;
 *  - живой режим: пока идёт речь, в поле показывается черновик + предпросмотр
 *    (серым он не станет — просто текст), итог заменяет предпросмотр целиком;
 *  - итог вставляется ровно один раз (через onComplete), без склейки в двух
 *    местах.
 */
import { useEffect, useRef, useCallback } from 'react'
import { useVoiceInput } from '../../../hooks/useVoiceInput'
import { insertIntoDraft } from '@shared/voiceText'

interface UseChatInputVoiceOptions {
  value: string
  onChangeValue: (text: string) => void
  textareaRef: React.RefObject<HTMLDivElement>
}

export function useChatInputVoice({ value, onChangeValue, textareaRef }: UseChatInputVoiceOptions) {
  const valueRef = useRef(value)

  useEffect(() => { valueRef.current = value }, [value])
  /** Черновик на момент старта записи. */
  const baseRef = useRef('')

  const scrollToEnd = useCallback(() => {
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (el) el.scrollTop = el.scrollHeight
    })
  }, [textareaRef])

  const voice = useVoiceInput({
    onComplete: (text) => {
      onChangeValue(insertIntoDraft(baseRef.current, text))
      scrollToEnd()
    },
  })

  // Живой предпросмотр: черновик + текущая распознаваемая фраза.
  useEffect(() => {
    if (voice.state !== 'recording') return
    if (!voice.live) return
    if (!voice.partialText) return
    const preview = insertIntoDraft(baseRef.current, voice.partialText)
    if (preview !== valueRef.current) {
      onChangeValue(preview)
      scrollToEnd()
    }
  }, [voice.partialText, voice.state, voice.live, onChangeValue, scrollToEnd])

  // Ошибка — возвращаем исходный черновик (предпросмотр мог его перезаписать).
  useEffect(() => {
    if (voice.state === 'error') onChangeValue(baseRef.current)
  }, [voice.state, onChangeValue])

  /** Клик по микрофону: старт записи / стоп с вставкой текста / отмена. */
  const handleMicClick = useCallback(() => {
    if (voice.state === 'idle' || voice.state === 'error') {
      baseRef.current = valueRef.current
      void voice.start()
    } else if (voice.state === 'recording') {
      void voice.stop()
    } else {
      // requesting / transcribing — прерываем и возвращаем исходный черновик.
      // Без этого зависший микрофон или долгое распознавание «залипали»:
      // кнопка мигала спиннером и ни на что не реагировала.
      voice.cancel()
      if (valueRef.current !== baseRef.current) onChangeValue(baseRef.current)
    }
  }, [voice, onChangeValue])

  return { voice, handleMicClick }
}

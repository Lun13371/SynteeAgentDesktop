/**
 * Голосовой ввод в инпут-баре чата: связка единого хука (useVoiceInput) с
 * полем ввода.
 *
 * Что важно в этой связке:
 *  - черновик фиксируется на момент старта записи (baseRef);
 *  - живой режим показывает ЧЕРНОВИК + ВЕСЬ ТЕКСТ ЗАПИСИ (подтверждённые
 *    сегменты + стабилизированный предпросмотр). Раньше каждый новый partial
 *    перезаписывал поле целиком из черновика, поэтому уже сказанные фразы
 *    исчезали, а в конце всё собиралось заново;
 *  - итог вставляется ровно один раз (через onComplete) и ЗАМЕНЯЕТ
 *    предпросмотр, а не дописывается к нему;
 *  - если пользователь сам правит поле во время диктовки, заменяется только
 *    та часть, которую написал голос: всё, что человек дописал руками,
 *    остаётся на месте.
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
  /** Полное содержимое поля, которое последним записал сам хук. */
  const writtenRef = useRef('')
  /** Пользователь правил поле вручную во время диктовки. */
  const userEditedRef = useRef(false)

  const scrollToEnd = useCallback(() => {
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (el) el.scrollTop = el.scrollHeight
    })
  }, [textareaRef])

  /** Запись в поле «от себя»: помечаем, чтобы не принять её за ручную правку. */
  const writeField = useCallback((next: string) => {
    writtenRef.current = next
    onChangeValue(next)
    scrollToEnd()
  }, [onChangeValue, scrollToEnd])

  /**
   * Что человек дописал руками сверх последнего, записанного хук-ом превью.
   * null — поле изменено так, что отделить чужие правки нельзя.
   */
  const userSuffix = useCallback((): string | null => {
    const written = writtenRef.current
    const current = valueRef.current
    if (current === written) return ''
    return current.startsWith(written) ? current.slice(written.length) : null
  }, [])

  /** Возврат к исходному черновику с сохранением ручных правок. */
  const restoreDraft = useCallback(() => {
    if (!userEditedRef.current) {
      writeField(baseRef.current)
      return
    }
    const suffix = userSuffix()
    writeField(suffix === null ? valueRef.current : baseRef.current + suffix)
  }, [userSuffix, writeField])

  const voice = useVoiceInput({
    onComplete: (text) => {
      const base = baseRef.current
      const suffix = userEditedRef.current ? userSuffix() : ''
      if (suffix === null) {
        // Правки не отделить от превью — не рискуем затирать, дописываем.
        writeField(insertIntoDraft(valueRef.current, text))
        return
      }
      // Итог заменяет предпросмотр и сохраняет всё, что дописал человек.
      writeField(insertIntoDraft(base, text) + suffix)
    },
  })

  // Живой текст: черновик + весь распознанный текст записи.
  useEffect(() => {
    if (voice.state !== 'recording') return
    if (!voice.live) return
    if (userEditedRef.current) return
    const spoken = voice.transcript
    // Пустой предпросмотр не стираем: до первого partial в поле должен
    // остаться черновик (а не пустота).
    const next = spoken ? insertIntoDraft(baseRef.current, spoken) : baseRef.current
    if (next !== valueRef.current) writeField(next)
  }, [voice.transcript, voice.state, voice.live, writeField])

  // Ручная правка поля во время записи: запоминаем и больше не перезаписываем.
  useEffect(() => {
    if (voice.state !== 'recording') return
    if (valueRef.current === writtenRef.current) return
    userEditedRef.current = true
  }, [value, voice.state])

  // Ошибка — возвращаем исходный черновик (предпросмотр мог его перезаписать).
  useEffect(() => {
    if (voice.state === 'error') restoreDraft()
  }, [voice.state, restoreDraft])

  // Запись закончилась без текста (отмена, тишина, ошибка старта) — в поле
  // должен остаться исходный черновик. Это же покрывает отмену из любого
  // места, а не только по клику на микрофон.
  const wasActiveRef = useRef(false)
  useEffect(() => {
    const active = voice.state === 'recording' || voice.state === 'requesting' || voice.state === 'transcribing'
    if (active) wasActiveRef.current = true
    if (!active && wasActiveRef.current) {
      wasActiveRef.current = false
      if (!voice.transcript) restoreDraft()
    }
  }, [voice.state, voice.transcript, restoreDraft])

  /** Клик по микрофону: старт записи / стоп с вставкой текста / отмена. */
  const handleMicClick = useCallback(() => {
    if (voice.state === 'idle' || voice.state === 'error') {
      baseRef.current = valueRef.current
      writtenRef.current = valueRef.current
      userEditedRef.current = false
      void voice.start()
    } else if (voice.state === 'recording') {
      // Вставкой итога занимается onComplete — здесь поле не трогаем, иначе
      // предпросмотр попал бы в итог дважды.
      void voice.stop()
    } else {
      // requesting / transcribing — прерываем и возвращаем исходный черновик.
      // Без этого зависший микрофон или долгое распознавание «залипали»:
      // кнопка мигала спиннером и ни на что не реагировала.
      voice.cancel()
      restoreDraft()
    }
  }, [voice, restoreDraft])

  return { voice, handleMicClick }
}

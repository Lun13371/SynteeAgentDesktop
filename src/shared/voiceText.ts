/**
 * Постобработка распознанного текста.
 *
 * Всё детерминированное и без ИИ: чистка артефактов движков, пробелов и
 * пунктуации, защита от зацикливаний Whisper. Умная переформулировка — это
 * отдельный, явно включаемый шаг, здесь её нет.
 *
 * Модуль общий для main (движок) и renderer (вставка в поле ввода),
 * поэтому лежит в shared.
 */
import type { VoiceTextMode } from './voice'

/** Служебные токены Whisper/GigaAM: `<|ru|>`, `<blk>`, `[музыка]` и т.п. */
export function stripServiceTokens(text: string): string {
  return text
    .replace(/<\|[^|]*\|>/g, ' ')
    .replace(/<blk>/gi, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    // Шумовые пометки движка в скобках; обычный текст в скобках не трогаем.
    .replace(
      /\((?:[\p{L} ]*?(?:смех|музык|аплодисмент|тишин|пауз|неразборчив|music|laughter|applause|silence|inaudible|noise)[\p{L} ]*)\)/giu,
      ' ',
    )
}

/** Схлопывает повторы одного слова больше 6 раз подряд («да да да …»). */
export function collapseRepeats(text: string): string {
  // ВАЖНО: не `\b` — в JS граница слова ASCII-only даже с флагом `u`, поэтому
  // для кириллицы используются Unicode-классы с lookaround.
  return text.replace(/(?<![\p{L}\p{N}])([\p{L}\p{N}]{2,})(?:\s+\1){6,}(?![\p{L}\p{N}])/giu, '$1')
}

/** Базовая чистка пробелов и висящей пунктуации. */
export function cleanupPunctuation(text: string): string {
  let out = text
  // пробелы перед знаками препинания
  out = out.replace(/\s+([,.;:!?])/g, '$1')
  // пробел после открывающей скобки / перед закрывающей
  out = out.replace(/\(\s+/g, '(').replace(/\s+\)/g, ')')
  // задублированные движком знаки («Привет,, мир»)
  out = out.replace(/,{2,}/g, ',').replace(/\.{4,}/g, '…')
  // несколько пробелов/переводов строк → один пробел
  out = out.replace(/[ \t\u00A0]+/g, ' ').replace(/\s*\n\s*/g, ' ').trim()
  return out
}

/**
 * Нормализация результата распознавания.
 * 'verbatim' — только служебные токены и пробелы.
 * 'clean' — плюс пунктуация и защита от повторов.
 */
export function normalizeTranscript(text: string, mode: VoiceTextMode = 'clean'): string {
  let out = stripServiceTokens(text ?? '')
  out = out.replace(/\uFEFF/g, '').replace(/[ \t\u00A0]+/g, ' ').trim()
  if (mode === 'verbatim') return out
  out = collapseRepeats(out)
  out = cleanupPunctuation(out)
  return out
}

/**
 * Защита от «галлюцинаций» Whisper на тишине и шуме: если модель выдала
 * больше ~50 символов в секунду аудио — текст считаем недостоверным и режем.
 */
export function guardHallucination(text: string, durationSec: number): { text: string; truncated: boolean } {
  const maxChars = Math.max(20, Math.ceil(durationSec * 50))
  if (text.length > maxChars) return { text: text.slice(0, maxChars).trim(), truncated: true }
  return { text, truncated: false }
}

/** Склеивает финальные сегменты живой диктовки в один текст. */
export function joinSegments(segments: string[]): string {
  return cleanupPunctuation(segments.map(s => s.trim()).filter(Boolean).join(' '))
}

/** Вставляет распознанный фрагмент в существующий черновик. */
export function insertIntoDraft(draft: string, addition: string): string {
  const add = addition.trim()
  if (!add) return draft
  if (!draft) return add
  const needsSpace = !/[\s\n(«"„-]$/.test(draft)
  return draft + (needsSpace ? ' ' : '') + add
}

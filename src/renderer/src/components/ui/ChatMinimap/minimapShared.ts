import type { Message } from '../../../../../shared/types'

/** Псевдо-сообщения (live-пузырь стрима, compacting-индикатор) — не точки. */
export const PSEUDO_IDS = new Set([
  'live-streaming-bubble',
  'compacting-indicator',
  'split-live-streaming-bubble'
])

/** Очистка markdown для сниппета (как cleanPreview в сайдбаре, короче). */
export function snippet(text: string | undefined): string {
  if (!text) return ''
  return text
    .replace(/```[\s\S]*?```/g, '[код]')
    .replace(/`[^`]+`/g, '[код]')
    .replace(/#{1,6}\s/g, '')
    .replace(/\*{1,2}([^*]+)\*{1,2}/g, '$1')
    .replace(/\n+/g, ' ')
    .trim()
    .slice(0, 140)
}

/**
 * Сниппет ВОКРУГ совпадения (а не первые 140 символов): иначе найденное слово
 * могло отсутствовать в превью — строка выглядела нерелевантной.
 */
export function snippetAround(text: string | undefined, query: string, len = 160): string {
  if (!text) return ''
  const q = query.trim().toLowerCase()
  if (!q) return snippet(text)
  const flat = text.replace(/\s+/g, ' ').trim()
  const at = flat.toLowerCase().indexOf(q)
  if (at < 0) return snippet(text)
  const before = Math.max(0, Math.floor((len - q.length) / 2))
  const start = Math.max(0, at - before)
  const end = Math.min(flat.length, start + len)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

export function roleLabel(role: Message['role']): string {
  if (role === 'user') return 'Вы'
  if (role === 'assistant') return 'Syntee'
  return 'Система'
}

export function formatTime(ts: number): string {
  if (!ts || ts < 1000000) return ''
  return new Date(ts).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })
}

/** Группировка списка по дням: «Сегодня», «Вчера», иначе дата. */
export function dayLabel(ts: number): string {
  if (!ts || ts < 1000000) return ''
  const d = new Date(ts)
  const today = new Date()
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diffDays = Math.round((startOf(today) - startOf(d)) / 86400000)
  if (diffDays === 0) return 'Сегодня'
  if (diffDays === 1) return 'Вчера'
  return d.toLocaleDateString('ru', { day: '2-digit', month: 'short' })
}

/** Кол-во вызовов инструментов в сообщении (toolSteps точнее, счётчик — фолбэк). */
export function toolCount(m: Message): number {
  return m.toolSteps?.length ?? m.toolCallsCount ?? 0
}

export function hasCode(m: Message): boolean {
  return /```|`[^`]+`/.test(m.content ?? '')
}

export function hasAttachments(m: Message): boolean {
  return (m.attachments?.length ?? 0) > 0 || !!m.imageUrl
}

export function isError(m: Message): boolean {
  return m.finishReason === 'error'
}

/**
 * Вес сообщения для раскладки миникарты: длинные ответы с инструментами
 * занимают больше вертикали — карта становится похожа на реальную ленту,
 * а индикатор вьюпорта совпадает с точками.
 */
export function messageWeight(m: Message): number {
  const len = (m.content ?? '').length
  const tools = toolCount(m)
  return 1 + Math.min(len / 160, 5) + Math.min(tools * 0.25, 1.5)
}

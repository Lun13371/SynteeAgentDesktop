import type { Message } from '../../../shared/types'

export type CompletionEffect = {
  enabled: boolean
  style: 'wave' | 'aurora' | 'shimmer' | 'pulse'
  direction: 'up' | 'down'
  color: string
  intensity: number
  duration: number
}

export const defaultCompletionEffect: CompletionEffect = {
  enabled: true,
  style: 'wave',
  direction: 'up',
  color: 'accent',
  intensity: 40,
  duration: 1400,
}

export function normalizeCompletionEffect(value: unknown): CompletionEffect {
  const defaults = defaultCompletionEffect
  if (!value || typeof value !== 'object') return defaults
  const v = value as Partial<CompletionEffect>
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : defaults.enabled,
    style: v.style === 'aurora' || v.style === 'shimmer' || v.style === 'pulse' ? v.style : defaults.style,
    direction: v.direction === 'down' ? 'down' : defaults.direction,
    color: typeof v.color === 'string' && /^#[0-9a-f]{6}$/i.test(v.color) ? v.color : defaults.color,
    intensity: typeof v.intensity === 'number' && Number.isFinite(v.intensity)
      ? Math.min(100, Math.max(10, v.intensity)) : defaults.intensity,
    duration: typeof v.duration === 'number' && Number.isFinite(v.duration)
      ? Math.min(3000, Math.max(600, v.duration)) : defaults.duration,
  }
}

// Только объект из события завершения, не запись с тем же id из истории.
// Забираем метку при первом показе; если ряд вне виртуального окна, она истекает сама.
const pending = new WeakMap<Message, CompletionEffect>()

export function queueCompletionEffect(message: Message, settings: unknown) {
  if (message.role !== 'assistant' || message.finishReason !== 'done' || document.hidden) return
  const effect = normalizeCompletionEffect(settings)
  if (!effect.enabled || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  pending.set(message, effect)
  window.setTimeout(() => pending.delete(message), 500)
}

export function playPendingEffect(message: Message, play: (effect: CompletionEffect) => void) {
  if (!pending.has(message)) return
  // Ждём установки финальной высоты ряда. Отменённый рендер не расходует метку.
  const frame = requestAnimationFrame(() => {
    const effect = pending.get(message)
    if (effect && pending.delete(message) && !document.hidden) play(effect)
  })
  return () => cancelAnimationFrame(frame)
}

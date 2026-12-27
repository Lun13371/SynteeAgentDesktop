// ── Геометрия прокрутки ─────────────────────────────────────────────────────
// Единственное место, где считаются расстояния до низа и определяется,
// «съел» ли жест вложенный скроллер. Все компоненты (чат, split-чат,
// ToolChain, рассуждения, вывод команд) используют эти функции — иначе
// пороги и само определение «у низа» расходятся между областями.

export interface ScrollMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** Максимально допустимый scrollTop. */
  max: number
  /** Сколько пикселей осталось до низа (0 — мы на дне). */
  distance: number
  /** Есть ли что прокручивать вообще. */
  scrollable: boolean
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

export function readMetrics(el: HTMLElement): ScrollMetrics {
  const scrollTop = el.scrollTop
  const scrollHeight = el.scrollHeight
  const clientHeight = el.clientHeight
  const max = Math.max(0, scrollHeight - clientHeight)
  return {
    scrollTop,
    scrollHeight,
    clientHeight,
    max,
    distance: Math.max(0, max - scrollTop),
    scrollable: max > 1,
  }
}

function isVerticalScroller(node: HTMLElement): boolean {
  if (node.scrollHeight - node.clientHeight <= 1) return false
  const overflowY = getComputedStyle(node).overflowY
  return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay'
}

/**
 * Колесо «съест» вложенный скроллер?
 *
 * true — жест принадлежит вложенной области (вывод команды, reasoning,
 * тело тула) и внешний контейнер НЕ должен менять своё состояние: иначе
 * прокрутка терминала внутри ToolChain отлепляет основной чат от низа.
 *
 * Учитывается и `overscroll-behavior: contain` — при нём браузер не
 * прокручивает внешний контейнер даже на краю вложенной области, значит
 * жест всё равно не «наш».
 */
export function wheelConsumedByNested(
  target: EventTarget | null,
  container: HTMLElement,
  deltaY: number,
): boolean {
  if (!(target instanceof HTMLElement)) return false
  let node: HTMLElement | null = target
  while (node && node !== container) {
    if (isVerticalScroller(node)) {
      const canScroll = deltaY < 0
        ? node.scrollTop > 1
        : node.scrollTop < node.scrollHeight - node.clientHeight - 1
      if (canScroll) return true
      const behavior = getComputedStyle(node).overscrollBehaviorY
      if (behavior === 'contain' || behavior === 'none') return true
    }
    node = node.parentElement
  }
  return false
}

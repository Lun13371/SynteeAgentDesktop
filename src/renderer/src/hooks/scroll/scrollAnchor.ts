// ── Якорь чтения ────────────────────────────────────────────────────────────
// Пока пользователь НЕ прилип к низу, читаемая часть должна оставаться на
// месте: виртуализатор перемерил ряды, схлопнулся тул-шаг, догрузился
// код-блок, Chromium клампнул scrollTop при сжатии контента — всё это
// компенсируется. Якорь хранится НЕ по DOM-узлу (узел может размонтироваться),
// а по стабильному ключу (`data-msg-id`, `data-tc-step`) и смещению от
// верхнего края вьюпорта.

export interface ReadingAnchor {
  selector: string
  attr: string
  key: string
  /** Пиксельное смещение верхней границы элемента от верха вьюпорта. */
  offset: number
}

function findByAttr(root: HTMLElement, attr: string, key: string): HTMLElement | null {
  // querySelectorAll + перебор вместо CSS.escape: ключи бывают кастомные
  // ('live-streaming-bubble'), экранирование тут ни к чему.
  const nodes = root.querySelectorAll<HTMLElement>(`[${attr}]`)
  for (const node of nodes) {
    if (node.getAttribute(attr) === key) return node
  }
  return null
}

/** Первый элемент, верхняя граница которого реально видна во вьюпорте. */
export function captureReadingAnchor(
  el: HTMLElement,
  selector: string | undefined,
  attr: string | undefined,
): ReadingAnchor | null {
  if (!selector || !attr) return null
  const boxTop = el.getBoundingClientRect().top
  const items = el.querySelectorAll<HTMLElement>(selector)
  for (const item of items) {
    const rect = item.getBoundingClientRect()
    if (rect.bottom <= boxTop + 1) continue
    const key = item.getAttribute(attr)
    if (!key) continue
    return { selector, attr, key, offset: rect.top - boxTop }
  }
  return null
}

/** Вернуть якорь на место. true — позиция была скомпенсирована. */
export function restoreReadingAnchor(el: HTMLElement, anchor: ReadingAnchor): boolean {
  const node = findByAttr(el, anchor.attr, anchor.key)
  if (!node) return false
  const delta =
    node.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset
  if (Math.abs(delta) < 1) return false
  el.scrollTop += delta
  return true
}

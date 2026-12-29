/**
 * Чистые утилиты инспектора контекста: форматирование, squarified treemap,
 * агрегаты для графика и рекомендации. Не зависят от DOM/React — тестируются напрямую.
 */

import type {
  ContextCategoryKey, ContextDetailItem, ContextDetailSnapshot,
} from '../../../../../shared/types/contextDetail'
import { CONTEXT_CATEGORY_COLORS, CONTEXT_CATEGORY_LABELS } from '../../../../../shared/types/contextDetail'

export function formatTokensCompact(n: number): string {
  if (!Number.isFinite(n)) return '0'
  const abs = Math.abs(n)
  if (abs >= 1_000_000) return `${trimZero(n / 1_000_000)}m`
  if (abs >= 1000) return `${trimZero(n / 1000)}k`
  return String(Math.round(n))
}

function trimZero(v: number): string {
  const s = v >= 100 ? v.toFixed(0) : v.toFixed(1)
  return s.replace(/\.0$/, '')
}

export function formatTokensFull(n: number): string {
  return Math.round(n).toLocaleString('ru-RU')
}

export function formatMoney(cents?: number | null): string {
  if (cents == null || !Number.isFinite(cents)) return '—'
  if (cents === 0) return '$0.000'
  if (cents < 0.1) return '<$0.001'
  if (cents < 100) return `$${(cents / 100).toFixed(3)}`
  return `$${(cents / 100).toFixed(2)}`
}

export function categoryColor(key: ContextCategoryKey): string {
  return CONTEXT_CATEGORY_COLORS[key] ?? '#8b8b94'
}

export function categoryLabel(key: ContextCategoryKey): string {
  return CONTEXT_CATEGORY_LABELS[key] ?? key
}

export function categoryIcon(key: ContextCategoryKey): import('../AppIcon/AppIcon').IconName {
  switch (key) {
    case 'codeMode': return 'code'
    case 'terminal': return 'terminal'
    case 'messages': return 'messageSquare'
    case 'reasoning': return 'brain'
    case 'files': return 'fileText'
    case 'memory': return 'sparkles'
    case 'summary': return 'layers'
    case 'tools': return 'wrench'
    case 'skills': return 'puzzle'
    default: return 'settings'
  }
}

/** Squarified treemap: площадь прямоугольника строго пропорциональна value. */
export interface TreemapRect {
  key: ContextCategoryKey
  x: number
  y: number
  w: number
  h: number
  value: number
  share: number
}

export function computeTreemap(
  input: Array<{ key: ContextCategoryKey; value: number }>,
  width: number,
  height: number,
): TreemapRect[] {
  const clean = input
    .filter(item => item.value > 0)
    .map(item => ({ ...item }))
    .sort((a, b) => b.value - a.value)
  const total = clean.reduce((s, i) => s + i.value, 0)
  if (!total || width <= 4 || height <= 4 || !clean.length) return []

  const result: TreemapRect[] = []

  const worst = (areas: number[], side: number): number => {
    if (!areas.length || side <= 0) return Infinity
    const sum = areas.reduce((s, a) => s + a, 0)
    let min = Infinity
    let max = 0
    for (const a of areas) { if (a < min) min = a; if (a > max) max = a }
    if (!min) return Infinity
    const s2 = side * side
    return Math.max((s2 * max) / (sum * sum), (sum * sum) / (s2 * min))
  }

  let box = { x: 0, y: 0, w: width, h: height }
  let remaining = clean.map(c => ({ ...c }))
  while (remaining.length > 0) {
    const scale = (box.w * box.h) / Math.max(1e-9, remaining.reduce((s, r) => s + r.value, 0))
    const row: Array<{ key: ContextCategoryKey; value: number; area: number }> = []
    const pushOne = (item: { key: ContextCategoryKey; value: number }) => {
      row.push({ key: item.key, value: item.value, area: item.value * scale })
    }
    pushOne(remaining[0])
    const shortSide = Math.min(box.w, box.h)
    let rest = remaining.slice(1)
    while (rest.length) {
      const candidate = [...row.map(r => r.area), rest[0].value * scale]
      if (worst(candidate, shortSide) <= worst(row.map(r => r.area), shortSide)) {
        pushOne(rest[0])
        rest = rest.slice(1)
      } else break
    }
    // Раскладываем row внутри текущего box и уменьшаем box
    const rowArea = row.reduce((s, r) => s + r.area, 0)
    const horizontal = box.w >= box.h
    const thickness = horizontal ? rowArea / Math.max(1e-6, box.h) : rowArea / Math.max(1e-6, box.w)
    let offset = 0
    for (const item of row) {
      const len = thickness > 0 ? item.area / thickness : 0
      if (horizontal) {
        result.push({
          key: item.key,
          x: box.x, y: box.y + offset, w: Math.min(thickness, box.w), h: len,
          value: item.value, share: item.value / total,
        })
      } else {
        result.push({
          key: item.key,
          x: box.x + offset, y: box.y, w: len, h: Math.min(thickness, box.h),
          value: item.value, share: item.value / total,
        })
      }
      offset += len
    }
    if (horizontal) box = { x: box.x + thickness, y: box.y, w: Math.max(0, box.w - thickness), h: box.h }
    else box = { x: box.x, y: box.y + thickness, w: box.w, h: Math.max(0, box.h - thickness) }
    remaining = rest
  }

  return result
}

/** Добавка за текущий период истории (окно последних N точек). */
export function computeGrowthSummary(history: ContextDetailSnapshot['history'], windowCount = 5): { delta: number; percent: number } {
  if (history.length < 2) return { delta: 0, percent: 0 }
  const slice = history.slice(-windowCount)
  const first = slice[0].total
  const last = slice[slice.length - 1].total
  const delta = last - first
  return { delta, percent: first > 0 ? (delta / first) * 100 : 0 }
}

/** Собирает список наблюдений для секции «Анализ эффективности». */
export function buildObservations(snapshot: ContextDetailSnapshot): string[] {
  const notes: string[] = []
  const cleanup = snapshot.insights.cleanup
  if (cleanup?.available && cleanup.estimatedSavings >= 2000) {
    notes.push(`Джанитор нашёл ≈${formatTokensCompact(cleanup.estimatedSavings)} токенов, которые можно убрать локальной очисткой без потери важного.`)
  }
  if (snapshot.insights.repeatedFiles.length) {
    const top = snapshot.insights.repeatedFiles[0]
    notes.push(`${top.path.split(/[\\/]/).pop()} прочитан ${top.reads} раз в активном контексте (≈${formatTokensCompact(top.tokens)} tok суммарно).`)
  }
  if (snapshot.history.length >= 6) {
    const recent = snapshot.history.slice(-5)
    const first = recent[0].total
    const last = recent[recent.length - 1].total
    if (first > 0 && (last - first) / first > 0.3) {
      notes.push(`За последние ${recent.length} запросов контекст вырос на +${formatTokensCompact(last - first)} (${Math.round(((last - first) / first) * 100)}%).`)
    }
    const lastCache = recent[recent.length - 1]
    const bestCache = recent.reduce((best, p) => ((p.cacheRead ?? 0) > (best.cacheRead ?? 0) ? p : best), recent[0])
    if ((bestCache.cacheRead ?? 0) > bestCache.total * 0.6 && (lastCache.cacheRead ?? 0) < lastCache.total * 0.3 && lastCache.source === 'real') {
      notes.push('Эффективность кэша заметно снизилась — часть префикса изменилась (например, память, навыки или правки ранних сообщений).')
    }
  }
  const biggest = snapshot.groups[0]
  if (biggest && snapshot.total > 0 && biggest.tokens / snapshot.total > 0.35 && biggest.key !== 'messages') {
    notes.push(`«${categoryLabel(biggest.key)}» занимает ${Math.round((biggest.tokens / snapshot.total) * 100)}% запроса — посмотрите детализацию ниже.`)
  }
  return notes.slice(0, 3)
}

/** Проверяет инвариант «сумма категорий = total, сумма элементов группы = tokens группы». */
export function verifySnapshotInvariant(snapshot: ContextDetailSnapshot): boolean {
  const catSum = snapshot.categories.reduce((s, c) => s + c.tokens, 0)
  if (Math.abs(catSum - snapshot.total) > 1) return false
  for (const group of snapshot.groups) {
    const itemSum = group.items.reduce((s, i) => s + i.tokens, 0)
    if (itemSum !== group.tokens) return false
  }
  return true
}

/** Элементы, которые можно исключить/закрепить (есть messageId). */
export function isActionableItem(item: ContextDetailItem): boolean {
  return Boolean(item.messageId)
}

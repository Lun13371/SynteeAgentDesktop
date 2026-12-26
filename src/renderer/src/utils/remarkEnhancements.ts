// ── remark-плагины расширенного форматирования сообщений ──────────────────
//
// Всё — чистые mdast-трансформации без внешних зависимостей (свой мини-обход
// дерева), чтобы не тянуть unist-util-visit в рантайм рендера.
//
// Плагины:
//   remarkTextStyles    ==mark==  ~sub~  ^sup^  ||spoiler||  ++kbd++
//   remarkColorSwatches #hex / rgb() / hsl() → инлайн-свотч (компонент md-color)
//   remarkHeadingAnchors data-md-anchor на заголовках (для ссылок [x](#slug))
//   remarkMediaGallery   подряд идущие ![..](..) → md-gallery (сетка, компонент)
//   remarkSourcesList    список внешних ссылок сообщения → md-sources внизу
//
// Компоненты для кастомных узлов (md-color, md-gallery, md-sources) живут в
// markdownRenderer.tsx (createMdComponents).

interface MdNode {
  type: string
  value?: string
  url?: string
  alt?: string
  title?: string
  depth?: number
  children?: MdNode[]
  data?: Record<string, unknown>
  [key: string]: unknown
}

function hProps(node: MdNode, extra: Record<string, unknown>): void {
  const data = (node.data ?? {}) as Record<string, unknown>
  const prev = (data.hProperties ?? {}) as Record<string, unknown>
  node.data = { ...data, hProperties: { ...prev, ...extra } }
}

/** Обойти все узлы дерева (в глубину). */
function walkAll(node: MdNode, visit: (n: MdNode) => void): void {
  visit(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkAll(child, visit)
  }
}

/** Заменить текстовые узлы результатом transform (или оставить как есть). */
function mapTextNodes(node: MdNode, transform: (value: string) => MdNode[] | null): void {
  if (!Array.isArray(node.children)) return
  const next: MdNode[] = []
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const replaced = transform(child.value)
      if (replaced) {
        next.push(...replaced)
        continue
      }
    } else {
      mapTextNodes(child, transform)
    }
    next.push(child)
  }
  node.children = next
}

/** Плоский текст узла (для slug заголовков и заголовков источников). */
function plainText(node: MdNode): string {
  if (typeof node.value === 'string') return node.value
  if (!Array.isArray(node.children)) return ''
  return node.children.map(plainText).join('')
}

/** Инлайн-узел с текстом-потомком и (опционально) именем/классом элемента. */
function inlineNode(hName: string, text: string, props?: Record<string, unknown>): MdNode {
  const data: Record<string, unknown> = { hName }
  if (props) data.hProperties = props
  return { type: 'emphasis', data, children: [{ type: 'text', value: text }] }
}

// ── 1. Дополнительные стили текста ────────────────────────────────────────
// ВАЖНО: remark-gfm подключается с { singleTilde: false } — иначе одиночная
// `~` трактуется как зачёркивание и `H~2~O` не станет нижним индексом.
// kbd: содержимое может включать «+» (Ctrl+C) — поэтому не запрещаем его,
// ограничиваем только длиной без перевода строки.
const STYLE_RE = /==([^=\n]+?)==|\|\|([^|\n]+?)\|\||\+\+([^\n]+?)\+\+|~([^~\n]+?)~|\^([^^\n]+?)\^/g

function splitTextStyles(value: string): MdNode[] | null {
  if (!/[=+~|^]/.test(value)) return null
  STYLE_RE.lastIndex = 0
  const out: MdNode[] = []
  let last = 0
  let matched = false
  let m: RegExpExecArray | null
  while ((m = STYLE_RE.exec(value))) {
    const [full, mark, spoiler, kbd, sub, sup] = m
    // `~~x~~` не должно давать sub: соседние `~` — это GFM strike.
    if (sub !== undefined && (value[m.index - 1] === '~' || value[m.index + full.length] === '~')) continue
    if (m.index > last) out.push({ type: 'text', value: value.slice(last, m.index) })
    if (mark !== undefined) out.push(inlineNode('mark', mark))
    else if (spoiler !== undefined) out.push(inlineNode('md-spoiler', spoiler))
    else if (kbd !== undefined) out.push(inlineNode('kbd', kbd))
    else if (sub !== undefined) out.push(inlineNode('sub', sub))
    else if (sup !== undefined) out.push(inlineNode('sup', sup))
    last = m.index + full.length
    matched = true
  }
  if (!matched) return null
  if (last < value.length) out.push({ type: 'text', value: value.slice(last) })
  return out
}

export function remarkTextStyles() {
  return (tree: MdNode) => {
    mapTextNodes(tree, splitTextStyles)
  }
}

// ── 2. Предпросмотр цветов ────────────────────────────────────────────────
const HEX_RE = /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const COLOR_RE = /(?<![\w&/])(#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d{1,3}[\s,]{1,2}\d{1,3}[\s,]{1,2}\d{1,3}(?:[\s,/]+[\d.]+%?)?\s*\)|hsla?\(\s*[\d.]+(?:deg)?[\s,]{1,2}[\d.]+%[\s,]{1,2}[\d.]+%(?:[\s,/]+[\d.]+%?)?\s*\))/g

/** Возвращает CSS-строку цвета, если токен валиден, иначе null. */
export function normalizeCssColor(raw: string): string | null {
  const v = raw.trim()
  if (v.startsWith('#')) return HEX_RE.test(v) ? v : null
  if (/^rgba?\(/i.test(v) || /^hsla?\(/i.test(v)) return v
  return null
}

function splitColors(value: string): MdNode[] | null {
  if (!value.includes('#') && !/rgba?\(|hsla?\(/i.test(value)) return null
  COLOR_RE.lastIndex = 0
  const out: MdNode[] = []
  let last = 0
  let matched = false
  let m: RegExpExecArray | null
  while ((m = COLOR_RE.exec(value))) {
    const raw = m[0]
    if (!normalizeCssColor(raw)) continue
    if (m.index > last) out.push({ type: 'text', value: value.slice(last, m.index) })
    out.push(inlineNode('md-color', raw, { 'data-md-color': raw }))
    last = m.index + raw.length
    matched = true
  }
  if (!matched) return null
  if (last < value.length) out.push({ type: 'text', value: value.slice(last) })
  return out
}

export function remarkColorSwatches() {
  return (tree: MdNode) => {
    mapTextNodes(tree, splitColors)
  }
}

// ── 3. Якоря заголовков ───────────────────────────────────────────────────
export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~^|]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60)
}

export function remarkHeadingAnchors() {
  return (tree: MdNode) => {
    walkAll(tree, (node) => {
      if (node.type !== 'heading' || !Array.isArray(node.children)) return
      const text = plainText(node).trim()
      if (!text) return
      hProps(node, { 'data-md-anchor': slugifyHeading(text) })
    })
  }
}

// ── 4. Галерея подряд идущих изображений ──────────────────────────────────
function imagesOnly(paragraph: MdNode): MdNode[] | null {
  if (!Array.isArray(paragraph.children)) return null
  const imgs: MdNode[] = []
  for (const child of paragraph.children) {
    if (child.type === 'image') { imgs.push(child); continue }
    if (child.type === 'text' && !child.value?.trim()) continue
    if (child.type === 'break') continue
    return null
  }
  return imgs.length > 0 ? imgs : null
}

export function remarkMediaGallery() {
  return (tree: MdNode) => {
    if (!Array.isArray(tree.children)) return
    const out: MdNode[] = []
    let run: MdNode[] = []

    const flush = () => {
      if (run.length >= 2) {
        out.push({ type: 'paragraph', data: { hName: 'md-gallery' }, children: run })
      } else if (run.length === 1) {
        out.push(run[0])
      }
      run = []
    }

    for (const node of tree.children) {
      const imgs = node.type === 'paragraph' ? imagesOnly(node) : null
      if (imgs) {
        run.push(...imgs)
        continue
      }
      flush()
      out.push(node)
    }
    flush()
    tree.children = out
  }
}

// ── 5. Список источников в конце сообщения ────────────────────────────────
export interface SourceEntry {
  url: string
  title: string
  host: string
}

export function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '')
  } catch {
    return ''
  }
}

export const MAX_SOURCES = 30

export function remarkSourcesList() {
  return (tree: MdNode) => {
    if (!Array.isArray(tree.children)) return
    const items: SourceEntry[] = []
    const seen = new Set<string>()
    walkAll(tree, (node) => {
      if (node.type !== 'link' || typeof node.url !== 'string') return
      if (!/^https?:\/\//i.test(node.url)) return
      const key = node.url.replace(/#.*$/, '').replace(/\/$/, '')
      if (seen.has(key)) return
      seen.add(key)
      const host = hostOfUrl(node.url)
      if (!host) return
      const rawTitle = plainText(node).trim()
      const title = rawTitle && rawTitle !== node.url ? rawTitle : ''
      items.push({ url: node.url, title, host })
    })
    if (items.length === 0) return
    tree.children.push({
      type: 'paragraph',
      data: {
        hName: 'md-sources',
        hProperties: { 'data-md-sources': JSON.stringify(items.slice(0, MAX_SOURCES)) },
      },
      children: [],
    })
  }
}

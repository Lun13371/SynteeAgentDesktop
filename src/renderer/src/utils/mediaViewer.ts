// ── Единая точка открытия медиа во встроенном просмотрщике ────────────────
//
// Позволяет из любой карточки/ссылки/сообщения открыть картинку, видео или
// аудио в правой панели (просмотр агента), не открывая внешние окна.
// Храним только путь/URL — никакого base64 в состоянии.

import type { MediaViewItem } from '../store/ui.store'
import { useUIStore } from '../store/ui.store'
import { mediaKindFromMime, mediaKindFromPath, extOfPathOrUrl, type PreviewMediaKind } from '../../../shared/mediaPreview'
import { toFileUrl } from './openFilePath'

/** Человекочитаемый размер файла: 2.4 MB, 640 KB, 812 B. */
export function formatBytes(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

function basename(ref: string): string {
  const clean = ref.split(/[?#]/, 1)[0] ?? ''
  const last = clean.split(/[\\/]/).pop() ?? ''
  try { return decodeURIComponent(last) || ref } catch { return last || ref }
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/** file:// URL → локальный путь (Windows: /C:/… → C:/…). */
export function fileUrlToPath(url: string): string | undefined {
  if (!/^file:\/\//i.test(url)) return undefined
  let rest = url.replace(/^file:\/\//i, '')
  // file://localhost/C:/... → /C:/...
  if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length)
  rest = safeDecode(rest)
  // file:///C:/dir/file.png → C:/dir/file.png
  if (/^\/[a-zA-Z]:/.test(rest)) rest = rest.slice(1)
  // UNC: file://server/share → //server/share
  if (!/^[a-zA-Z]:/.test(rest) && rest.startsWith('/') && !rest.startsWith('//')) {
    // unix-абсолютный путь оставляем как есть
  }
  return rest
}

/** src для хранения: путь → file://, готовые схемы не трогаем. */
export function toMediaSrc(ref: string): string {
  const v = ref.trim()
  if (/^(file|https?|data|blob):/i.test(v)) return v
  if (/^file-path:\/\//i.test(v)) return toFileUrl(safeDecode(v.replace(/^file-path:\/\//i, '')))
  return toFileUrl(v)
}

/** Локальный путь из сохранённого значения tool-результата (путь или URL). */
export function storedMediaPath(value: string): string | undefined {
  const v = value.trim()
  if (!v) return undefined
  if (/^file:\/\//i.test(v)) return fileUrlToPath(v)
  if (/^(https?|data|blob):/i.test(v)) return undefined
  return v
}

/** src из сохранённого значения: может быть путём, file://, https:// или data:. */
export function storedMediaSrc(value: string): string {
  return toMediaSrc(value)
}

interface ResolveOpts {
  /** Подсказка типа, если расширение не распознано (например из MIME). */
  kind?: PreviewMediaKind
  mime?: string
  /** Явное имя (для подписи карточки). */
  name?: string
}

/**
 * Разбирает ссылку/путь в элемент просмотрщика. Возвращает null, если ссылка
 * не похожа на локальный или сетевой медиа-файл (обычные сайты и документы).
 */
export function resolveMediaRef(raw: string, workdir?: string, opts: ResolveOpts = {}): MediaViewItem | null {
  let ref = raw.trim().replace(/^<|>$/g, '')
  if (!ref) return null

  const kindFromHint = opts.kind ?? mediaKindFromMime(opts.mime)

  // file-path:// (пути из remarkFilePaths)
  if (/^file-path:\/\//i.test(ref)) ref = safeDecode(ref.replace(/^file-path:\/\//i, ''))

  // data: URL
  if (/^data:/i.test(ref)) {
    const mimeMatch = ref.match(/^data:([^;,]+)/i)
    const kind = kindFromHint ?? mediaKindFromMime(mimeMatch?.[1])
    if (!kind) return null
    return { src: ref, kind, name: opts.name ?? `${kind}-${Date.now()}`, mime: mimeMatch?.[1] }
  }

  // http(s): только если расширение явно медиа (или задан hint)
  if (/^https?:\/\//i.test(ref)) {
    const kind = mediaKindFromPath(ref) ?? kindFromHint
    if (!kind) return null
    return { src: ref, kind, name: opts.name ?? basename(ref), mime: opts.mime }
  }

  // file:// → локальный путь
  if (/^file:\/\//i.test(ref)) {
    const path = fileUrlToPath(ref)
    if (!path) return null
    const kind = mediaKindFromPath(path) ?? kindFromHint
    if (!kind) return null
    return { src: toFileUrl(path), kind, name: opts.name ?? basename(path), path, mime: opts.mime }
  }

  // blob: (например из drag&drop) — без расширения, только по hint
  if (/^blob:/i.test(ref)) {
    if (!kindFromHint) return null
    return { src: ref, kind: kindFromHint, name: opts.name ?? kindFromHint, mime: opts.mime }
  }

  // Игнорируем прочие схемы (mailto:, syntee://, tel: и т.п.), но не путаем
  // их с виндовым диском C:\ / C:/.
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(ref) && !/^[a-zA-Z]:[\\/]/.test(ref)) return null

  // Локальный путь (абсолютный или относительный от workdir)
  const kind = mediaKindFromPath(ref) ?? kindFromHint
  if (!kind) return null
  let path = ref
  const isAbs = /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('/') || path.startsWith('\\\\')
  if (!isAbs) {
    if (!workdir) return null
    const sep = workdir.includes('\\') ? '\\' : '/'
    path = `${workdir.replace(/[\\/]+$/, '')}${sep}${path.replace(/^\.?[\\/]/, '')}`
  }
  return { src: toFileUrl(path), kind, name: opts.name ?? basename(path), path, mime: opts.mime }
}

/** Открыть медиа в правой панели (просмотр агента). Панель сама откроется. */
export function openMediaViewer(item: MediaViewItem): void {
  const ui = useUIStore.getState()
  ui.setMediaView(item)
  if (!ui.agentPanelOpen) {
    ui.setAgentPanelOpen(true)
    void window.syntee.settings.set('agentPanelOpen', true)
  }
}

export function closeMediaViewer(): void {
  useUIStore.getState().setMediaView(null)
}

/** Удобный шорткат: открыть по ссылке/пути, если это медиа. */
export function openMediaRef(raw: string, workdir?: string, opts?: ResolveOpts): boolean {
  const item = resolveMediaRef(raw, workdir, opts)
  if (!item) return false
  openMediaViewer(item)
  return true
}

/** Расширение/имя для подписи — «MP4», «PNG». */
export function mediaExtLabel(ref: string): string {
  return extOfPathOrUrl(ref).toUpperCase()
}

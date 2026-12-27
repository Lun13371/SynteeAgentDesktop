// ── Общие определения медиа-типов для чата и карточек инструментов ────────
//
// Единый источник истины для распознавания image/video/audio по пути,
// имени файла или MIME. Используется и в main/core (Agent), и в renderer
// (картинки/видео/аудио в сообщениях, карточках тулов, просмотрщике).

export type PreviewMediaKind = 'image' | 'video' | 'audio'

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif', 'apng']
const VIDEO_EXTENSIONS = ['mp4', 'webm', 'mov', 'm4v', 'avi', 'mkv', 'ogv', 'mpg', 'mpeg']
const AUDIO_EXTENSIONS = ['mp3', 'wav', 'flac', 'ogg', 'oga', 'aac', 'm4a', 'aiff', 'aif', 'opus']

export const IMAGE_EXT_RE = new RegExp(`\\.(${IMAGE_EXTENSIONS.join('|')})$`, 'i')
export const VIDEO_EXT_RE = new RegExp(`\\.(${VIDEO_EXTENSIONS.join('|')})$`, 'i')
export const AUDIO_EXT_RE = new RegExp(`\\.(${AUDIO_EXTENSIONS.join('|')})$`, 'i')
/** Любой медиа-файл, который умеет показывать встроенный просмотрщик. */
export const PREVIEW_MEDIA_EXT_RE = new RegExp(
  `\\.(${[...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS].join('|')})$`, 'i',
)

/** Отбросить query/hash и вернуть расширение (нижний регистр, без точки). */
export function extOfPathOrUrl(ref: string): string {
  const clean = ref.split(/[?#]/, 1)[0] ?? ''
  const last = clean.split(/[\\/]/).pop() ?? ''
  const dot = last.lastIndexOf('.')
  if (dot <= 0 || dot === last.length - 1) return ''
  return last.slice(dot + 1).toLowerCase()
}

export function mediaKindFromPath(ref: string): PreviewMediaKind | null {
  if (!ref) return null
  if (IMAGE_EXT_RE.test(ref)) return 'image'
  if (AUDIO_EXT_RE.test(ref)) return 'audio'
  if (VIDEO_EXT_RE.test(ref)) return 'video'
  // ref мог быть с query/hash — проверяем расширение по очищенному пути
  const ext = extOfPathOrUrl(ref)
  if (!ext) return null
  if (IMAGE_EXTENSIONS.includes(ext)) return 'image'
  if (AUDIO_EXTENSIONS.includes(ext)) return 'audio'
  if (VIDEO_EXTENSIONS.includes(ext)) return 'video'
  return null
}

export function mediaKindFromMime(mime?: string | null): PreviewMediaKind | null {
  if (!mime) return null
  const m = mime.toLowerCase()
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  return null
}

/** Есть ли в строке (тексте, имени, пути) признаки медиа-файла. */
export function isPreviewMediaRef(ref: string): boolean {
  const base = ref.split(/[?#]/, 1)[0] ?? ''
  return PREVIEW_MEDIA_EXT_RE.test(base)
}

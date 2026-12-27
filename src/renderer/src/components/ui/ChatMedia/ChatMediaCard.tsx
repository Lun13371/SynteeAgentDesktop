// ── ChatMediaCard: единая карточка медиа для чата и карточек тулов ────────
//
// Показывает изображение / видео-превью / аудио-чип. Клик открывает медиа в
// правой панели (просмотр агента). Тяжёлые элементы (<img>, <video>)
// монтируются только при приближении к вьюпорту (IntersectionObserver), а
// аудио вообще не создаёт <audio> в потоке — плеер живёт только в просмотрщике.

import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { PreviewMediaKind } from '../../../../../shared/mediaPreview'
import type { MediaViewItem } from '../../../store/ui.store'
import { openMediaViewer, storedMediaPath, toMediaSrc } from '../../../utils/mediaViewer'
import './ChatMediaCard.css'

/** Mount-once-in-view: true, когда элемент хотя бы раз попал в (расширенный) вьюпорт. */
export function useInViewOnce<T extends Element>(rootMargin = '400px'): [(el: T | null) => void, boolean] {
  const [el, setEl] = useState<T | null>(null)
  const [seen, setSeen] = useState(false)

  useEffect(() => {
    if (seen || !el) return
    if (typeof IntersectionObserver === 'undefined') {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- fallback без IO
      setSeen(true)
      return
    }
    const io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
        setSeen(true)
        io.disconnect()
      }
    }, { rootMargin })
    io.observe(el)
    return () => io.disconnect()
  }, [el, seen, rootMargin])

  const setRef = useCallback((node: T | null) => setEl(node), [])
  return [setRef, seen]
}

/**
 * Живая видимость элемента (не одноразовая): нужна для <video>, чтобы
 * поставить превью на паузу, когда карточка ушла из вьюпорта (экономия
 * декодера/памяти на длинных лентах). Смены состояния — только на границе
 * пересечения, не на каждый кадр.
 */
export function useInViewLive<T extends Element>(rootMargin = '300px'): [(el: T | null) => void, boolean] {
  const [el, setEl] = useState<T | null>(null)
  const [inView, setInView] = useState(false)

  useEffect(() => {
    if (!el) return
    if (typeof IntersectionObserver === 'undefined') {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- fallback без IO
      setInView(true)
      return
    }
    const io = new IntersectionObserver(entries => {
      const entry = entries[entries.length - 1]
      if (entry) setInView(entry.isIntersecting)
    }, { rootMargin })
    io.observe(el)
    return () => io.disconnect()
  }, [el, rootMargin])

  const setRef = useCallback((node: T | null) => setEl(node), [])
  return [setRef, inView]
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  const total = Math.floor(seconds)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${s.toString().padStart(2, '0')}`
}

const IconExpand = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15 3h6v6" /><path d="M10 14L21 3" />
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
  </svg>
)

const IconExternal = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="10" /><line x1="2" y1="12" x2="22" y2="12" />
    <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
  </svg>
)

export interface ChatMediaCardProps {
  /** Готовый src (file://, https://, data:, blob:). */
  src: string
  kind: PreviewMediaKind
  name?: string
  /** Локальный путь (для «Открыть в системе» и копирования пути). */
  path?: string
  size?: number
  mime?: string
  /** 'chat' — в сообщении, 'tool' — в раскрытой карточке инструмента. */
  variant?: 'chat' | 'tool'
  /** Заголовок над карточкой (например «Результат»). */
  label?: string
  /** Галерея сообщения/инструмента (навигация стрелками в просмотрщике). */
  gallery?: MediaViewItem[]
  galleryIndex?: number
}

const ChatMediaCard = memo(function ChatMediaCard({
  src, kind, name, path, size, mime, variant = 'chat', label, gallery, galleryIndex,
}: ChatMediaCardProps) {
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(false)
  const [duration, setDuration] = useState(0)
  const [setStage, visible] = useInViewOnce<HTMLDivElement>('400px')
  // Видео: превью-кадр ставится на паузу, когда карточка уходит из вьюпорта.
  const [setVideoStage, videoInView] = useInViewLive<HTMLDivElement>('300px')
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const stageRefSetter = useCallback((node: HTMLDivElement | null) => {
    setStage(node)
    setVideoStage(node)
  }, [setStage, setVideoStage])

  useEffect(() => {
    if (kind !== 'video') return
    const el = videoRef.current
    if (el && !videoInView && !el.paused) el.pause()
  }, [kind, videoInView])

  const resolvedPath = path ?? storedMediaPath(src)
  const displayName = name || (resolvedPath ? resolvedPath.split(/[\\/]/).pop() : undefined) || kind
  const mediaSrc = toMediaSrc(src)

  const handleOpen = useCallback((e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    const item: MediaViewItem = { src: mediaSrc, kind, name: displayName, path: resolvedPath, size, mime }
    openMediaViewer(gallery?.length ? { ...item, gallery, index: galleryIndex ?? 0 } : item)
  }, [mediaSrc, kind, displayName, resolvedPath, size, mime, gallery, galleryIndex])

  const handleExternal = useCallback((e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    if (resolvedPath) void window.syntee.shell.openPath(resolvedPath)
    else if (/^https?:/i.test(mediaSrc)) window.open(mediaSrc, '_blank', 'noopener,noreferrer')
  }, [resolvedPath, mediaSrc])

  if (error) {
    return (
      <div className={`cmc cmc--${variant} cmc--error`} title={resolvedPath ?? mediaSrc}>
        <div className="cmc-error-inner">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
            <circle cx="8.5" cy="8.5" r="1.5" /><path d="M21 15l-5-5L5 21" />
          </svg>
          <span className="cmc-error-text">{displayName}</span>
          <div className="cmc-error-actions">
            <button type="button" className="cmc-btn" onClick={handleOpen}>Открыть в просмотрщике</button>
            {(resolvedPath || /^https?:/i.test(mediaSrc)) && (
              <button type="button" className="cmc-btn" onClick={handleExternal}>Системное приложение</button>
            )}
          </div>
        </div>
      </div>
    )
  }

  if (kind === 'audio') {
    return (
      <div className={`cmc cmc--${variant} cmc--audio`} role="button" tabIndex={0}
        onClick={handleOpen}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleOpen(e as unknown as React.MouseEvent) } }}
        title={resolvedPath ?? mediaSrc}
      >
        <span className="cmc-audio-icon" aria-hidden>♫</span>
        <span className="cmc-audio-text">
          <span className="cmc-audio-name">{displayName}</span>
          <span className="cmc-audio-hint">Аудио · нажмите, чтобы открыть плеер</span>
        </span>
        <span className="cmc-actions" onClick={e => e.stopPropagation()}>
          <button type="button" className="cmc-action-btn" onClick={handleOpen} title="Открыть в просмотрщике">{IconExpand}</button>
          {(resolvedPath || /^https?:/i.test(mediaSrc)) && (
            <button type="button" className="cmc-action-btn" onClick={handleExternal} title="Открыть в системе">{IconExternal}</button>
          )}
        </span>
      </div>
    )
  }

  // image / video
  return (
    <figure className={`cmc cmc--${variant} cmc--${kind}`}>
      {label && <figcaption className="cmc-label">{label}</figcaption>}
      <div
        className={`cmc-stage cmc-stage--${kind}${loaded ? ' cmc-stage--loaded' : ''}`}
        ref={stageRefSetter}
        role="button"
        tabIndex={0}
        onClick={kind === 'video' ? handleOpen : undefined}
        onKeyDown={e => { if (kind === 'video' && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handleOpen(e as unknown as React.MouseEvent) } }}
        title={displayName}
      >
        {!loaded && <div className="cmc-skeleton" aria-hidden />}

        {visible && kind === 'image' && (
          <img
            src={mediaSrc}
            alt={name || displayName}
            className={`cmc-img${loaded ? ' cmc-img--loaded' : ''}`}
            loading="lazy"
            decoding="async"
            draggable={false}
            onClick={handleOpen}
            onLoad={() => setLoaded(true)}
            onError={() => setError(true)}
          />
        )}

        {visible && kind === 'video' && (
          <>
            <video
              ref={videoRef}
              src={mediaSrc}
              className={`cmc-video${loaded ? ' cmc-video--loaded' : ''}`}
              muted
              playsInline
              preload="metadata"
              onLoadedData={() => setLoaded(true)}
              onLoadedMetadata={e => setDuration(e.currentTarget.duration)}
              onError={() => setError(true)}
            />
            <span className="cmc-play" aria-hidden>
              <svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
            </span>
            {duration > 0 && <span className="cmc-duration">{formatTime(duration)}</span>}
          </>
        )}

        {kind === 'video' && (
          <span className="cmc-actions" onClick={e => e.stopPropagation()}>
            <button type="button" className="cmc-action-btn" onClick={handleOpen} title="Открыть в просмотрщике">{IconExpand}</button>
            {(resolvedPath || /^https?:/i.test(mediaSrc)) && (
              <button type="button" className="cmc-action-btn" onClick={handleExternal} title="Открыть в системе">{IconExternal}</button>
            )}
          </span>
        )}

        {kind === 'image' && (
          <span className="cmc-actions cmc-actions--image" onClick={e => e.stopPropagation()}>
            <button type="button" className="cmc-action-btn" onClick={handleOpen} title="Открыть в просмотрщике">{IconExpand}</button>
            {(resolvedPath || /^https?:/i.test(mediaSrc)) && (
              <button type="button" className="cmc-action-btn" onClick={handleExternal} title="Открыть в системе">{IconExternal}</button>
            )}
          </span>
        )}
      </div>
      {kind === 'video' && (
        <figcaption className="cmc-caption">
          <span className="cmc-caption-icon">▶</span>
          <span className="cmc-caption-name">{displayName}</span>
          <span className="cmc-caption-open">открыть</span>
        </figcaption>
      )}
    </figure>
  )
})

export default ChatMediaCard

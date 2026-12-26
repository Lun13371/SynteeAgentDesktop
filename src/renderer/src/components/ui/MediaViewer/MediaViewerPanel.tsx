// ── MediaViewerPanel: встроенный просмотр изображений/видео/аудио ──────────
//
// Открывается в правой панели (просмотр агента) по клику на медиа в чате
// или в раскрытой карточке инструмента. Держит только один активный плеер —
// при закрытии/смене файла останавливает воспроизведение и освобождает ресурс.
//
// Галерея: если item.gallery задан (сетка изображений сообщения/инструмента),
// показываем счётчик, стрелки ‹ ›, миниатюры и листаем с клавиатуры (←/→).

import { useCallback, useEffect, useRef, useState } from 'react'
import type { MediaViewItem } from '../../../store/ui.store'
import { closeMediaViewer, formatBytes, mediaExtLabel } from '../../../utils/mediaViewer'
import { copyToClipboard } from '../../../utils/clipboard'
import './MediaViewer.css'

const KIND_LABEL: Record<MediaViewItem['kind'], string> = {
  image: 'Изображение',
  video: 'Видео',
  audio: 'Аудио',
}

const MIN_ZOOM = 0.2
const MAX_ZOOM = 8

// ── Сцена: монтируется с key={item.src} — зум/панорама/ошибка сбрасываются
// сами при смене файла (без setState в эффектах) и плеер освобождается.
function ViewerStage({ item }: { item: MediaViewItem }) {
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const [mediaError, setMediaError] = useState(false)
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const panStart = useRef({ x: 0, y: 0 })
  const mediaRef = useRef<HTMLMediaElement | null>(null)

  // Остановить воспроизведение и освободить декодер при размонтировании/смене
  useEffect(() => {
    const el = mediaRef.current
    return () => {
      if (el && typeof el.pause === 'function') {
        el.pause()
        el.removeAttribute('src')
        el.load()
      }
    }
  }, [])

  const resetZoom = useCallback(() => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }, [])

  const zoomBy = useCallback((delta: number) => {
    setZoom(z => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, +(z + delta).toFixed(3))))
  }, [])

  const onWheel = useCallback((e: React.WheelEvent) => {
    e.preventDefault()
    zoomBy(e.deltaY > 0 ? -0.12 : 0.12)
  }, [zoomBy])

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    if (zoom <= 1) return
    e.preventDefault()
    setPanning(true)
    panStart.current = { x: e.clientX - pan.x, y: e.clientY - pan.y }
  }, [zoom, pan])

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    if (!panning) return
    setPan({ x: e.clientX - panStart.current.x, y: e.clientY - panStart.current.y })
  }, [panning])

  const onPointerUp = useCallback(() => setPanning(false), [])

  const openExternal = useCallback(() => {
    if (item.path) void window.syntee.shell.openPath(item.path)
    else if (/^https?:/i.test(item.src)) window.open(item.src, '_blank', 'noopener,noreferrer')
  }, [item.path, item.src])

  const canOpenExternal = !!item.path || /^https?:/i.test(item.src)

  return (
    <>
      {item.kind === 'image' && (
        <div className="mv-image-toolbar">
          <button className="mv-btn" onClick={() => zoomBy(-0.2)} title="Уменьшить">−</button>
          <button className="mv-btn mv-zoom" onClick={resetZoom} title="Сбросить масштаб (100%)">
            {Math.round(zoom * 100)}%
          </button>
          <button className="mv-btn" onClick={() => zoomBy(0.2)} title="Увеличить">+</button>
          {natural && <span className="mv-toolbar-dims">{natural.w}×{natural.h}</span>}
          <span className="mv-toolbar-hint">Колесо — масштаб, перетаскивание — панорама</span>
        </div>
      )}

      <div className="mv-body" data-kind={item.kind}>
        {item.kind === 'image' && (
          <div className="mv-image-stage">
            <img
              src={item.src}
              alt={item.name}
              className="mv-image"
              draggable={false}
              style={{
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                cursor: zoom > 1 ? (panning ? 'grabbing' : 'grab') : 'default',
              }}
              onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
              onError={() => setMediaError(true)}
              onWheel={onWheel}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onPointerLeave={onPointerUp}
              onDoubleClick={() => (zoom === 1 ? setZoom(2) : resetZoom())}
            />
          </div>
        )}

        {item.kind === 'video' && (
          <div className="mv-video-stage">
            <video
              ref={(el) => { mediaRef.current = el }}
              src={item.src}
              className="mv-video"
              controls
              preload="metadata"
              playsInline
              onError={() => setMediaError(true)}
            />
          </div>
        )}

        {item.kind === 'audio' && (
          <div className="mv-audio-stage">
            <div className="mv-audio-art" aria-hidden>
              <svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 18V5l12-2v13" />
                <circle cx="6" cy="18" r="3" />
                <circle cx="18" cy="16" r="3" />
              </svg>
            </div>
            <div className="mv-audio-name">{item.name}</div>
            <audio
              ref={(el) => { mediaRef.current = el }}
              src={item.src}
              className="mv-audio"
              controls
              preload="metadata"
              onError={() => setMediaError(true)}
            />
          </div>
        )}

        {mediaError && (
          <div className="mv-error">
            <div className="mv-error-title">Не удалось открыть медиа встроенным просмотрщиком</div>
            <div className="mv-error-hint">
              Формат может не поддерживаться встроенным плеером (например, MKV/AVI или нестандартный кодек).
              {canOpenExternal ? ' Откройте файл системным приложением.' : ''}
            </div>
            {canOpenExternal && (
              <button className="mv-btn mv-btn--primary" onClick={openExternal}>Открыть в системе</button>
            )}
          </div>
        )}
      </div>
    </>
  )
}

export default function MediaViewerPanel({ item }: { item: MediaViewItem }) {
  const gallery = item.gallery && item.gallery.length > 1 ? item.gallery : null
  const [index, setIndex] = useState(() => {
    if (!item.gallery || item.gallery.length === 0) return 0
    return Math.min(Math.max(item.index ?? 0, 0), item.gallery.length - 1)
  })
  const [copied, setCopied] = useState(false)
  const current = gallery ? (gallery[index] ?? item) : item

  const go = useCallback((delta: number) => {
    if (!gallery) return
    setIndex(i => (i + delta + gallery.length) % gallery.length)
  }, [gallery])

  // Клавиатура: Esc — закрыть, ←/→ — листать галерею
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { closeMediaViewer(); return }
      if (!gallery) return
      if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1) }
      else if (e.key === 'ArrowRight') { e.preventDefault(); go(1) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [gallery, go])

  const handleCopyPath = useCallback(() => {
    const value = current.path ?? current.src
    void copyToClipboard(value).then(ok => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }, [current.path, current.src])

  const handleOpenExternal = useCallback(() => {
    if (current.path) void window.syntee.shell.openPath(current.path)
    else if (/^https?:/i.test(current.src)) window.open(current.src, '_blank', 'noopener,noreferrer')
  }, [current.path, current.src])

  const canOpenExternal = !!current.path || /^https?:/i.test(current.src)
  const ext = mediaExtLabel(current.path ?? current.src)
  const sizeLabel = formatBytes(current.size)
  const metaParts = [ext, sizeLabel].filter(Boolean)

  return (
    <div className="mv-root">
      <div className="mv-head">
        <span className={`mv-kind mv-kind--${current.kind}`} aria-hidden>
          {current.kind === 'video' ? '▶' : current.kind === 'audio' ? '♫' : '▣'}
        </span>
        <div className="mv-head-text">
          <div className="mv-name" title={current.path ?? current.src}>{current.name}</div>
          <div className="mv-meta">
            {KIND_LABEL[current.kind]}
            {metaParts.length > 0 && <> · {metaParts.join(' · ')}</>}
            {gallery && <> · {index + 1} / {gallery.length}</>}
          </div>
        </div>
        <div className="mv-head-actions">
          {canOpenExternal && (
            <button className="mv-btn" onClick={handleOpenExternal} title="Открыть в системе">
              Открыть
            </button>
          )}
          <button className="mv-btn" onClick={handleCopyPath} title="Копировать путь">
            {copied ? '✓' : 'Путь'}
          </button>
          <button className="mv-btn mv-btn--icon" onClick={closeMediaViewer} title="Закрыть (Esc)">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>

      <ViewerStage key={current.src} item={current} />

      {gallery && (
        <div className="mv-gallery">
          <button className="mv-gallery-nav" onClick={() => go(-1)} title="Предыдущее (←)" aria-label="Предыдущее">‹</button>
          <div className="mv-gallery-strip">
            {gallery.map((g, i) => (
              <button
                key={`${g.src}-${i}`}
                type="button"
                className={`mv-gallery-thumb${i === index ? ' mv-gallery-thumb--active' : ''}`}
                onClick={() => setIndex(i)}
                title={g.name}
              >
                {g.kind === 'image'
                  ? <img src={g.src} alt={g.name} loading="lazy" decoding="async" draggable={false} />
                  : <span className="mv-gallery-thumb-icon">{g.kind === 'video' ? '▶' : '♫'}</span>}
              </button>
            ))}
          </div>
          <button className="mv-gallery-nav" onClick={() => go(1)} title="Следующее (→)" aria-label="Следующее">›</button>
        </div>
      )}
    </div>
  )
}

import { motion, AnimatePresence } from 'framer-motion'
import type { Attachment, AttachmentKind } from '../../../../../shared/types'
import { whileHoverTiny, whileTapTiny, springHover } from '../../../utils/motionPresets'
import './AttachmentChips.css'

interface AttachmentChipsProps {
  attachments: Attachment[]
  onRemove: (id: string) => void
  /** Кликабельность чипа (превью/открытие файла). Опционально. */
  onPreview?: (attachment: Attachment) => void
  /** Лимит достигнут — показываем warning-чип. */
  maxReached?: boolean
  max?: number
  /** Read-only режим (для отправленных сообщений): скрывает кнопку удаления. */
  readOnly?: boolean
}

// Иконка по типу вложения
function KindIcon({ kind }: { kind: AttachmentKind }): JSX.Element {
  if (kind === 'image') {
    return (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <circle cx="8.5" cy="8.5" r="1.5" />
        <polyline points="21 15 16 10 5 21" />
      </svg>
    )
  }
  if (kind === 'audio' || kind === 'video') {
    return <span aria-label={kind === 'video' ? 'Видео' : 'Аудио'}>{kind === 'video' ? '▶' : '♫'}</span>
  }
  if (kind === 'skill') {
    return (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2l3 7 7 .5-5.5 4.5 1.5 7L12 17l-6 4 1.5-7L2 9.5 9 9z" />
      </svg>
    )
  }
  if (kind === 'command') {
    return (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 17l6-6-6-6" />
        <path d="M12 19h8" />
      </svg>
    )
  }
  if (kind === 'mcp') {
    return (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2" y="2" width="20" height="8" rx="2" />
        <rect x="2" y="14" width="20" height="8" rx="2" />
        <line x1="6" y1="6" x2="6.01" y2="6" />
        <line x1="6" y1="18" x2="6.01" y2="18" />
      </svg>
    )
  }
  if (kind === 'plugin') {
    return (
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z" />
      </svg>
    )
  }
  // file
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  )
}

// Превью для картинок — если есть dataUrl или path
function ImageThumb({ attachment }: { attachment: Attachment }): JSX.Element | null {
  const src = attachment.dataUrl || (attachment.path ? `file://${attachment.path}` : null)
  if (!src) return null
  return <img src={src} alt={attachment.name} className="attachment-chip-thumb" />
}

export default function AttachmentChips({ attachments, onRemove, onPreview, maxReached, max = 10, readOnly = false }: AttachmentChipsProps) {
  if (attachments.length === 0 && !maxReached) return null

  return (
    <div className="attachment-chips">
      <AnimatePresence mode="popLayout">
        {attachments.map(a => (
          <motion.div
            key={a.id}
            className={`attachment-chip attachment-chip--${a.kind}`}
            layout
            initial={{ opacity: 0, scale: 0.7, y: -4 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.7, y: -4 }}
            transition={{ type: 'spring', stiffness: 500, damping: 30 }}
            onClick={() => onPreview?.(a)}
            title={a.relPath || a.path || a.name}
          >
            {a.kind === 'image' && <ImageThumb attachment={a} />}
            {a.kind !== 'image' && (
              <span className="attachment-chip-icon">
                <KindIcon kind={a.kind} />
              </span>
            )}
            <span className="attachment-chip-name">{a.name}</span>
            {!readOnly && (
              <motion.button
                className="attachment-chip-remove"
                onClick={(e) => { e.stopPropagation(); onRemove(a.id) }}
                title="Убрать вложение"
                whileHover={whileHoverTiny}
                whileTap={whileTapTiny}
                transition={springHover}
              >
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </motion.button>
            )}
          </motion.div>
        ))}
      </AnimatePresence>
      {maxReached && !readOnly && (
        <motion.div
          className="attachment-chip attachment-chip--limit"
          initial={{ opacity: 0, scale: 0.7 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.7 }}
          transition={{ type: 'spring', stiffness: 500, damping: 30 }}
        >
          Лимит {max} файлов
        </motion.div>
      )}
    </div>
  )
}

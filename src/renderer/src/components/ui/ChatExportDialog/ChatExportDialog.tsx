import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import AppIcon from '../AppIcon/AppIcon'
import './ChatExportDialog.css'

interface Props {
  title: string
  initialIncludeAttachments: boolean
  onClose: () => void
  onConfirm: (includeAttachments: boolean) => void
}

export default function ChatExportDialog({ title, initialIncludeAttachments, onClose, onConfirm }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const descriptionId = useId()
  const [includeAttachments, setIncludeAttachments] = useState(initialIncludeAttachments)

  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  return createPortal(
    <dialog
      ref={dialogRef}
      className="chat-export-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => { event.preventDefault(); onClose() }}
    >
      <form onSubmit={(event) => { event.preventDefault(); onConfirm(includeAttachments) }}>
        <header className="chat-export-header">
          <span className="chat-export-icon" aria-hidden="true"><AppIcon name="download" size="md" /></span>
          <div>
            <h2 id={titleId}>Экспорт чата</h2>
            <p id={descriptionId} title={title}>{title} · .syntee-chat</p>
          </div>
        </header>
        <label className="chat-export-option">
          <input
            type="checkbox"
            checked={includeAttachments}
            onChange={(event) => setIncludeAttachments(event.target.checked)}
          />
          <span>
            Включить вложения
            <small>Доступные файлы и изображения из переписки. Файлы проекта не копируются.</small>
          </span>
        </label>
        <footer className="chat-export-footer">
          <button type="button" className="chat-export-button" onClick={onClose}>Отмена</button>
          <button type="submit" className="chat-export-button chat-export-button--primary">Сохранить…</button>
        </footer>
      </form>
    </dialog>,
    document.body,
  )
}

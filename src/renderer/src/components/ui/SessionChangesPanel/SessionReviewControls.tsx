import { useEffect, useRef, useState, type ReactNode } from 'react'
import AppIcon, { type IconName } from '../AppIcon/AppIcon'

export function ReviewEmpty({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
  return (
    <div className="session-review__empty">
      <span className="session-review__empty-icon"><AppIcon name={icon} size="md" tone="muted" /></span>
      <strong>{title}</strong>
      {children && <div className="session-review__empty-detail">{children}</div>}
    </div>
  )
}

export function ChangeCounts({ added, deleted }: { added: number; deleted: number }) {
  if (!added && !deleted) return null
  return (
    <span className="session-review__counts" aria-label={`Добавлено строк: ${added}; удалено: ${deleted}`}>
      <span className="session-review__added">{added > 0 && `+${added}`}</span>
      <span className="session-review__deleted">{deleted > 0 && `−${deleted}`}</span>
    </span>
  )
}

export interface ReviewAction {
  label: string
  icon: IconName
  disabled?: boolean
  run: () => void
}

export function ReviewActions({ label, actions }: { label: string; actions: ReviewAction[] }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  return (
    <div
      ref={root}
      className="session-review__actions"
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !open) return
        event.stopPropagation()
        setOpen(false)
        trigger.current?.focus()
      }}
    >
      <button ref={trigger} type="button" className="session-review__icon-button" title={label} aria-label={label} aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <AppIcon name="moreHorizontal" size="sm" />
      </button>
      {open && (
        <div className="session-review__action-menu" role="group" aria-label={label}>
          {actions.map(action => (
            <button key={action.label} type="button" disabled={action.disabled} onClick={() => { setOpen(false); action.run() }}>
              <AppIcon name={action.icon} size="sm" /> {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'framer-motion'
import type { Project } from '../../../../../shared/types'
import AppIcon, { type IconName } from '../AppIcon/AppIcon'
import { useToast } from '../Toast/Toast'
import { whileHoverTiny, whileTapTiny, springHover } from '../../../utils/motionPresets'
import {
  chatTransferApi,
  errorMessage,
  type ChatImportPreview,
  type ChatImportResult,
  type ChatImportTarget,
} from '../../../utils/chatTransferApi'
import './ChatImportDialog.css'

type TargetChoice = 'none' | 'project' | 'folder' | 'newFolder'

interface Props {
  /** Разобранный файл .syntee-chat. null — модалка закрыта. */
  preview: ChatImportPreview | null
  projects: Project[]
  /** Закрытие без импорта (превью в main будет сброшено). */
  onClose: () => void
  /** Импорт завершён: main уже создал чат/проект. */
  onImported: (result: ChatImportResult) => void
}

/** «1 сообщение / 2 сообщения / 5 сообщений» */
function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = Math.abs(n) % 10
  const mod100 = Math.abs(n) % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few
  return many
}

function sameProjectName(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/**
 * Импорт переносимого чата (.syntee-chat): превью файла + выбор места.
 *
 * Импорт НИКОГДА не привязывается к проекту автоматически: проект из файла
 * показывается только как подсказка (совпадение по имени), выбор делает
 * пользователь. Файлы проекта (код, .git, вложения) переносом не покрываются.
 */
export default function ChatImportDialog({ preview, ...rest }: Props) {
  // Портал в body: сайдбар — узкая панель с overflow/своим stacking context,
  // поэтому оверлей внутри него обрезался бы в rail-режиме и не перекрывал
  // рабочую область. Портал заодно вынимает модалку из-под transform'ов
  // родителей (framer-motion), которые ломают position: fixed.
  return createPortal(
    <AnimatePresence>
      {/* key по токену: новый файл = чистое состояние выбора без сброса в effect. */}
      {preview && <ImportDialogContent key={preview.token} preview={preview} {...rest} />}
    </AnimatePresence>,
    document.body,
  )
}

function ImportDialogContent({ preview, projects, onClose, onImported }: Props & { preview: ChatImportPreview }) {
  const [choice, setChoice] = useState<TargetChoice>('none')
  const [projectId, setProjectId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const token = preview.token

  const suggestedProjectId = useMemo(() => {
    const srcName = preview.projectName
    if (!srcName) return null
    return projects.find(p => sameProjectName(p.name, srcName))?.id ?? null
  }, [preview.projectName, projects])

  const canImport = !busy && (choice !== 'project' || !!projectId)

  /** Закрытие = отмена: гасим временный токен превью в main. */
  const handleCancel = useCallback(() => {
    if (busy) return
    onClose()
    void chatTransferApi().discardPortableImport(token).catch(() => { /* токен мог уже истечь */ })
  }, [busy, onClose, token])

  // Фокус при открытии: уводим его внутрь модалки и запоминаем источник,
  // чтобы вернуть после закрытия. Иначе фокус остаётся на элементе под
  // оверлеем (в rail — на пункте меню, который к этому моменту размонтирован),
  // и первый же Tab уходит в невидимый UI.
  useEffect(() => {
    const previous = document.activeElement
    dialogRef.current?.focus()
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  // Escape работает как крестик (с отменой токена); Tab заперт внутри
  // модалки — оверлей визуально перекрывает приложение, но DOM-порядок
  // таба это не учитывает.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        handleCancel()
        return
      }
      if (e.key !== 'Tab') return
      const root = dialogRef.current
      if (!root) return
      const focusables = Array.from(root.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
      ))
      if (focusables.length === 0) {
        e.preventDefault()
        root.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      // Фокус на самой модалке (tabIndex=-1) или вне её — заводим внутрь.
      if (!(active instanceof HTMLElement) || !root.contains(active) || active === root) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
        return
      }
      if (!e.shiftKey && active === last) {
        e.preventDefault()
        first.focus()
      } else if (e.shiftKey && active === first) {
        e.preventDefault()
        last.focus()
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [handleCancel])

  const handleImport = async () => {
    if (!canImport) return
    const target: ChatImportTarget =
      choice === 'project' && projectId
        ? { kind: 'project', projectId }
        : choice === 'folder'
          ? { kind: 'folder' }
          : choice === 'newFolder'
            ? { kind: 'newFolder' }
            : { kind: 'none' }

    setBusy(true)
    setError(null)
    try {
      const result = await chatTransferApi().importPortable(token, target)
      if (!result) {
        // Отменён нативный диалог выбора папки — модалка остаётся открытой.
        useToast.getState().add('Импорт отменён', 'info')
        return
      }
      onClose()
      onImported(result)
    } catch (e) {
      setError(errorMessage(e, 'Не удалось импортировать чат'))
    } finally {
      setBusy(false)
    }
  }

  const messageCount = preview.messageCount
  // Два независимых счётчика: файлы-вложения и raster-изображения агента
  // (generated-images / tool-history / §steer) живут в разных корнях
  // app-storage и теряются по отдельности — показываем оба.
  const missingAttachments = preview.missingAttachmentCount
  const missingImages = preview.missingImageCount ?? 0

  return (
    <motion.div
      className="chat-import-overlay"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={handleCancel}
    >
      <motion.div
        ref={dialogRef}
        tabIndex={-1}
        className="chat-import-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="chat-import-title"
        aria-busy={busy}
        initial={{ opacity: 0, scale: 0.96, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.96, y: 12 }}
        transition={{ type: 'spring', stiffness: 320, damping: 28 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="chat-import-header">
          <span className="chat-import-header-icon">
            <AppIcon name="download" size="md" tone="accent" />
          </span>
          <div className="chat-import-header-text">
            <h2 id="chat-import-title">Импорт чата</h2>
            <p className="chat-import-subtitle">Файл Syntee (.syntee-chat)</p>
          </div>
          <motion.button
            type="button"
            className="chat-import-close"
            onClick={handleCancel}
            disabled={busy}
            aria-label="Закрыть"
            whileHover={whileHoverTiny}
            whileTap={whileTapTiny}
            transition={springHover}
          >
            <AppIcon name="x" size="sm" />
          </motion.button>
        </div>

        <div className="chat-import-body">
          <div className="chat-import-preview">
            <div className="chat-import-preview-title" title={preview.title}>{preview.title}</div>
            <div className="chat-import-meta">
              <span className="chat-import-meta-item">
                <AppIcon name="messageSquare" size="xs" tone="muted" />
                {messageCount} {plural(messageCount, 'сообщение', 'сообщения', 'сообщений')}
              </span>
              <span className="chat-import-meta-item">
                <AppIcon name="folder" size="xs" tone="muted" />
                {preview.projectName ? `Проект: ${preview.projectName}` : 'Без проекта'}
              </span>
              {missingAttachments > 0 && (
                <span className="chat-import-meta-item chat-import-meta-item--warn">
                  <AppIcon name="paperclip" size="xs" />
                  {missingAttachments} {plural(missingAttachments, 'вложение', 'вложения', 'вложений')} без файла
                </span>
              )}
              {missingImages > 0 && (
                <span className="chat-import-meta-item chat-import-meta-item--warn">
                  <AppIcon name="image" size="xs" />
                  {missingImages} {plural(missingImages, 'изображение', 'изображения', 'изображений')} без файла
                </span>
              )}
            </div>
          </div>

          <div className="chat-import-section">
            <div className="chat-import-section-label" id="chat-import-target-label">Куда импортировать</div>
            <div className="chat-import-options" role="radiogroup" aria-labelledby="chat-import-target-label">
              <TargetOption
                id="chat-import-target-none"
                checked={choice === 'none'}
                onSelect={() => setChoice('none')}
                disabled={busy}
                icon="layers"
                title="Без проекта"
                hint="Чат появится в списке «Без проекта»"
              />

              {projects.length > 0 ? (
                <div className="chat-import-projects">
                  {projects.map((p) => (
                    <TargetOption
                      key={p.id}
                      id={`chat-import-target-project-${p.id}`}
                      checked={choice === 'project' && projectId === p.id}
                      onSelect={() => { setChoice('project'); setProjectId(p.id) }}
                      disabled={busy}
                      icon="folder"
                      title={p.name}
                      hint={p.workdir}
                      badge={p.id === suggestedProjectId ? `похоже на «${preview.projectName}»` : undefined}
                    />
                  ))}
                </div>
              ) : (
                <div className="chat-import-empty">Проектов пока нет — импортируйте без проекта или создайте папку.</div>
              )}

              <TargetOption
                id="chat-import-target-folder"
                checked={choice === 'folder'}
                onSelect={() => { setChoice('folder'); setProjectId(null) }}
                disabled={busy}
                icon="folder"
                title="Выбрать папку на компьютере…"
                hint="Существующая папка станет проектом этого чата"
              />
              <TargetOption
                id="chat-import-target-newfolder"
                checked={choice === 'newFolder'}
                onSelect={() => { setChoice('newFolder'); setProjectId(null) }}
                disabled={busy}
                icon="plus"
                title="Создать новую папку…"
                hint="Пустая папка для нового проекта"
              />
            </div>
          </div>

          <div className="chat-import-notes">
            <div className="chat-import-note chat-import-note--warn">
              <AppIcon name="alertTriangle" size="xs" />
              <span>
                Файлы проекта не переносятся: код, .git и содержимое рабочих папок остаются
                на исходном устройстве. В файл попадает только переписка
                {missingAttachments > 0 ? ' и вложения, которые были встроены' : ''}.
              </span>
            </div>
            <div className="chat-import-note">
              <AppIcon name="shield" size="xs" />
              <span>
                Импортируйте файлы только из доверенных источников: текст чата и вложений
                может содержать посторонние инструкции и ссылки.
              </span>
            </div>
          </div>

          {error && (
            <div className="chat-import-error" role="alert">
              <AppIcon name="alertCircle" size="xs" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <div className="chat-import-footer">
          <motion.button
            type="button"
            className="chat-import-btn"
            onClick={handleCancel}
            disabled={busy}
            whileHover={whileHoverTiny}
            whileTap={whileTapTiny}
            transition={springHover}
          >
            Отмена
          </motion.button>
          <motion.button
            type="button"
            className="chat-import-btn chat-import-btn--primary"
            onClick={() => void handleImport()}
            disabled={!canImport}
            whileHover={busy ? undefined : whileHoverTiny}
            whileTap={busy ? undefined : whileTapTiny}
            transition={springHover}
          >
            <AppIcon name={busy ? 'loader' : 'download'} size="sm" animation={busy ? 'spin' : 'none'} />
            {busy ? 'Импортируем…' : 'Импортировать'}
          </motion.button>
        </div>
      </motion.div>
    </motion.div>
  )
}

function TargetOption({ id, checked, onSelect, disabled, icon, title, hint, badge }: {
  id: string
  checked: boolean
  onSelect: () => void
  disabled?: boolean
  icon: IconName
  title: string
  hint?: string
  badge?: string
}) {
  return (
    <label
      htmlFor={id}
      className={[
        'chat-import-option',
        checked ? 'chat-import-option--checked' : '',
        disabled ? 'chat-import-option--disabled' : '',
      ].filter(Boolean).join(' ')}
    >
      <input
        id={id}
        type="radio"
        name="chat-import-target"
        className="chat-import-radio"
        checked={checked}
        onChange={onSelect}
        disabled={disabled}
      />
      <span className="chat-import-option-icon">
        <AppIcon name={icon} size="sm" tone={checked ? 'accent' : 'muted'} />
      </span>
      <span className="chat-import-option-text">
        <span className="chat-import-option-title">
          {title}
          {badge && <span className="chat-import-badge">{badge}</span>}
        </span>
        {hint && <span className="chat-import-option-hint">{hint}</span>}
      </span>
    </label>
  )
}
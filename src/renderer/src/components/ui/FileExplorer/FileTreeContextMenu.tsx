import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import AppIcon from '../AppIcon/AppIcon'
import { getContextMenuPosition, type MenuPos } from '../../../utils/contextMenuPosition'
import { useFileTabsStore } from '../../../store/fileTabs.store'
import { useToast } from '../Toast/Toast'
import { springHover, whileHoverListItem, whileTapListItem } from '../../../utils/motionPresets'
import '../ChatContextMenu/ChatContextMenu.css'

export interface FileTreeContextMenuProps {
  relPath: string | null
  /** Абсолютный путь из бэкенда (listDirectory/searchFiles отдают entry.path). */
  absPath?: string | null
  /** Пункт меню для папки, а не файла. */
  isDir?: boolean
  workdir: string | null
  pos: MenuPos | null
  onClose: () => void
  onFileOpen?: () => void
}

/** Разделитель пути по виду workdir (Windows `C:\...` vs POSIX `/...`). */
function pathSep(base: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(base) || base.includes('\\')) return '\\'
  return '/'
}

/** Абсолютный путь: доверяем бэкенду, иначе собираем платформо-зависимо. */
function resolveEntryAbsPath(
  relPath: string,
  absPath: string | null | undefined,
  workdir: string | null,
): string | null {
  if (absPath) return absPath
  if (!workdir) return null
  const sep = pathSep(workdir)
  const root = workdir.replace(/[\\/]+$/, '')
  const rel = relPath.split('/').filter(Boolean).join(sep)
  if (!rel) return workdir
  return `${root}${sep}${rel}`
}

// ── Контекстное меню файла/папки в дереве FileExplorer (правый клик) ───
// Файл: открыть в редакторе, открыть изменения (diff), показать в проводнике,
// копировать путь / относительный путь.
// Папка: открыть в проводнике, копировать путь / относительный путь.
export default function FileTreeContextMenu({
  relPath,
  absPath,
  isDir = false,
  workdir,
  pos,
  onClose,
  onFileOpen,
}: FileTreeContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null)
  const addToast = useToast(s => s.add)

  useEffect(() => {
    if (relPath === null || !pos) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [relPath, pos, onClose])

  if (relPath === null || !pos || !workdir) return null

  const { openUp, ...menuStyle } = getContextMenuPosition(pos)
  const fullPath = resolveEntryAbsPath(relPath, absPath, workdir)

  const handleOpenInViewer = () => {
    if (!isDir) {
      void useFileTabsStore.getState().openFile(relPath, workdir)
      onFileOpen?.()
    }
    onClose()
  }

  const handleOpenDiff = () => {
    if (!isDir) {
      void useFileTabsStore.getState().openFileDiff(relPath, workdir)
      onFileOpen?.()
    }
    onClose()
  }

  // Реальный путь: папка → открыть её в проводнике, файл → показать с
  // выделением. Раньше всегда открывался корень проекта.
  const handleReveal = () => {
    const target = fullPath
    if (!target) {
      addToast('Не удалось определить путь', 'error')
      onClose()
      return
    }
    const call = isDir
      ? window.syntee.shell.openPath(target)
      : window.syntee.shell.showItemInFolder(target)
    Promise.resolve(call)
      .then((res: unknown) => {
        // shell:openPath возвращает строку: '' при успехе, текст ошибки иначе.
        if (typeof res === 'string' && res.length > 0) addToast(res, 'error')
        else if (res && typeof res === 'object') {
          const r = res as { success?: boolean; error?: string }
          if (r.success === false) addToast(r.error || 'Не удалось открыть проводник', 'error')
        }
      })
      .catch(() => addToast('Не удалось открыть проводник', 'error'))
    onClose()
  }

  const handleCopyPath = async () => {
    if (!fullPath) return
    try {
      await navigator.clipboard.writeText(fullPath)
      addToast('Путь скопирован', 'success')
    } catch {
      addToast('Не удалось скопировать', 'error')
    }
    onClose()
  }

  const handleCopyRelPath = async () => {
    try {
      await navigator.clipboard.writeText(relPath)
      addToast('Относительный путь скопирован', 'success')
    } catch {
      addToast('Не удалось скопировать', 'error')
    }
    onClose()
  }

  return createPortal(
    <AnimatePresence>
      {pos && (
        <motion.div
          ref={ref}
          className="chat-ctx-menu"
          style={{ position: 'fixed', ...menuStyle, zIndex: 9999 }}
          initial={{ opacity: 0, scale: 0.95, y: openUp ? 6 : -6 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.95, y: -4 }}
          transition={{ type: 'spring', stiffness: 500, damping: 32 }}
        >
          <div className="file-ctx-label" title={fullPath ?? relPath}>
            {relPath || workdir}
          </div>
          {!isDir && (
            <>
              <CtxItem icon="filePen" label="Открыть в редакторе" onClick={handleOpenInViewer} />
              <CtxItem icon="git" label="Открыть изменения (diff)" onClick={handleOpenDiff} />
              <div className="ctx-divider" />
            </>
          )}
          <CtxItem
            icon="folder"
            label={isDir ? 'Открыть папку в проводнике' : 'Показать в проводнике'}
            onClick={handleReveal}
          />
          <CtxItem icon="copy" label="Копировать путь" onClick={handleCopyPath} />
          {relPath && <CtxItem icon="copy" label="Копировать отн. путь" onClick={handleCopyRelPath} />}
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  )
}

function CtxItem({ icon, label, onClick }: { icon: string; label: string; onClick: () => void }) {
  return (
    <motion.button
      className="ctx-item"
      onClick={onClick}
      whileHover={whileHoverListItem}
      whileTap={whileTapListItem}
      transition={springHover}
    >
      <AppIcon name={icon as 'eye'} size="sm" />
      <span>{label}</span>
    </motion.button>
  )
}

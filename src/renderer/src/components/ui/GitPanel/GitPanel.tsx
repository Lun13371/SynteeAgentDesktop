import { useState, useEffect, useCallback, useMemo, useRef, memo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useVirtualizer } from '@tanstack/react-virtual'
import type * as monaco from 'monaco-editor'
import AppIcon from '../AppIcon/AppIcon'
import FileIcon from '../FileIcon/FileIcon'
import SafeDiffEditor from '../SafeDiffEditor/SafeDiffEditor'
import CodePreview from '../CodePreview/CodePreview'
import { getLanguage } from '../CodePreview/CodePreview'
import Popover from '../Popover/Popover'
import { useFileTabsStore } from '../../../store/fileTabs.store'
import { useUIStore } from '../../../store/ui.store'
import { useToast } from '../Toast/Toast'
import { useGitBranches } from '../../../hooks/useGitBranches'
import { copyToClipboard } from '../../../utils/clipboard'
import './GitPanel.css'

// ── Опции Monaco DiffEditor (модульная константа) ───────────────────────
// Инлайн-литерал в JSX пересоздавался на каждый рендер GitPanel →
// @monaco-editor/react звал updateOptions (и relayout Monaco) на КАЖДЫЙ
// рендер: каждая буква в поле коммита/поиска и 30-секундный refresh
// дёргали редактор. Стабильная identity — options применяются один раз.
// tabSize не входит в тип IDiffEditorConstructionOptions (TS2353 была и
// в старых инлайн-литералах) — сохранён через cast, runtime идентичен.
const DIFF_EDITOR_OPTIONS = {
  readOnly: true,
  fontSize: 13,
  minimap: { enabled: false },
  automaticLayout: true,
  scrollBeyondLastLine: false,
  wordWrap: 'on',
  tabSize: 2,
  renderSideBySide: true,
  padding: { top: 8, bottom: 8 },
  scrollbar: {
    verticalScrollbarSize: 10,
    horizontalScrollbarSize: 10,
  },
} as monaco.editor.IDiffEditorConstructionOptions

// Узкая панель (< 700px): side-by-side в ~400px даёт две колонки по 200px —
// нечитаемо. Инлайн-режим (одна колонка) — дефолт для review в узкой панели.
// Отдельная константа, а не спред на каждый рендер: options применяются один раз.
const DIFF_EDITOR_OPTIONS_INLINE = {
  ...DIFF_EDITOR_OPTIONS,
  renderSideBySide: false,
} as monaco.editor.IDiffEditorConstructionOptions

/** Ширина панели, ниже которой список и правки не помещаются рядом. */
const NARROW_PANEL_BREAKPOINT = 700

interface GitFileStatus {
  path: string
  indexStatus: string
  worktreeStatus: string
  raw: string
}

interface GitStatus {
  branch: string | null
  ahead: number
  behind: number
  files: GitFileStatus[]
  clean: boolean
}

interface GitLogEntry {
  hash: string
  shortHash: string
  author: string
  date: string
  message: string
}

interface CommitFile {
  path: string
  status: string
}

interface GitPanelProps {
  workdir: string | null
  /**
   * Панель РЕАЛЬНО видима: mainPage === 'chat' + панель открыта + активен таб
   * Git + файловый таб не перекрывает контент + документ виден. Git-поллинг
   * (и первичная загрузка) идёт ТОЛЬКО при true; при появлении видимости —
   * мгновенный refresh. Скрытая панель сохраняет последний контент.
   */
  visible?: boolean
}

interface FileTreeNode {
  name: string
  path: string
  isDir: boolean
  children: FileTreeNode[]
  file?: GitFileStatus
}

const STATUS_META: Record<string, { label: string; cls: string }> = {
  M: { label: 'M', cls: 'git-status-modified' },
  A: { label: 'A', cls: 'git-status-added' },
  D: { label: 'D', cls: 'git-status-deleted' },
  R: { label: 'R', cls: 'git-status-renamed' },
  C: { label: 'C', cls: 'git-status-copied' },
  U: { label: 'U', cls: 'git-status-unmerged' },
  '?': { label: '?', cls: 'git-status-untracked' },
  ' ': { label: ' ', cls: 'git-status-unchanged' },
}

function getFileBadge(file: GitFileStatus): { label: string; cls: string; title: string } {
  const idx = file.indexStatus
  const wt = file.worktreeStatus
  if (idx === '?' && wt === '?') return { label: '?', cls: 'git-status-untracked', title: 'Untracked' }
  if (idx === 'M') return { label: 'M', cls: 'git-status-staged', title: 'Modified (staged)' }
  if (wt === 'M') return { label: 'M', cls: 'git-status-modified', title: 'Modified (working tree)' }
  if (idx === 'A') return { label: 'A', cls: 'git-status-staged', title: 'Added (staged)' }
  if (idx === 'D') return { label: 'D', cls: 'git-status-staged', title: 'Deleted (staged)' }
  if (wt === 'D') return { label: 'D', cls: 'git-status-deleted', title: 'Deleted (working tree)' }
  if (idx === 'R') return { label: 'R', cls: 'git-status-staged', title: 'Renamed (staged)' }
  if (idx === 'C') return { label: 'C', cls: 'git-status-staged', title: 'Copied (staged)' }
  if (idx === 'U' || wt === 'U') return { label: 'U', cls: 'git-status-unmerged', title: 'Unmerged' }
  const meta = STATUS_META[idx] ?? STATUS_META[wt] ?? STATUS_META[' ']
  return { label: meta.label, cls: meta.cls, title: file.raw }
}

// ── Дедуп идентичных git-данных ─────────────────────────────────────────
// 30s-поллинг часто возвращает те же status/log/diffStats. Если писать их
// в state как новые объекты/массивы, ссылки меняются → memo-строки дерева
// (GitTreeRow: prev.diffStats === next.diffStats) ре-рендерятся на каждый
// тик впустую. Сравниваем по содержимому и сохраняем прежнюю identity.
function sameGitStatus(a: GitStatus | null, b: GitStatus): boolean {
  if (!a) return false
  if (a.branch !== b.branch || a.ahead !== b.ahead || a.behind !== b.behind || a.clean !== b.clean) return false
  if (a.files.length !== b.files.length) return false
  for (let i = 0; i < a.files.length; i++) {
    const x = a.files[i]
    const y = b.files[i]
    if (x.path !== y.path || x.indexStatus !== y.indexStatus || x.worktreeStatus !== y.worktreeStatus || x.raw !== y.raw) return false
  }
  return true
}

function sameGitLog(a: GitLogEntry[], b: GitLogEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.hash !== y.hash || x.shortHash !== y.shortHash || x.author !== y.author || x.date !== y.date || x.message !== y.message) return false
  }
  return true
}

function sameDiffStats(
  a: Record<string, { added: number; deleted: number }>,
  b: Record<string, { added: number; deleted: number }>,
): boolean {
  const ak = Object.keys(a)
  if (ak.length !== Object.keys(b).length) return false
  for (const k of ak) {
    const x = a[k]
    const y = b[k]
    if (!y || x.added !== y.added || x.deleted !== y.deleted) return false
  }
  return true
}

function buildFileTree(files: GitFileStatus[]): FileTreeNode[] {
  const root: FileTreeNode = { name: '', path: '', isDir: true, children: [] }
  for (const file of files) {
    const parts = file.path.split(/[\\/]/)
    let current = root
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      const isLast = i === parts.length - 1
      if (isLast) {
        current.children.push({ name: part, path: file.path, isDir: false, children: [], file })
      } else {
        let child = current.children.find(c => c.isDir && c.name === part)
        if (!child) {
          child = { name: part, path: parts.slice(0, i + 1).join('/'), isDir: true, children: [] }
          current.children.push(child)
        }
        current = child
      }
    }
  }
  function sortTree(nodes: FileTreeNode[]) {
    nodes.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    nodes.forEach(n => sortTree(n.children))
  }
  sortTree(root.children)
  return root.children
}

// ── Flat node for virtualization ────────────────────────────────────────
// Раньше дерево рендерилось рекурсивно через renderTreeNodes — каждый узел
// создавал DOM-ноду синхронно. Для проектов с сотнями изменённых файлов
// это вешало renderer. Теперь: flatten в массив + useVirtualizer.
interface FlatGitNode {
  key: string
  name: string
  path: string
  isDir: boolean
  depth: number
  isOpen: boolean
  file?: GitFileStatus
}

function flattenGitTree(nodes: FileTreeNode[], expandedDirs: Set<string>, search: string): FlatGitNode[] {
  const q = search.toLowerCase().trim()
  const result: FlatGitNode[] = []
  const walk = (nodes: FileTreeNode[], depth: number) => {
    for (const node of nodes) {
      if (node.isDir) {
        // Директория: показываем если есть непустые дети (после фильтра)
        const isOpen = expandedDirs.has(node.path)
        // При поиске — раскрываем все директории автоматически
        const effectiveOpen = q ? true : isOpen
        // Проверяем есть ли файлы в поддереве подходящие под фильтр
        if (q) {
          const hasMatch = treeContainsMatch(node, q)
          if (!hasMatch) continue
        }
        result.push({
          key: node.path,
          name: node.name,
          path: node.path,
          isDir: true,
          depth,
          isOpen: effectiveOpen,
        })
        if (effectiveOpen && node.children.length > 0) {
          walk(node.children, depth + 1)
        }
      } else {
        // Файл: фильтр по search
        if (q && !node.path.toLowerCase().includes(q)) continue
        result.push({
          key: node.path,
          name: node.name,
          path: node.path,
          isDir: false,
          depth,
          isOpen: false,
          file: node.file,
        })
      }
    }
  }
  walk(nodes, 0)
  return result
}

/** Проверяет содержит ли поддерево файлы подходящие под поисковый запрос. */
function treeContainsMatch(node: FileTreeNode, q: string): boolean {
  if (!node.isDir) return node.path.toLowerCase().includes(q)
  for (const child of node.children) {
    if (treeContainsMatch(child, q)) return true
  }
  return false
}

// ── Memoized tree row для виртуализации ─────────────────────────────────
const rowStyle: React.CSSProperties = {
  position: 'absolute',
  top: 0,
  left: 0,
  width: '100%',
}

// ── Per-row overflow menu (⋯) — общий для дерева и статус-списка ────────
// Раньше меню рисовалось absolute внутри строки и обрезалось
// скролл-контейнером списка: у нижних (в т.ч. виртуализированных) строк
// его просто не было видно. Теперь содержимое уходит в портал (Popover) и
// позиционируется fixed по якорю кнопки ⋯ — overflow/transform предков
// больше не влияют. Escape закрывает меню (в capture-фазе, чтобы не
// сработал Esc «назад к списку» панели), фокус уходит на первый пункт и
// возвращается на триггер при закрытии.
interface GitFileRowMenuProps {
  path: string
  isUntracked: boolean
  actionLoading: string | null
  onCopyPath: (path: string) => void
  onOpenInEditor: (path: string) => void
  onDiscard: (path: string, untracked: boolean) => void | Promise<void>
}

function GitFileRowMenu({
  path, isUntracked, actionLoading, onCopyPath, onOpenInEditor, onDiscard,
}: GitFileRowMenuProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const anchorRef = useRef<HTMLDivElement>(null)
  const menuBodyRef = useRef<HTMLDivElement>(null)

  // Закрытие с возвратом фокуса на ⋯ — только для «своих» закрытий
  // (Escape / выбор пункта). Клик мимо фокуса не трогает: Popover закрывает
  // меню на pointerdown, до того как браузер перенесёт фокус на цель клика.
  const close = useCallback(() => setMenuOpen(false), [])
  const closeAndRestoreFocus = useCallback(() => {
    setMenuOpen(false)
    anchorRef.current?.querySelector('button')?.focus()
  }, [])

  // Esc — приоритетнее глобального Esc панели: слушаем в capture-фазе и
  // гасим событие, пока меню открыто.
  useEffect(() => {
    if (!menuOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      closeAndRestoreFocus()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [menuOpen, closeAndRestoreFocus])

  // ↑/↓/Home/End внутри меню — обычная клавиатурная навигация по пунктам.
  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    const items = Array.from(
      menuBodyRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
    )
    if (!items.length) return
    e.preventDefault()
    const idx = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? items.length - 1
        : e.key === 'ArrowDown'
          ? (idx < 0 ? 0 : (idx + 1) % items.length)
          : (idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length)
    items[next]?.focus()
  }

  // Фокус на первом пункте — на следующем кадре: попап рендерится с
  // visibility: hidden до расчёта координат (нефокусируемый).
  useEffect(() => {
    if (!menuOpen) return
    const id = requestAnimationFrame(() => {
      menuBodyRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    })
    return () => cancelAnimationFrame(id)
  }, [menuOpen])

  return (
    <div
      className={`git-file-item__menu-wrap ${menuOpen ? 'git-file-item__menu-wrap--open' : ''}`}
      ref={anchorRef}
    >
      <button
        className="git-file-action"
        title="Ещё действия"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={(e) => { e.stopPropagation(); setMenuOpen(prev => !prev) }}
      >
        <AppIcon name="moreHorizontal" size="xs" />
      </button>
      <Popover open={menuOpen} onClose={close} anchorRef={anchorRef} align="end" className="git-file-item__menu">
        <div ref={menuBodyRef} role="menu" onKeyDown={onMenuKeyDown}>
          <button
            role="menuitem"
            onClick={() => { closeAndRestoreFocus(); onCopyPath(path) }}
          >
            <AppIcon name="copy" size="xs" /> Скопировать путь
          </button>
          <button
            role="menuitem"
            onClick={() => { closeAndRestoreFocus(); onOpenInEditor(path) }}
          >
            <AppIcon name="externalLink" size="xs" /> Открыть во внешнем редакторе
          </button>
          <div className="git-file-item__menu-divider" />
          <button
            role="menuitem"
            className="git-file-item__menu-danger"
            disabled={actionLoading === path}
            // Строка может исчезнуть из списка — фокус на триггер не возвращаем.
            onClick={() => { close(); void onDiscard(path, isUntracked) }}
          >
            <AppIcon name="undo" size="xs" /> {isUntracked ? 'Удалить файл' : 'Отменить изменения'}
          </button>
        </div>
      </Popover>
    </div>
  )
}

const GitTreeRow = memo(function GitTreeRow({
  node, vItemStart, selectedFile, diffStats, actionLoading,
  onToggleDir, onLoadDiff, onStage, onUnstage, onDiscard, onCopyPath, onOpenInEditor,
}: {
  node: FlatGitNode
  vItemStart: number
  selectedFile: string | null
  diffStats: Record<string, { added: number; deleted: number }>
  actionLoading: string | null
  onToggleDir: (path: string) => void
  onLoadDiff: (file: GitFileStatus) => void
  onStage: (file: string) => void | Promise<void>
  onUnstage: (file: string) => void | Promise<void>
  onDiscard: (file: string, untracked: boolean) => void | Promise<void>
  onCopyPath: (path: string) => void
  onOpenInEditor: (path: string) => void
}) {
  if (node.isDir) {
    return (
      <div style={{ ...rowStyle, transform: `translateY(${vItemStart}px)` }}>
        <button
          className="git-tree-dir"
          style={{ paddingLeft: 8 + node.depth * 14 }}
          onClick={() => onToggleDir(node.path)}
          title={node.path}
        >
          <AppIcon name={node.isOpen ? 'chevronDown' : 'chevronRight'} size="xs" />
          <AppIcon name="folder" size="xs" />
          <span className="git-tree-dir__name">{node.name}</span>
        </button>
      </div>
    )
  }
  const badge = node.file ? getFileBadge(node.file) : null
  const stats = node.file ? diffStats[node.file.path] : undefined
  const file = node.file
  const isUntracked = !!file && file.indexStatus === '?' && file.worktreeStatus === '?'
  const isStaged = !!file && file.indexStatus !== ' ' && file.indexStatus !== '?'
  const isUnstaged = !!file && file.worktreeStatus !== ' ' && file.worktreeStatus !== '?'
  return (
    <div
      className={`git-file-item-row ${selectedFile === node.path ? 'git-file-item-row--selected' : ''}`}
      style={{ ...rowStyle, transform: `translateY(${vItemStart}px)` }}
    >
      <button
        className={`git-file-item ${selectedFile === node.path ? 'git-file-item--selected' : ''}`}
        style={{ paddingLeft: 8 + node.depth * 14 + 18 }}
        onClick={() => node.file && onLoadDiff(node.file)}
        title={node.path}
      >
        {badge && <span className={`git-file-item__badge ${badge.cls}`}>{badge.label}</span>}
        <FileIcon name={node.name} size={14} />
        <span className="git-file-item__name">{node.name}</span>
        {stats && (
          <span className="git-file-item__stats">
            <span className="git-file-item__stats-added">+{stats.added}</span>
            <span className="git-file-item__stats-deleted">-{stats.deleted}</span>
          </span>
        )}
      </button>
      {file && (
        <div className="git-file-item__actions">
          {isStaged && (
            <button
              className="git-file-action"
              title="Убрать из коммита (git reset)"
              onClick={(e) => { e.stopPropagation(); void onUnstage(file.path) }}
              disabled={actionLoading === file.path}
            >
              <AppIcon name="minus" size="xs" />
            </button>
          )}
          {(isUnstaged || isUntracked) && (
            <button
              className="git-file-action"
              title="Добавить в коммит (git add)"
              onClick={(e) => { e.stopPropagation(); void onStage(file.path) }}
              disabled={actionLoading === file.path}
            >
              <AppIcon name="plus" size="xs" />
            </button>
          )}
          <GitFileRowMenu
            path={file.path}
            isUntracked={isUntracked}
            actionLoading={actionLoading}
            onCopyPath={onCopyPath}
            onOpenInEditor={onOpenInEditor}
            onDiscard={onDiscard}
          />
        </div>
      )}
    </div>
  )
}, (prev, next) =>
  prev.node === next.node &&
  prev.vItemStart === next.vItemStart &&
  prev.selectedFile === next.selectedFile &&
  prev.diffStats === next.diffStats &&
  prev.actionLoading === next.actionLoading &&
  prev.onToggleDir === next.onToggleDir &&
  prev.onLoadDiff === next.onLoadDiff &&
  prev.onStage === next.onStage &&
  prev.onUnstage === next.onUnstage &&
  prev.onDiscard === next.onDiscard &&
  prev.onCopyPath === next.onCopyPath &&
  prev.onOpenInEditor === next.onOpenInEditor
)

// ── Memoized status-row (status-режим, без виртуализации) ───────────────
// Раньше renderStatusFile был инлайн-функцией в GitPanel: все строки
// пересоздавались на каждый рендер панели (ввод в поиск/поле коммита,
// refresh, открытие диффа). Теперь — memo со стабильными пропсами.
const StatusFileRow = memo(function StatusFileRow({
  file, selected, stats, actionLoading,
  onStage, onUnstage, onDiscard, onLoadDiff, onCopyPath, onOpenInEditor,
}: {
  file: GitFileStatus
  selected: boolean
  stats: { added: number; deleted: number } | undefined
  actionLoading: string | null
  onStage: (file: string) => void | Promise<void>
  onUnstage: (file: string) => void | Promise<void>
  onDiscard: (file: string, untracked: boolean) => void | Promise<void>
  onLoadDiff: (file: GitFileStatus) => void | Promise<void>
  onCopyPath: (path: string) => void
  onOpenInEditor: (path: string) => void
}) {
  const badge = getFileBadge(file)
  const isUntracked = file.indexStatus === '?' && file.worktreeStatus === '?'
  const isStaged = file.indexStatus !== ' ' && file.indexStatus !== '?'
  const isUnstaged = file.worktreeStatus !== ' ' && file.worktreeStatus !== '?'
  return (
    <div className={`git-file-item-row ${selected ? 'git-file-item-row--selected' : ''}`}>
      <button
        className={`git-file-item ${selected ? 'git-file-item--selected' : ''}`}
        style={{ paddingLeft: 26 }}
        onClick={() => void onLoadDiff(file)}
        title={file.path}
      >
        {badge && <span className={`git-file-item__badge ${badge.cls}`}>{badge.label}</span>}
        <FileIcon name={file.path.split('/').pop() || file.path} size={14} />
        <span className="git-file-item__name">{file.path}</span>
        {stats && (
          <span className="git-file-item__stats">
            <span className="git-file-item__stats-added">+{stats.added}</span>
            <span className="git-file-item__stats-deleted">-{stats.deleted}</span>
          </span>
        )}
      </button>
      <div className="git-file-item__actions">
        {/* Быстрые +/−: частично staged файл (staged + новая правка) видит обе
            кнопки — иначе нельзя ни доснять из индекса, ни дозалить правку. */}
        {isStaged && (
          <button
            className="git-file-action"
            title="Убрать из коммита (git reset)"
            onClick={(e) => { e.stopPropagation(); void onUnstage(file.path) }}
            disabled={actionLoading === file.path}
          >
            <AppIcon name="minus" size="xs" />
          </button>
        )}
        {(isUnstaged || isUntracked) && (
          <button
            className="git-file-action"
            title="Добавить в коммит (git add)"
            onClick={(e) => { e.stopPropagation(); void onStage(file.path) }}
            disabled={actionLoading === file.path}
          >
            <AppIcon name="plus" size="xs" />
          </button>
        )}
        <GitFileRowMenu
          path={file.path}
          isUntracked={isUntracked}
          actionLoading={actionLoading}
          onCopyPath={onCopyPath}
          onOpenInEditor={onOpenInEditor}
          onDiscard={onDiscard}
        />
      </div>
    </div>
  )
})

// ── GitDiffView — memoized diff-секция ──────────────────────────────────
// Раньше жила инлайн в конце GitPanel: любой ре-рендер панели (ввод в поле
// коммита/поиске, 30-секундный refresh, stage/unstage) ре-рендерил и её —
// вместе с Monaco-обёрткой. Теперь memo: ре-рендер только при смене
// выбранного файла/коммита/диффа.
// Keys в AnimatePresence стабильные ('file'/'commit'/'empty'): переключение
// файл→файл БЕЗ ремоунта — @monaco-editor/react при смене original/modified
// свапает модели сам (в разы дешевле создания нового DiffEditor). Раньше
// key={selectedFile} пересоздавал виджет целиком, и во время 0.12s
// exit/enter-перехода жили ДВА редактора одновременно.
const GitDiffView = memo(function GitDiffView({
  selectedFile, selectedCommit, viewMode, diffLoading, diffError, diff, diffVersions,
  fileLoading, fileContent, commitFiles, selectedCommitFile,
  onViewMode, onLoadFileContent, onOpenInViewer, onOpenInEditor, onLoadCommitFileDiff,
  narrow, onBack, fileNav, onPrevFile, onNextFile,
}: {
  selectedFile: string | null
  selectedCommit: { hash: string; message: string; author: string; date: string } | null
  viewMode: 'diff' | 'file'
  diffLoading: boolean
  diffError: string | null
  diff: string | null
  diffVersions: { original: string; modified: string } | null
  fileLoading: boolean
  fileContent: { path: string; content: string; isBinary: boolean } | null
  commitFiles: CommitFile[]
  selectedCommitFile: string | null
  onViewMode: (mode: 'diff' | 'file') => void
  onLoadFileContent: (path: string) => void | Promise<void>
  onOpenInViewer: (path: string) => void
  onOpenInEditor: (path: string) => void
  onLoadCommitFileDiff: (hash: string, file: string) => void | Promise<void>
  /** Узкая панель: правки занимают всю ширину, список скрыт (см. .git-panel--reviewing). */
  narrow: boolean
  /** Возврат из полноширинного просмотра к списку (scroll/фильтр/выбор сохраняются). */
  onBack: () => void
  /** Позиция выбранного файла среди ВИДИМЫХ (отфильтрованных) изменённых файлов. */
  fileNav: { index: number; total: number } | null
  onPrevFile: () => void
  onNextFile: () => void
}) {
  // Monaco DiffEditor: ref нужен для навигации по блокам изменений.
  // onDidUpdateDiff — единственный корректный момент: Monaco считает diff
  // в воркере и обновляет lineChanges асинхронно после смены моделей.
  const diffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null)
  const diffSubRef = useRef<monaco.IDisposable | null>(null)
  const [changeCount, setChangeCount] = useState(0)

  const handleDiffMount = useCallback((editor: monaco.editor.IStandaloneDiffEditor) => {
    diffSubRef.current?.dispose()
    diffEditorRef.current = editor
    const sync = () => {
      setChangeCount(editor.getLineChanges()?.length ?? 0)
    }
    sync()
    diffSubRef.current = editor.onDidUpdateDiff(sync)
  }, [])

  useEffect(() => () => {
    diffSubRef.current?.dispose()
    diffSubRef.current = null
    diffEditorRef.current = null
  }, [])

  const goToChange = useCallback((dir: 'previous' | 'next') => {
    const editor = diffEditorRef.current
    if (!editor || !changeCount) return
    if (editor.getLineChanges()?.length) editor.goToDiff(dir)
  }, [changeCount])

  const backButton = narrow ? (
    <button className="git-panel__back-btn" onClick={onBack} title="Назад к списку изменений">
      <AppIcon name="chevronLeft" size="xs" />
      <span>К изменениям</span>
    </button>
  ) : null

  return (
    <div className="git-panel__diff">
      <AnimatePresence>
        {selectedFile && (
          <motion.div
            key="file"
            className="git-panel__diff-content"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
          >
            <div className="git-panel__diff-header">
              {backButton}
              <AppIcon name="fileText" size="xs" />
              <span className="git-panel__diff-path" title={selectedFile}>{selectedFile}</span>
              {/* Позиция среди ВИДИМЫХ файлов + переход без возврата в список */}
              {fileNav && (
                <div className="git-panel__file-nav">
                  <button
                    className="git-panel__action-btn"
                    onClick={onPrevFile}
                    disabled={fileNav.total < 2}
                    title="Предыдущий изменённый файл (Alt+↑)"
                  >
                    <AppIcon name="chevronUp" size="xs" />
                  </button>
                  <span className="git-panel__file-nav-counter" title="Выбранный файл из видимых изменённых">
                    {fileNav.index + 1} из {fileNav.total}
                  </span>
                  <button
                    className="git-panel__action-btn"
                    onClick={onNextFile}
                    disabled={fileNav.total < 2}
                    title="Следующий изменённый файл (Alt+↓)"
                  >
                    <AppIcon name="chevronDown" size="xs" />
                  </button>
                </div>
              )}
              <div className="git-panel__diff-actions">
                {viewMode === 'diff' && diffVersions && changeCount > 0 && (
                  <div className="git-panel__change-nav">
                    <button
                      className="git-panel__action-btn"
                      onClick={() => goToChange('previous')}
                      title="Предыдущий блок изменений"
                    >
                      <AppIcon name="arrowUp" size="xs" />
                    </button>
                    <span className="git-panel__change-nav-counter" title="Количество блоков изменений">
                      {changeCount}
                    </span>
                    <button
                      className="git-panel__action-btn"
                      onClick={() => goToChange('next')}
                      title="Следующий блок изменений"
                    >
                      <AppIcon name="arrowDown" size="xs" />
                    </button>
                  </div>
                )}
                <div className="git-panel__view-toggle">
                  <button
                    className={`git-panel__view-btn ${viewMode === 'diff' ? 'git-panel__view-btn--active' : ''}`}
                    onClick={() => onViewMode('diff')}
                    title="Показать diff"
                  >
                    <AppIcon name="git" size="xs" />
                  </button>
                  <button
                    className={`git-panel__view-btn ${viewMode === 'file' ? 'git-panel__view-btn--active' : ''}`}
                    onClick={() => { onViewMode('file'); void onLoadFileContent(selectedFile) }}
                    title="Показать весь файл"
                  >
                    <AppIcon name="fileText" size="xs" />
                  </button>
                </div>
                {/* Явное действие: открыть diff файла во вкладке основной области */}
                <button
                  className="git-panel__open-tab-btn"
                  onClick={() => onOpenInViewer(selectedFile)}
                  title="Открыть правки файла в отдельной вкладке правой панели"
                >
                  <AppIcon name="externalLink" size="xs" />
                  <span>Открыть во вкладке</span>
                </button>
                {/* Внешний редактор — отдельная иконка, чтобы не путать с вкладкой */}
                <button
                  className="git-panel__action-btn"
                  onClick={() => onOpenInEditor(selectedFile)}
                  title="Открыть в системном редакторе (внешнее приложение)"
                >
                  <AppIcon name="filePen" size="xs" />
                </button>
              </div>
            </div>
            <div className="git-panel__diff-body">
              {viewMode === 'diff' ? (
                <>
                  {diffLoading ? (
                    <div className="git-panel__diff-loading">
                      <AppIcon name="loader" size="sm" animation="spin" />
                      <span>Загрузка diff...</span>
                    </div>
                  ) : diffError ? (
                    <div className="git-panel__diff-error">
                      <AppIcon name="x" size="lg" tone="danger" />
                      <p>{diffError}</p>
                    </div>
                  ) : diffVersions ? (
                    <SafeDiffEditor
                      original={diffVersions.original}
                      modified={diffVersions.modified}
                      language={getLanguage(selectedFile)}
                      theme="vs-dark"
                      options={narrow ? DIFF_EDITOR_OPTIONS_INLINE : DIFF_EDITOR_OPTIONS}
                      onMount={handleDiffMount}
                    />
                  ) : diff ? (
                    <div className="git-panel__diff-text">{diff}</div>
                  ) : null}
                </>
              ) : (
                <>
                  {fileLoading ? (
                    <div className="git-panel__diff-loading">
                      <AppIcon name="loader" size="sm" animation="spin" />
                      <span>Загрузка файла...</span>
                    </div>
                  ) : fileContent?.isBinary ? (
                    <div className="git-panel__diff-error">
                      <AppIcon name="fileText" size="lg" tone="muted" />
                      <p>Бинарный файл</p>
                    </div>
                  ) : fileContent ? (
                    <CodePreview content={fileContent.content} path={selectedFile} />
                  ) : null}
                </>
              )}
            </div>
          </motion.div>
        )}
        {selectedCommit && (
          <motion.div
            key="commit"
            className="git-panel__diff-content"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
          >
            <div className="git-panel__diff-header">
              {backButton}
              <AppIcon name="git" size="xs" />
              <span className="git-panel__diff-path" title={selectedCommit.message}>
                {selectedCommit.hash.slice(0, 7)} · {selectedCommit.message.split('\n')[0]}
              </span>
              {selectedCommit.author && (
                <span className="git-panel__commit-author">{selectedCommit.author}</span>
              )}
              {selectedCommit.date && (
                <span className="git-panel__commit-date">{selectedCommit.date}</span>
              )}
            </div>
            {selectedCommit.message.includes('\n') && (
              <div className="git-panel__commit-body">
                {selectedCommit.message.split('\n').slice(1).join('\n').trim()}
              </div>
            )}
            {/* Список файлов в коммите — кликабельные, как в VS Code */}
            {commitFiles.length > 0 && (
              <div className="git-panel__commit-files">
                {commitFiles.map(cf => (
                  <button
                    key={cf.path}
                    className={`git-panel__commit-file ${selectedCommitFile === cf.path ? 'git-panel__commit-file--selected' : ''}`}
                    title={cf.path}
                    onClick={() => void onLoadCommitFileDiff(selectedCommit.hash, cf.path)}
                  >
                    <span className={`git-panel__commit-file-badge git-status-${cf.status === 'M' ? 'modified' : cf.status === 'A' ? 'added' : cf.status === 'D' ? 'deleted' : cf.status === 'R' ? 'renamed' : 'untracked'}`}>
                      {cf.status}
                    </span>
                    <FileIcon name={cf.path.split('/').pop() || cf.path} size={14} />
                    <span className="git-panel__commit-file-path">{cf.path}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="git-panel__diff-body">
              {diffLoading ? (
                <div className="git-panel__diff-loading">
                  <AppIcon name="loader" size="sm" animation="spin" />
                  <span>Загрузка коммита...</span>
                </div>
              ) : diffError ? (
                <div className="git-panel__diff-error">
                  <AppIcon name="x" size="lg" tone="danger" />
                  <p>{diffError}</p>
                </div>
              ) : selectedCommitFile && diffVersions ? (
                <SafeDiffEditor
                  original={diffVersions.original}
                  modified={diffVersions.modified}
                  language={getLanguage(selectedCommitFile)}
                  theme="vs-dark"
                  options={DIFF_EDITOR_OPTIONS}
                />
              ) : diff ? (
                <div className="git-panel__diff-text">{diff}</div>
              ) : commitFiles.length > 0 ? (
                <div className="git-panel__diff-empty">
                  <AppIcon name="fileText" size="md" tone="muted" />
                  <p>Выберите файл из списка выше</p>
                </div>
              ) : null}
            </div>
          </motion.div>
        )}
        {!selectedFile && !selectedCommit && (
          <motion.div
            key="empty"
            className="git-panel__diff-empty"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          >
            <AppIcon name="git" size="lg" tone="muted" />
            <p>Выберите файл или коммит, чтобы увидеть изменения</p>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
})

interface StatusGroups {
  staged: GitFileStatus[]
  unstaged: GitFileStatus[]
  untracked: GitFileStatus[]
}

/** Группирует файлы по git-статусу: Staged (index), Unstaged (worktree), Untracked.
 *  Файл может быть одновременно в staged и unstaged (staged change + new modification). */
function groupByStatus(files: GitFileStatus[]): StatusGroups {
  const staged: GitFileStatus[] = []
  const unstaged: GitFileStatus[] = []
  const untracked: GitFileStatus[] = []
  for (const file of files) {
    if (file.indexStatus === '?' && file.worktreeStatus === '?') {
      untracked.push(file)
    } else {
      if (file.indexStatus !== ' ' && file.indexStatus !== '?') staged.push(file)
      if (file.worktreeStatus !== ' ' && file.worktreeStatus !== '?') unstaged.push(file)
    }
  }
  return { staged, unstaged, untracked }
}

export default function GitPanel({ workdir, visible = false }: GitPanelProps) {
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [log, setLog] = useState<GitLogEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notARepo, setNotARepo] = useState(false)
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [selectedCommit, setSelectedCommit] = useState<{ hash: string; message: string; author: string; date: string } | null>(null)
  const [diff, setDiff] = useState<string | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'diff' | 'file'>('diff')
  const [fileContent, setFileContent] = useState<{ path: string; content: string; isBinary: boolean } | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set())
  const [listMode, setListMode] = useState<'tree' | 'status'>('tree')
  const [diffStats, setDiffStats] = useState<Record<string, { added: number; deleted: number }>>({})
  const [actionLoading, setActionLoading] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [commitMessage, setCommitMessage] = useState('')
  const [commitLoading, setCommitLoading] = useState(false)
  const [commitError, setCommitError] = useState<string | null>(null)
  const [diffVersions, setDiffVersions] = useState<{ original: string; modified: string } | null>(null)
  const [commitFiles, setCommitFiles] = useState<CommitFile[]>([])
  const [selectedCommitFile, setSelectedCommitFile] = useState<string | null>(null)
  // Ветки живут в общем сторе useGitBranches (см. ниже) — локального списка нет.
  const [branchDropdownOpen, setBranchDropdownOpen] = useState(false)
  const [newBranchName, setNewBranchName] = useState('')
  const [showNewBranchInput, setShowNewBranchInput] = useState(false)
  const [syncLoading, setSyncLoading] = useState(false)
  const [branchSwitchLoading, setBranchSwitchLoading] = useState<string | null>(null)
  const [actionMenuOpen, setActionMenuOpen] = useState(false)
  const [activeSection, setActiveSection] = useState<'changes' | 'history' | 'stashes'>('changes')
  const [stashes, setStashes] = useState<Array<{ ref: string; message: string; date: string }>>([])
  const [stashLoading, setStashLoading] = useState(false)
  // ── Adaptive review layout ────────────────────────────────────────
  // Узкая панель (< NARROW_PANEL_BREAKPOINT) не может показать список и
  // правки рядом: клик по файлу «уводит» в полноширинный просмотр, назад —
  // к тому же списку (фильтр/выбор — стейт, скролл — listScrollRef).
  const [narrow, setNarrow] = useState(true)
  const [reviewing, setReviewing] = useState(false)
  const branchDropdownRef = useRef<HTMLDivElement>(null)
  const actionMenuRef = useRef<HTMLDivElement>(null)
  const treeScrollRef = useRef<HTMLDivElement>(null)
  // Скролл списка до входа в полноширинный просмотр: display:none у списка
  // сбрасывает scrollTop, поэтому позицию запоминаем и возвращаем вручную.
  const listScrollRef = useRef(0)
  const diffRequestRef = useRef(0)
  const resizeObserverRef = useRef<ResizeObserver | null>(null)
  // Callback-ref: меряет ширину панели и переживает ранние return-ы
  // (нет workdir / не репозиторий / ошибка) — обычный useEffect с [] не
  // переподключился бы после появления корня.
  const panelRootRef = useCallback((el: HTMLDivElement | null) => {
    resizeObserverRef.current?.disconnect()
    resizeObserverRef.current = null
    if (!el) return
    if (el.clientWidth > 0) setNarrow(el.clientWidth < NARROW_PANEL_BREAKPOINT)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth
      if (w > 0) setNarrow(w < NARROW_PANEL_BREAKPOINT)
    })
    ro.observe(el)
    resizeObserverRef.current = ro
  }, [])

  // Защита от наслаивания: пока refresh в полёте, поллинг не запускает новый.
  const refreshInFlightRef = useRef(false)
  const refreshRequestedRef = useRef(false)

  const refresh = useCallback(async () => {
    if (!workdir) return
    if (refreshInFlightRef.current) { refreshRequestedRef.current = true; return }
    refreshInFlightRef.current = true
    setLoading(true)
    setError(null)
    setNotARepo(false)
    try {
      const [statusResult, logResult] = await Promise.all([
        window.syntee.git.status(workdir),
        window.syntee.git.log({ workdir, limit: 15 }),
      ]) as [GitStatus & { success: boolean; error?: string; notARepo?: boolean }, { success: boolean; entries: GitLogEntry[]; error?: string; notARepo?: boolean }]

      if (statusResult.notARepo) {
        setNotARepo(true)
        setStatus(null)
        setLog([])
        return
      }
      if (!statusResult.success) {
        setError(statusResult.error ?? 'Failed to load git status')
        return
      }
      setStatus(prev => {
        const next: GitStatus = {
          branch: statusResult.branch,
          ahead: statusResult.ahead,
          behind: statusResult.behind,
          files: statusResult.files,
          clean: statusResult.clean,
        }
        return sameGitStatus(prev, next) ? prev : next
      })
      if (logResult.success) {
        setLog(prev => sameGitLog(prev, logResult.entries) ? prev : logResult.entries)
      }

      // Загружаем diff stats (+X -Y) для каждого изменённого файла
      if (statusResult.success && statusResult.files.length > 0) {
        try {
          const statResult = await window.syntee.git.diffStat({ workdir }) as
            { success: boolean; stats: Array<{ path: string; added: number; deleted: number }> }
          if (statResult.success && statResult.stats) {
            const map: Record<string, { added: number; deleted: number }> = {}
            for (const s of statResult.stats) {
              map[s.path] = { added: s.added, deleted: s.deleted }
            }
            setDiffStats(prev => sameDiffStats(prev, map) ? prev : map)
          }
        } catch { /* ok — stats optional */ }
      } else {
        setDiffStats(prev => (Object.keys(prev).length === 0 ? prev : {}))
      }
    } catch (e) {
      setError(String((e as Error)?.message ?? e))
    } finally {
      refreshInFlightRef.current = false
      setLoading(false)
      if (refreshRequestedRef.current) {
        refreshRequestedRef.current = false
        queueMicrotask(() => { void refresh() })
      }
    }
  }, [workdir])

  // Git-поллинг и первичная загрузка — ТОЛЬКО когда панель реально видима
  // (visible от RightPanel: mainPage chat + панель открыта + активен таб Git
  // + файловый таб не перекрывает контент + документ виден). Стали видимыми →
  // мгновенный refresh, затем каждые 30s. Скрытая панель сохраняет последний
  // контент и не дёргает git. refreshInFlightRef не даёт поллингу наслаиваться
  // поверх уже идущего refresh (медленный git не копит вызовы).
  useEffect(() => {
    if (!workdir || !visible) return
    const poll = () => { void refresh() }
    poll()
    const interval = setInterval(poll, 30_000)
    return () => clearInterval(interval)
  }, [workdir, visible, refresh])

  // Закрытие branch dropdown по клику вне
  useEffect(() => {
    if (!branchDropdownOpen && !actionMenuOpen) return
    const handler = (e: MouseEvent) => {
      const target = e.target as Node
      if (branchDropdownOpen && branchDropdownRef.current && !branchDropdownRef.current.contains(target)) {
        setBranchDropdownOpen(false)
        setShowNewBranchInput(false)
      }
      if (actionMenuOpen && actionMenuRef.current && !actionMenuRef.current.contains(target)) {
        setActionMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [branchDropdownOpen, actionMenuOpen])

  const loadStashes = useCallback(async () => {
    if (!workdir) return
    try {
      const result = await window.syntee.git.stashList(workdir) as { success: boolean; stashes: Array<{ ref: string; message: string; date: string }> }
      if (result.success) setStashes(result.stashes)
    } catch { /* optional */ }
  }, [workdir])

  useEffect(() => {
    if (activeSection === 'stashes') void loadStashes()
  }, [activeSection, loadStashes])

  const handleStash = useCallback(async () => {
    if (!workdir) return
    setStashLoading(true)
    try {
      const result = await window.syntee.git.stash({ workdir, message: 'Syntee snapshot' }) as { success: boolean; error?: string }
      if (!result.success) throw new Error(result.error ?? 'Stash failed')
      useToast.getState().add('Изменения сохранены в stash', 'success')
      await refresh()
      await loadStashes()
    } catch (e) {
      useToast.getState().add(String((e as Error)?.message ?? e), 'error')
    } finally { setStashLoading(false) }
  }, [workdir, refresh, loadStashes])

  const handleStashPop = useCallback(async () => {
    if (!workdir) return
    setStashLoading(true)
    try {
      const result = await window.syntee.git.stashPop({ workdir }) as { success: boolean; error?: string }
      if (!result.success) throw new Error(result.error ?? 'Stash pop failed')
      useToast.getState().add('Stash применён', 'success')
      await refresh()
      await loadStashes()
    } catch (e) {
      useToast.getState().add(String((e as Error)?.message ?? e), 'error')
    } finally { setStashLoading(false) }
  }, [workdir, refresh, loadStashes])

  // ── Branch operations ──────────────────────────────────────────────
  // Ветки — из общего стора useGitBranches: тот же список читают чип «Обзор»
  // (GitTools) и граф. Свой `git:branchList` + useState здесь был дубликатом:
  // после переключения в другой панели dropdown показывал старую ветку до
  // собственного опроса, а параллельные вызовы плодили git-процессы.
  //
  // active=visible (а НЕ только при открытом dropdown): иначе `current` замирал
  // на значении из последнего чтения и шапка показывала старую ветку, пока
  // dropdown закрыт. Пока панель видима — хук сам опрашивает список (15 c) и
  // remote (5 мин), а после checkout/create обновляет всех подписчиков сразу.
  const {
    branches: gitBranches,
    current: currentBranch,
    lastLoadedAt: branchesLastLoadedAt,
    loading: branchesLoading,
    error: branchesError,
    remoteError: branchesRemoteError,
    refresh: refreshBranches,
    refreshRemote: refreshRemoteBranches,
    checkout: checkoutBranch,
    createBranch,
  } = useGitBranches(workdir, visible)

  // В переключателе — ТОЛЬКО локальные ветки: это именно те ветки, по которым
  // реально ходит `git checkout`. `origin/*` (refs/remotes/*) отсюда убраны:
  // напрямую по ним не переключаются (git уводит в detached HEAD), а в списке
  // они дублировали локальные имена и показывали уже удалённые на сервере refs.
  // Сам fetch refs/remotes остаётся (`refreshRemote` ниже) — от него зависят
  // ahead/behind в шапке и чипы веток в графе коммитов.
  const localBranches = useMemo(() => gitBranches.filter(b => !b.remote), [gitBranches])

  const loadDiff = useCallback(async (file: GitFileStatus) => {
    if (!workdir) return
    const request = ++diffRequestRef.current
    setSelectedFile(file.path)
    setSelectedCommit(null)
    setSelectedCommitFile(null)
    setDiff(null)
    setDiffError(null)
    setDiffLoading(true)
    setViewMode('diff')
    setDiffVersions(null)
    // Узкая панель: правки открываются на всю ширину (см. reviewActive).
    // Скролл списка фиксируем ДО скрытия — display:none его обнулит.
    if (treeScrollRef.current?.clientHeight) listScrollRef.current = treeScrollRef.current.scrollTop
    setReviewing(true)
    try {
      // Загружаем версии для Monaco DiffEditor (original из HEAD + modified с диска)
      const versionsResult = await window.syntee.git.fileVersions({ workdir, file: file.path }) as
        { success: boolean; original: string; modified: string; error?: string }
      if (request !== diffRequestRef.current) return
      if (versionsResult.success) {
        setDiffVersions({ original: versionsResult.original, modified: versionsResult.modified })
        return
      }
      // Текст нужен только когда Monaco не получил обе версии файла.
      const isUntracked = file.indexStatus === '?' && file.worktreeStatus === '?'
      const result = isUntracked
        ? await window.syntee.fs.readFile({ root: workdir, relPath: file.path }) as { success: boolean; content: string; error?: string; isBinary?: boolean }
        : await window.syntee.git.diff({ workdir, file: file.path }) as { success: boolean; diff: string; error?: string }
      if (request !== diffRequestRef.current) return
      if (!result.success) {
        setDiffError(result.error ?? 'Failed to load diff')
        return
      }
      if (isUntracked) {
        const content = (result as { content: string }).content
        const lines = content.split('\n').map(l => `+${l}`)
        setDiff(lines.join('\n'))
      } else {
        setDiff((result as { diff: string }).diff || 'Нет изменений в diff')
      }
    } catch (e) {
      if (request === diffRequestRef.current) setDiffError(String((e as Error)?.message ?? e))
    } finally {
      if (request === diffRequestRef.current) setDiffLoading(false)
    }
  }, [workdir])

  const loadFileContent = useCallback(async (filePath: string) => {
    if (!workdir) return
    if (fileContent?.path === filePath) return
    setFileLoading(true)
    setFileContent(null)
    try {
      const result = await window.syntee.fs.readFile({ root: workdir, relPath: filePath }) as { success: boolean; content: string; error?: string; isBinary?: boolean }
      if (result.success) {
        setFileContent({ path: filePath, content: result.content, isBinary: result.isBinary ?? false })
      } else {
        setDiffError(result.error ?? 'Failed to read file')
      }
    } catch (e) {
      setDiffError(String((e as Error)?.message ?? e))
    } finally {
      setFileLoading(false)
    }
  }, [workdir, fileContent])

  const loadCommit = useCallback(async (entry: GitLogEntry) => {
    if (!workdir) return
    const request = ++diffRequestRef.current
    setSelectedCommit({ hash: entry.hash, message: entry.message, author: entry.author, date: entry.date })
    setSelectedFile(null)
    setSelectedCommitFile(null)
    setDiff(null)
    setDiffError(null)
    setDiffLoading(true)
    setCommitFiles([])
    setDiffVersions(null)
    setReviewing(true)
    try {
      const [showResult, filesResult] = await Promise.all([
        window.syntee.git.show({ workdir, hash: entry.hash }) as Promise<{ success: boolean; diff: string; error?: string }>,
        window.syntee.git.showFiles({ workdir, hash: entry.hash }) as Promise<{ success: boolean; files: CommitFile[] }>,
      ])
      if (request !== diffRequestRef.current) return
      if (showResult.success) {
        setDiff(showResult.diff || 'Нет изменений в этом коммите')
      } else {
        setDiffError(showResult.error ?? 'Failed to load commit')
      }
      if (filesResult.success) {
        setCommitFiles(filesResult.files)
      }
    } catch (e) {
      if (request === diffRequestRef.current) setDiffError(String((e as Error)?.message ?? e))
    } finally {
      if (request === diffRequestRef.current) setDiffLoading(false)
    }
  }, [workdir])

  // Загрузка diff конкретного файла из коммита
  const loadCommitFileDiff = useCallback(async (hash: string, file: string) => {
    if (!workdir) return
    const request = ++diffRequestRef.current
    setSelectedCommitFile(file)
    setDiffLoading(true)
    setDiffError(null)
    setDiffVersions(null)
    try {
      const [versionsResult, diffResult] = await Promise.all([
        window.syntee.git.fileVersions({ workdir, file, ref: hash }) as
          Promise<{ success: boolean; original: string; modified: string }>,
        window.syntee.git.show({ workdir, hash, file }) as
          Promise<{ success: boolean; diff: string; error?: string }>,
      ])
      if (request !== diffRequestRef.current) return
      if (versionsResult.success) {
        setDiffVersions({ original: versionsResult.original, modified: versionsResult.modified })
      }
      if (diffResult.success) {
        setDiff(diffResult.diff || 'Нет изменений')
      }
    } catch (e) {
      if (request === diffRequestRef.current) setDiffError(String((e as Error)?.message ?? e))
    } finally {
      if (request === diffRequestRef.current) setDiffLoading(false)
    }
  }, [workdir])

  // useCallback — иначе новая identity на каждый рендер валила memo
  // GitTreeRow: все видимые строки дерева перерисовывались на любое
  // действие (ввод в поиск/коммит, refresh, открытие диффа).
  const toggleDir = useCallback((path: string) => {
    setExpandedDirs(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  const handleOpenInEditor = useCallback((path: string) => {
    if (!workdir) return
    const fullpath = workdir.replace(/[\\/]+$/, '') + '\\' + path.replace(/\//g, '\\')
    window.syntee.shell.openPath(fullpath)
  }, [workdir])

  const handleCopyPath = useCallback(async (path: string) => {
    const ok = await copyToClipboard(path)
    useToast.getState().add(ok ? 'Путь скопирован' : 'Не удалось скопировать путь', ok ? 'success' : 'error')
  }, [])

  // Открыть файл в просмотре (Monaco-редактор в основной области) в diff-режиме
  const handleOpenInViewer = useCallback((path: string) => {
    if (!workdir) return
    useUIStore.getState().setAgentPanelOpen(true)
    window.syntee.settings.set('agentPanelOpen', true)
    void useFileTabsStore.getState().openFileDiff(path, workdir)
  }, [workdir])

  // ── Git actions: stage / unstage / discard ──────────────────────
  const handleStage = useCallback(async (file: string) => {
    if (!workdir) return
    setActionLoading(file)
    try {
      await window.syntee.git.add({ workdir, files: [file] })
      await refresh()
    } catch { /* ok */ } finally { setActionLoading(null) }
  }, [workdir, refresh])

  const handleUnstage = useCallback(async (file: string) => {
    if (!workdir) return
    setActionLoading(file)
    try {
      await window.syntee.git.reset({ workdir, files: [file] })
      await refresh()
    } catch { /* ok */ } finally { setActionLoading(null) }
  }, [workdir, refresh])

  const handleDiscard = useCallback(async (file: string, untracked: boolean) => {
    if (!workdir) return
    const confirmMsg = untracked
      ? `Удалить файл "${file}"? (untracked файл будет удалён)`
      : `Отменить изменения в "${file}"? (изменения будут потеряны)`
    if (!window.confirm(confirmMsg)) return
    setActionLoading(file)
    try {
      await window.syntee.git.discard({ workdir, files: [file], untracked })
      await refresh()
    } catch { /* ok */ } finally { setActionLoading(null) }
  }, [workdir, refresh])

  // ── Stage All / Unstage All / Discard All ───────────────────────────
  const handleStageAll = useCallback(async () => {
    if (!workdir || !status?.files.length) return
    setActionLoading('__all__')
    try {
      const files = status.files.map(f => f.path)
      await window.syntee.git.add({ workdir, files })
      await refresh()
    } catch { /* ok */ } finally { setActionLoading(null) }
  }, [workdir, status, refresh])

  const handleUnstageAll = useCallback(async () => {
    if (!workdir || !status?.files.length) return
    setActionLoading('__all__')
    try {
      const files = status.files
        .filter(f => f.indexStatus !== ' ' && f.indexStatus !== '?')
        .map(f => f.path)
      if (files.length === 0) return
      await window.syntee.git.reset({ workdir, files })
      await refresh()
    } catch { /* ok */ } finally { setActionLoading(null) }
  }, [workdir, status, refresh])

  const handleDiscardAll = useCallback(async () => {
    if (!workdir || !status?.files.length) return
    if (!window.confirm('Отменить ВСЕ изменения? Это действие необратимо.')) return
    setActionLoading('__all__')
    try {
      const tracked = status.files.filter(f => !(f.indexStatus === '?' && f.worktreeStatus === '?'))
      const untracked = status.files.filter(f => f.indexStatus === '?' && f.worktreeStatus === '?')
      if (tracked.length > 0) {
        await window.syntee.git.discard({ workdir, files: tracked.map(f => f.path), untracked: false })
      }
      if (untracked.length > 0) {
        await window.syntee.git.discard({ workdir, files: untracked.map(f => f.path), untracked: true })
      }
      await refresh()
    } catch { /* ok */ } finally { setActionLoading(null) }
  }, [workdir, status, refresh])

  // ── Commit ─────────────────────────────────────────────────────────
  // Коммит строго по индексу: никакого авто-staging. Если индекс пуст —
  // показываем понятную ошибку, а не молча добавляем всё (иначе в коммит
  // попадают чужие/агентские правки).
  const handleCommit = useCallback(async () => {
    if (!workdir || !commitMessage.trim()) return
    const hasStaged = status?.files.some(f => f.indexStatus !== ' ' && f.indexStatus !== '?')
    if (!hasStaged) {
      setCommitError('Нет файлов в коммите — добавьте их кнопкой «Добавить всё» или «+» у файла')
      return
    }
    setCommitLoading(true)
    setCommitError(null)
    try {
      const result = await window.syntee.git.commit({ workdir, message: commitMessage }) as
        { success: boolean; error?: string }
      if (result.success) {
        setCommitMessage('')
        await refresh()
      } else {
        setCommitError(result.error ?? 'Commit failed')
      }
    } catch (e) {
      setCommitError(String((e as Error)?.message ?? e))
    } finally {
      setCommitLoading(false)
    }
  }, [workdir, commitMessage, status, refresh])

  // ── Pull / Push / Sync ──────────────────────────────────────────────
  const handlePull = useCallback(async () => {
    if (!workdir) return
    setSyncLoading(true)
    try {
      const result = await window.syntee.git.pull({ workdir }) as { success: boolean; error?: string }
      if (!result.success) {
        setCommitError(result.error ?? 'Pull failed')
      }
      await refresh()
    } catch (e) {
      setCommitError(String((e as Error)?.message ?? e))
    } finally { setSyncLoading(false) }
  }, [workdir, refresh])

  const handlePush = useCallback(async () => {
    if (!workdir) return
    setSyncLoading(true)
    try {
      const result = await window.syntee.git.push({ workdir, branch: status?.branch ?? undefined }) as
        { success: boolean; error?: string }
      if (!result.success) {
        setCommitError(result.error ?? 'Push failed')
      }
      await refresh()
    } catch (e) {
      setCommitError(String((e as Error)?.message ?? e))
    } finally { setSyncLoading(false) }
  }, [workdir, status, refresh])

  const handleSync = useCallback(async () => {
    if (!workdir) return
    setSyncLoading(true)
    try {
      await window.syntee.git.pull({ workdir })
      await window.syntee.git.push({ workdir, branch: status?.branch ?? undefined })
      await refresh()
    } catch (e) {
      setCommitError(String((e as Error)?.message ?? e))
    } finally { setSyncLoading(false) }
  }, [workdir, status, refresh])

  const handleCheckout = useCallback(async (branch: string) => {
    if (!workdir) return
    setBranchSwitchLoading(branch)
    try {
      // Общий стор: по локальной ветке main делает обычный checkout.
      // Авто-stash нет; ошибку git хук бросает с читаемой причиной.
      // Успех — без тоста (тихо, как в VS Code), иначе панель выглядит
      // «не переключающей ветки».
      await checkoutBranch({ branch })
      setBranchDropdownOpen(false)
      await refresh()
    } catch (e) {
      useToast.getState().add(String((e as Error)?.message ?? e), 'error')
    } finally { setBranchSwitchLoading(null) }
  }, [workdir, checkoutBranch, refresh])

  const handleCreateBranch = useCallback(async () => {
    if (!workdir || !newBranchName.trim()) return
    setBranchSwitchLoading('__new__')
    try {
      await createBranch(newBranchName.trim(), { checkout: true })
      setNewBranchName('')
      setShowNewBranchInput(false)
      await refresh()
    } catch (e) {
      useToast.getState().add(String((e as Error)?.message ?? e), 'error')
    } finally { setBranchSwitchLoading(null) }
  }, [workdir, newBranchName, createBranch, refresh])

  const fileTree = useMemo(() => status?.files ? buildFileTree(status.files) : [], [status])

  // Auto-expand только top-level директорий при загрузке/обновлении статуса.
  // Раньше раскрывались ВСЕ вложенные директории — для проектов с сотнями
  // изменённых файлов это рендерило сотни DOM-узлов синхронно → freeze.
  // Теперь раскрываем только директории первого уровня.
  useEffect(() => {
    if (fileTree.length > 0) {
      const topLevelDirs = fileTree.filter(n => n.isDir).map(n => n.path)
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExpandedDirs(new Set(topLevelDirs))
    }
  }, [fileTree])

  const statusGroups = useMemo(() => status?.files ? groupByStatus(status.files) : null, [status])
  // Сколько файлов реально уйдёт в коммит (индекс, не рабочая директория).
  const stagedCount = statusGroups?.staged.length ?? 0
  // Файлы, у которых есть НЕ добавленная часть (untracked или правка поверх
  // staged) — частично staged файл считается и там, и там, это корректно.
  const notStagedCount = status?.files
    ? status.files.filter(f => f.indexStatus === '?' || (f.worktreeStatus !== ' ' && f.worktreeStatus !== '?')).length
    : 0

  // Имя ветки в шапке: как только общий стор хоть раз прочитал список
  // (lastLoadedAt !== null), показываем ТОЛЬКО его current — иначе старый
  // status.branch (30-секундный поллинг) «замораживал» шапку на прежней ветке.
  // null при уже прочитанном списке = detached HEAD, а не «нет данных».
  const branchesKnown = branchesLastLoadedAt !== null
  const displayBranch = branchesKnown ? currentBranch : (status?.branch ?? null)
  const displayBranchLabel = displayBranch ?? (branchesKnown ? 'detached' : '…')
  const displayBranchTitle = displayBranch ?? (branchesKnown ? 'Detached HEAD' : 'Ветка не определена')

  // Flat tree для виртуализации (tree mode). При поиске — раскрываем все
  // директории автоматически и фильтруем файлы по имени.
  const flatTreeNodes = useMemo(
    () => listMode === 'tree' ? flattenGitTree(fileTree, expandedDirs, search) : [],
    [fileTree, expandedDirs, search, listMode],
  )

  const treeVirtualizer = useVirtualizer({
    count: flatTreeNodes.length,
    getScrollElement: () => treeScrollRef.current,
    estimateSize: () => 28,
    overscan: 8,
  })

  // ── Adaptive review: узкая панель = список ИЛИ правки ────────────────
  // Ширина меряется ResizeObserver'ом (panelRootRef), а не media query:
  // панель ресайзится пользователем и не совпадает с шириной окна.
  const reviewActive = narrow && reviewing && (!!selectedFile || !!selectedCommit)

  // «Видимые изменённые файлы» — в том же порядке, что и в списке:
  // tree-режим → порядок flat-дерева (уже отфильтрован поиском и раскрытием),
  // status-режим → порядок групп Staged/Unstaged/Untracked с тем же фильтром.
  const visibleChangedFiles = useMemo<GitFileStatus[]>(() => {
    const all = status?.files ?? []
    const q = search.toLowerCase().trim()
    const matches = (f: GitFileStatus) => !q || f.path.toLowerCase().includes(q)
    if (listMode === 'tree') {
      const byPath = new Map(all.map(f => [f.path, f]))
      const ordered: GitFileStatus[] = []
      for (const node of flatTreeNodes) {
        if (node.isDir) continue
        const file = node.file ?? byPath.get(node.path)
        if (file) ordered.push(file)
      }
      // Выбранный файл может лежать в свёрнутой директории — тогда порядок
      // дерева не содержит его. В этом случае навигация идёт по общему
      // списку изменённых файлов (с тем же фильтром), чтобы счётчик и
      // ‹ › не «теряли» текущий файл.
      if (selectedFile && !ordered.some(f => f.path === selectedFile)) {
        return all.filter(matches)
      }
      return ordered
    }
    if (!statusGroups) return all.filter(matches)
    const seen = new Set<string>()
    return [...statusGroups.staged, ...statusGroups.unstaged, ...statusGroups.untracked].filter(file => {
      if (!matches(file) || seen.has(file.path)) return false
      seen.add(file.path)
      return true
    })
  }, [status, search, listMode, flatTreeNodes, statusGroups, selectedFile])

  const fileNav = useMemo(() => {
    if (!selectedFile) return null
    const index = visibleChangedFiles.findIndex(f => f.path === selectedFile)
    if (index < 0) return null
    return { index, total: visibleChangedFiles.length }
  }, [selectedFile, visibleChangedFiles])

  const stepFile = useCallback((dir: 1 | -1) => {
    const files = visibleChangedFiles
    if (files.length < 2) return
    const current = selectedFile ? files.findIndex(f => f.path === selectedFile) : -1
    const nextIndex = current < 0
      ? (dir === 1 ? 0 : files.length - 1)
      : (current + dir + files.length) % files.length
    void loadDiff(files[nextIndex])
  }, [visibleChangedFiles, selectedFile, loadDiff])

  const handlePrevFile = useCallback(() => stepFile(-1), [stepFile])
  const handleNextFile = useCallback(() => stepFile(1), [stepFile])

  // Назад к списку: фильтр/выбор — обычный стейт (не трогаем), скролл —
  // восстанавливаем в layout-effect после того, как список снова display:flex.
  const [restoreScrollTick, setRestoreScrollTick] = useState(0)
  const handleBackToList = useCallback(() => {
    setReviewing(false)
    setRestoreScrollTick(t => t + 1)
  }, [])

  useEffect(() => {
    if (reviewing || restoreScrollTick === 0) return
    const el = treeScrollRef.current
    if (el) el.scrollTop = listScrollRef.current
  }, [reviewing, restoreScrollTick])

  // Запоминаем скролл списка, пока он видим (иначе display:none обнулит его).
  useEffect(() => {
    const el = treeScrollRef.current
    if (!el || reviewActive) return
    const onScroll = () => {
      if (el.clientHeight > 0) listScrollRef.current = el.scrollTop
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [reviewActive, activeSection, listMode])

  // Горячие клавиши review: Alt+↑/↓ — файл, Esc — назад к списку.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!visible || e.defaultPrevented) return
      if (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable=true]') && !e.target.closest('.monaco-editor')) return
      if (activeSection === 'changes' && selectedFile && (!narrow || reviewActive) && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault()
        stepFile(e.key === 'ArrowDown' ? 1 : -1)
        return
      }
      if (e.key === 'Escape' && reviewActive) {
        e.preventDefault()
        handleBackToList()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, activeSection, selectedFile, narrow, stepFile, reviewActive, handleBackToList])

  const renderStatusGroup = (label: string, files: GitFileStatus[], groupCls: string) => {
    if (files.length === 0) return null
    return (
      <div className="git-status-group" key={label}>
        <div className="git-status-group__header">
          <span className={`git-status-group__dot ${groupCls}`} />
          <span className="git-status-group__label">{label}</span>
          <span className="git-status-group__count">{files.length}</span>
        </div>
        <div className="git-status-group__files">
          {files.map(file => (
            <StatusFileRow
              key={file.path}
              file={file}
              selected={selectedFile === file.path}
              stats={diffStats[file.path]}
              actionLoading={actionLoading}
              onStage={handleStage}
              onUnstage={handleUnstage}
              onDiscard={handleDiscard}
              onLoadDiff={loadDiff}
              onCopyPath={handleCopyPath}
              onOpenInEditor={handleOpenInEditor}
            />
          ))}
        </div>
      </div>
    )
  }

  if (!workdir) {
    return (
      <div className="git-panel git-panel--empty">
        <AppIcon name="git" size="lg" tone="muted" />
        <p>Нет рабочей директории</p>
        <p className="git-panel__hint">Выберите проект, чтобы увидеть git-статус</p>
      </div>
    )
  }

  if (notARepo) {
    return (
      <div className="git-panel git-panel--empty">
        <AppIcon name="git" size="lg" tone="muted" />
        <p>Не git-репозиторий</p>
        <p className="git-panel__hint">В этой папке нет git-репозитория</p>
      </div>
    )
  }

  if (error && !status) {
    return (
      <div className="git-panel git-panel--empty">
        <AppIcon name="x" size="lg" tone="danger" />
        <p>Ошибка загрузки</p>
        <p className="git-panel__hint">{error}</p>
        <button className="git-panel__retry" onClick={refresh}>
          <AppIcon name="refreshCw" size="xs" /> Повторить
        </button>
      </div>
    )
  }

  return (
    <div
      ref={panelRootRef}
      className={`git-panel${narrow ? ' git-panel--narrow' : ''}${reviewActive ? ' git-panel--reviewing' : ''}`}
    >
      <div className="git-panel__files">
        <div className="git-panel__header">
          <div className="git-panel__branch" ref={branchDropdownRef}>
            <AppIcon name="git-branch" size="xs" />
            <button
              className="git-panel__branch-btn"
              title={displayBranchTitle}
              onClick={() => {
                setBranchDropdownOpen(prev => !prev)
                setShowNewBranchInput(false)
              }}
            >
              <span className="git-panel__branch-name">{displayBranchLabel}</span>
              <AppIcon name="chevronDown" size="xs" />
            </button>
            {branchDropdownOpen && (
              <div className="git-panel__branch-dropdown">
                <div className="git-panel__branch-dropdown-header">
                  <span>Ветки</span>
                  <button
                    className="git-panel__branch-new-btn"
                    title="Новая ветка"
                    onClick={() => setShowNewBranchInput(prev => !prev)}
                  >
                    <AppIcon name="plus" size="xs" />
                  </button>
                </div>
                {showNewBranchInput && (
                  <div className="git-panel__branch-new">
                    <input
                      type="text"
                      placeholder="Имя ветки…"
                      value={newBranchName}
                      onChange={e => setNewBranchName(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') void handleCreateBranch() }}
                      autoFocus
                    />
                    <button
                      title="Создать и переключиться"
                      onClick={() => void handleCreateBranch()}
                      disabled={branchSwitchLoading === '__new__'}
                    >
                      <AppIcon name="check" size="xs" />
                    </button>
                  </div>
                )}
                <div className="git-panel__branch-list">
                  {localBranches.length === 0 && branchesLoading && (
                    <div className="git-panel__branch-note">
                      <AppIcon name="loader" size="xs" animation="spin" />
                      <span>Загрузка веток…</span>
                    </div>
                  )}
                  {localBranches.length === 0 && !branchesLoading && (
                    <div className="git-panel__branch-note">
                      <span>{branchesError ? 'Не удалось прочитать ветки' : 'Веток нет'}</span>
                    </div>
                  )}

                  {/* Только локальные: переключение. Удаления здесь нет —
                      IPC git:branchDelete в main/preload не реализован. */}
                  {localBranches.map(b => (
                    <button
                      key={`local:${b.name}`}
                      className={`git-panel__branch-item ${b.current ? 'git-panel__branch-item--current' : ''}`}
                      onClick={() => void handleCheckout(b.name)}
                      disabled={b.current || branchSwitchLoading === b.name}
                      title={b.name}
                    >
                      {b.current && <AppIcon name="check" size="xs" />}
                      <span className="git-panel__branch-item-name">{b.name}</span>
                      {branchSwitchLoading === b.name && <AppIcon name="loader" size="xs" animation="spin" />}
                    </button>
                  ))}

                  {/* Ошибки — тихие, строкой внизу списка (без тоста/модалки). */}
                  {branchesError && localBranches.length > 0 && (
                    <div className="git-panel__branch-note git-panel__branch-note--error" title={branchesError}>
                      <AppIcon name="alertCircle" size="xs" tone="warning" />
                      <span>{branchesError}</span>
                    </div>
                  )}
                  {branchesRemoteError && (
                    <div className="git-panel__branch-note git-panel__branch-note--error" title={branchesRemoteError}>
                      <AppIcon name="alertTriangle" size="xs" tone="warning" />
                      <span>fetch: {branchesRemoteError}</span>
                    </div>
                  )}
                  <button
                    className="git-panel__branch-refresh"
                    title="Обновить список веток и удалённые (git fetch)"
                    onClick={() => { void refreshBranches({ force: true }); void refreshRemoteBranches({ force: true }) }}
                    disabled={branchesLoading}
                  >
                    <AppIcon name="refreshCw" size="xs" animation={branchesLoading ? 'spin' : 'none'} />
                    <span>Обновить</span>
                  </button>
                </div>
              </div>
            )}
            {(status?.ahead ?? 0) > 0 && (
              <span className="git-panel__ahead-behind git-panel__ahead-behind--ahead" title="Ahead">
                ↑{status?.ahead}
              </span>
            )}
            {(status?.behind ?? 0) > 0 && (
              <span className="git-panel__ahead-behind git-panel__ahead-behind--behind" title="Behind">
                ↓{status?.behind}
              </span>
            )}
            {((status?.ahead ?? 0) > 0 || (status?.behind ?? 0) > 0) && (
              <button
                className="git-panel__sync-btn"
                title="Синхронизировать (pull + push)"
                onClick={() => void handleSync()}
                disabled={syncLoading}
              >
                <AppIcon name="refreshCw" size="xs" animation={syncLoading ? 'spin' : 'none'} />
              </button>
            )}
          </div>
          <div className="git-panel__header-actions">
            {/* Ручной Refresh — то же, что в GitTools: локальный refresh панели
                (status/log/diff) + общий стор веток (список + remote-fetch).
                Раньше кнопка дёргала только локальный status, и новые удалённые
                ветки появлялись лишь после переоткрытия dropdown. */}
            <button
              className="git-panel__refresh"
              title="Обновить (включая git fetch)"
              onClick={() => { void refresh(); void refreshBranches(); void refreshRemoteBranches() }}
              disabled={loading}
            >
              <AppIcon name="refreshCw" size="xs" animation={loading ? 'spin' : 'none'} />
            </button>
            <div className="git-panel__action-menu-wrap" ref={actionMenuRef}>
              <button className="git-panel__header-btn" title="Действия Git" onClick={() => setActionMenuOpen(prev => !prev)}>
                <AppIcon name="moreHorizontal" size="xs" />
              </button>
              {actionMenuOpen && (
                <div className="git-panel__action-menu">
                  <button onClick={() => { setActionMenuOpen(false); void handleStageAll() }} disabled={actionLoading === '__all__' || !status?.files.length}>
                    <AppIcon name="plus" size="xs" /> Добавить всё
                  </button>
                  <button onClick={() => { setActionMenuOpen(false); void handleUnstageAll() }} disabled={actionLoading === '__all__' || !status?.files.length}>
                    <AppIcon name="minus" size="xs" /> Убрать всё из коммита
                  </button>
                  <button onClick={() => { setActionMenuOpen(false); void handlePull() }} disabled={syncLoading}>
                    <AppIcon name="arrowDown" size="xs" /> Pull
                  </button>
                  <button onClick={() => { setActionMenuOpen(false); void handlePush() }} disabled={syncLoading}>
                    <AppIcon name="arrowUp" size="xs" /> Push
                  </button>
                  <button onClick={() => { setActionMenuOpen(false); void handleStash() }} disabled={stashLoading || !status?.files.length}>
                    <AppIcon name="archive" size="xs" /> Спрятать изменения (stash)
                  </button>
                  <button onClick={() => { setActionMenuOpen(false); void handleStashPop() }} disabled={stashLoading || !stashes.length}>
                    <AppIcon name="download" size="xs" /> Применить последний stash
                  </button>
                  <div className="git-panel__action-menu-divider" />
                  <button className="git-panel__action-menu-danger" onClick={() => { setActionMenuOpen(false); void handleDiscardAll() }} disabled={actionLoading === '__all__' || !status?.files.length}>
                    <AppIcon name="undo" size="xs" /> Отменить все изменения
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="git-panel__sections">
          {(['changes', 'history', 'stashes'] as const).map(section => (
            <button key={section} className={activeSection === section ? 'git-panel__section--active' : ''} onClick={() => setActiveSection(section)}>
              {section === 'changes' ? 'Изменения' : section === 'history' ? 'История' : 'Stash'}
              {section === 'changes' && status?.files.length ? <span>{status.files.length}</span> : null}
              {section === 'stashes' && stashes.length ? <span>{stashes.length}</span> : null}
            </button>
          ))}
        </div>

        {activeSection === 'changes' && <details className="git-panel__commit-disclosure">
          <summary className="git-panel__commit-summary">
            <AppIcon name="git" size="xs" />
            <span className="git-panel__commit-summary-title">Создать коммит</span>
            {commitMessage.trim() && <span className="git-panel__commit-draft">Черновик</span>}
            {stagedCount > 0 && <span className="git-panel__commit-count">В коммит: {stagedCount}</span>}
            <AppIcon className="git-panel__commit-chevron" name="chevronDown" size="xs" />
          </summary>
          <div className="git-panel__commit">
            <textarea
              className="git-panel__commit-input"
              aria-label="Сообщение коммита"
              placeholder="Сообщение коммита… (Ctrl+Enter — коммит)"
              value={commitMessage}
              onChange={e => { setCommitMessage(e.target.value); setCommitError(null) }}
              onKeyDown={e => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault()
                  void handleCommit()
                }
              }}
              rows={2}
            />
            {commitError && (
              <div className="git-panel__commit-error">{commitError}</div>
            )}
            <div className="git-panel__commit-actions">
              <button
                className="git-panel__commit-btn"
                onClick={() => void handleCommit()}
                disabled={!commitMessage.trim() || commitLoading || stagedCount === 0}
                title={stagedCount === 0
                  ? 'Сначала добавьте файлы в коммит'
                  : `Закоммитить ${stagedCount} файл(ов) из индекса`}
              >
                {commitLoading ? (
                  <AppIcon name="loader" size="xs" animation="spin" />
                ) : (
                  <AppIcon name="check" size="xs" />
                )}
                <span>{stagedCount > 0 ? `Коммит · ${stagedCount}` : 'Коммит'}</span>
              </button>
              <button
                className="git-panel__commit-add-all"
                onClick={() => void handleStageAll()}
                disabled={actionLoading === '__all__' || !status?.files.length}
                title="Добавить все изменённые файлы в коммит (git add -A)"
              >
                <AppIcon name="plus" size="xs" />
                <span>Добавить всё</span>
              </button>
            </div>
            <div className="git-panel__commit-hint">
              {stagedCount > 0
                ? `В коммит: ${stagedCount} · не добавлено: ${notStagedCount}`
                : 'Ничего не добавлено — коммит только по индексу'}
            </div>
          </div>
        </details>}

        {activeSection === 'changes' && <div className="git-panel__files-body">
          {loading && !status ? (
            <div className="git-panel__loading">
              <AppIcon name="loader" size="sm" animation="spin" />
              <span>Загрузка...</span>
            </div>
          ) : status?.clean ? (
            <div className="git-panel__clean">
              <AppIcon name="check" size="md" tone="success" />
              <p>Нет изменений</p>
              <span>Рабочая директория чиста</span>
            </div>
          ) : (
            <>
              <div className="git-panel__mode-switch">
                <button
                  className={`git-panel__mode-btn ${listMode === 'tree' ? 'git-panel__mode-btn--active' : ''}`}
                  onClick={() => setListMode('tree')}
                  title="Дерево файлов"
                >
                  <AppIcon name="folder" size="xs" />
                  <span>Дерево</span>
                </button>
                <button
                  className={`git-panel__mode-btn ${listMode === 'status' ? 'git-panel__mode-btn--active' : ''}`}
                  onClick={() => setListMode('status')}
                  title="По статусам (Staged / Unstaged / Untracked)"
                >
                  <AppIcon name="listChecks" size="xs" />
                  <span>Статусы</span>
                </button>
              </div>
              <div className="git-panel__search">
                <AppIcon name="search" size="xs" tone="muted" />
                <input
                  className="git-panel__search-input"
                  type="text"
                  placeholder="Фильтр файлов…"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                />
                {search && (
                  <button className="git-panel__search-clear" onClick={() => setSearch('')} title="Очистить">
                    <AppIcon name="x" size="xs" />
                  </button>
                )}
              </div>
              <div className="git-panel__file-list" ref={treeScrollRef}>
                {listMode === 'tree'
                  ? (
                    flatTreeNodes.length > 0 ? (
                      <div style={{ height: treeVirtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
                        {treeVirtualizer.getVirtualItems().map(vItem => (
                          <GitTreeRow
                            key={flatTreeNodes[vItem.index].key}
                            node={flatTreeNodes[vItem.index]}
                            vItemStart={vItem.start}
                            selectedFile={selectedFile}
                            diffStats={diffStats}
                            actionLoading={actionLoading}
                            onToggleDir={toggleDir}
                            onLoadDiff={loadDiff}
                            onStage={handleStage}
                            onUnstage={handleUnstage}
                            onDiscard={handleDiscard}
                            onCopyPath={handleCopyPath}
                            onOpenInEditor={handleOpenInEditor}
                          />
                        ))}
                      </div>
                    ) : (
                      search && <div className="git-panel__search-empty">Ничего не найдено</div>
                    )
                  )
                  : statusGroups && (() => {
                      const q = search.toLowerCase().trim()
                      const filterFn = (f: GitFileStatus) => !q || f.path.toLowerCase().includes(q)
                      const staged = statusGroups.staged.filter(filterFn)
                      const unstaged = statusGroups.unstaged.filter(filterFn)
                      const untracked = statusGroups.untracked.filter(filterFn)
                      if (!staged.length && !unstaged.length && !untracked.length && q) {
                        return <div className="git-panel__search-empty">Ничего не найдено</div>
                      }
                      return (
                        <div className="git-panel__status-groups">
                          {renderStatusGroup('В коммит', staged, 'git-status-group__dot--staged')}
                          {renderStatusGroup('Не добавлено', unstaged, 'git-status-group__dot--unstaged')}
                          {renderStatusGroup('Новые файлы', untracked, 'git-status-group__dot--untracked')}
                        </div>
                      )
                    })()
                }
              </div>
            </>
          )}
        </div>}

        {activeSection === 'history' && (
          <div className="git-panel__section-content git-panel__history-list">
            {log.length === 0 ? <div className="git-panel__section-empty">История коммитов пуста</div> : log.map(entry => (
              <button key={entry.hash} className={`git-log-item ${selectedCommit?.hash === entry.hash ? 'git-log-item--selected' : ''}`} title={entry.message} onClick={() => loadCommit(entry)}>
                <span className="git-log-item__hash">{entry.shortHash}</span>
                <span className="git-log-item__msg">{entry.message.split('\n')[0]}</span>
                <span className="git-log-item__author">{entry.author}</span>
                <span className="git-log-item__date">{entry.date}</span>
              </button>
            ))}
          </div>
        )}
        {activeSection === 'stashes' && (
          <div className="git-panel__section-content git-panel__stash-list">
            <div className="git-panel__stash-toolbar">
              <span>{stashes.length ? `${stashes.length} сохранений` : 'Сохранённых изменений нет'}</span>
              {stashes.length > 0 && <button onClick={() => void handleStashPop()} disabled={stashLoading}><AppIcon name="download" size="xs" /> Применить последнее</button>}
            </div>
            {stashes.map(stash => <div className="git-panel__stash-item" key={stash.ref}>
              <AppIcon name="archive" size="xs" />
              <span className="git-panel__stash-ref">{stash.ref}</span>
              <span className="git-panel__stash-message" title={stash.message}>{stash.message}</span>
              <span className="git-panel__stash-date">{stash.date}</span>
            </div>)}
          </div>
        )}

        {/* Последние коммиты убраны: дублировали вкладку «История». */}
      </div>

      <GitDiffView
        selectedFile={selectedFile}
        selectedCommit={selectedCommit}
        viewMode={viewMode}
        diffLoading={diffLoading}
        diffError={diffError}
        diff={diff}
        diffVersions={diffVersions}
        fileLoading={fileLoading}
        fileContent={fileContent}
        commitFiles={commitFiles}
        selectedCommitFile={selectedCommitFile}
        onViewMode={setViewMode}
        onLoadFileContent={loadFileContent}
        onOpenInViewer={handleOpenInViewer}
        onOpenInEditor={handleOpenInEditor}
        onLoadCommitFileDiff={loadCommitFileDiff}
        narrow={narrow}
        onBack={handleBackToList}
        fileNav={fileNav}
        onPrevFile={handlePrevFile}
        onNextFile={handleNextFile}
      />
    </div>
  )
}

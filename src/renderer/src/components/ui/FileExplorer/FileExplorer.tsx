import { useState, useEffect, useCallback, useRef, useMemo, memo } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useShallow } from 'zustand/react/shallow'
import AppIcon from '../AppIcon/AppIcon'
import FileIcon from '../FileIcon/FileIcon'
import { useFileTabsStore } from '../../../store/fileTabs.store'
import FileTreeContextMenu from './FileTreeContextMenu'
import type { MenuPos } from '../../../utils/contextMenuPosition'
import './FileExplorer.css'

// ── Проводник проекта (правая панель) ───────────────────────────────────
// Показывает ВСЁ содержимое проекта (showAll: true — dot-файлы, .git,
// node_modules, dist…), без фильтров. Дерево ленивое: папка читается только
// когда она раскрыта и достижима (дети свёрнутых папок не читаются).
//
// Live-обновление: на каждую ВИДИМУЮ (раскрытую) папку ставится fs.watch на
// бэке (fs:watchDirectories, scopeId на инстанс). Изменения приходят
// пачкой {scopeId, relPaths} — перечитываем ТОЛЬКО эти папки, с
// коалесценцией и защитой от гонок (последний ответ побеждает). Дерево,
// раскрытие и скролл при обновлении не сбрасываются.
//
// Fallback: пока панель видима — редкий recap по focus/visibilitychange и
// таймеру (bounded: не больше RECAP_DIR_LIMIT папок за раз), на случай
// пропущенных событий watcher'а (сетевые диски, пересозданные папки).

interface FsEntry {
  name: string
  path: string
  relPath: string
  isDir: boolean
  isSymlink: boolean
  size: number
  mtime: number
}

interface FileExplorerProps {
  workdir: string | null
  /** Панель реально видима (открыта, активен таб «Файлы», окно не скрыто). */
  visible?: boolean
  onFileOpen?: () => void
}

interface ListDirResult {
  success: boolean
  entries: FsEntry[]
  truncated?: boolean
  error?: string
}

interface SearchFilesResult {
  success: boolean
  entries: FsEntry[]
  truncated?: boolean
  error?: string
}

// ── Flat node for virtualization ────────────────────────────────────────
interface FlatNode {
  relPath: string
  name: string
  absPath: string
  isDir: boolean
  depth: number
  isOpen: boolean
  isLoading: boolean
  isSelected: boolean
  /** Папка-родитель (для результатов поиска — как в VS Code). */
  hint?: string
}

// Ограничения: watcher на бэке всё равно bounded (MAX_WATCHED_DIRS),
// recap — чтобы не дёргать тысячи readdir при большом дереве.
const WATCH_DIR_LIMIT = 120
const RECAP_DIR_LIMIT = 60
const DIR_CHANGE_COALESCE_MS = 120
const RECAP_INTERVAL_MS = 20_000
const RECAP_MIN_GAP_MS = 2_500
const WATCH_SYNC_DEBOUNCE_MS = 150
const SEARCH_LIMIT = 500

// Раскрытые папки запоминаются по workdir на время жизни окна: компонент
// перемонтируется при смене проекта (key={workdir}), но вернувшись к
// проекту пользователь видит прежнюю раскладку.
const expandedByWorkdir = new Map<string, Set<string>>()

const EMPTY_TREE: Record<string, FsEntry[]> = Object.create(null)

function withDir(tree: Record<string, FsEntry[]>, relPath: string, entries: FsEntry[]) {
  const next: Record<string, FsEntry[]> = Object.assign(Object.create(null), tree)
  next[relPath] = entries
  return next
}

function sameEntries(a: FsEntry[] | undefined, b: FsEntry[]) {
  return a !== undefined && a.length === b.length && a.every((entry, i) => (
    entry.relPath === b[i].relPath && entry.isDir === b[i].isDir && entry.isSymlink === b[i].isSymlink
  ))
}

/** Достижимые (видимые) папки: корень + цепочка раскрытых папок. */
function collectReachableDirs(
  tree: Record<string, FsEntry[]>,
  expanded: Set<string>,
  limit = Infinity,
): string[] {
  // Свёрнутый корень — в дереве ничего не видно, читаем/слушаем только его.
  if (!expanded.has('')) return ['']
  const out: string[] = []
  const stack: string[] = ['']
  const seen = new Set<string>()
  while (stack.length > 0 && out.length < limit) {
    const rel = stack.pop() as string
    if (seen.has(rel)) continue
    seen.add(rel)
    out.push(rel)
    const entries = tree[rel]
    if (!entries) continue
    for (const child of entries) {
      if (child.isDir && expanded.has(child.relPath)) stack.push(child.relPath)
    }
  }
  return out
}

function buildFlatTree(
  tree: Record<string, FsEntry[]>,
  expanded: Set<string>,
  loadingDir: Set<string>,
  selectedFile: string | null,
): FlatNode[] {
  const result: FlatNode[] = []
  // Корень показывается в шапке панели, в списке — только его содержимое.
  const walk = (entry: FsEntry, depth: number) => {
    const isOpen = entry.isDir && expanded.has(entry.relPath)
    result.push({
      relPath: entry.relPath,
      name: entry.name,
      absPath: entry.path,
      isDir: entry.isDir,
      depth,
      isOpen,
      isLoading: loadingDir.has(entry.relPath),
      isSelected: !entry.isDir && selectedFile === entry.relPath,
    })
    if (!isOpen) return
    const children = tree[entry.relPath]
    if (!children) return
    for (const child of children) walk(child, depth + 1)
  }
  for (const child of tree[''] ?? []) walk(child, 0)
  return result
}

export default function FileExplorer({ workdir, visible = true, onFileOpen }: FileExplorerProps) {
  // Дерево живёт вместе с корнем: при смене workdir без remount старые
  // данные не «прилипают» к новому проекту (derived tree становится пустым).
  const [treeState, setTreeState] = useState<{
    root: string | null
    dirs: Record<string, FsEntry[]>
  }>({ root: null, dirs: {} })
  const tree = treeState.root === workdir ? treeState.dirs : EMPTY_TREE
  const updateDirs = useCallback(
    (root: string, fn: (dirs: Record<string, FsEntry[]>) => Record<string, FsEntry[]>) => {
      setTreeState(prev => {
        const dirs = fn(prev.root === root ? prev.dirs : EMPTY_TREE)
        return prev.root === root && dirs === prev.dirs ? prev : { root, dirs }
      })
    },
    [],
  )
  const [truncatedDirs, setTruncatedDirs] = useState<Set<string>>(new Set())
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(expandedByWorkdir.get(workdir ?? '') ?? ['']),
  )
  const [loadingDir, setLoadingDir] = useState<Set<string>>(new Set())
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [searchResults, setSearchResults] = useState<FsEntry[] | null>(null)
  const [searchTruncated, setSearchTruncated] = useState(false)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  // Подписка на открытые файловые табы — для badge в дереве.
  const openFileTabs = useFileTabsStore(useShallow(s => s.openFileTabs))
  const openFileRelPaths = useMemo(() => new Set(openFileTabs.map(t => t.relPath)), [openFileTabs])
  const activeFileTabId = useFileTabsStore(s => s.activeFileTabId)
  const tabWorkdir = useFileTabsStore(s => s.workdir)

  // Контекстное меню (ПКМ на файле/папке)
  const closeContextMenu = useCallback(() => setCtxMenu(null), [])
  const [ctxMenu, setCtxMenu] = useState<{
    relPath: string
    absPath: string
    isDir: boolean
    pos: MenuPos
  } | null>(null)

  // scopeId watcher'а и поиска — на проект (пересоздаётся при смене root:
  // бэкенд держит watcher'ы per-scope и сам снимает их при смене root).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const scopeId = useMemo(() => `explorer-${crypto.randomUUID()}`, [workdir])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const searchScopeId = useMemo(() => `explorer-search-${crypto.randomUUID()}`, [workdir])

  // Актуальные значения для стабильных callback'ов.
  const treeRef = useRef(tree)
  treeRef.current = tree
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const workdirRef = useRef(workdir)
  workdirRef.current = workdir
  const inflightRef = useRef(new Set<string>())
  // seq на папку: применяем только самый свежий ответ (защита от гонок).
  const seqRef = useRef(new Map<string, number>())
  const watchedSigRef = useRef('')
  const pendingRef = useRef(new Set<string>())
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastRecapRef = useRef(0)
  const recapCursorRef = useRef(0)

  const rootName = workdir ? (workdir.split(/[\\/]/).filter(Boolean).pop() || workdir) : ''

  // ── Чтение одной папки ────────────────────────────────────────────────
  const loadDir = useCallback(async (relPath: string, opts?: { silent?: boolean }) => {
    const root = workdirRef.current
    if (!root) return
    const seq = (seqRef.current.get(relPath) ?? 0) + 1
    seqRef.current.set(relPath, seq)
    inflightRef.current.add(relPath)
    if (!opts?.silent) {
      setLoadingDir(prev => {
        if (prev.has(relPath)) return prev
        const next = new Set(prev)
        next.add(relPath)
        return next
      })
    }
    try {
      const result = (await window.syntee.fs.listDirectory({
        root,
        relPath,
        showAll: true,
      })) as ListDirResult
      // Гонка/смена проекта: ответ устарел — не трогаем состояние.
      if (seqRef.current.get(relPath) !== seq || workdirRef.current !== root) return
      if (!result.success) {
        // Ошибку показываем только для корня: у отдельных папок может не быть
        // прав — это не повод заливать всю панель ошибкой.
        if (relPath === '') {
          setError(result.error ?? 'Не удалось прочитать папку')
        } else {
          // Не стираем уже загруженное содержимое (иначе дерево «схлопнется»).
          updateDirs(root, prev => (prev[relPath] !== undefined ? prev : withDir(prev, relPath, [])))
        }
      } else {
        updateDirs(root, prev => sameEntries(prev[relPath], result.entries)
          ? prev : withDir(prev, relPath, result.entries))
        setTruncatedDirs(prev => {
          const has = prev.has(relPath)
          const should = result.truncated === true
          if (has === should) return prev
          const next = new Set(prev)
          if (should) next.add(relPath)
          else next.delete(relPath)
          return next
        })
        if (relPath === '') setError(null)
      }
    } catch (e) {
      if (seqRef.current.get(relPath) !== seq || workdirRef.current !== root) return
      if (relPath === '') setError(String((e as Error)?.message ?? e))
      else updateDirs(root, prev => (prev[relPath] !== undefined ? prev : withDir(prev, relPath, [])))
    } finally {
      // Не снимаем маркер inflight у более свежего запроса той же папки.
      if (seqRef.current.get(relPath) === seq) inflightRef.current.delete(relPath)
      // Спиннер снимаем только если это последний запрос папки (более свежий
      // silent-запрос мог заменить наш; тогда он сам снимет маркер).
      if (seqRef.current.get(relPath) === seq) {
        setLoadingDir(prev => {
          if (!prev.has(relPath)) return prev
          const next = new Set(prev)
          next.delete(relPath)
          return next
        })
      }
    }
  }, [updateDirs])

  // ── Смена проекта без remount — безопасный сброс состояния ────────────
  const prevWorkdirRef = useRef<string | null>(workdir)
  useEffect(() => {
    if (prevWorkdirRef.current === workdir) return
    prevWorkdirRef.current = workdir
    seqRef.current.clear()
    inflightRef.current.clear()
    pendingRef.current.clear()
    watchedSigRef.current = ''
    lastRecapRef.current = 0
    recapCursorRef.current = 0
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current)
      flushTimerRef.current = null
    }
    setTreeState({ root: workdir, dirs: EMPTY_TREE })
    setTruncatedDirs(new Set())
    setLoadingDir(new Set())
    setRefreshing(false)
    setError(null)
    setSelectedFile(null)
    setSearchResults(null)
    setSearchError(null)
    setSearchLoading(false)
    setExpanded(new Set(expandedByWorkdir.get(workdir ?? '') ?? ['']))
  }, [workdir])

  // Запоминаем раскладку по проекту.
  useEffect(() => {
    if (!workdir) return
    expandedByWorkdir.set(workdir, new Set(expanded))
  }, [workdir, expanded])

  // ── Ленивая загрузка: только раскрытые и достижимые папки ─────────────
  // Пока панель скрыта — ничего не читаем; при появлении видимости recap
  // ниже загрузит корень и всё раскрытое.
  useEffect(() => {
    if (!workdir || !visible) return
    const reachable = collectReachableDirs(tree, expanded)
    for (const rel of reachable) {
      if (tree[rel] !== undefined) continue
      if (inflightRef.current.has(rel)) continue
      void loadDir(rel)
    }
  }, [workdir, visible, tree, expanded, loadDir])

  const toggleDir = useCallback((relPath: string) => {
    const wasOpen = expandedRef.current.has(relPath)
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(relPath)) next.delete(relPath)
      else next.add(relPath)
      return next
    })
    if (!wasOpen && !inflightRef.current.has(relPath)) {
      void loadDir(relPath, { silent: treeRef.current[relPath] !== undefined })
    }
  }, [loadDir])

  // ── Коалесценция обновлений от watcher'а ──────────────────────────────
  const flushPending = useCallback(() => {
    flushTimerRef.current = null
    if (pendingRef.current.size === 0) return
    const rels = [...pendingRef.current]
    pendingRef.current.clear()
    for (const rel of rels) {
      // Перечитываем только папки, которые реально участвуют в дереве.
      if (treeRef.current[rel] === undefined) continue
      void loadDir(rel, { silent: true })
    }
  }, [loadDir])

  const queueRefresh = useCallback((relPaths: string[]) => {
    if (!relPaths.length) return
    for (const rel of relPaths) pendingRef.current.add(rel)
    if (flushTimerRef.current) return
    flushTimerRef.current = setTimeout(flushPending, DIR_CHANGE_COALESCE_MS)
  }, [flushPending])

  // ── Recap (fallback, если watcher пропустил изменения) ────────────────
  const recap = useCallback((force?: boolean) => {
    if (!workdirRef.current) return
    // Первичная загрузка: корень ещё не читали — читаем его (и всё, что
    // раскрыто, подтянет ленивый эффект).
    if (treeRef.current[''] === undefined) {
      if (!inflightRef.current.has('')) void loadDir('')
      return
    }
    const now = Date.now()
    if (!force && now - lastRecapRef.current < RECAP_MIN_GAP_MS) return
    lastRecapRef.current = now
    const [, ...branches] = collectReachableDirs(treeRef.current, expandedRef.current)
    // Обход порциями с продвижением, чтобы не пропускать дальние ветки.
    const start = force || recapCursorRef.current >= branches.length ? 0 : recapCursorRef.current
    const end = start + RECAP_DIR_LIMIT - 1
    recapCursorRef.current = end
    for (const rel of ['', ...branches.slice(start, end)]) {
      if (inflightRef.current.has(rel)) continue
      void loadDir(rel, { silent: true })
    }
  }, [loadDir])

  // ── Watcher: подписка на изменения видимых папок ──────────────────────
  useEffect(() => {
    if (!workdir || !visible) return
    const off = window.syntee.fs.onDirectoriesChanged(payload => {
      if (!payload || payload.scopeId !== scopeId) return
      queueRefresh(payload.relPaths ?? [])
    })
    return () => {
      try {
        off?.()
      } catch {
        /* noop */
      }
    }
  }, [workdir, visible, scopeId, queueRefresh])

  // Синхронизация набора отслеживаемых папок с раскрытым деревом.
  useEffect(() => {
    if (!workdir || !visible) return
    const relPaths = collectReachableDirs(tree, expanded, WATCH_DIR_LIMIT)
    const sig = JSON.stringify(relPaths)
    if (sig === watchedSigRef.current) return
    const timer = setTimeout(() => {
      if (workdirRef.current !== workdir) return
      watchedSigRef.current = sig
      void window.syntee.fs
        .watchDirectories({ root: workdir, relPaths, scopeId })
        .catch(() => {
          // Watcher — оптимизация: при ошибке остаётся периодический recap.
          watchedSigRef.current = ''
        })
    }, WATCH_SYNC_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [workdir, visible, tree, expanded, scopeId])

  // Снятие watcher'ов при скрытии/размонтировании/смене проекта.
  useEffect(() => {
    if (!workdir || !visible) return
    const pending = pendingRef.current
    return () => {
      watchedSigRef.current = ''
      pending.clear()
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current)
      flushTimerRef.current = null
      try {
        window.syntee.fs.unwatchDirectories(scopeId)
      } catch {
        /* noop */
      }
    }
  }, [workdir, visible, scopeId])

  // Стали видимыми → мгновенный recap (могли пропустить изменения).
  useEffect(() => {
    if (!workdir || !visible) return
    recap(true)
  }, [workdir, visible, recap])

  // Фокус окна / возврат в документ → recap (не чаще RECAP_MIN_GAP_MS).
  useEffect(() => {
    if (!workdir || !visible) return
    const onFocus = () => recap()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') recap()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [workdir, visible, recap])

  // Периодический recap, пока панель видима.
  useEffect(() => {
    if (!workdir || !visible) return
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') recap()
    }, RECAP_INTERVAL_MS)
    return () => clearInterval(id)
  }, [workdir, visible, recap])

  // ── Ручное обновление: перечитываем видимые папки, не сбрасывая дерево ─
  const refreshAll = useCallback(() => {
    if (!workdir) return
    setRefreshing(true)
    const dirs = collectReachableDirs(treeRef.current, expandedRef.current)
    const targets = (dirs.length ? dirs : ['']).filter(rel => !inflightRef.current.has(rel))
    lastRecapRef.current = Date.now()
    void Promise.all(targets.map(rel => loadDir(rel, { silent: true }))).finally(() => {
      if (workdirRef.current === workdir) setRefreshing(false)
    })
  }, [workdir, loadDir])

  // ── Поиск по проекту (простой, без фильтров) ──────────────────────────
  useEffect(() => {
    const q = search.trim()
    if (!searchOpen || !q || !workdir) {
      setSearchResults(null)
      setSearchTruncated(false)
      setSearchLoading(false)
      setSearchError(null)
      return
    }
    if (!visible) return
    setSearchLoading(true)
    setSearchResults(null)
    setSearchError(null)
    setSearchTruncated(false)
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const result = (await window.syntee.fs.searchFiles({
          root: workdir,
          query: q,
          maxResults: SEARCH_LIMIT,
          scopeId: searchScopeId,
          showAll: true,
        })) as SearchFilesResult
        if (cancelled) return
        if (result.success) {
          setSearchResults(result.entries)
          setSearchTruncated(result.truncated === true)
          setSearchError(null)
        } else {
          setSearchResults([])
          setSearchTruncated(false)
          setSearchError(result.error ?? 'Ошибка поиска')
        }
      } catch (e) {
        if (cancelled) return
        setSearchResults([])
        setSearchTruncated(false)
        setSearchError(String((e as Error)?.message ?? e))
      } finally {
        if (!cancelled) setSearchLoading(false)
      }
    }, 200)
    return () => {
      cancelled = true
      clearTimeout(timer)
      window.syntee.fs.cancelSearch(searchScopeId)
    }
  }, [search, searchOpen, workdir, searchScopeId, visible])

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setSearch('')
    setSearchResults(null)
    setSearchError(null)
    setSearchTruncated(false)
  }, [])

  // ── Клик по файлу → открыть таб в правой панели ───────────────────────
  const openFile = useCallback((relPath: string) => {
    const root = workdirRef.current
    if (!root) return
    setSelectedFile(relPath)
    void useFileTabsStore.getState().openFile(relPath, root)
    onFileOpen?.()
  }, [onFileOpen])

  const searching = searchOpen && search.trim().length > 0

  // Flat tree для виртуализации.
  const flatNodes = useMemo<FlatNode[]>(() => {
    if (!workdir) return []
    if (searching) {
      if (!searchResults) return []
      return searchResults.map(e => {
        const idx = e.relPath.lastIndexOf('/')
        return {
          relPath: e.relPath,
          name: e.name,
          absPath: e.path,
          isDir: false,
          depth: 0,
          isOpen: false,
          isLoading: false,
          isSelected: selectedFile === e.relPath,
          hint: idx > 0 ? e.relPath.slice(0, idx) : undefined,
        }
      })
    }
    if (!expanded.has('')) return []
    return buildFlatTree(tree, expanded, loadingDir, selectedFile)
  }, [tree, expanded, loadingDir, selectedFile, workdir, searching, searchResults])

  const virtualizer = useVirtualizer({
    count: flatNodes.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 22,
    overscan: 10,
    getItemKey: index => flatNodes[index]?.relPath || '__root__',
  })

  const rootLoaded = tree[''] !== undefined
  const anyTruncated = truncatedDirs.size > 0

  if (!workdir) {
    return (
      <div className="file-explorer file-explorer--empty">
        <AppIcon name="folder" size="lg" tone="muted" />
        <p>Нет рабочей директории</p>
        <p className="file-explorer__hint">Выберите проект с рабочей папкой, чтобы просматривать файлы</p>
      </div>
    )
  }

  if (error && !rootLoaded) {
    return (
      <div className="file-explorer file-explorer--empty">
        <AppIcon name="alertCircle" size="lg" tone="danger" />
        <p>Не удалось загрузить файлы</p>
        <p className="file-explorer__hint">{error}</p>
        <button className="file-explorer__retry" onClick={() => void loadDir('')}>
          <AppIcon name="refreshCw" size="xs" /> Повторить
        </button>
      </div>
    )
  }

  return (
    <div className="file-explorer">
      <div className="file-explorer__tree">
        <div className="file-explorer__tree-header">
          <button
            className="file-explorer__root"
            onClick={() => toggleDir('')}
            title={workdir}
            aria-expanded={expanded.has('')}
            onContextMenu={e => {
              e.preventDefault()
              setCtxMenu({ relPath: '', absPath: workdir, isDir: true, pos: { x: e.clientX, y: e.clientY } })
            }}
          >
            <AppIcon
              name={expanded.has('') ? 'chevronDown' : 'chevronRight'}
              size="xs"
              tone="muted"
            />
            <AppIcon name="folder" size="xs" tone="accent" />
            <span className="file-explorer__root-name">{rootName}</span>
          </button>
          {anyTruncated && (
            <AppIcon
              name="alertTriangle"
              size="xs"
              tone="warning"
              title="В некоторых папках список файлов обрезан лимитом"
            />
          )}
          <button
            className={`file-explorer__icon-btn ${searchOpen ? 'file-explorer__icon-btn--active' : ''}`}
            title={searchOpen ? 'Скрыть поиск' : 'Поиск по файлам'}
            onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
          >
            <AppIcon name="search" size="xs" />
          </button>
          <button
            className="file-explorer__icon-btn"
            title="Обновить"
            onClick={refreshAll}
          >
            <AppIcon
              name="refreshCw"
              size="xs"
              animation={refreshing ? 'spin' : 'none'}
            />
          </button>
        </div>

        {searchOpen && (
          <div className="file-explorer__search">
            <AppIcon name="search" size="xs" tone="muted" />
            <input
              className="file-explorer__search-input"
              type="text"
              placeholder="Поиск по файлам…"
              value={search}
              autoFocus
              onChange={e => setSearch(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape') closeSearch()
                if (e.key === 'Enter' && flatNodes.length > 0) openFile(flatNodes[0].relPath)
              }}
            />
            {search && (
              <button className="file-explorer__search-clear" onClick={() => setSearch('')} title="Очистить">
                <AppIcon name="x" size="xs" />
              </button>
            )}
          </div>
        )}

        {/* Уведомления — вне скролл-контейнера, чтобы не сбивать offset
            виртуализатора (иначе строки «уезжают» на высоту плашки). */}
        {!rootLoaded && !error && (
          <div className="file-explorer__notice">
            <AppIcon name="loader" size="xs" animation="spin" />
            <span>Загрузка…</span>
          </div>
        )}
        {searchLoading && (
          <div className="file-explorer__notice">
            <AppIcon name="loader" size="xs" animation="spin" />
            <span>Поиск…</span>
          </div>
        )}
        {!searchLoading && searching && flatNodes.length === 0 && !searchError && (
          <div className="file-explorer__notice">Ничего не найдено</div>
        )}
        {!searchLoading && searchError && (
          <div className="file-explorer__notice file-explorer__notice--error">{searchError}</div>
        )}
        {!searchLoading && searching && searchTruncated && flatNodes.length > 0 && (
          <div className="file-explorer__notice">
            Показаны первые {SEARCH_LIMIT} совпадений — уточните запрос
          </div>
        )}
        {!searching && rootLoaded && expanded.has('') && (tree['']?.length ?? 0) === 0 && (
          <div className="file-explorer__notice">Папка пуста</div>
        )}
        {!searching && error && rootLoaded && (
          <div className="file-explorer__notice file-explorer__notice--error">{error}</div>
        )}

        <div className="file-explorer__tree-body" ref={scrollRef}>
          <div
            className="file-explorer__vlist"
            style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}
          >
            {virtualizer.getVirtualItems().map(vi => {
              const node = flatNodes[vi.index]
              if (!node) return null
              return (
                <div
                  key={node.relPath || '__root__'}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    transform: `translateY(${vi.start}px)`,
                    width: '100%',
                    height: vi.size,
                  }}
                >
                  <FileTreeRow
                    node={node}
                    onToggleDir={toggleDir}
                    onOpenFile={openFile}
                    isOpen={tabWorkdir === workdir && openFileRelPaths.has(node.relPath)}
                    isActive={tabWorkdir === workdir && !node.isDir && activeFileTabId === node.relPath}
                    onContextMenu={(e, n) => {
                      e.preventDefault()
                      e.stopPropagation()
                      setCtxMenu({
                        relPath: n.relPath,
                        absPath: n.absPath,
                        isDir: n.isDir,
                        pos: { x: e.clientX, y: e.clientY },
                      })
                    }}
                  />
                </div>
              )
            })}
          </div>
        </div>
      </div>
      <FileTreeContextMenu
        relPath={ctxMenu?.relPath ?? null}
        absPath={ctxMenu?.absPath ?? null}
        isDir={ctxMenu?.isDir ?? false}
        workdir={workdir}
        pos={visible ? ctxMenu?.pos ?? null : null}
        onClose={closeContextMenu}
        onFileOpen={onFileOpen}
      />
    </div>
  )
}

// ── FileTreeRow — одна строка дерева, memo-изирована ────────────────────
interface FileTreeRowProps {
  node: FlatNode
  onToggleDir: (relPath: string) => void
  onOpenFile: (relPath: string) => void
  isOpen?: boolean
  isActive?: boolean
  onContextMenu?: (e: React.MouseEvent, node: FlatNode) => void
}

const FileTreeRow = memo(function FileTreeRow({
  node,
  onToggleDir,
  onOpenFile,
  isOpen,
  isActive,
  onContextMenu,
}: FileTreeRowProps) {
  const { relPath, name, isDir, depth, isOpen: nodeIsOpen, isLoading, isSelected, hint } = node

  return (
    <button
      className={[
        'file-tree-item',
        isDir ? 'file-tree-item--dir' : 'file-tree-item--file',
        isSelected ? 'file-tree-item--selected' : '',
        isActive ? 'file-tree-item--active' : '',
      ].filter(Boolean).join(' ')}
      style={{ paddingLeft: `${depth * 12 + 6}px` }}
      onClick={() => {
        if (isDir) onToggleDir(relPath)
        else onOpenFile(relPath)
      }}
      onContextMenu={e => onContextMenu?.(e, node)}
      title={relPath || name}
      aria-expanded={isDir ? nodeIsOpen : undefined}
    >
      {isDir ? (
        <AppIcon
          name={nodeIsOpen ? 'chevronDown' : 'chevronRight'}
          size="xs"
          tone="muted"
          className="file-tree-item__chev"
        />
      ) : (
        <span className="file-tree-item__chev-spacer" />
      )}
      {isDir ? (
        <AppIcon name="folder" size="xs" tone="accent" />
      ) : (
        <FileIcon name={name} size={14} />
      )}
      <span className="file-tree-item__name">{name}</span>
      {hint && <span className="file-tree-item__path">{hint}</span>}
      {isOpen && !isDir && <span className="file-tree-item__open-badge" />}
      {isLoading && <AppIcon name="loader" size="xs" animation="spin" />}
    </button>
  )
})

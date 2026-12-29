import { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense } from 'react'
import { createPortal } from 'react-dom'
import { motion, useMotionValue, animate, AnimatePresence, Reorder } from 'framer-motion'
import { useShallow } from 'zustand/react/shallow'
import AppIcon from '../AppIcon/AppIcon'
import FileIcon from '../FileIcon/FileIcon'
import ResizeHandle from '../ResizeHandle/ResizeHandle'
import AgentPanel from '../AgentPanel/AgentPanel'
import FileExplorer from '../FileExplorer/FileExplorer'
import GitPanel from '../GitPanel/GitPanel'
import SessionChangesPanel from '../SessionChangesPanel/SessionChangesPanel'
import SideChatPanel from '../SideChatPanel/SideChatPanel'
import TerminalPanel from '../TerminalPanel/TerminalPanel'
import BrowserPanel from '../BrowserPanel/BrowserPanel'
import ChartPreviewPanel from './ChartPreviewPanel'
import ContextInspector from '../ContextInspector/ContextInspector'
import MediaViewerPanel from '../MediaViewer/MediaViewerPanel'
import FileTabContextMenu from '../../layout/TitleBar/FileTabContextMenu'
import { useUIStore, type RightPanelTab, type BuiltinRightPanelTab, PLUGIN_TAB_PREFIX, buildPluginTabId, parsePluginTabId } from '../../../store/ui.store'
import { useRightPanelTabsStore, PANEL_TAB_KEY_PREFIX, FILE_TAB_KEY_PREFIX } from '../../../store/rightPanelTabs.store'
import { useFileTabsStore, type FileTab } from '../../../store/fileTabs.store'
import { useExtensionsStore } from '../../../store/extensions.store'
import { usePluginPanelStore } from '../../../store/pluginPanel.store'
import PluginIframe from '../PluginSlot/PluginIframe'
import type { PluginRuntime, PluginUiContribution } from '@shared/types/plugin'
import type { MenuPos } from '../../../utils/contextMenuPosition'
import './RightPanel.css'

const FileEditorPane = lazy(() => import('../FileEditorPane/FileEditorPane'))

export type { RightPanelTab }

interface RightPanelProps {
  open: boolean
  onClose: () => void
  focusAgentId?: string | null
  /** Монотонный счётчик «намерения фокуса» — прокидывается в AgentPanel,
   *  чтобы повторный клик по тому же агенту снова раскрывал его карточку. */
  focusRequestId?: number
  currentChatId?: string | null
  /** mainPage === 'chat' — панель реально на экране (не скрыта под другой
   *  страницей). Прокидывается вниз для гейтинга фонового поллинга (Git). */
  pageVisible?: boolean
}

// Все доступные панели для меню "+" (статичные встроенные).
const ALL_PANELS: Array<{ id: BuiltinRightPanelTab; label: string; icon: string; shortcut?: string }> = [
  { id: 'files', label: 'Файлы', icon: 'folder', shortcut: 'Ctrl+P' },
  { id: 'sidechat', label: 'Боковой чат', icon: 'messageSquare', shortcut: 'Ctrl+Alt+S' },
  { id: 'git', label: 'Проверка', icon: 'git', shortcut: 'Ctrl+Shift+G' },
  { id: 'terminal', label: 'Терминал', icon: 'terminal', shortcut: 'Ctrl+`' },
  { id: 'agents', label: 'Агенты', icon: 'git-branch' },
  { id: 'session', label: 'Сессия', icon: 'history' },
  { id: 'context', label: 'Контекст', icon: 'gauge' },
  { id: 'chart', label: 'График', icon: 'chart' },
  { id: 'browser', label: 'Браузер', icon: 'appWindow' },
]

const PANEL_META: Record<BuiltinRightPanelTab, { label: string; icon: string }> = {
  files: { label: 'Файлы', icon: 'folder' },
  sidechat: { label: 'Чат', icon: 'messageSquare' },
  git: { label: 'Git', icon: 'git' },
  terminal: { label: 'Терминал', icon: 'terminal' },
  agents: { label: 'Агенты', icon: 'git-branch' },
  session: { label: 'Сессия', icon: 'history' },
  context: { label: 'Контекст', icon: 'gauge' },
  chart: { label: 'График', icon: 'chart' },
  browser: { label: 'Браузер', icon: 'appWindow' },
}

function isRunningPlugin(p: PluginRuntime): boolean {
  return p.state.enabled && p.status === 'running'
}

/** Найти ui-вклад по полному id таба plugin:{pluginId}:{panelId} у запущенных плагинов. */
function findPluginContribution(plugins: PluginRuntime[], tabId: string): PluginUiContribution | null {
  const parsed = parsePluginTabId(tabId)
  if (!parsed) return null
  const p = plugins.find(x => x.id === parsed.pluginId && isRunningPlugin(x))
  if (!p) return null
  return p.ui.find(u => u.panelId === parsed.panelId) ?? null
}

function pluginEntryOf(p: PluginRuntime, c: PluginUiContribution): string {
  return c.entry ?? p.manifest.ui ?? 'index.html'
}

// Табы правой панели со slot 'right' у запущенных плагинов.
function collectPluginRightPanels(plugins: PluginRuntime[]): Array<{ id: string; label: string; icon: string; shortcut?: string }> {
  const items: Array<{ id: string; label: string; icon: string; shortcut?: string }> = []
  for (const p of plugins) {
    if (!isRunningPlugin(p)) continue
    for (const u of p.ui) {
      if (u.slot === 'right' && u.type === 'panel' && u.panelId) {
        items.push({
          id: buildPluginTabId(p.id, u.panelId),
          label: u.label,
          icon: u.icon || 'puzzle',
        })
      }
    }
  }
  return items
}

// Контент plugin-таба (keep-alive через mountedPanels).
function PluginRightPanelContent({ plugins, tabId }: { plugins: PluginRuntime[]; tabId: string }) {
  const parsed = parsePluginTabId(tabId)
  const c = findPluginContribution(plugins, tabId)
  if (!parsed || !c) return null
  const p = plugins.find(x => x.id === parsed.pluginId)
  if (!p) return null
  return (
    <PluginIframe
      pluginId={parsed.pluginId}
      entry={pluginEntryOf(p, c)}
      title={c.label}
      className="rp-plugin-frame"
    />
  )
}

// ── Унифицированный элемент полосы табов (панели + файлы) ──────────────
// Один Reorder.Group на всю полосу: панели и файлы перетаскиваются вместе,
// порядок фиксируется в rightPanelTabs.store (панели) + fileTabs.store (файлы).

type TabItem =
  | { key: string; kind: 'panel'; panel: RightPanelTab }
  | { key: string; kind: 'file'; file: FileTab }

export default function RightPanel({ open, onClose, focusAgentId, focusRequestId, currentChatId, pageVisible = true }: RightPanelProps) {
  const tab = useUIStore(s => s.agentPanelTab)
  const setTab = useUIStore(s => s.setAgentPanelTab)
  const expanded = useUIStore(s => s.agentPanelExpanded)
  const setExpanded = useUIStore(s => s.setAgentPanelExpanded)
  const setAgentPanelWidth = useUIStore(s => s.setAgentPanelWidth)
  // Медиа во встроенном просмотрщике (открывается из чата/карточек тулов).
  const mediaView = useUIStore(s => s.mediaView)
  const setMediaView = useUIStore(s => s.setMediaView)

  const { openPanels, openPanel, closePanel, tabOrder, setTabOrder } = useRightPanelTabsStore(
    useShallow(s => ({
      openPanels: s.openPanels,
      openPanel: s.openPanel,
      closePanel: s.closePanel,
      tabOrder: s.tabOrder,
      setTabOrder: s.setTabOrder,
    }))
  )

  // Плагины (для plugin-табов правой панели) и их бейджи.
  const plugins = useExtensionsStore(s => s.plugins)
  const pluginsLoading = useExtensionsStore(s => s.pluginsLoading)
  const pluginBadges = usePluginPanelStore(s => s.badges)

  // Метаданные таба: для встроенных — из PANEL_META, для plugin:{pluginId}:{panelId} —
  // из ui-вкладов запущенных плагинов (label/icon), иначе null (вклад не валиден).
  const panelMeta = useCallback((kind: RightPanelTab): { label: string; icon: string } | null => {
    if (kind.startsWith(PLUGIN_TAB_PREFIX)) {
      const c = findPluginContribution(plugins, kind)
      return c ? { label: c.label, icon: c.icon || 'puzzle' } : null
    }
    return PANEL_META[kind as BuiltinRightPanelTab] ?? null
  }, [plugins])

  // Плагиновые панели со slot 'right' — пункты меню "+" и empty-state.
  const pluginPanels = useMemo(
    () => collectPluginRightPanels(plugins),
    [plugins],
  )

  // Если плагин выключен/удалён — вычищаем его табы из openPanels, иначе
  // пустой таб-хедер без контента висит до конца сессии (rpOpenPanels
  // персистится в settings и переживает перезапуск).
  useEffect(() => {
    // Ждём первую загрузку плагинов — иначе при boot-restore (rpOpenPanels из
    // settings) plugins ещё пуст и можно ошибочно вычистить валидные табы.
    if (pluginsLoading) return
    const rp = useRightPanelTabsStore.getState()
    const stale = rp.openPanels.filter(p => p.startsWith(PLUGIN_TAB_PREFIX) && !findPluginContribution(plugins, p))
    if (stale.length === 0) return
    for (const t of stale) rp.closePanel(t)
    // Если закрыли активный таб — переключаемся на оставшийся (или sidechat).
    const active = useUIStore.getState().agentPanelTab
    if (stale.includes(active)) {
      const ui = useUIStore.getState()
      const remaining = rp.openPanels.filter(p => !stale.includes(p))
      if (remaining.length > 0) {
        ui.setAgentPanelTab(remaining[0])
      } else {
        rp.openPanel('sidechat')
        ui.setAgentPanelTab('sidechat')
      }
    }
  }, [plugins, pluginsLoading])

  const [workspace, setWorkspace] = useState<{ chatId: string; root: string | null } | null>(null)
  const workdir = workspace?.chatId === currentChatId ? workspace?.root ?? null : null
  const [contentReady, setContentReady] = useState(false)
  const [showPanelMenu, setShowPanelMenu] = useState(false)
  const [fileCtxMenu, setFileCtxMenu] = useState<{ tabId: string; pos: MenuPos } | null>(null)
  const [wideFiles, setWideFiles] = useState(false)
  const [splitTreeOpen, setSplitTreeOpen] = useState(true)
  const [narrowTreeFor, setNarrowTreeFor] = useState<string | null>(null)
  const [treeWidth, setTreeWidth] = useState(220)
  const contentRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const content = contentRef.current
    if (!content) return
    const observer = new ResizeObserver(([entry]) => setWideFiles(entry.contentRect.width >= 620))
    observer.observe(content)
    return () => observer.disconnect()
  }, [])

  // Видимость документа (окно свёрнуто/в фоне → 'hidden') — для гейтинга
  // фонового git-поллинга: свёрнутое окно не должно дёргать git.
  const [docVisible, setDocVisible] = useState(() => document.visibilityState !== 'hidden')
  useEffect(() => {
    const onVis = () => setDocVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  // Keep-alive: множество панелей, которые хотя бы раз были открыты.
  const [mountedPanels, setMountedPanels] = useState<Set<RightPanelTab>>(new Set())

  // Файловые табы
  const openFileTabs = useFileTabsStore(useShallow(s => s.openFileTabs))
  const activeFileTabId = useFileTabsStore(s => s.activeFileTabId)
  const closeFileTab = useFileTabsStore(s => s.closeFileTab)
  const setActiveFileTab = useFileTabsStore(s => s.setActiveFileTab)

  const menuRef = useRef<HTMLDivElement>(null)
  const addBtnRef = useRef<HTMLButtonElement>(null)
  const tabsScrollRef = useRef<HTMLDivElement>(null)
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null)

  // Клик по карточке саб-агента → выбор таба 'agents' делает Host
  // (RightPanelHost) ДО рендера панели; здесь никаких store-записей во время
  // рендера нет — focusAgentId/focusRequestId только прокидываются в AgentPanel.

  // ── Unified tab list (панели + файлы в одной полосе) ──
  // Видимые панели: только те, у которых есть метаданные (встроенные всегда,
  // plugin-табы — только у запущенных плагинов). Reorder.Group требует, чтобы
  // values 1:1 совпадали с Reorder.Item, поэтому невалидные табы отфильтрованы.
  const visiblePanels = useMemo(
    () => openPanels.filter(p => panelMeta(p) !== null),
    [openPanels, panelMeta],
  )

  // Базовый порядок: сохранённый tabOrder (панели+файлы) → затем новые табы
  // в порядке появления (открытие панели/файла). Ключи закрытых табов в
  // tabOrder просто игнорируются — «мягкая» реконсиляция.
  const tabItems = useMemo<TabItem[]>(() => {
    const items: TabItem[] = [
      ...visiblePanels.map(p => ({ key: `${PANEL_TAB_KEY_PREFIX}${p}`, kind: 'panel' as const, panel: p })),
      ...openFileTabs.map(f => ({ key: `${FILE_TAB_KEY_PREFIX}${f.id}`, kind: 'file' as const, file: f })),
    ]
    if (tabOrder.length === 0) return items
    const idx = new Map(tabOrder.map((k, i) => [k, i]))
    const known = items.filter(i => idx.has(i.key)).sort((a, b) => idx.get(a.key)! - idx.get(b.key)!)
    const fresh = items.filter(i => !idx.has(i.key))
    return [...known, ...fresh]
  }, [visiblePanels, openFileTabs, tabOrder])

  // Порядок во время drag — только локальный state (никаких записей в
  // electron-store на каждый пиксель). В store коммитим на dragEnd.
  const [dragOrder, setDragOrder] = useState<string[] | null>(null)
  const dragOrderRef = useRef<string[] | null>(null)

  const orderedItems = useMemo<TabItem[]>(() => {
    if (!dragOrder) return tabItems
    const byKey = new Map(tabItems.map(i => [i.key, i]))
    const ordered = dragOrder.map(k => byKey.get(k)).filter((x): x is TabItem => !!x)
    const rest = tabItems.filter(i => !dragOrder.includes(i.key))
    return [...ordered, ...rest]
  }, [dragOrder, tabItems])

  const handleTabReorder = useCallback((keys: string[]) => {
    dragOrderRef.current = keys
    setDragOrder(keys)
  }, [])

  // Фиксация порядка после перетаскивания: единственная точка записи
  // (rpTabOrder + порядок панелей + порядок файловых табов).
  const commitTabOrder = useCallback(() => {
    const keys = dragOrderRef.current
    dragOrderRef.current = null
    setDragOrder(null)
    if (!keys) return

    const panels = useRightPanelTabsStore.getState()
    const files = useFileTabsStore.getState()
    const panelKeys = new Map(panels.openPanels.map(p => [`${PANEL_TAB_KEY_PREFIX}${p}`, p]))
    const fileIds = files.openFileTabs.map(f => f.id)
    const fileKeys = new Map(fileIds.map(id => [`${FILE_TAB_KEY_PREFIX}${id}`, id]))
    // Вкладки могли открыться или закрыться во время drag. Сохраняем
    // перестановку только для ещё открытых и добавляем остальные в хвост.
    const finalKeys = [...new Set([
      ...keys.filter(k => panelKeys.has(k) || fileKeys.has(k)),
      ...panelKeys.keys(),
      ...fileKeys.keys(),
    ])]
    const nextPanels = finalKeys.map(k => panelKeys.get(k)).filter((p): p is RightPanelTab => p !== undefined)
    const nextFileIds = finalKeys.map(k => fileKeys.get(k)).filter((id): id is string => id !== undefined)

    setTabOrder(finalKeys)
    if (nextPanels.some((p, i) => p !== panels.openPanels[i])) panels.setPanels(nextPanels)
    if (nextFileIds.some((id, i) => id !== fileIds[i])) files.reorderFileTabs(nextFileIds)
  }, [setTabOrder])

  // Keep-alive: добавляем открытые панели в mountedPanels
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMountedPanels(prev => {
      const next = new Set(prev)
      for (const p of openPanels) next.add(p)
      return next
    })
  }, [openPanels])

  // contentReady — one-way flag
  useEffect(() => {
    if (open && !contentReady) {
      const timer = setTimeout(() => setContentReady(true), 150)
      return () => clearTimeout(timer)
    }
    return undefined
  }, [open, contentReady])

  useEffect(() => {
    if (!currentChatId) return
    let cancelled = false
    window.syntee.fs.getWorkdir(currentChatId).then((wd: string | null) => {
      if (!cancelled) setWorkspace({ chatId: currentChatId, root: wd })
    }).catch(() => {
      if (!cancelled) setWorkspace({ chatId: currentChatId, root: null })
    })
    return () => { cancelled = true }
  }, [currentChatId])

  // Открытие меню: считаем позицию от кнопки "+"
  const openMenu = useCallback(() => {
    const btn = addBtnRef.current
    if (btn) {
      const rect = btn.getBoundingClientRect()
      setMenuPos({ x: rect.left, y: rect.bottom + 4 })
    }
    setShowPanelMenu(true)
  }, [])

  // Закрытие меню по клику вне или Esc
  useEffect(() => {
    if (!showPanelMenu) return
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setShowPanelMenu(false)
      }
    }
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') setShowPanelMenu(false) }
    document.addEventListener('mousedown', handler)
    document.addEventListener('keydown', onEsc)
    return () => {
      document.removeEventListener('mousedown', handler)
      document.removeEventListener('keydown', onEsc)
    }
  }, [showPanelMenu])

  // ── Resize: motion value для drag ──
  const widthMV = useMotionValue(0)
  // Ref для остановки анимации при начале drag
  const animCtrlRef = useRef<ReturnType<typeof animate> | null>(null)
  // Флаг — идёт ли drag-resize (не реагируем на window resize во время drag)
  const isDraggingRef = useRef(false)

  // Адаптивный максимум: на больших окнах 60%, на маленьких 50%.
  // 70% было слишком много — панель перекрывала чат при сворачивании окна.
  const getMaxWidth = useCallback(() => {
    const w = window.innerWidth
    if (w < 900) return Math.floor(w * 0.5)
    if (w < 1200) return Math.floor(w * 0.55)
    return Math.min(Math.floor(w * 0.6), 1600)
  }, [])

  // widthMV is only for the docked width; CSS sizes the overlay to the workspace.
  useEffect(() => {
    animCtrlRef.current?.stop()
    if (expanded) return
    if (!open) {
      animCtrlRef.current = animate(widthMV, 0, { duration: 0.18, ease: [0.4, 0, 1, 1] })
    } else {
      const w = useUIStore.getState().agentPanelWidth
      const maxW = getMaxWidth()
      const clamped = Math.min(w, maxW)
      animCtrlRef.current = animate(widthMV, clamped, { duration: 0.22, ease: [0.4, 0, 0.2, 1] })
    }
    return () => { animCtrlRef.current?.stop() }
  }, [open, expanded, widthMV, getMaxWidth])

  // ── Window resize: авто-подстройка ширины панели ──
  // При сворачивании/изменении размера окна — клампим widthMV чтобы панель
  // не перекрывала чат. Дебаунс 100мс чтобы не спамить во время drag.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const onResize = () => {
      if (isDraggingRef.current) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        if (!open || expanded) return
        const current = widthMV.get()
        const maxW = getMaxWidth()
        if (current > maxW) {
          // Плавная анимация к новой ширине
          animCtrlRef.current?.stop()
          animCtrlRef.current = animate(widthMV, maxW, { duration: 0.2, ease: [0.4, 0, 0.2, 1] })
          // Сохраняем в store
          setAgentPanelWidth(maxW)
          window.syntee.settings.set('agentPanelWidth', maxW)
        }
      }, 100)
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      if (timer) clearTimeout(timer)
    }
  }, [open, expanded, widthMV, getMaxWidth, setAgentPanelWidth])

  const handleResize = useCallback((w: number) => {
    // Останавливаем анимацию при начале drag — пишем напрямую
    animCtrlRef.current?.stop()
    isDraggingRef.current = true
    const max = getMaxWidth()
    const clamped = Math.min(Math.max(Math.round(w), 280), max)
    widthMV.set(clamped)
  }, [widthMV, getMaxWidth])

  const handleResizeEnd = useCallback(() => {
    isDraggingRef.current = false
    const w = widthMV.get()
    setAgentPanelWidth(w)
    window.syntee.settings.set('agentPanelWidth', w)
  }, [widthMV, setAgentPanelWidth])

  // ── Активный файловый таб ──
  const activeFileTab = activeFileTabId
    ? openFileTabs.find(t => t.id === activeFileTabId) ?? null
    : null

  // Git-поллинг идёт только когда панель РЕАЛЬНО видима: страница chat +
  // панель открыта + активен таб Git + файловый таб не перекрывает контент
  // + документ виден. Иначе GitPanel сохраняет последний контент без запросов.
  const gitPanelVisible = open && pageVisible && docVisible && tab === 'git' && !activeFileTab && !mediaView

  // ── Обработчики ──
  const handlePanelTabClick = (tId: RightPanelTab) => {
    setMediaView(null)
    setTab(tId)
    setActiveFileTab(null)
    window.syntee.settings.set('agentPanelTab', tId)
  }

  const handlePanelTabClose = (e: React.MouseEvent, kind: RightPanelTab) => {
    e.stopPropagation()
    closePanel(kind)
    if (tab === kind && !activeFileTabId) {
      const remaining = visiblePanels.filter(p => p !== kind)
      if (remaining.length > 0) {
        setTab(remaining[0])
        window.syntee.settings.set('agentPanelTab', remaining[0])
      } else if (openFileTabs.length > 0) {
        setActiveFileTab(openFileTabs[0].id)
      }
    }
  }

  const handleFileTabClick = (id: string) => {
    setNarrowTreeFor(null)
    setMediaView(null)
    if (id === activeFileTabId) return
    setActiveFileTab(id)
  }

  const handleFileTabClose = (e: React.MouseEvent, id: string) => {
    e.stopPropagation()
    closeFileTab(id)
  }

  const handleFileCtx = (e: React.MouseEvent, tabId: string) => {
    e.preventDefault()
    e.stopPropagation()
    setFileCtxMenu({ tabId, pos: { x: e.clientX, y: e.clientY } })
  }

  const handleAddPanel = (kind: RightPanelTab) => {
    setMediaView(null)
    openPanel(kind)
    setTab(kind)
    setActiveFileTab(null)
    window.syntee.settings.set('agentPanelTab', kind)
    setShowPanelMenu(false)
  }

  const handleExpand = () => {
    const next = !expanded
    setExpanded(next)
    window.syntee.settings.set('agentPanelExpanded', next)
  }

  // Скролл табов колесиком
  const handleTabsWheel = useCallback((e: React.WheelEvent) => {
    const el = tabsScrollRef.current
    if (!el) return
    el.scrollLeft += e.deltaY
  }, [])

  // Доступные панели для меню (не открытые): встроенные + правые табы плагинов.
  const availablePanels = useMemo(() => {
    const all = [
      ...ALL_PANELS.map(p => ({ ...p, id: p.id as RightPanelTab })),
      ...pluginPanels,
    ]
    return all.filter(p => !openPanels.includes(p.id))
  }, [openPanels, pluginPanels])

  // Нет ни одного таба — показываем empty state (по открытому составу, а не по
  // видимому: plugin-табы во время загрузки плагинов ещё без метаданных).
  const noTabs = openPanels.length === 0 && openFileTabs.length === 0
  const narrowTreeOpen = !!activeFileTab && narrowTreeFor === activeFileTab.id
  const treeVisible = activeFileTab
    ? (wideFiles ? splitTreeOpen : narrowTreeOpen)
    : !noTabs && tab === 'files' && openPanels.includes('files')
  const splitFiles = !!activeFileTab && wideFiles && treeVisible
  const editorVisible = !!activeFileTab && (wideFiles || !narrowTreeOpen)

  const toggleEditorTree = () => {
    if (wideFiles) setSplitTreeOpen(v => !v)
    else setNarrowTreeFor(activeFileTab?.id ?? null)
  }
  const showFileEditor = useCallback(() => setNarrowTreeFor(null), [])

  // ── Drag-and-drop: единый Reorder.Group (как в ChatTabs) ──
  // Порядок держим в локальном state во время drag, коммитим в store на end.
  const dragKeys = orderedItems.map(i => i.key)
  const panelStyle = {
    '--right-panel-docked-width': widthMV,
    display: pageVisible ? undefined : 'none',
  }

  return (
    <motion.div
      className={`right-panel-wrapper ${open ? 'right-panel-wrapper--open' : ''} ${expanded ? 'right-panel-wrapper--expanded' : ''}`}
      style={panelStyle}
    >
      <div className="right-panel-inner">
        {!expanded && <ResizeHandle side="right" onResize={handleResize} onResizeEnd={handleResizeEnd} />}
        <div className="right-panel">
          {/* ── Header: единая полоса табов ── */}
          <div className="right-panel__header">
            <div className="right-panel__tabs" ref={tabsScrollRef} onWheel={handleTabsWheel}>
              <Reorder.Group
                as="div"
                axis="x"
                values={dragKeys}
                onReorder={handleTabReorder}
                className="rp-tabs-list"
              >
                {orderedItems.map(item => {
                  if (item.kind === 'panel') {
                    const kind = item.panel
                    const meta = panelMeta(kind)
                    if (!meta) return null
                    const isActive = tab === kind && !activeFileTabId && !mediaView
                    const badge = pluginBadges[kind]
                    return (
                      <Reorder.Item
                        as="div"
                        key={item.key}
                        value={item.key}
                        className={`rp-tab ${isActive ? 'rp-tab--active' : ''}`}
                        onClick={() => handlePanelTabClick(kind)}
                        onDragEnd={commitTabOrder}
                        transition={{ type: 'spring', stiffness: 500, damping: 35 }}
                      >
                        <AppIcon name={meta.icon as 'folder'} size="xs" />
                        <span>{meta.label}</span>
                        {typeof badge === 'number' && (
                          <span className="rp-tab__badge">{badge > 99 ? '99+' : badge}</span>
                        )}
                        <button
                          className="rp-tab__close"
                          onPointerDown={e => e.stopPropagation()}
                          onClick={(e) => handlePanelTabClose(e, kind)}
                          title="Закрыть"
                        >
                          <AppIcon name="x" size="xs" />
                        </button>
                      </Reorder.Item>
                    )
                  }

                  const ft = item.file
                  const isActive = ft.id === activeFileTabId && !mediaView
                  return (
                    <Reorder.Item
                      as="div"
                      key={item.key}
                      value={item.key}
                      className={`rp-tab rp-tab--file ${isActive ? 'rp-tab--active' : ''}`}
                      onClick={() => handleFileTabClick(ft.id)}
                      onContextMenu={e => handleFileCtx(e, ft.id)}
                      onMouseDown={(e: React.MouseEvent) => { if (e.button === 1) e.preventDefault() }}
                      onAuxClick={(e: React.MouseEvent) => {
                        e.preventDefault()
                        if (e.button === 1) { e.stopPropagation(); closeFileTab(ft.id) }
                      }}
                      onDragEnd={commitTabOrder}
                      title={ft.relPath}
                      transition={{ type: 'spring', stiffness: 500, damping: 35 }}
                    >
                      <FileIcon name={ft.name} size={12} />
                      <span>{ft.name}</span>
                      {ft.dirty ? (
                        <span className="rp-tab__dirty" title="Несохранённые изменения" />
                      ) : ft.conflict ? (
                        <span className="rp-tab__conflict" title="Файл изменён внешне" />
                      ) : null}
                      <button
                        className="rp-tab__close"
                        onPointerDown={e => e.stopPropagation()}
                        onClick={(e) => handleFileTabClose(e, ft.id)}
                        title="Закрыть"
                      >
                        <AppIcon name="x" size="xs" />
                      </button>
                    </Reorder.Item>
                  )
                })}
              </Reorder.Group>

              {/* Вкладка просмотрщика медиа (открывается из чата/карточек тулов;
                  не персистится и не участвует в drag-порядке). */}
              {mediaView && (
                <div
                  className="rp-tab rp-tab--file rp-tab--media rp-tab--active"
                  title={mediaView.path ?? mediaView.src}
                >
                  <AppIcon
                    name={(mediaView.kind === 'image' ? 'image' : mediaView.kind === 'audio' ? 'volume' : 'eye') as 'image'}
                    size="xs"
                  />
                  <span>{mediaView.name}</span>
                  <button
                    className="rp-tab__close"
                    onPointerDown={e => e.stopPropagation()}
                    onClick={(e) => { e.stopPropagation(); setMediaView(null) }}
                    title="Закрыть просмотр"
                  >
                    <AppIcon name="x" size="xs" />
                  </button>
                </div>
              )}

              {/* + button */}
              <div className="rp-tab-add-wrap">
                <button
                  ref={addBtnRef}
                  className="rp-tab-add"
                  onClick={() => showPanelMenu ? setShowPanelMenu(false) : openMenu()}
                  title="Открыть панель"
                >
                  <AppIcon name="plus" size="xs" />
                </button>
              </div>
            </div>

            {/* Action buttons */}
            <div className="right-panel__actions">
              <button
                className="rp-action-btn"
                onClick={handleExpand}
                title={expanded ? 'Свернуть панель' : 'Развернуть на всю область чата'}
                aria-expanded={expanded}
              >
                <AppIcon name={(expanded ? 'minimize' : 'maximize') as 'maximize'} size="xs" />
              </button>
              <button
                className="rp-action-btn"
                onClick={onClose}
                title="Закрыть панель"
              >
                <AppIcon name="x" size="xs" />
              </button>
            </div>
          </div>

          {/* ── Content ── */}
          <div ref={contentRef} className="right-panel__content">
            <div className="right-panel__content-fade">
              {/* Просмотрщик медиа монтируется только при открытой панели:
                  закрытие панели размонтирует его → плеер останавливается и
                  освобождает декодер (раньше видео могло играть «в фоне»). */}
              {contentReady && open && mediaView && (
                <MediaViewerPanel key={mediaView.src} item={mediaView} />
              )}
              {/* Панели/файлы остаются смонтированными (keep-alive: терминал,
                  боковой чат, агенты), но скрыты, пока открыт просмотр медиа. */}
              {contentReady && (
                <div className={`rp-panel-host${mediaView ? ' rp-panel-host--hidden' : ''}`}>
                  <div className="rp-file-view" hidden={!open || (!treeVisible && !activeFileTab)}>
                    <div className={`rp-tree-sidebar${splitFiles ? ' rp-tree-sidebar--split' : ''}`} hidden={!treeVisible} style={splitFiles ? { width: treeWidth } : undefined}>
                      {activeFileTab && !wideFiles && narrowTreeOpen && (
                        <button className="rp-file-back" onClick={showFileEditor}>
                          <AppIcon name="filePen" size="xs" />
                          <span>К редактору: {activeFileTab.name}</span>
                        </button>
                      )}
                      {(openPanels.includes('files') || activeFileTab) && (
                        <FileExplorer
                          key={workdir ?? 'no-workdir'}
                          workdir={workdir}
                          visible={treeVisible && open && pageVisible && docVisible}
                          onFileOpen={showFileEditor}
                        />
                      )}
                    </div>
                    {splitFiles && (
                      <div
                        className="rp-file-divider"
                        role="separator"
                        aria-label="Ширина дерева файлов"
                        aria-orientation="vertical"
                        aria-valuemin={160}
                        aria-valuemax={320}
                        aria-valuenow={treeWidth}
                        tabIndex={0}
                        onPointerDown={e => { if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId) }}
                        onPointerMove={e => {
                          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
                          const left = contentRef.current?.getBoundingClientRect().left
                          if (left !== undefined) setTreeWidth(Math.max(160, Math.min(320, e.clientX - left)))
                        }}
                        onKeyDown={e => {
                          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                          e.preventDefault()
                          const step = e.key === 'ArrowLeft' ? -10 : 10
                          setTreeWidth(w => Math.max(160, Math.min(320, w + step)))
                        }}
                      />
                    )}
                    <div className="rp-file-view__editor" hidden={!editorVisible}>
                      {activeFileTab && (
                        <Suspense fallback={<div className="rp-file-loader"><AppIcon name="loader" size="md" animation="spin" /></div>}>
                          <FileEditorPane key={activeFileTab.id} tab={activeFileTab} treeOpen={splitFiles} onToggleTree={toggleEditorTree} />
                        </Suspense>
                      )}
                    </div>
                  </div>
                  {noTabs ? (
                    <div className="rp-empty-state">
                      <p className="rp-empty-title">Открыть панель</p>
                      <div className="rp-empty-panels">
                        {[...ALL_PANELS, ...pluginPanels].map(p => (
                          <button
                            key={p.id}
                            className="rp-empty-panel-btn"
                            onClick={() => handleAddPanel(p.id)}
                          >
                            <AppIcon name={p.icon as 'folder'} size="sm" />
                            <span>{p.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    Array.from(mountedPanels).filter(panelKind =>
                      panelKind !== 'files' && (panelKind === 'git' ? openPanels.includes('git') : !activeFileTab)
                    ).map(panelKind => {
                      const isAgentsTab = panelKind === 'agents'
                      // Не пересчитываем layout Git/Monaco на каждом кадре закрытия.
                      // Git остаётся смонтированным поверх переключений на файловые табы.
                      const active = !activeFileTab && tab === panelKind && (open || (!isAgentsTab && panelKind !== 'git'))
                      return (
                        <div
                          key={panelKind}
                          className="right-panel__tab-content"
                          style={{ display: active ? 'flex' : 'none', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden' }}
                        >
                          {isAgentsTab && (
                            <AgentPanel
                              focusAgentId={focusAgentId}
                              focusRequestId={focusRequestId}
                              currentChatId={currentChatId}
                              isVisible={
                                open && pageVisible && docVisible && tab === 'agents' && !activeFileTab
                              }
                            />
                          )}
                          {panelKind === 'sidechat' && (
                            <SideChatPanel currentChatId={currentChatId ?? null} />
                          )}
                          {panelKind === 'git' && (
                            <GitPanel key={workdir ?? 'no-workdir'} workdir={workdir} visible={gitPanelVisible} />
                          )}
                          {panelKind === 'session' && (
                            <SessionChangesPanel
                              key={currentChatId ?? 'no-chat'}
                              chatId={currentChatId}
                              visible={open && pageVisible && tab === 'session'}
                            />
                          )}
                          {panelKind === 'terminal' && (
                            <TerminalPanel currentChatId={currentChatId} />
                          )}
                          {panelKind === 'context' && currentChatId && (
                            <ContextInspector key={currentChatId} chatId={currentChatId} />
                          )}
                          {panelKind === 'context' && !currentChatId && (
                            <div className="ci-empty">Выберите чат, чтобы открыть анализ контекста.</div>
                          )}
                          {panelKind === 'chart' && (
                            <ChartPreviewPanel />
                          )}
                          {panelKind === 'browser' && (
                            <BrowserPanel />
                          )}
                          {panelKind.startsWith(PLUGIN_TAB_PREFIX) && (
                            <PluginRightPanelContent plugins={plugins} tabId={panelKind} />
                          )}
                        </div>
                      )
                    })
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      <FileTabContextMenu
        tabId={fileCtxMenu?.tabId ?? null}
        pos={fileCtxMenu?.pos ?? null}
        onClose={() => setFileCtxMenu(null)}
        tabsCount={openFileTabs.length}
      />


      {/* Panel menu через portal — не обрезается overflow */}
      {showPanelMenu && menuPos && createPortal(
        <div ref={menuRef} style={{ position: 'fixed', left: menuPos.x, top: menuPos.y, zIndex: 9999 }}>
          <AnimatePresence>
            <motion.div
              className="rp-panel-menu"
              initial={{ opacity: 0, y: -4, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -4, scale: 0.97 }}
              transition={{ duration: 0.12 }}
            >
              {availablePanels.length === 0 ? (
                <div className="rp-panel-menu__empty">Все панели открыты</div>
              ) : (
                availablePanels.map(p => (
                  <button
                    key={p.id}
                    className="rp-panel-menu__item"
                    onClick={() => handleAddPanel(p.id)}
                  >
                    <AppIcon name={p.icon as 'folder'} size="xs" />
                    <span>{p.label}</span>
                    {p.shortcut && <span className="rp-panel-menu__shortcut">{p.shortcut}</span>}
                  </button>
                ))
              )}
            </motion.div>
          </AnimatePresence>
        </div>,
        document.body,
      )}
    </motion.div>
  )
}

import { useState, useCallback, useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'framer-motion'
import AppIcon from '../AppIcon/AppIcon'
import type { IconName } from '../AppIcon/AppIcon'
import type { Project, ProjectIcon } from '../../../../../shared/types'
import type { ProjectSourcesSnapshot, ProjectSourcesTrust } from '../../../../../shared/types/projectSources'
import { DEFAULT_PROJECT_SOURCES_TRUST } from '../../../../../shared/types/projectSources'
import { PROJECT_COLORS, PROJECT_ICONS, defaultProjectColor } from '../../../../../shared/projectAppearance'
import { PROJECT_INSTRUCTION_FILES, isMdLikeInstructionFile } from '../../../../../shared/projectInstructionFiles'
import ProjectMapModal from '../ProjectMapModal/ProjectMapModal'
import type { CodeMapStatus } from '../../../../../shared/projectMap'
import { SourcesViewTab, type SourcesTabId } from './ProjectSourcesViews'
import { pluralRu as pluralize } from '../../../../../shared/plural'
import './ProjectSettingsModal.css'

interface FsEntry {
  name: string
  path: string
  relPath: string
  isDir: boolean
}

interface ProjectSettingsModalProps {
  open: boolean
  project: Project | null
  onClose: () => void
  onSaved?: (updated: Partial<Project> & { id: string }) => void
  /** Триггерит /init в чате — генерация AGENTS.md. Модалка закрывается сама. */
  onInit?: () => void
}

type TabId = 'general' | 'context' | SourcesTabId

const TABS: Array<{ id: TabId; label: string; icon: IconName; hint: string }> = [
  { id: 'general', label: 'Основное', icon: 'settings', hint: 'Имя, внешний вид, рабочая папка и карта проекта' },
  { id: 'context', label: 'Контекст', icon: 'fileText', hint: 'Инструкции агента: стандартные файлы и выбранные .md' },
  { id: 'mcp', label: 'MCP', icon: 'server', hint: 'MCP-серверы из .mcp.json' },
  { id: 'skills', label: 'Скиллы', icon: 'sparkles', hint: 'Скиллы из .syntee/skills/' },
  { id: 'commands', label: 'Команды', icon: 'command', hint: 'Slash-команды из .syntee/commands/' },
  { id: 'plugins', label: 'Плагины', icon: 'puzzle', hint: 'Плагины из .syntee/plugins/' },
  { id: 'trust', label: 'Доверие', icon: 'shield', hint: 'Автоподключение новых источников и уведомления' },
  { id: 'globals', label: 'Доступно', icon: 'globe', hint: 'Глобальные источники, доступные проекту' },
]

const formatBytes = (size?: number): string => {
  if (size === undefined) return ''
  if (size < 1024) return `${size} Б`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} КБ`
  return `${(size / (1024 * 1024)).toFixed(1)} МБ`
}

export function ProjectSettingsModal({ open, project, onClose, onSaved, onInit }: ProjectSettingsModalProps) {
  // displayProject — persists during exit animation. When `project` becomes
  // null (modal closing), displayProject still holds the last project →
  // AnimatePresence can play the exit animation with valid data.
  const [displayProject, setDisplayProject] = useState<Project | null>(project)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (project) setDisplayProject(project)
  }, [project])

  const [tab, setTab] = useState<TabId>('general')
  const [name, setName] = useState(project?.name ?? '')
  const [color, setColor] = useState(project?.color ?? (project ? defaultProjectColor(project.id) : PROJECT_COLORS[0]))
  const [icon, setIcon] = useState<ProjectIcon>(project?.icon ?? 'folder')
  const [verificationCommand, setVerificationCommand] = useState(project?.verificationCommand ?? '')
  const [contextFiles, setContextFiles] = useState<string[]>(project?.contextFiles ?? [])
  const [autoDiscover, setAutoDiscover] = useState(project?.autoDiscoverInstructions ?? true)
  const [disabledDiscoveryFiles, setDisabledDiscoveryFiles] = useState<string[]>(project?.disabledDiscoveryFiles ?? [])
  const [trust, setTrust] = useState<ProjectSourcesTrust>({ ...DEFAULT_PROJECT_SOURCES_TRUST, ...(project?.sourcesTrust ?? {}) })
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)

  // ── Файловый пикер: сканирование .md файлов из workdir ──
  const [filePickerOpen, setFilePickerOpen] = useState(false)
  const [mdFiles, setMdFiles] = useState<FsEntry[]>([])
  const [loadingFiles, setLoadingFiles] = useState(false)
  const [fileSearch, setFileSearch] = useState('')

  // ── Авто-дискавери: раскрыт ли список найденных стандартных файлов ──
  const [discoveryExpanded, setDiscoveryExpanded] = useState(true)

  // ── Источники проекта (снимок для вкладок MCP/скиллы/команды/плагины) ──
  const [snapshot, setSnapshot] = useState<ProjectSourcesSnapshot | null>(null)
  const [snapshotLoading, setSnapshotLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [sourcesError, setSourcesError] = useState<string | null>(null)

  // ── Просмотр содержимого файла инструкции прямо в настройках ──
  const [previewFile, setPreviewFile] = useState<string | null>(null)
  const [previewContent, setPreviewContent] = useState<string>('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)

  // ── Карта проекта ──
  const [mapOpen, setMapOpen] = useState(false)
  const [mapStatus, setMapStatus] = useState<CodeMapStatus | null>(null)
  useEffect(() => {
    if (!open || !project) return
    window.syntee.projectMap.getStatus(project.id).then(setMapStatus).catch(() => {})
    const unsub = window.syntee.projectMap.onProgress((p) => {
      if (p.projectId === project.id && p.phase === 'ready') {
        window.syntee.projectMap.getStatus(project.id).then(setMapStatus).catch(() => {})
      }
    })
    return unsub
  }, [open, project?.id])

  // Сброс state при смене проекта (когда открывают настройки другого проекта)
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (project) {
      setName(project.name)
      setColor(project.color ?? defaultProjectColor(project.id))
      setIcon(project.icon ?? 'folder')
      setVerificationCommand(project.verificationCommand ?? '')
      setContextFiles(project.contextFiles ?? [])
      setAutoDiscover(project.autoDiscoverInstructions ?? true)
      setDisabledDiscoveryFiles(project.disabledDiscoveryFiles ?? [])
      setTrust({ ...DEFAULT_PROJECT_SOURCES_TRUST, ...(project.sourcesTrust ?? {}) })
      setSavedFlash(false)
      setFilePickerOpen(false)
      setDiscoveryExpanded(true)
      setSourcesError(null)
      setSnapshot(null)
      setPreviewFile(null)
      setPreviewContent('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id])
  /* eslint-enable react-hooks/set-state-in-effect */

  const projectId = displayProject?.id

  /** Перечитывает снимок источников проекта из main-процесса. */
  const loadSources = useCallback(async (silent = false) => {
    if (!projectId) return
    if (!silent) setSnapshotLoading(true)
    try {
      const snap = await window.syntee.projects.getSources(projectId)
      setSnapshot(snap)
    } catch (e) {
      console.error('[ProjectSettingsModal] getSources failed', e)
    } finally {
      if (!silent) setSnapshotLoading(false)
    }
  }, [projectId])

  // Снимок грузим при открытии и при смене проекта
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!open || !projectId) return
    setTab('general')
    void loadSources()
  }, [open, projectId, loadSources])
  /* eslint-enable react-hooks/set-state-in-effect */

  // Источники могли измениться, пока модалка открыта (детектор/агент/плагины).
  // События бывают пачками (статусы MCP) — перечитываем снимок с задержкой.
  useEffect(() => {
    if (!open || !projectId) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const reload = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => { timer = null; void loadSources(true) }, 400)
    }
    const offSkills = window.syntee.on('skills:updated', reload)
    const offMcp = window.syntee.on('mcp:servers-changed', reload)
    const offMcpStatus = window.syntee.on('mcp:status', reload)
    const offPlugins = window.syntee.on('plugins:changed', reload)
    return () => {
      if (timer) clearTimeout(timer)
      offSkills?.()
      offMcp?.()
      offMcpStatus?.()
      offPlugins?.()
    }
  }, [open, projectId, loadSources])

  const workdir = displayProject?.workdir

  // Инструкции из снимка: стандартные (найденные) + добавленные вручную
  const autoInstructionEntries = useMemo(
    () => (snapshot?.instructions.entries ?? []).filter(e => e.origin === 'auto'),
    [snapshot],
  )
  const customInstructionEntries = useMemo(
    () => (snapshot?.instructions.entries ?? []).filter(e => e.origin === 'custom'),
    [snapshot],
  )

  const handleOpenFilePicker = useCallback(async () => {
    if (!workdir) return
    setFilePickerOpen(true)
    setLoadingFiles(true)
    setFileSearch('')
    try {
      const result = await window.syntee.fs.searchFiles({ root: workdir, query: '.md', maxResults: 200 }) as { success: boolean; entries: FsEntry[] }
      if (result.success) {
        // Фильтруем: только md-like файлы, не директории, исключаем стандартные (они через авто-дискавери)
        const filtered = result.entries.filter(e => !e.isDir && isMdLikeInstructionFile(e.name))
        setMdFiles(filtered)
      }
    } catch (e) {
      console.error('[ProjectSettingsModal] searchFiles failed', e)
    } finally {
      setLoadingFiles(false)
    }
  }, [workdir])

  const handleToggleFile = useCallback((relPath: string) => {
    setContextFiles(prev => {
      if (prev.includes(relPath)) return prev.filter(f => f !== relPath)
      return [...prev, relPath]
    })
  }, [])

  const handleRemoveFile = useCallback((file: string) => {
    setContextFiles(prev => prev.filter(f => f !== file))
  }, [])

  /** Показ содержимого файла инструкции (клик по имени файла в списке). */
  const handleTogglePreview = useCallback(async (relPath: string) => {
    if (!workdir) return
    if (previewFile === relPath) { setPreviewFile(null); return }
    setPreviewFile(relPath)
    setPreviewContent('')
    setPreviewError(null)
    setPreviewLoading(true)
    try {
      const res = await window.syntee.fs.readFile({ root: workdir, relPath, maxBytes: 32 * 1024 }) as {
        success: boolean; content?: string; error?: string
      }
      if (res?.success) setPreviewContent(res.content ?? '')
      else setPreviewError(res?.error ?? 'Не удалось прочитать файл')
    } catch (e) {
      setPreviewError(e instanceof Error ? e.message : String(e))
    } finally {
      setPreviewLoading(false)
    }
  }, [workdir, previewFile])

  const handleSave = useCallback(async () => {
    if (!displayProject) return
    setSaving(true)
    try {
      // Сохраняем имя
      if (name.trim() && name.trim() !== displayProject.name) {
        await window.syntee.projects.rename(displayProject.id, name.trim())
      }
      // Сохраняем команду проверки
      const cmd = verificationCommand.trim() || null
      if (cmd !== (displayProject.verificationCommand ?? null)) {
        await window.syntee.projects.setVerificationCommand(displayProject.id, cmd)
      }
      await window.syntee.projects.setAppearance(displayProject.id, color, icon)
      // Сохраняем контекстные файлы
      await window.syntee.projects.setContextFiles(displayProject.id, contextFiles, autoDiscover, disabledDiscoveryFiles)
      // Политика доверия к источникам проекта
      await window.syntee.projects.setSourcesTrust({ projectId: displayProject.id, trust })

      onSaved?.({
        id: displayProject.id,
        name: name.trim(),
        color,
        icon,
        verificationCommand: cmd ?? undefined,
        contextFiles,
        autoDiscoverInstructions: autoDiscover,
        disabledDiscoveryFiles,
        sourcesTrust: trust,
      })
      setSavedFlash(true)
      setTimeout(() => setSavedFlash(false), 1500)
      void loadSources(true)
    } catch (e) {
      console.error('[ProjectSettingsModal] save failed', e)
    } finally {
      setSaving(false)
    }
  }, [displayProject, name, color, icon, verificationCommand, contextFiles, autoDiscover, disabledDiscoveryFiles, trust, onSaved, loadSources])

  /** Единый раннер действий с источниками: busy-ключ, ошибка, перечитывание снимка. */
  const runSourceAction = useCallback(async (key: string, action: () => Promise<unknown>) => {
    if (busyKey) return
    setBusyKey(key)
    setSourcesError(null)
    try {
      const result = await action() as { ok?: boolean; error?: string } | undefined
      if (result && result.ok === false) throw new Error(result.error ?? 'Не удалось выполнить действие')
      await loadSources(true)
    } catch (e) {
      setSourcesError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyKey(null)
    }
  }, [busyKey, loadSources])

  if (!displayProject) return null

  const activeProjectId = displayProject.id

  const sourcesViewProps = {
    snapshot,
    loading: snapshotLoading,
    projectId: activeProjectId,
    projectName: displayProject.name,
    trust,
    onTrustChange: (patch: Partial<ProjectSourcesTrust>) => setTrust(prev => ({ ...prev, ...patch })),
    onRefresh: () => { void loadSources() },
    busyKey,
    error: sourcesError,
    onToggleMcpServer: (server: { id: string; enabled: boolean }, enabled: boolean) => {
      void runSourceAction(`mcp:${server.id}`, () =>
        window.syntee.mcp.setServerState({ serverId: server.id, projectId: activeProjectId, enabled }))
    },
    onToggleMcpTool: (
      server: { id: string },
      tool: { fullName: string; enabled: boolean; requireApproval: boolean },
      patch: { enabled?: boolean; requireApproval?: boolean },
    ) => {
      void runSourceAction(`mcptool:${server.id}:${tool.fullName}`, () =>
        window.syntee.mcp.setToolState({
          serverId: server.id,
          projectId: activeProjectId,
          toolFullName: tool.fullName,
          state: {
            enabled: patch.enabled ?? tool.enabled,
            requireApproval: patch.requireApproval ?? tool.requireApproval,
          },
        }))
    },
    onToggleSkill: (skill: { id: string; enabled: boolean; state: unknown }, enabled: boolean) => {
      void runSourceAction(`skill:${skill.id}`, () =>
        window.syntee.skills.setState({
          skillId: skill.id,
          state: { ...(skill.state as object), enabled },
          source: 'project',
        }))
    },
    onToggleCommand: (cmd: { name: string }, enabled: boolean) => {
      void runSourceAction(`cmd:${cmd.name}`, () =>
        window.syntee.commands.setEnabled({ projectId: activeProjectId, name: cmd.name, enabled }))
    },
    onTogglePlugin: (plugin: { id: string }, enabled: boolean) => {
      void runSourceAction(`plugin:${plugin.id}`, () =>
        window.syntee.plugins.setState({
          pluginId: plugin.id,
          enabled,
          projectId: activeProjectId,
          scope: { type: 'projects', projectIds: [activeProjectId] },
        }))
    },
    onOpenPath: (absPath: string) => { void window.syntee.shell.openPath(absPath) },
  }

  // Бейджи-счётчики у вкладок
  const tabCount = (id: TabId): string | null => {
    if (!snapshot) return null
    switch (id) {
      case 'context': {
        const active = snapshot.instructions.entries.filter(e => e.active).length
        return active > 0 ? String(active) : null
      }
      case 'mcp': return snapshot.mcp.servers.length ? `${snapshot.mcp.servers.filter(s => s.enabled).length}/${snapshot.mcp.servers.length}` : null
      case 'skills': return snapshot.skills.items.length ? `${snapshot.skills.items.filter(s => s.enabled).length}/${snapshot.skills.items.length}` : null
      case 'commands': return snapshot.commands.items.length ? `${snapshot.commands.items.filter(s => s.enabled).length}/${snapshot.commands.items.length}` : null
      case 'plugins': return snapshot.plugins.items.length ? `${snapshot.plugins.items.filter(s => s.enabled).length}/${snapshot.plugins.items.length}` : null
      default: return null
    }
  }

  // Фильтрация списка .md файлов по поиску
  const filteredMdFiles = fileSearch.trim()
    ? mdFiles.filter(f => f.relPath.toLowerCase().includes(fileSearch.toLowerCase()))
    : mdFiles

  const activeTabMeta = TABS.find(t => t.id === tab) ?? TABS[0]

  return (
    <>
      {createPortal(
        <AnimatePresence>
          {open && (
            <motion.div
              className="psm-overlay"
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
              onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}
            >
              <motion.div
                className="psm-modal"
                initial={{ opacity: 0, y: 14 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 8 }}
                transition={{ duration: 0.26, ease: [0.16, 1, 0.3, 1] }}
              >
                {/* Header */}
                <div className="psm-header">
                  <div className="psm-header-title">
                    <AppIcon name="settings" size="md" tone="accent" />
                    <div>
                      <div className="psm-title">Настройки проекта</div>
                      <div className="psm-subtitle">{displayProject.name}</div>
                    </div>
                  </div>
                  <button className="psm-close" onClick={onClose} title="Закрыть" aria-label="Закрыть">
                    <AppIcon name="x" size="sm" />
                  </button>
                </div>

                {/* Shell: навигация слева + содержимое вкладки справа */}
                <div className="psm-shell">
                  <nav className="psm-nav" aria-label="Разделы настроек проекта">
                    {TABS.map(item => {
                      const count = tabCount(item.id)
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={`psm-nav-item ${tab === item.id ? 'psm-nav-item--active' : ''}`}
                          onClick={() => setTab(item.id)}
                          title={item.hint}
                          aria-current={tab === item.id ? 'page' : undefined}
                        >
                          <AppIcon name={item.icon} size="xs" tone={tab === item.id ? 'accent' : 'muted'} />
                          <span className="psm-nav-label">{item.label}</span>
                          {count && <span className="psm-nav-count">{count}</span>}
                        </button>
                      )
                    })}
                  </nav>

                  {/* Body */}
                  <div className="psm-body">
                    {tab !== 'general' && tab !== 'context' && (
                      <div className="psm-tab-mobile-title">
                        <AppIcon name={activeTabMeta.icon} size="sm" tone="accent" />
                        {activeTabMeta.label}
                      </div>
                    )}

                    {/* ── Вкладка: Основное ── */}
                    {tab === 'general' && (
                      <>
                        <div className="psm-section">
                          <div className="psm-section-label">Основное</div>
                          <div className="psm-field">
                            <label className="psm-field-label">Имя проекта</label>
                            <input
                              className="psm-input"
                              value={name}
                              onChange={e => setName(e.target.value)}
                              placeholder="Имя проекта"
                            />
                          </div>
                          <div className="psm-field">
                            <label className="psm-field-label">Цвет проекта</label>
                            <div className="psm-project-colors">
                              {[defaultProjectColor(displayProject.id), ...PROJECT_COLORS].map(option => (
                                <button
                                  key={option}
                                  type="button"
                                  className={`psm-project-color ${color === option ? 'psm-project-color--selected' : ''}`}
                                  style={{ background: option }}
                                  title={option === defaultProjectColor(displayProject.id) ? 'Исходный цвет проекта' : option}
                                  aria-label={option === defaultProjectColor(displayProject.id) ? 'Исходный цвет проекта' : `Цвет ${option}`}
                                  aria-pressed={color === option}
                                  onClick={() => setColor(option)}
                                />
                              ))}
                            </div>
                          </div>
                          <div className="psm-field">
                            <label className="psm-field-label">Иконка проекта</label>
                            <div className="psm-project-icons">
                              {PROJECT_ICONS.map(option => (
                                <button
                                  key={option.id}
                                  type="button"
                                  className={`psm-project-icon ${icon === option.id ? 'psm-project-icon--selected' : ''}`}
                                  title={option.label}
                                  aria-label={option.label}
                                  aria-pressed={icon === option.id}
                                  onClick={() => setIcon(option.id)}
                                >
                                  <AppIcon name={option.id} size="sm" style={{ color }} />
                                </button>
                              ))}
                            </div>
                          </div>
                          <div className="psm-field">
                            <label className="psm-field-label">Рабочая папка</label>
                            <div className="psm-workdir-row">
                              <span className="psm-workdir-path" title={displayProject.workdir}>{displayProject.workdir}</span>
                              <button
                                className="psm-btn psm-btn--ghost"
                                onClick={() => window.syntee.shell.openPath(displayProject.workdir)}
                              >
                                <AppIcon name="folder" size="xs" />
                                Открыть
                              </button>
                            </div>
                          </div>
                          <div className="psm-field">
                            <label className="psm-field-label">Команда проверки</label>
                            <input
                              className="psm-input"
                              value={verificationCommand}
                              onChange={e => setVerificationCommand(e.target.value)}
                              placeholder="напр. npm test"
                            />
                            <span className="psm-field-hint">Запускается после серии правок для проверки</span>
                          </div>
                        </div>

                        {/* Секция: Карта проекта */}
                        <div className="psm-section">
                          <div className="psm-section-label">Карта проекта</div>
                          <span className="psm-section-hint">
                            Граф файлов, функций, классов и вызовов. Строится в фоне, обновляется при изменениях
                          </span>
                          <div className="psm-workdir-row">
                            <span className="psm-workdir-path">
                              {mapStatus?.state === 'ready'
                                ? `${mapStatus.totalNodes} узлов · ${mapStatus.totalEdges} связей · ${mapStatus.indexedFiles} файлов`
                                : mapStatus?.state === 'partial'
                                ? `Неполная карта · ${mapStatus.totalNodes} узлов · ${mapStatus.indexedFiles} файлов`
                                : mapStatus?.state === 'building' ? 'Строится…'
                                : mapStatus?.state === 'error' ? `Ошибка: ${mapStatus.error ?? ''}`
                                : 'Ещё не построена'}
                            </span>
                            <button
                              className="psm-btn psm-btn--ghost"
                              onClick={() => { setMapOpen(true); window.syntee.projectMap.ensure(displayProject.id) }}
                            >
                              <AppIcon name="gitBranch" size="xs" />
                              Открыть карту
                            </button>
                          </div>
                        </div>
                      </>
                    )}

                    {/* ── Вкладка: Контекст (инструкции) ── */}
                    {tab === 'context' && (
                      <div className="psm-section">
                        <div className="psm-tab-head">
                          <div className="psm-tab-head-text">
                            <div className="psm-tab-title">Контекст агента</div>
                            <div className="psm-tab-hint">
                              Файлы, содержимое которых автоматически попадает в системный промпт агента
                            </div>
                          </div>
                        </div>

                        {/* Авто-дискавери стандартных файлов */}
                        <div className="psm-discovery">
                          <button
                            className="psm-discovery-header"
                            onClick={() => setDiscoveryExpanded(v => !v)}
                          >
                            <div className="psm-discovery-info">
                              <span className="psm-discovery-label">Авто-дискавери</span>
                              <span className="psm-discovery-status">
                                {snapshotLoading ? 'сканирование...' : autoDiscover
                                  ? `${autoInstructionEntries.length} ${pluralize(autoInstructionEntries.length, 'файл', 'файла', 'файлов')} найдено`
                                  : 'выключено'}
                              </span>
                            </div>
                            <div className="psm-discovery-controls">
                              <button
                                className="psm-btn psm-btn--ghost psm-btn--init"
                                onClick={(e) => { e.stopPropagation(); onInit?.(); onClose() }}
                                title="Сгенерировать файл инструкций проекта (AGENTS.md)"
                              >
                                <AppIcon name="sparkles" size="xs" />
                                /init
                              </button>
                              <button
                                className={`psm-toggle psm-toggle--sm ${autoDiscover ? 'psm-toggle--on' : ''}`}
                                onClick={(e) => { e.stopPropagation(); setAutoDiscover(v => !v) }}
                                title={autoDiscover ? 'Выключить авто-дискавери' : 'Включить авто-дискавери'}
                              >
                                <span className="psm-toggle-knob" />
                              </button>
                              <AppIcon name={discoveryExpanded ? 'chevronDown' : 'chevronRight'} size="xs" />
                            </div>
                          </button>

                          {/* Развёрнутый список найденных стандартных файлов с тумблерами */}
                          <AnimatePresence>
                            {discoveryExpanded && autoDiscover && (
                              <motion.div
                                className="psm-discovery-list"
                                initial={{ height: 0, opacity: 0 }}
                                animate={{ height: 'auto', opacity: 1 }}
                                exit={{ height: 0, opacity: 0 }}
                                transition={{ duration: 0.15 }}
                              >
                                {snapshotLoading && autoInstructionEntries.length === 0 && (
                                  <div className="psm-discovery-empty">Сканирование папки проекта…</div>
                                )}
                                {!snapshotLoading && autoInstructionEntries.length === 0 && (
                                  <div className="psm-discovery-empty">
                                    Стандартные файлы не найдены в корне проекта
                                  </div>
                                )}
                                {autoInstructionEntries.map(entry => {
                                  const enabled = !disabledDiscoveryFiles.includes(entry.relPath)
                                  const isOpen = previewFile === entry.relPath
                                  return (
                                    <div key={entry.relPath} className="psm-instruction-block">
                                      <div className="psm-discovery-file">
                                        <AppIcon name="fileText" size="xs" tone={enabled ? 'accent' : 'muted'} />
                                        <button
                                          type="button"
                                          className={`psm-discovery-file-path psm-instruction-name ${enabled ? '' : 'psm-discovery-file-path--disabled'}`}
                                          onClick={() => { void handleTogglePreview(entry.relPath) }}
                                          title={entry.tokens !== undefined
                                            ? `${entry.relPath} · ${formatBytes(entry.size)} · ≈ ${entry.tokens} токенов — нажмите, чтобы посмотреть содержимое`
                                            : entry.relPath}
                                        >
                                          {isOpen ? <AppIcon name="chevronDown" size="xs" /> : <AppIcon name="chevronRight" size="xs" />}
                                          <span>{entry.relPath}</span>
                                        </button>
                                        {entry.tokens !== undefined && (
                                          <span className="psm-file-size">≈ {entry.tokens} ток.</span>
                                        )}
                                        <button
                                          className={`psm-toggle psm-toggle--sm ${enabled ? 'psm-toggle--on' : ''}`}
                                          onClick={() => {
                                            setDisabledDiscoveryFiles(prev =>
                                              prev.includes(entry.relPath) ? prev.filter(f => f !== entry.relPath) : [...prev, entry.relPath]
                                            )
                                          }}
                                          title={enabled ? 'Отключить файл' : 'Включить файл'}
                                        >
                                          <span className="psm-toggle-knob" />
                                        </button>
                                      </div>
                                      <AnimatePresence initial={false}>
                                        {isOpen && (
                                          <motion.div
                                            className="psm-file-preview"
                                            initial={{ height: 0, opacity: 0 }}
                                            animate={{ height: 'auto', opacity: 1 }}
                                            exit={{ height: 0, opacity: 0 }}
                                            transition={{ duration: 0.15 }}
                                          >
                                            {previewLoading
                                              ? <span className="psm-file-preview-note">Чтение файла…</span>
                                              : previewError
                                              ? <span className="psm-file-preview-note psm-file-preview-note--error">{previewError}</span>
                                              : <pre className="psm-file-preview-body">{previewContent || '(пусто)'}</pre>}
                                          </motion.div>
                                        )}
                                      </AnimatePresence>
                                    </div>
                                  )
                                })}
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>

                        {/* Выбранные вручную файлы */}
                        <div className="psm-subsection-label">Дополнительные файлы</div>
                        <div className="psm-files-list">
                          {contextFiles.map(file => {
                            const meta = customInstructionEntries.find(e => e.relPath === file)
                            const missing = meta && !meta.exists
                            const isOpen = previewFile === file
                            return (
                              <div key={file} className="psm-instruction-block">
                                <div className="psm-file-item">
                                  <AppIcon name="fileText" size="xs" tone={missing ? 'warning' : 'default'} />
                                  <button
                                    type="button"
                                    className="psm-file-path psm-instruction-name"
                                    onClick={() => { if (!missing) void handleTogglePreview(file) }}
                                    title={missing ? `${file} — файл не найден` : `${file} — нажмите, чтобы посмотреть содержимое`}
                                  >
                                    {isOpen ? <AppIcon name="chevronDown" size="xs" /> : <AppIcon name="chevronRight" size="xs" />}
                                    <span>{file}</span>
                                  </button>
                                  {missing && <span className="psm-file-size psm-file-size--warn">не найден</span>}
                                  {!missing && meta?.tokens !== undefined && (
                                    <span className="psm-file-size">≈ {meta.tokens} ток.</span>
                                  )}
                                  <button
                                    className="psm-file-remove"
                                    onClick={() => handleRemoveFile(file)}
                                    title="Убрать"
                                  >
                                    <AppIcon name="x" size="xs" />
                                  </button>
                                </div>
                                <AnimatePresence initial={false}>
                                  {isOpen && !missing && (
                                    <motion.div
                                      className="psm-file-preview"
                                      initial={{ height: 0, opacity: 0 }}
                                      animate={{ height: 'auto', opacity: 1 }}
                                      exit={{ height: 0, opacity: 0 }}
                                      transition={{ duration: 0.15 }}
                                    >
                                      {previewLoading
                                        ? <span className="psm-file-preview-note">Чтение файла…</span>
                                        : previewError
                                        ? <span className="psm-file-preview-note psm-file-preview-note--error">{previewError}</span>
                                        : <pre className="psm-file-preview-body">{previewContent || '(пусто)'}</pre>}
                                    </motion.div>
                                  )}
                                </AnimatePresence>
                              </div>
                            )
                          })}
                          {contextFiles.length === 0 && (
                            <div className="psm-files-empty">Нет добавленных файлов</div>
                          )}
                        </div>

                        {/* Кнопка открытия файлового пикера */}
                        <button
                          className="psm-btn psm-btn--ghost psm-picker-btn"
                          onClick={handleOpenFilePicker}
                        >
                          <AppIcon name="fileText" size="xs" />
                          Выбрать .md файлы из проекта
                        </button>
                      </div>
                    )}

                    {/* ── Вкладки источников: MCP / скиллы / команды / плагины / доверие / глобальные ── */}
                    {tab !== 'general' && tab !== 'context' && (
                      <SourcesViewTab tab={tab} {...sourcesViewProps} />
                    )}
                  </div>
                </div>

                {/* Footer */}
                <div className="psm-footer">
                  {savedFlash && (
                    <span className="psm-saved-flash">
                      <AppIcon name="check" size="xs" tone="accent" />
                      Сохранено
                    </span>
                  )}
                  {tab !== 'general' && tab !== 'context' && tab !== 'trust' && tab !== 'globals' && (
                    <span className="psm-footer-note">Переключатели источников применяются сразу</span>
                  )}
                  <button className="psm-btn" onClick={onClose}>Отмена</button>
                  <button
                    className="psm-btn psm-btn--accent"
                    onClick={handleSave}
                    disabled={saving}
                  >
                    {saving ? <AppIcon name="loader" size="xs" animation="spin" /> : <AppIcon name="check" size="xs" />}
                    Сохранить
                  </button>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}

      {/* ── Right Panel: файловый пикер .md файлов из workdir ──
          Выезжает справа как правая панель. Список найденных .md файлов с
          чекбоксами. Поиск по имени. Выбранные подсвечиваются.
          Всегда смонтирован (createPortal без условия) — AnimatePresence
          управляет exit-анимацией через filePickerOpen. */}
      {createPortal(
        <AnimatePresence>
          {filePickerOpen && (
            <motion.div
              className="psm-picker-overlay"
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              onClick={() => setFilePickerOpen(false)}
            >
              <motion.div
                className="psm-picker-panel"
                initial={{ x: 400 }} animate={{ x: 0 }} exit={{ x: 400 }}
                transition={{ type: 'spring', stiffness: 380, damping: 32 }}
                onClick={e => e.stopPropagation()}
              >
              {/* Header */}
              <div className="psm-picker-header">
                <div className="psm-picker-title">
                  <AppIcon name="fileText" size="sm" tone="accent" />
                  <span>.md файлы проекта</span>
                </div>
                <button className="psm-picker-close" onClick={() => setFilePickerOpen(false)}>
                  <AppIcon name="x" size="sm" />
                </button>
              </div>

              {/* Search */}
              <div className="psm-picker-search">
                <AppIcon name="search" size="xs" />
                <input
                  className="psm-picker-search-input"
                  placeholder="Поиск..."
                  value={fileSearch}
                  onChange={e => setFileSearch(e.target.value)}
                  autoFocus
                />
              </div>

              {/* List */}
              <div className="psm-picker-list">
                {loadingFiles && (
                  <div className="psm-picker-loading">
                    <AppIcon name="loader" size="sm" animation="spin" />
                    <span>Сканирование...</span>
                  </div>
                )}
                {!loadingFiles && filteredMdFiles.length === 0 && (
                  <div className="psm-picker-empty">
                    {mdFiles.length === 0 ? 'Не найдено .md файлов в проекте' : 'Ничего не найдено'}
                  </div>
                )}
                {!loadingFiles && filteredMdFiles.map(file => {
                  const selected = contextFiles.includes(file.relPath)
                  const isStandard = PROJECT_INSTRUCTION_FILES.includes(file.relPath)
                  return (
                    <button
                      key={file.path}
                      className={`psm-picker-file ${selected ? 'psm-picker-file--selected' : ''}`}
                      onClick={() => !isStandard && handleToggleFile(file.relPath)}
                      disabled={isStandard}
                    >
                      <span className={`psm-picker-checkbox ${selected ? 'psm-picker-checkbox--checked' : ''}`}>
                        {selected && <AppIcon name="check" size="xs" />}
                      </span>
                      <AppIcon name="fileText" size="xs" tone={selected ? 'accent' : 'muted'} />
                      <span className="psm-picker-file-path" title={file.relPath}>{file.relPath}</span>
                      {isStandard && <span className="psm-picker-badge">авто</span>}
                    </button>
                  )
                })}
              </div>

              {/* Footer */}
              <div className="psm-picker-footer">
                <span className="psm-picker-count">
                  Выбрано: {contextFiles.length}
                </span>
                <button className="psm-btn psm-btn--accent" onClick={() => setFilePickerOpen(false)}>
                  <AppIcon name="check" size="xs" />
                  Готово
                </button>
              </div>
            </motion.div>
          </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}

      {displayProject && (
        <ProjectMapModal
          open={mapOpen}
          onClose={() => setMapOpen(false)}
          projectId={displayProject.id}
          projectName={displayProject.name}
          workdir={displayProject.workdir}
        />
      )}
    </>
  )
}

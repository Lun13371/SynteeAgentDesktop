import { ipcMain, BrowserWindow, dialog } from 'electron'
import { existsSync, readdirSync, mkdirSync } from 'fs'
import { stat as fsStat } from 'fs/promises'
import { analyzeProject } from '../../core/tools'
import {
  createProject, getAllProjects, renameProject, deleteProject, getProjectById, touchProject,
  setProjectVerificationCommand, setProjectContextFiles, setProjectAppearance, setProjectWorkdir,
} from '../../core/db'
import { getProjectMemoryCounts } from '../../core/memory/MemoryStore'
import { projectMapManager } from '../../core/projectMap/mapBuilder'
import * as mapStore from '../../core/projectMap/mapStore'
import { resetProjectSourcesKnown } from '../../core/projectSources/projectTrust'
import { isCodeMapPhaseTerminal } from '../../shared/projectMap'
import type { Project, ProjectFolderState, ProjectMapSnapshot, ProjectRelinkResult, ProjectStatus } from '../../shared/types'
import { log } from '../../core/logger'
import { onProjectDeleted } from '../assistants/bridge'
import { PROJECT_COLORS, PROJECT_ICONS } from '../../shared/projectAppearance'

export interface ProjectsIPCWindow {
  getWindow: () => BrowserWindow | null
}

// ── Состояние рабочей папки ─────────────────────────────────────────
// Сайдбар обязан отличать «папку удалили» от «нет прав» и «диск отключён»:
// раньше эти случаи выглядели одинаково (или не выглядели вообще), и
// инструменты агента молча падали на несуществующем workdir.

/** Windows-путь с буквой диска: C:\ или C:/ */
const DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/

async function resolveFolderState(workdir: string): Promise<{ folder: ProjectFolderState; folderError?: string }> {
  if (!workdir || !workdir.trim()) return { folder: 'unset' }
  try {
    const st = await fsStat(workdir)
    // Путь существует, но это файл — для проекта это так же непригодно,
    // как отсутствие каталога.
    return st.isDirectory() ? { folder: 'ok' } : { folder: 'missing', folderError: 'ENOTDIR' }
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    const code = err.code ?? 'UNKNOWN'
    if (code === 'EACCES' || code === 'EPERM') return { folder: 'denied', folderError: code }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // На Windows отсутствующая буква диска и отключённая шара дают тот же
      // ENOENT, что и удалённая папка. Проверяем корень: жив ли диск/шара.
      const root = pathRoot(workdir)
      if (root) {
        try {
          await fsStat(root)
        } catch {
          return { folder: 'unreachable', folderError: code }
        }
      }
      return { folder: 'missing', folderError: code }
    }
    // Недоступный сетевой сервер Node отдаёт как UNKNOWN (-4094), а не ENOENT:
    // для пользователя это «шара не подключена», а не «папку удалили».
    if (workdir.startsWith('\\\\') || code === 'ENOTFOUND' || code === 'ETIMEDOUT') {
      return { folder: 'unreachable', folderError: code }
    }
    return { folder: 'unknown', folderError: code }
  }
}

/** Корень тома для пути: "C:\" для диска, "\\server\share" для UNC. */
function pathRoot(workdir: string): string | null {
  if (DRIVE_PATH_RE.test(workdir)) return workdir.slice(0, 3)
  if (workdir.startsWith('\\\\')) {
    const parts = workdir.split('\\').filter(Boolean)
    if (parts.length >= 2) return `\\\\${parts[0]}\\${parts[1]}`
  }
  return null
}

function folderErrorMessage(folder: ProjectFolderState, code?: string): string {
  switch (folder) {
    case 'unset': return 'Папка проекта не задана'
    case 'missing': return 'Папка не найдена — возможно, она удалена или перемещена'
    case 'denied': return 'Нет доступа к папке проекта'
    case 'unreachable': return 'Диск или сетевая папка недоступны'
    default: return `Не удалось проверить папку${code ? ` (${code})` : ''}`
  }
}

/** Снимок карты кода: живой прогресс прохода важнее БД-числителя. */
function mapSnapshot(projectId: string): ProjectMapSnapshot {
  try {
    const status = mapStore.getStatus(projectId)
    const live = projectMapManager.getLiveProgress(projectId)
    const building = status.state === 'building' && !!live && !isCodeMapPhaseTerminal(live.phase)
    return {
      state: status.state,
      totalFiles: building ? live.totalFiles : status.totalFiles,
      indexedFiles: building ? live.indexedFiles : status.indexedFiles,
      progress: building ? { phase: live.phase, percent: Math.round(live.percent) } : null,
    }
  } catch {
    return { state: 'idle', totalFiles: 0, indexedFiles: 0, progress: null }
  }
}

function memoryCounts(): Record<string, number> {
  try {
    return getProjectMemoryCounts()
  } catch (e) {
    log('[projects:getStatuses] memory counts failed: %s', (e as Error).message)
    return {}
  }
}

async function buildStatus(project: Project, counts: Record<string, number>): Promise<ProjectStatus> {
  const { folder, folderError } = await resolveFolderState(project.workdir)
  return {
    projectId: project.id,
    folder,
    folderError,
    memoryCount: counts[project.id] ?? 0,
    map: mapSnapshot(project.id),
    checkedAt: Date.now(),
  }
}

// ── Проекты (рабочие директории) ────────────────────────────────────
// Проект = именованная привязка к папке + зафиксированный при создании
// контекст (analyzeProject). Чаты создаются внутри проекта и наследуют
// его workdir. Пикер папки теперь часть создания проекта, а не чата.
export function registerProjectsIPC(mainWindow: ProjectsIPCWindow): void {
  ipcMain.handle('projects:pickWorkdir', async () => {
    const win = mainWindow.getWindow()
    const result = await dialog.showOpenDialog(win ?? new BrowserWindow(), {
      properties: ['openDirectory'],
      title: 'Выберите папку проекта',
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  // Создание НОВОЙ пустой папки для проекта. Используем showSaveDialog, чтобы
  // пользователь мог задать имя папки и выбрать родительский каталог; затем
  // физически создаём каталог через mkdirSync. Если каталог уже существует и
  // не пуст — отказываемся, чтобы не превращать «пустой проект» в скан
  // существующего содержимого.
  ipcMain.handle('projects:pickNewWorkdir', async () => {
    const win = mainWindow.getWindow()
    const result = await dialog.showSaveDialog(win ?? new BrowserWindow(), {
      title: 'Создать папку для нового проекта',
      buttonLabel: 'Создать проект',
      defaultPath: 'new-project',
      properties: ['createDirectory'],
    })
    if (result.canceled || !result.filePath) return null
    try {
      if (existsSync(result.filePath)) {
        const entries = readdirSync(result.filePath)
        if (entries.length > 0) {
          log('[projects:pickNewWorkdir] dir not empty, abort: %s', result.filePath)
          return null
        }
      } else {
        mkdirSync(result.filePath, { recursive: true })
      }
    } catch (e) {
      log('[projects:pickNewWorkdir] mkdir failed: %s', (e as Error).message)
      return null
    }
    return result.filePath
  })

  ipcMain.handle('projects:create', async (_, workdir: string) => {
    // Если проект с таким workdir уже существует — createProject вернёт его
    // (UNIQUE constraint). Скан запускаем только если project_context пуст.
    const existing = getAllProjects().find(p => p.workdir === workdir)
    if (existing && existing.projectContext) {
      return existing
    }
    let projectContext: string | undefined
    try {
      const scan = await analyzeProject(workdir)
      if (scan.success && scan.output) projectContext = scan.output
      else log('[projects:create] analyzeProject не удался для workdir=%s: %s', workdir, scan.error ?? 'no output')
    } catch (e) {
      log('[projects:create] analyzeProject exception для workdir=%s: %s', workdir, (e as Error).message)
    }
    const project = createProject(workdir, projectContext)
    return project
  })

  ipcMain.handle('projects:getAll', () => getAllProjects())
  ipcMain.handle('projects:rename', (_, id: string, name: string) => renameProject(id, name))
  ipcMain.handle('projects:delete', async (_, id: string, deleteChats: boolean) => {
    onProjectDeleted(id)
    resetProjectSourcesKnown(id)
    deleteProject(id, deleteChats)
  })
  ipcMain.handle('projects:getById', (_, id: string) => getProjectById(id))
  ipcMain.handle('projects:touch', (_, id: string) => touchProject(id))
  ipcMain.handle('projects:setVerificationCommand', (_, id: string, command: string | null) => setProjectVerificationCommand(id, command))
  ipcMain.handle('projects:setContextFiles', (_, id: string, files: string[], autoDiscover: boolean, disabledDiscoveryFiles?: string[]) => setProjectContextFiles(id, files, autoDiscover, disabledDiscoveryFiles))
  ipcMain.handle('projects:setAppearance', (_, id: string, color: string, icon: string) => {
    const isPaletteColor = PROJECT_COLORS.includes(color as typeof PROJECT_COLORS[number])
    const isLegacyColor = /^hsl\(\d{1,3}, 55%, 58%\)$/.test(color)
    if (!isPaletteColor && !isLegacyColor) throw new Error('Invalid project color')
    if (!PROJECT_ICONS.some(option => option.id === icon)) throw new Error('Invalid project icon')
    setProjectAppearance(id, color, icon)
  })

  // ── Статусы проектов для сайдбара ──
  // Один батч-вызов вместо N отдельных: сайдбар поллит его раз в минуту,
  // на фокусе окна и после действий с папкой. Проверяем только сам каталог
  // (без сканирования содержимого) — это дёшево даже на сетевых путях.
  ipcMain.handle('projects:getStatuses', async (): Promise<ProjectStatus[]> => {
    const projects = getAllProjects()
    const counts = memoryCounts()
    return Promise.all(projects.map(p => buildStatus(p, counts)))
  })

  ipcMain.handle('projects:getStatus', async (_, id: string): Promise<ProjectStatus | null> => {
    const project = getProjectById(id)
    if (!project) return null
    return buildStatus(project, memoryCounts())
  })

  // Перепривязка проекта к другой папке: чаты, память и настройки остаются,
  // меняется только workdir (и контекст проекта пересобирается).
  ipcMain.handle('projects:setWorkdir', async (_, id: string, workdir: string): Promise<ProjectRelinkResult> => {
    const project = getProjectById(id)
    if (!project) return { success: false, error: 'Проект не найден' }
    const target = (workdir ?? '').trim()
    if (!target) return { success: false, error: 'Папка не выбрана' }

    const { folder, folderError } = await resolveFolderState(target)
    if (folder !== 'ok') return { success: false, error: folderErrorMessage(folder, folderError) }

    // Контекст старой папки после переезда заведомо неверен: пересобираем.
    // Сбой скана не блокирует перепривязку — контекст просто останется пустым.
    let projectContext: string | null = null
    try {
      const scan = await analyzeProject(target)
      if (scan.success && scan.output) projectContext = scan.output
    } catch (e) {
      log('[projects:setWorkdir] analyzeProject exception для workdir=%s: %s', target, (e as Error).message)
    }

    try {
      setProjectWorkdir(id, target, projectContext)
    } catch (e) {
      // UNIQUE(workdir): папка уже привязана к другому проекту.
      log('[projects:setWorkdir] update failed: %s', (e as Error).message)
      return { success: false, error: 'Эта папка уже привязана к другому проекту' }
    }
    // Новая папка = другой набор источников: реестр «известных» сбрасываем,
    // иначе источники новой папки сочтутся старыми и не попадут под политику доверия.
    resetProjectSourcesKnown(id)

    // Карта кода старой папки невалидна: её файлы/узлы ссылаются на прежний
    // каталог. Чистим граф и семантику и запускаем полную сборку заново.
    try {
      mapStore.clearProject(id)
      mapStore.clearDocs(id)
      mapStore.setStatus(id, {
        state: 'idle', totalFiles: 0, indexedFiles: 0, totalNodes: 0, totalEdges: 0, startedAt: null, error: null,
      })
      projectMapManager.rebuildProject(id)
    } catch (e) {
      log('[projects:setWorkdir] map rebuild failed: %s', (e as Error).message)
    }

    return { success: true, project: getProjectById(id) }
  })
}

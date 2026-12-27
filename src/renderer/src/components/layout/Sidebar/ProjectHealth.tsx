/**
 * ProjectHealth — «живое» состояние проектов в сайдбаре.
 *
 * Зачем: раньше проект в списке выглядел одинаково независимо от того,
 * существует ли его папка, есть ли у него память и идёт ли индексация.
 * Удалил папку с диска — и агент молча падал на несуществующем workdir,
 * а пользователь не понимал, что вообще происходит с проектом.
 *
 * Три уровня информации:
 *  1. Строка статуса под именем проекта (видна всегда): доступность папки,
 *     объём проектной памяти, активность (индексация / работа в чатах).
 *  2. Hover-карточка: полный снимок проекта + быстрые действия.
 *  3. Проблема с папкой — заметное предупреждение и восстановление привязки
 *     («Указать новую папку»), при котором чаты и память сохраняются.
 *
 * Данные приходят одним батч-IPC (projects:getStatuses), поллинг — раз в
 * минуту, на фокусе окна и после действий с папкой.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import type { Chat, Project, ProjectFolderState, ProjectStatus } from '../../../../../shared/types'
import { PROJECT_ICONS, defaultProjectColor } from '../../../../../shared/projectAppearance'
import { isCodeMapPhaseTerminal } from '../../../../../shared/projectMap'
import AppIcon, { type IconName, type IconTone } from '../../ui/AppIcon/AppIcon'
import { springHover, whileHoverSm, whileTapSm, whileHoverTiny, whileTapTiny } from '../../../utils/motionPresets'
import './ProjectHealth.css'

/** Период фоновой проверки статусов, пока окно активно. */
const STATUS_POLL_MS = 60_000

// ── Подписи и тона состояний ────────────────────────────────────────────

interface FolderPresentation {
  label: string
  tone: IconTone
  /** Иконка состояния — вместо цветной точки: смысл читается без легенды. */
  icon: IconName
  /** Анимация иконки (крутится только «проверка»/индексация). */
  animation?: 'spin'
  /** Проблема, требующая вмешательства пользователя. */
  problem: boolean
  hint: string
}

const FOLDER_PRESENTATION: Record<ProjectFolderState, FolderPresentation> = {
  ok: {
    label: 'Папка доступна',
    tone: 'success',
    icon: 'folder',
    problem: false,
    hint: 'Рабочая папка проекта на месте',
  },
  missing: {
    label: 'Папка не найдена',
    tone: 'danger',
    icon: 'alertTriangle',
    problem: true,
    hint: 'Папка удалена, переименована или перемещена. Чаты и память сохранены — укажите новое расположение.',
  },
  denied: {
    label: 'Нет доступа',
    tone: 'warning',
    icon: 'shieldAlert',
    problem: true,
    hint: 'Недостаточно прав на чтение папки проекта',
  },
  unreachable: {
    label: 'Диск недоступен',
    tone: 'warning',
    icon: 'wifiOff',
    problem: true,
    hint: 'Диск или сетевая папка не подключены',
  },
  unset: {
    label: 'Папка не задана',
    tone: 'muted',
    icon: 'folder',
    problem: true,
    hint: 'У проекта нет рабочей папки',
  },
  unknown: {
    label: 'Проверка…',
    tone: 'muted',
    icon: 'loader',
    animation: 'spin',
    problem: false,
    hint: 'Состояние папки ещё определяется',
  },
}

function folderPresentation(state: ProjectFolderState | undefined): FolderPresentation {
  return state ? FOLDER_PRESENTATION[state] : FOLDER_PRESENTATION.unknown
}

/** Тон иконки проекта — тот же цвет, что у иконки в сайдбаре. */
function projectAccent(project: Pick<Project, 'id' | 'color'>): string {
  return project.color ?? defaultProjectColor(project.id)
}

function projectIconName(project: Pick<Project, 'icon'>): IconName {
  const id = project.icon ?? 'folder'
  return (PROJECT_ICONS.some(option => option.id === id) ? id : 'folder') as IconName
}

/** «5 мин назад», «вчера», «12 окт 2026» — для карточки проекта. */
function formatRelative(ts: number | undefined): string {
  if (!ts || ts < 1_000_000) return '—'
  const diff = Date.now() - ts
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return 'только что'
  if (diff < hour) return `${Math.floor(diff / minute)} мин назад`
  if (diff < day) return `${Math.floor(diff / hour)} ч назад`
  if (diff < 2 * day) return 'вчера'
  if (diff < 7 * day) return `${Math.floor(diff / day)} дн назад`
  return new Date(ts).toLocaleDateString('ru', { day: 'numeric', month: 'short', year: 'numeric' })
}

// ── Загрузка статусов ───────────────────────────────────────────────────

export interface ProjectStatusesApi {
  statuses: Record<string, ProjectStatus>
  refresh: (projectId?: string) => void
}

/**
 * Статусы всех проектов: батч-запрос при монтировании, при изменении состава
 * проектов, на фокусе окна, раз в минуту и после завершения сборки карты.
 */
export function useProjectStatuses(projects: Project[]): ProjectStatusesApi {
  const [statuses, setStatuses] = useState<Record<string, ProjectStatus>>({})
  // Ключ состава проектов: перезапрашиваем статусы, когда проекты добавили/
  // удалили, но не на каждый ре-рендер сайдбара.
  const idsKey = projects.map(p => p.id).join('|')

  const refresh = useCallback(async (projectId?: string) => {
    try {
      if (projectId) {
        const one = await window.syntee.projects.getStatus(projectId)
        if (one) setStatuses(prev => ({ ...prev, [one.projectId]: one }))
        return
      }
      const list = await window.syntee.projects.getStatuses()
      const next: Record<string, ProjectStatus> = {}
      for (const item of list) next[item.projectId] = item
      setStatuses(next)
    } catch {
      // Статусы — вспомогательные данные: сбой IPC не должен ломать сайдбар.
    }
  }, [])

  // Первичная загрузка + перезапрос при изменении состава проектов.
  /* eslint-disable react-hooks/set-state-in-effect -- refresh() пишет статусы
     из IPC-ответа: это синхронизация с внешним источником (ФС/БД), а не
     каскадный рендер от собственного состояния. */
  useEffect(() => { void refresh() }, [refresh, idsKey])
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    const tick = () => { if (!document.hidden) void refresh() }
    const timer = window.setInterval(tick, STATUS_POLL_MS)
    window.addEventListener('focus', tick)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', tick)
    }
  }, [refresh])

  // Терминальная фаза сборки карты → БД-счётчики обновились, перечитываем.
  useEffect(() => {
    const off = window.syntee.projectMap.onProgress((p) => {
      if (isCodeMapPhaseTerminal(p.phase)) void refresh(p.projectId)
    })
    return () => off()
  }, [refresh])

  return { statuses, refresh }
}

// ── Строка статуса под именем проекта ───────────────────────────────────

export interface ProjectStatusRowProps {
  status?: ProjectStatus
  /** Память проектов включена в настройках. */
  memoryEnabled: boolean
  /** Сколько чатов проекта работает прямо сейчас. */
  runningChats: number
  onOpenMemory: () => void
  onFixFolder: () => void
  onMouseEnter: () => void
  onMouseLeave: () => void
}

export function ProjectStatusRow({
  status, memoryEnabled, runningChats, onOpenMemory, onFixFolder, onMouseEnter, onMouseLeave,
}: ProjectStatusRowProps) {
  const folder = folderPresentation(status?.folder)
  const progress = status?.map.progress ?? null
  const memoryLabel = !memoryEnabled
    ? (status?.memoryCount ? `${status.memoryCount} · выкл.` : 'выкл.')
    : status ? String(status.memoryCount) : '…'

  return (
    <div
      className={`ph-row ${folder.problem ? 'ph-row--problem' : ''}`}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="ph-row-main">
        <button
          type="button"
          className={`ph-folder ph-folder--${folder.tone}`}
          title={folder.problem ? `${folder.hint}\nНажмите, чтобы указать новую папку` : folder.hint}
          onClick={(e) => { e.stopPropagation(); if (folder.problem) onFixFolder() }}
        >
          <AppIcon name={folder.icon} size="xs" tone={folder.tone} animation={folder.animation ?? 'none'} />
          <span className="ph-folder-label">{folder.label}</span>
        </button>
        <span className="ph-sep">·</span>
        <button
          type="button"
          className={`ph-memory ${memoryEnabled ? '' : 'ph-memory--off'}`}
          title={memoryEnabled
            ? 'Память проекта — открыть записи'
            : 'Память проектов выключена в настройках'}
          onClick={(e) => { e.stopPropagation(); onOpenMemory() }}
        >
          <AppIcon
            name="brain"
            size="xs"
            tone={memoryEnabled && (status?.memoryCount ?? 0) > 0 ? 'accent' : 'muted'}
          />
          <span className="ph-memory-count">{memoryLabel}</span>
        </button>
      </div>

      {/* Вторая строка появляется только на время активности. Спиннер тот же,
          что у работающих чатов в списке — один визуальный язык на весь сайдбар. */}
      {progress && (
        <div className="ph-activity" title={`Индексация карты проекта: ${progress.percent}%`}>
          <span className="ph-activity-label">
            <span className="sidebar-chat-spinner" />
            Индексация · {progress.percent}%
          </span>
          <span className="ph-progress">
            <span className="ph-progress-fill" style={{ width: `${Math.max(4, progress.percent)}%` }} />
          </span>
        </div>
      )}
      {!progress && runningChats > 0 && (
        <div className="ph-activity">
          <span className="ph-activity-label">
            <span className="sidebar-chat-spinner" />
            Работает в {runningChats} {runningChats === 1 ? 'чате' : 'чатах'}
          </span>
        </div>
      )}
      {!progress && runningChats === 0 && folder.problem && (
        <div className="ph-activity ph-activity--warning">
          <span className="ph-activity-label">
            <AppIcon name="alertTriangle" size="xs" tone="warning" />
            Чаты и память сохранены · укажите папку
          </span>
        </div>
      )}
    </div>
  )
}

// ── Hover-карточка проекта ──────────────────────────────────────────────

export interface ProjectInfoCardProps {
  open: boolean
  project: Project | null
  status?: ProjectStatus
  /** Чаты проекта — для счётчиков «чатов» и «закреплено». */
  chats: Chat[]
  memoryEnabled: boolean
  /** Позиция привязки (правый край заголовка проекта). */
  anchor: { top: number; left: number } | null
  onOpenFolder: () => void
  onOpenSettings: () => void
  onOpenMemory: () => void
  onFixFolder: () => void
  onRecheck: () => void
  onDelete: () => void
  onHoverStart: () => void
  onHoverEnd: () => void
}

export function ProjectInfoCard({
  open, project, status, chats, memoryEnabled, anchor,
  onOpenFolder, onOpenSettings, onOpenMemory, onFixFolder, onRecheck, onDelete,
  onHoverStart, onHoverEnd,
}: ProjectInfoCardProps) {
  const cardRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const [copied, setCopied] = useState(false)

  // Прижимаем карточку к окну: у нижних проектов она не должна уезжать за низ.
  useLayoutEffect(() => {
    if (!open || !anchor) return
    const el = cardRef.current
    const height = el?.offsetHeight ?? 320
    const top = Math.max(12, Math.min(anchor.top, window.innerHeight - height - 12))
    setPos(prev => (prev && prev.top === top && prev.left === anchor.left ? prev : { top, left: anchor.left }))
  }, [open, anchor, project?.id, status?.folder, status?.map.state])

  const copyPath = async () => {
    if (!project) return
    try {
      await navigator.clipboard.writeText(project.workdir)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch { /* буфер обмена недоступен — путь всё равно виден в карточке */ }
  }

  const folder = folderPresentation(status?.folder)
  const pinned = chats.filter(c => c.isPinned).length
  const mapLabel = status
    ? status.map.state === 'idle'
      ? 'не построена'
      : `${status.map.indexedFiles} / ${status.map.totalFiles}`
    : '…'

  return createPortal(
    <AnimatePresence>
      {open && project && pos && (
        <motion.div
          ref={cardRef}
          className="ph-card"
          style={{ top: pos.top, left: pos.left }}
          initial={{ opacity: 0, x: -8, scale: 0.98 }}
          animate={{ opacity: 1, x: 0, scale: 1 }}
          exit={{ opacity: 0, x: -8, scale: 0.98, transition: { duration: 0.12 } }}
          transition={{ type: 'spring', stiffness: 420, damping: 32 }}
          onMouseEnter={onHoverStart}
          onMouseLeave={onHoverEnd}
        >
          <div className="ph-card-head">
            <span className="ph-card-icon" style={{ color: projectAccent(project) }}>
              <AppIcon name={projectIconName(project)} size="sm" />
            </span>
            <div className="ph-card-titles">
              <div className="ph-card-name" title={project.name}>{project.name}</div>
              <div className={`ph-card-folder ph-card-folder--${folder.tone}`}>
                <AppIcon name={folder.icon} size="xs" tone={folder.tone} animation={folder.animation ?? 'none'} />
                {folder.label}
              </div>
            </div>
          </div>

          <div className="ph-card-path">
            <span className="ph-card-path-text" title={project.workdir}>{project.workdir || 'Папка не задана'}</span>
            <motion.button
              type="button"
              className="ph-card-copy"
              title={copied ? 'Скопировано' : 'Скопировать путь'}
              onClick={copyPath}
              whileHover={whileHoverTiny}
              whileTap={whileTapTiny}
              transition={springHover}
            >
              <AppIcon name={copied ? 'check' : 'copy'} size="xs" />
            </motion.button>
          </div>

          {folder.problem && (
            <div className="ph-card-warning">
              <AppIcon name="alertTriangle" size="sm" />
              <div className="ph-card-warning-body">
                <div className="ph-card-warning-title">{folder.label}</div>
                <div className="ph-card-warning-text">
                  {folder.hint}
                  {status?.folderError && status.folderError !== 'UNKNOWN' ? ` (${status.folderError})` : ''}
                </div>
              </div>
            </div>
          )}

          <div className="ph-card-stats">
            <div className="ph-stat">
              <AppIcon name="messageSquare" size="xs" tone="muted" />
              <span className="ph-stat-label">Чаты</span>
              <span className="ph-stat-value">{chats.length}</span>
            </div>
            <div className="ph-stat">
              <AppIcon name="pin" size="xs" tone="muted" />
              <span className="ph-stat-label">Закреплено</span>
              <span className="ph-stat-value">{pinned}</span>
            </div>
            <div className="ph-stat">
              <AppIcon name="brain" size="xs" tone="muted" />
              <span className="ph-stat-label">Память</span>
              <span className="ph-stat-value">
                {status ? status.memoryCount : '…'}{memoryEnabled ? '' : ' · выкл.'}
              </span>
            </div>
            <div className="ph-stat">
              <AppIcon name="gitBranch" size="xs" tone="muted" />
              <span className="ph-stat-label">Карта</span>
              <span className="ph-stat-value">{mapLabel}</span>
            </div>
          </div>

          <div className="ph-card-meta">
            <span>Создан: {formatRelative(project.createdAt)}</span>
            <span>Активность: {formatRelative(project.lastUsed)}</span>
          </div>

          <div className="ph-card-actions">
            <motion.button
              type="button"
              className="ph-action"
              onClick={onOpenFolder}
              disabled={folder.problem}
              title={folder.problem ? 'Папка недоступна' : 'Открыть папку в проводнике'}
              whileHover={whileHoverSm}
              whileTap={whileTapSm}
              transition={springHover}
            >
              <AppIcon name="folder" size="sm" />
              <span>Открыть</span>
            </motion.button>
            <motion.button
              type="button"
              className="ph-action"
              onClick={onOpenMemory}
              title="Память этого проекта"
              whileHover={whileHoverSm}
              whileTap={whileTapSm}
              transition={springHover}
            >
              <AppIcon name="brain" size="sm" />
              <span>Память</span>
            </motion.button>
            <motion.button
              type="button"
              className="ph-action"
              onClick={onOpenSettings}
              title="Настройки проекта"
              whileHover={whileHoverSm}
              whileTap={whileTapSm}
              transition={springHover}
            >
              <AppIcon name="settings" size="sm" />
              <span>Настройки</span>
            </motion.button>
          </div>

          {folder.problem && (
            <div className="ph-card-recover">
              <motion.button
                type="button"
                className="ph-action ph-action--primary"
                onClick={onFixFolder}
                whileHover={whileHoverSm}
                whileTap={whileTapSm}
                transition={springHover}
              >
                <AppIcon name="folder" size="sm" />
                <span>Указать новую папку</span>
              </motion.button>
              <motion.button
                type="button"
                className="ph-action"
                onClick={onRecheck}
                title="Проверить папку повторно"
                whileHover={whileHoverSm}
                whileTap={whileTapSm}
                transition={springHover}
              >
                <AppIcon name="refreshCw" size="sm" />
                <span>Проверить</span>
              </motion.button>
            </div>
          )}

          <div className="ph-card-foot">
            <span className="ph-card-foot-note">
              {status ? `Проверено ${formatRelative(status.checkedAt)}` : 'Проверка…'}
            </span>
            <button type="button" className="ph-card-delete" onClick={onDelete}>
              Удалить проект
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  )
}

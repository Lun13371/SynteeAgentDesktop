/**
 * projectStatus.ts — «живое» состояние проекта для сайдбара.
 *
 * Один батч-запрос `projects:getStatuses` отдаёт всё, что нужно строке статуса
 * и hover-карточке проекта: доступность рабочей папки, объём проектной памяти,
 * состояние карты кода и живой прогресс индексации. Раньше UI показывал только
 * имя проекта — удалённая или переехавшая папка выглядела как рабочая.
 */

/**
 * Доступность рабочей папки проекта.
 *  - ok          — папка существует и доступна;
 *  - missing     — ENOENT/ENOTDIR: удалена, переименована или перемещена;
 *  - denied      — EACCES/EPERM: нет прав на чтение каталога;
 *  - unreachable — диск/сетевая шара не подключены (Windows: нет буквы диска);
 *  - unset       — workdir не задан;
 *  - unknown     — прочие ошибки ФС (EBUSY, EIO, …).
 */
export type ProjectFolderState = 'ok' | 'missing' | 'denied' | 'unreachable' | 'unset' | 'unknown'

/** Снимок карты кода проекта (для строки статуса и карточки). */
export interface ProjectMapSnapshot {
  state: 'idle' | 'building' | 'partial' | 'ready' | 'error'
  totalFiles: number
  indexedFiles: number
  /** Живой прогресс текущего прохода; null — сборка не идёт. */
  progress: { phase: string; percent: number } | null
}

export interface ProjectStatus {
  projectId: string
  folder: ProjectFolderState
  /** Код ошибки файловой системы (ENOENT/EACCES/…) — для карточки проекта. */
  folderError?: string
  /** Записей проектной памяти (scope='project' + project_id). */
  memoryCount: number
  map: ProjectMapSnapshot
  /** Когда статус посчитан (ms) — для «Проверено N назад». */
  checkedAt: number
}

/** Результат перепривязки проекта к другой папке. */
export interface ProjectRelinkResult {
  success: boolean
  error?: string
  project?: import('./chat').Project
}

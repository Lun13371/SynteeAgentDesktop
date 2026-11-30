/**
 * §очередь — правила допуска суб-агентов к запуску (чистые функции, без
 * зависимостей от Electron/worker'ов — тестируются в node:test).
 *
 * Зачем отдельный модуль: AgentManager раньше отказывал в spawn'е при
 * достижении лимита параллельности (`Достигнут лимит...`) и решал режим
 * изоляции в момент вызова, а не в момент реального старта. Из-за этого:
 *  1) пачка `spawn_agent` из одного ответа модели падала целиком, вместо того
 *     чтобы встать в очередь и выполниться по мере освобождения слотов;
 *  2) решение 'auto' → 'none'/'worktree' принималось до того, как предыдущий
 *     суб-агент реально стартовал, поэтому два пишущих агента могли оказаться
 *     в общей рабочей папке одновременно (потерянные/перетёртые правки).
 *
 * Здесь только политика: кто может стартовать прямо сейчас и в каком порядке.
 * Побочные эффекты (worktree, воркеры, IPC) остаются в AgentManager.
 */

/** Тулы, которыми суб-агент физически меняет рабочее дерево. */
import { resolve } from 'node:path'

export const WRITE_TOOL_NAMES = ['edit_file', 'write_file', 'run_command'] as const

export function workdirKey(workdir?: string): string {
  const absolute = resolve(workdir ?? process.cwd())
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/**
 * Пишет ли роль в рабочее дерево.
 *
 * Пустой allowlist означает «полный набор тулов» (implementer) — это пишущая
 * роль. Иначе смотрим, есть ли в наборе хоть один мутирующий тул: editor
 * (edit_file/write_file) пишет, researcher/deep-researcher/reviewer — нет.
 */
export function roleWritesFiles(allowedTools: readonly string[] | undefined): boolean {
  if (!allowedTools || allowedTools.length === 0) return true
  return allowedTools.some(tool => (WRITE_TOOL_NAMES as readonly string[]).includes(tool))
}

/** Снимок агента для решения о допуске. */
export interface QueueItem {
  id: string
  /**
   * Рабочая директория родителя. undefined = «нет проекта»; такие агенты
   * считаются работающими в одной общей папке (process cwd), поэтому
   * сравниваются между собой как равные.
   */
  workdir?: string
  /** Фактический режим изоляции (после prep, не запрошенный). */
  isolationMode: 'worktree' | 'none'
  /** worktree реально создан (иначе 'worktree' — это провалившийся fallback). */
  isolated: boolean
  /** Роль может менять файлы (см. roleWritesFiles). */
  writesFiles: boolean
}

/**
 * Пишет ли агент в ОБЩУЮ папку проекта. Изолированный worktree-агент пишет в
 * свою копию — он никому не мешает, даже если роль пишущая.
 */
export function isSharedWriter(item: QueueItem): boolean {
  return item.writesFiles && !(item.isolationMode === 'worktree' && item.isolated)
}

/**
 * Можно ли стартовать candidate при текущем наборе активных агентов.
 *
 * - глобальный лимит параллельности соблюдается всегда;
 * - read-only роли могут пересекаться друг с другом и с писателем;
 * - в одном проекте писатели пересекаются только с отдельными worktree:
 *   запись в общую папку нельзя совмещать даже с соседним merge-back.
 */
export function canAdmit(
  candidate: QueueItem,
  active: readonly QueueItem[],
  maxParallel: number,
): boolean {
  if (active.length >= Math.max(1, Math.floor(maxParallel) || 1)) return false
  if (!candidate.writesFiles) return true
  // A worktree writer ultimately merges into the same directory. Do not
  // overlap that merge with an unisolated writer; two worktrees are safe.
  const key = workdirKey(candidate.workdir)
  return !active.some(other => other.writesFiles && workdirKey(other.workdir) === key
    && (isSharedWriter(candidate) || isSharedWriter(other)))
}

/**
 * Индекс первого допустимого элемента очереди (FIFO), либо -1.
 *
 * `skip` позволяет не зацикливаться на уже проверенных в этом проходе
 * элементах: голова очереди, заблокированная писателем, не должна держать
 * read-only агентов, стоящих за ней (иначе head-of-line blocking).
 */
export function pickNextAdmissible(
  queue: readonly QueueItem[],
  active: readonly QueueItem[],
  maxParallel: number,
  skip?: ReadonlySet<string>,
): number {
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i]
    if (skip?.has(item.id)) continue
    if (canAdmit(item, active, maxParallel)) return i
  }
  return -1
}

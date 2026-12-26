/**
 * Extensions Detector — обнаружение источников активного проекта: MCP-серверы
 * (.mcp.json), скиллы (.syntee/skills/), команды (.syntee/commands/) и плагины
 * (.syntee/plugins/). Без chokidar: детект при активации чата + polling каждые
 * несколько секунд. Перекрывает и случай, когда файл уже существует при
 * открытии проекта, и когда он создаётся/меняется в процессе работы.
 *
 * Принцип:
 *   - При setActiveProject(workdir) — немедленный scan + запуск polling.
 *   - Каждые POLL_INTERVAL_MS — повторный scan; изменения detect по
 *     stat-фингерпринтам (дёшево, без readFileSync).
 *   - Изменились источники → перезагружаем MCP, применяем политику доверия
 *     проекта (applyProjectTrustPolicy) и пушим уведомление о НОВЫХ источниках.
 *   - Хэши по содержимому файлов — не дёргаем менеджеры если ничего не
 *     изменилось (экономим CPU).
 *
 * Сравнение с chokidar: проще, надёжнее на Windows (нет проблем с
 * watchем несуществующих путей), не требует лишних FS-handles. Минус —
 * задержка до POLL_INTERVAL_MS (5–30с) — приемлемо для onboarding-флоу.
 */
import { existsSync, statSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import type { BrowserWindow } from 'electron'
import { IPC_EVENTS } from '../shared/constants'
import { getMcpManager } from './mcp/McpManager'
import { getGlobalMcpPath } from './mcp/mcpConfig'
import { getProjectById } from './db'
import { applyProjectTrustPolicy, getProjectTrust, type FreshProjectSource } from './projectSources/projectTrust'
import type { ProjectSourcesNewEvent } from '../shared/types/projectSources'

let _getWindow: (() => BrowserWindow | null) | null = null
let _workdir: string | null = null
let _projectId: string | null = null
let _pollTimer: NodeJS.Timeout | null = null
let _mcpHash: string | '' = ''
let _mcpFingerprint = '' // stat-фингерпринт .mcp.json (size:mtime)
let _globalMcpFingerprint = '' // stat-фингерпринт ~/.syntee/mcp.json
let _sourcesFingerprint = '' // фингерпринт .syntee/{skills,commands,plugins}
let _fastUntil = 0 // до этого момента поллинг быстрый (onboarding)
let _policyRunning = false // не запускаем политику доверия параллельно

/** Интервалы polling — адаптивные. Первые FAST_WINDOW_MS после активации
 *  проекта — 5с (onboarding-флоу: юзер пишет .mcp.json/скиллы и ждёт).
 *  Потом 30с: scan только stat-фингерпринт (без readFileSync) — доли мс,
 *  пробуждения CPU в 6× реже в простое. */
const POLL_FAST_MS = 5000
const POLL_SLOW_MS = 30_000
const FAST_WINDOW_MS = 120_000

/** Папки, содержимое которых не влияет на состав источников. */
const SKIPPED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'out', 'assets', 'scripts', '__pycache__', '.venv', 'venv',
])

/** Установить getter окна для push-ивентов в renderer. */
export function initExtensionsDetector(getWindow: () => BrowserWindow | null): void {
  _getWindow = getWindow
}

function emitSkillsUpdated(projectId: string): void {
  const win = _getWindow?.()
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC_EVENTS.SKILLS_UPDATED, { projectId })
  }
}

/** Push: в проекте появились новые источники (MCP/скиллы/команды/плагины). */
function emitNewSources(projectId: string, workdir: string, items: FreshProjectSource[]): void {
  if (items.length === 0) return
  const win = _getWindow?.()
  if (!win || win.isDestroyed()) return
  const project = getProjectById(projectId)
  const payload: ProjectSourcesNewEvent = {
    projectId,
    projectName: project?.name ?? '',
    workdir,
    ts: Date.now(),
    items: items.map(i => ({ kind: i.kind, name: i.name })),
  }
  win.webContents.send(IPC_EVENTS.PROJECT_SOURCES_NEW, payload)
}

/** Быстрый хэш содержимого файла (не крипто-стойкий — просто для сравнения). */
function fileHash(filePath: string): string {
  try {
    const content = readFileSync(filePath, 'utf-8')
    // Простой djb2-хэш — достаточно чтобы отличить изменения, дёшево.
    let h = 5381
    for (let i = 0; i < content.length; i++) {
      h = ((h << 5) + h + content.charCodeAt(i)) | 0
    }
    return content.length + ':' + (h >>> 0).toString(36)
  } catch {
    return ''
  }
}

/** Фингерпринт файла по метаданным (size+mtime) — statSync без чтения тела.
 *  Позволяет не делать readFileSync на каждом polling-тике: содержимое
 *  читается ТОЛЬКО когда файл реально менялся. */
function fileFingerprint(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${st.size}:${Math.round(st.mtimeMs)}`
  } catch {
    return ''
  }
}

/**
 * Рекурсивный stat-фингерпринт папки (без чтения содержимого). Глубина
 * ограничена — нужен только факт «состав/размеры/mtime изменились».
 * Покрывает и Skills 2.0-пакеты (skills/<пакет>/SKILL.md), и команды в
 * подпапках, и manifest плагинов.
 */
function dirFingerprint(dir: string, depth = 3): string {
  if (!existsSync(dir)) return ''
  const parts: string[] = []
  const walk = (current: string, rel: string, level: number): void => {
    let entries: string[]
    try {
      entries = readdirSync(current)
    } catch {
      return
    }
    for (const entry of entries) {
      if (SKIPPED_DIRS.has(entry.toLowerCase())) continue
      const full = join(current, entry)
      const relPath = rel ? `${rel}/${entry}` : entry
      let st: ReturnType<typeof statSync>
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        parts.push(`d:${relPath}:${Math.round(st.mtimeMs)}`)
        if (level < depth) walk(full, relPath, level + 1)
      } else {
        parts.push(`f:${relPath}:${st.size}:${Math.round(st.mtimeMs)}`)
      }
    }
  }
  walk(dir, '', 0)
  parts.sort()
  return parts.join('|')
}

/** Один scan-цикл: сравнить фингерпринты, при изменении дернуть менеджеры. */
function scanOnce(): void {
  // Пауза когда главное окно скрыто — экономит FS-stat'ы в фоне.
  // При возврате окна следующий тик обновит состояние.
  const win = _getWindow?.()
  if (win && !win.isDestroyed() && !win.isVisible()) return

  // Глобальный MCP-конфиг отслеживается независимо от активного проекта.
  const globalMcpPath = getGlobalMcpPath()
  const globalMcpFp = existsSync(globalMcpPath) ? fileFingerprint(globalMcpPath) : ''
  if (globalMcpFp !== _globalMcpFingerprint) {
    _globalMcpFingerprint = globalMcpFp
    try { getMcpManager().reloadGlobalServers() } catch (e) {
      console.warn('[extensionsDetector] reloadGlobalServers failed:', e)
    }
  }

  if (!_workdir || !_projectId) return
  const workdir = _workdir
  const projectId = _projectId
  const mcpJsonPath = join(workdir, '.mcp.json')

  // ── MCP — сначала дешёвый stat-фингерпринт; readFileSync только при изменении.
  const mcpFp = existsSync(mcpJsonPath) ? fileFingerprint(mcpJsonPath) : ''
  const mcpFpChanged = mcpFp !== _mcpFingerprint
  const nextMcpHash = mcpFpChanged && mcpFp ? fileHash(mcpJsonPath) : _mcpHash
  const mcpChanged = mcpFpChanged && nextMcpHash !== _mcpHash

  // ── Скиллы / команды / плагины — один фингерпринт на .syntee/.
  const sourcesFp = [
    dirFingerprint(join(workdir, '.syntee', 'skills')),
    dirFingerprint(join(workdir, '.syntee', 'commands')),
    dirFingerprint(join(workdir, '.syntee', 'plugins')),
  ].join('#')
  const sourcesChanged = sourcesFp !== _sourcesFingerprint

  if (!mcpFpChanged && !sourcesChanged) return

  // ── Политика доверия: новые источники включаются/выключаются по настройкам
  // проекта, а о новых — уведомляем (если включён notify).
  // Фингерпринты НЕ фиксируем, пока политика работает: иначе изменение,
  // пришедшее во время прохода, потерялось бы. Следующий тик повторит scan.
  if (_policyRunning) return

  if (mcpFpChanged) {
    _mcpFingerprint = mcpFp
    _mcpHash = nextMcpHash
    if (mcpChanged) {
      try {
        getMcpManager().reloadProjectServers(workdir, projectId)
      } catch (e) {
        console.warn('[extensionsDetector] reloadProjectServers failed:', e)
      }
    }
  }
  if (sourcesChanged) _sourcesFingerprint = sourcesFp
  // Файл только «тронули» (mtime), содержимое то же — работы для политики нет.
  if (!mcpChanged && !sourcesChanged) return

  _policyRunning = true
  void applyProjectTrustPolicy(projectId, workdir)
    .then(fresh => {
      if (!_workdir || _projectId !== projectId) return
      if (sourcesChanged || fresh.some(f => f.kind === 'skills')) emitSkillsUpdated(projectId)
      if (fresh.length > 0 && getProjectTrust(projectId).notify) {
        emitNewSources(projectId, workdir, fresh)
      }
      if (fresh.length > 0) {
        console.log('[extensionsDetector] new project sources:', fresh.map(f => `${f.kind}:${f.name}`).join(', '))
      }
    })
    .catch(e => {
      console.warn('[extensionsDetector] trust policy failed:', e)
      if (sourcesChanged && _projectId === projectId) emitSkillsUpdated(projectId)
    })
    .finally(() => {
      _policyRunning = false
    })
}

/** Останавливает polling и сбрасывает состояние. */
function stopCurrent(): void {
  if (_pollTimer) {
    clearTimeout(_pollTimer)
    _pollTimer = null
  }
  _workdir = null
  _projectId = null
  _mcpHash = ''
  _mcpFingerprint = ''
  _globalMcpFingerprint = ''
  _sourcesFingerprint = ''
  _fastUntil = 0
}

/** Рекурсивный self-reschedule вместо setInterval: интервал зависит от фазы
 *  (быстрая onboarding-фаза 5с первые 2 мин, потом 30с в простое). */
function scheduleNextPoll(): void {
  const interval = Date.now() < _fastUntil ? POLL_FAST_MS : POLL_SLOW_MS
  _pollTimer = setTimeout(() => {
    _pollTimer = null
    scanOnce()
    scheduleNextPoll()
  }, interval)
}

/**
 * Переключает детектор на активный проект. projectId=null — остановить.
 * Вызывается из extensions:setActiveProject handler и/или при активации чата.
 * Немедленный scan + запуск polling на POLL_INTERVAL_MS.
 */
export function setActiveExtensionsProject(projectId: string | null, workdir?: string): void {
  // Нет проекта — останавливаем.
  if (!projectId || !workdir) {
    stopCurrent()
    return
  }
  // Тот же проект — не пересоздаём (polling уже идёт).
  if (_workdir === workdir && _projectId === projectId && _pollTimer) {
    scanOnce()
    return
  }
  stopCurrent()
  _workdir = workdir
  _projectId = projectId
  _fastUntil = Date.now() + FAST_WINDOW_MS
  scanOnce()
  scheduleNextPoll()
}

/** Текущий наблюдаемый projectId (для логов/диагностики). */
export function getWatchedProjectId(): string | null {
  return _projectId
}

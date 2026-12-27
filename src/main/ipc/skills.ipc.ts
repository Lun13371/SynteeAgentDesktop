/**
 * IPC handlers для Skills.
 *
 * Каналы:
 *   skills:getAll            — все скиллы (с состоянием) для UI.
 *   skills:setState          — состояние скилла (enabled + scope + invocation).
 *   skills:setFolderState    — групповая операция по папке.
 *   skills:reload            — сбросить кэш и перечитать скиллы с диска.
 *   skills:installFromUrl    — прямая установка по URL (git-репозиторий,
 *                              .zip/.skill архив или сырой .md) без агента.
 *   skills:inspectInstall    — скачать/склонировать URL во временную папку и
 *                              вернуть предпросмотр (skills/commands/размер).
 *   skills:inspectInstallFromDisk — выбрать папку или архив на диске и показать
 *                              тот же предпросмотр.
 *   skills:installStaged     — установить подготовленный пакет в выбранную
 *                              область (глобально/проект) с перезаписью.
 *   skills:cancelStaged      — убрать временную папку подготовки.
 *
 * Установка всегда раскладывает пакет в собственную папку с его именем и
 * сохраняет структуру (references/scripts/commands). SkillManager —
 * синглтон, инициализируется в main/index.ts через initSkillManager.
 */
import { ipcMain, app, dialog, BrowserWindow } from 'electron'
import Store from 'electron-store'
import { basename, join } from 'path'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { randomUUID } from 'crypto'
import { getSkillManager } from '../../core/skills/skillManager'
import { getCommandManager } from '../../core/commands/commandManager'
import {
  extractZipSafely,
  installPackageFromDirectory,
  stageRawSkillMarkdown,
  suggestPackageName,
  summarizePackage,
  type InstallResult,
} from '../../core/skills/skillInstaller'
import { getProjectById, getChatWorkdirContext, getAllProjects } from '../../core/db'
import type { SkillState, SkillFolderUpdate, SkillPackageSummary } from '../../shared/types'

const execFileAsync = promisify(execFile)

type Scope = 'global' | { workdir: string }

interface StagingEntry {
  id: string
  contentDir: string
  sourceLabel: string
  packageName: string
  /** Временная папка, которую надо удалить после установки/отмены. */
  tempRoot?: string
}

const staging = new Map<string, StagingEntry>()

function stagingRoot(): string {
  return join(app.getPath('temp'), 'syntee-skill-stage')
}

/** Ограничиваем накопление брошенных предпросмотров: чистим папки старше часа. */
function pruneStaging(): void {
  const now = Date.now()
  try {
    const root = stagingRoot()
    if (!existsSync(root)) return
    for (const name of readdirSync(root)) {
      const full = join(root, name)
      try {
        if (now - statSync(full).mtimeMs > 60 * 60 * 1000) rmSync(full, { recursive: true, force: true })
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/** Перечитал скиллы и команды + сообщил renderer'у. */
function notifySkillsChanged(): void {
  try { getSkillManager().invalidate() } catch { /* manager может быть не инициализирован */ }
  try { getCommandManager().invalidate() } catch { /* команды могут быть не инициализированы */ }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('skills:updated', {})
  }
}

function targetDir(scope: Scope): string {
  return scope === 'global'
    ? join(app.getPath('userData'), 'skills')
    : join(scope.workdir, '.syntee', 'skills')
}

function sourceHintFromUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const last = parsed.pathname.split('/').filter(Boolean).pop() ?? ''
    return last
  } catch {
    return ''
  }
}

function isRawMarkdownUrl(url: string): boolean {
  const path = url.split('?')[0].split('#')[0]
  return /\.md$/i.test(path) || url.includes('raw.githubusercontent.com') || url.includes('/-/raw/')
}

function isArchiveUrl(url: string): boolean {
  const path = url.split('?')[0].split('#')[0]
  return /\.(zip|skill)$/i.test(path)
}

async function downloadFile(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'follow' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const buffer = Buffer.from(await res.arrayBuffer())
  if (!buffer.length) throw new Error('Пустой ответ')
  if (buffer.length > 100 * 1024 * 1024) throw new Error('Файл слишком большой (лимит 100 МБ)')
  mkdirSync(join(dest, '..'), { recursive: true })
  writeFileSync(dest, buffer)
}

/** Готовит содержимое из URL во временной папке (без установки). */
async function stageUrl(url: string): Promise<StagingEntry> {
  const clean = url.trim()
  if (!clean) throw new Error('URL обязателен')
  let parsed: URL
  try {
    parsed = new URL(clean)
  } catch {
    throw new Error('Нужна корректная HTTP(S)-ссылка')
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Нужна HTTP(S)-ссылка')

  pruneStaging()
  const id = randomUUID()
  const tempRoot = join(stagingRoot(), id)
  const contentDir = join(tempRoot, 'content')
  mkdirSync(contentDir, { recursive: true })
  const hint = sourceHintFromUrl(clean)

  try {
    if (isRawMarkdownUrl(clean)) {
      const res = await fetch(clean, { signal: AbortSignal.timeout(30_000), redirect: 'follow' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const content = await res.text()
      if (!content.trim()) throw new Error('Файл пустой')
      const { packageName } = stageRawSkillMarkdown(content, hint || 'skill.md', contentDir)
      return { id, contentDir, sourceLabel: clean, packageName, tempRoot }
    }
    if (isArchiveUrl(clean)) {
      const archive = join(tempRoot, 'package.zip')
      await downloadFile(clean, archive)
      const extracted = extractZipSafely(archive, contentDir)
      if (!extracted.ok) throw new Error(extracted.error ?? 'Не удалось распаковать архив')
      const packageName = suggestPackageName(hint, contentDir)
      return { id, contentDir, sourceLabel: clean, packageName, tempRoot }
    }
    // Git-репозиторий: клонируем с сохранением структуры.
    const repoDir = join(tempRoot, 'repo')
    await execFileAsync('git', ['clone', '--depth', '1', '--', clean, repoDir], { timeout: 120_000 })
    const packageName = suggestPackageName(hint, repoDir)
    return { id, contentDir: repoDir, sourceLabel: clean, packageName, tempRoot }
  } catch (error) {
    try { rmSync(tempRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    throw error
  }
}

/** Подготовка из локальной папки или архива (диалог выбора файла). */
async function stageFromDisk(mode: 'folder' | 'archive'): Promise<StagingEntry | null> {
  const picked = await dialog.showOpenDialog({
    title: mode === 'folder' ? 'Выберите папку с пакетом скиллов' : 'Выберите архив скилла',
    properties: mode === 'folder' ? ['openDirectory'] : ['openFile'],
    filters: mode === 'archive' ? [{ name: 'Архивы скиллов', extensions: ['zip', 'skill'] }] : undefined,
  })
  if (picked.canceled || !picked.filePaths.length) return null
  const selected = picked.filePaths[0]
  pruneStaging()
  const id = randomUUID()
  const tempRoot = join(stagingRoot(), id)
  const contentDir = join(tempRoot, 'content')
  try {
    if (mode === 'folder') {
      const packageName = suggestPackageName(basename(selected), selected)
      return { id, contentDir: selected, sourceLabel: selected, packageName }
    }
    mkdirSync(contentDir, { recursive: true })
    const extracted = extractZipSafely(selected, contentDir)
    if (!extracted.ok) throw new Error(extracted.error ?? 'Не удалось распаковать архив')
    const packageName = suggestPackageName(basename(selected), contentDir)
    return { id, contentDir, sourceLabel: selected, packageName, tempRoot }
  } catch (error) {
    try { rmSync(tempRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    throw error
  }
}

function disposeStaging(entry: StagingEntry | undefined): void {
  if (!entry) return
  staging.delete(entry.id)
  if (entry.tempRoot) {
    try { rmSync(entry.tempRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

function preview(entry: StagingEntry): { ok: true; stagingId: string; packageName: string; summary: SkillPackageSummary } | { ok: false; error: string } {
  try {
    const summary = summarizePackage(entry.contentDir, entry.packageName)
    if (!summary.skills.length && !summary.commands.length) {
      return { ok: false, error: 'В источнике не найдено скиллов или команд' }
    }
    staging.set(entry.id, entry)
    return { ok: true, stagingId: entry.id, packageName: entry.packageName, summary }
  } catch (error) {
    disposeStaging(entry)
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function installStaged(entry: StagingEntry, packageName: string, scope: Scope, overwrite: boolean): InstallResult {
  const result = installPackageFromDirectory(entry.contentDir, targetDir(scope), packageName || entry.packageName, { overwrite })
  notifySkillsChanged()
  return result
}

/**
 * Достаёт { projectId, workdir } для чата из БД.
 * getChatWorkdirContext возвращает только workdir/verificationCommand —
 * projectId получаем через projects-таблицу по workdir.
 */
function getChatProjectInfo(chatId: string): { projectId?: string; workdir?: string } {
  try {
    const ctx = getChatWorkdirContext(chatId)
    if (!ctx.workdir) return {}
    return { workdir: ctx.workdir, projectId: listProjectIdsByWorkdir(ctx.workdir)[0] }
  } catch {
    return {}
  }
}

/** Возвращает id проектов с данным workdir (обычно 0 или 1 — workdir UNIQUE). */
function listProjectIdsByWorkdir(workdir: string): string[] {
  return getAllProjects().filter(p => p.workdir === workdir).map(p => p.id)
}

export function registerSkillsIPC(store: Store): void {
  void store

  ipcMain.handle('skills:getAll', (_e, params?: { projectId?: string; chatId?: string }) => {
    const mgr = getSkillManager()
    let projectWorkdir: string | undefined
    let projectId = params?.projectId
    if (!projectId && params?.chatId) {
      try {
        const ctx = getChatWorkdirContext(params.chatId)
        if (ctx.workdir) {
          projectWorkdir = ctx.workdir
          const found = getAllProjects().find(p => p.workdir === ctx.workdir)
          projectId = found?.id
        }
      } catch { /* ignore */ }
    }
    if (projectId) {
      const proj = getProjectById(projectId)
      projectWorkdir = proj?.workdir
    }
    // Refresh when the installed view is opened: packages copied manually become visible.
    mgr.invalidate()
    return mgr.getAllWithState({ projectWorkdir, projectId })
  })

  ipcMain.handle('skills:setState', (_e, params: { skillId: string; state: SkillState; source: 'builtin' | 'user' | 'project' }) => {
    const mgr = getSkillManager()
    mgr.setState(params.skillId, params.state)
    return { ok: true }
  })

  ipcMain.handle('skills:setFolderState', (_e, params: SkillFolderUpdate) => {
    let workdir: string | undefined
    let projectId = params.projectId
    if (params.source === 'project') {
      if (projectId) workdir = getProjectById(projectId)?.workdir
      if (!workdir && params.chatId) {
        const info = getChatProjectInfo(params.chatId)
        workdir = info.workdir
        projectId = info.projectId ?? (workdir ? encodeURIComponent(workdir.toLowerCase()) : undefined)
      }
      if (!workdir) throw new Error('Проект для папки скиллов не найден')
    }
    const mgr = getSkillManager()
    mgr.setFolderState({ ...params, projectId: params.source === 'project' ? projectId : undefined }, workdir)
    return mgr.getAllWithState({ projectWorkdir: workdir, projectId })
  })

  ipcMain.handle('skills:reload', () => {
    notifySkillsChanged()
    return { ok: true }
  })

  // Прямая установка по URL — без агента. Принимает git-репозиторий,
  // архив .zip/.skill или сырой .md. Пакет всегда получает свою папку.
  ipcMain.handle('skills:installFromUrl', async (_e, params: {
    url: string
    scope: Scope
    overwrite?: boolean
  }): Promise<InstallResult> => {
    let entry: StagingEntry | undefined
    try {
      entry = await stageUrl(params.url)
      const result = installStaged(entry, entry.packageName, params.scope, !!params.overwrite)
      return result
    } catch (error) {
      return { ok: false, installed: 0, error: error instanceof Error ? error.message : String(error) }
    } finally {
      disposeStaging(entry)
    }
  })

  // Предпросмотр перед установкой: URL скачивается/клонируется во временную
  // папку, возвращается сводка и предложенное имя пакета.
  ipcMain.handle('skills:inspectInstall', async (_e, params: { url: string }) => {
    let entry: StagingEntry | undefined
    try {
      entry = await stageUrl(params.url)
      const result = preview(entry)
      if (!result.ok) disposeStaging(entry)
      return result
    } catch (error) {
      disposeStaging(entry)
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('skills:inspectInstallFromDisk', async (_e, params: { mode: 'folder' | 'archive' }) => {
    try {
      const entry = await stageFromDisk(params.mode)
      if (!entry) return { ok: false, canceled: true }
      const result = preview(entry)
      if (!result.ok) disposeStaging(entry)
      return result
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('skills:installStaged', async (_e, params: {
    stagingId: string
    packageName?: string
    scope: Scope
    overwrite?: boolean
  }): Promise<InstallResult> => {
    const entry = staging.get(params.stagingId)
    if (!entry) return { ok: false, installed: 0, error: 'Подготовленный пакет не найден. Повтори выбор источника.' }
    try {
      return installStaged(entry, params.packageName || entry.packageName, params.scope, !!params.overwrite)
    } catch (error) {
      return { ok: false, installed: 0, error: error instanceof Error ? error.message : String(error) }
    } finally {
      disposeStaging(entry)
    }
  })

  ipcMain.handle('skills:cancelStaged', (_e, params: { stagingId: string }) => {
    disposeStaging(staging.get(params.stagingId))
    return { ok: true }
  })
}

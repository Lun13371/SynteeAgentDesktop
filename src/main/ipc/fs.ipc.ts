import { ipcMain, BrowserWindow, type WebContents } from 'electron'
import { readdir as fsReaddir, stat as fsStat, open as fsOpen, writeFile as fsWriteFile, rename as fsRename, mkdir as fsMkdir } from 'fs/promises'
import { watch as fsWatch, lstatSync, type FSWatcher } from 'fs'
import { join, resolve as pathResolve, relative, sep, dirname } from 'path'
import { homedir } from 'os'
import { getChatWorkdirContext } from '../../core/db'

// Dotfiles, которые нужно показывать несмотря на точку в начале имени.
// .env и .gitignore — для редактора; .cursorrules/.windsurfrules/.clinerules —
// AI rules-файлы, которые могут быть интересны в файловом пикере инструкций.
const VISIBLE_DOTFILES = new Set([
  '.env', '.gitignore',
  '.cursorrules', '.windsurfrules', '.clinerules',
])

const DEFAULT_IGNORE_DIRS = new Set(['node_modules', 'dist', 'out', '.git', '__pycache__', '.venv', 'build', '.next', 'coverage', '.cache', '.turbo', '.parcel-cache', 'target', '.gradle', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.vite', 'obj', 'release', 'storybook-static', '.docusaurus', 'cmake-build-debug', 'cmake-build-release'])
const compareNames = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare

export interface FsEntry {
  name: string
  path: string
  relPath: string
  isDir: boolean
  isSymlink: boolean
  size: number
  mtime: number
}

export interface FsTreeEntry extends FsEntry {
  children?: FsEntry[]
}

function safeJoin(root: string, relativePath: string): string | null {
  // pathResolve(root) нормализует разделители и регистр диска: root с
  // forward-слэшами (C:/Projects/x) иначе не совпадает с resolved
  // (native C:\Projects\x\...) и ЛЮБОЙ путь отбрасывается как
  // «Path outside root» — даже существующие файлы проекта.
  const rootNorm = pathResolve(root)
  const resolved = pathResolve(rootNorm, relativePath)
  const rootPrefix = rootNorm.endsWith(sep) ? rootNorm : rootNorm + sep
  if (resolved !== rootNorm && !resolved.startsWith(rootPrefix)) {
    return null
  }
  return resolved
}

// ── Explorer watcher: константы ────────────────────────────────────────
// Watcher'ы подписываются только на ВИДИМЫЕ (раскрытые) папки дерева и
// не рекурсивно: один fs.watch на папку. Количество ограничено, чтобы
// огромный проект не превратился в тысячи inotify/RDCW handles.
const MAX_WATCHED_DIRS = 120
const DIR_CHANGE_DEBOUNCE_MS = 160
const WATCH_REATTACH_DELAY_MS = 800
const MAX_WATCH_REATTACH = 3

interface ExplorerWatchScope {
  key: string
  scopeId: string
  root: string
  sender: WebContents
  watchers: Map<string, FSWatcher>
  /** Попытки пере-подключения watcher'а (папка удалена/пересоздана/ошибка). */
  retries: Map<string, number>
  retryTimers: Map<string, ReturnType<typeof setTimeout>>
  pending: Set<string>
  timer: ReturnType<typeof setTimeout> | null
  disposed: boolean
}

/** Нормализует relPath для watcher-ключей: 'a\\b/' → 'a/b', корень → ''. */
function normalizeWatchRelPath(relPath: unknown): string | null {
  if (typeof relPath !== 'string') return null
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!norm) return ''
  if (norm.split('/').some(part => part === '..')) return null
  return norm
}

export function registerFsIPC(): void {
  // Cancellation is per renderer + explorer instance, never global: two
  // independent explorers may search the same root concurrently.
  const searches = new Map<string, { cancelled: boolean }>()
  const scopeKey = (senderId: number, scopeId: string) => `${senderId}:${scopeId}`
  ipcMain.on('fs:cancelSearch', (event, scopeId: string) => {
    const key = scopeKey(event.sender.id, scopeId)
    const job = searches.get(key)
    if (job) job.cancelled = true
    searches.delete(key)
  })
  ipcMain.handle('fs:getWorkdir', async (_e, chatId: string) => {
    if (!chatId) return null
    try {
      const ctx = getChatWorkdirContext(chatId)
      return ctx.workdir ?? null
    } catch {
      return null
    }
  })

  // ── fs:listDirectory ─────────────────────────────────────────────────
  // showAll:true — режим проводника проекта: показываем ВСЁ содержимое
  // папки (dot-файлы, .git, node_modules, dist...) и, если maxEntries не
  // задан явно, не обрезаем список на 500 записях. Остальные вызывающие
  // (пикеры файлов, инструкции и т.п.) оставляют showAll не заданным и
  // получают прежнее поведение с фильтрацией и лимитом 500.
  ipcMain.handle('fs:listDirectory', async (_e, params: { root: string; relPath?: string; maxEntries?: number; showAll?: boolean }) => {
    const root = params.root
    if (!root) return { success: false, entries: [], error: 'root is required' }
    const relPath = params.relPath ?? ''
    const dirPath = safeJoin(root, relPath)
    if (!dirPath) return { success: false, entries: [], error: 'Path outside root' }
    const showAll = params.showAll === true

    try {
      // withFileTypes: Dirent[] — isDirectory/isSymbolicLink уже доступны
      // из данных readdir БЕЗ дополнительных stat вызовов. Раньше был stat
      // на каждую запись (500 stat вызовов даже параллельно = тормоза на Windows).
      // size/mtime не используются в дереве — size получаем при открытии файла.
      const dirents = await fsReaddir(dirPath, { withFileTypes: true })
      const max = params.maxEntries ?? (showAll ? Number.POSITIVE_INFINITY : 500)
      const entries: FsEntry[] = []
      let truncated = false
      for (const d of dirents) {
        if (!showAll) {
          if (DEFAULT_IGNORE_DIRS.has(d.name)) continue
          if (d.name.startsWith('.') && !VISIBLE_DOTFILES.has(d.name)) continue
        }
        if (entries.length >= max) { truncated = true; break }
        const fullPath = join(dirPath, d.name)
        entries.push({
          name: d.name,
          path: fullPath,
          relPath: relative(root, fullPath).split(sep).join('/'),
          isDir: d.isDirectory(),
          isSymlink: d.isSymbolicLink(),
          size: 0,
          mtime: 0,
        })
      }
      entries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
        return compareNames(a.name, b.name)
      })
      return { success: true, entries, truncated }
    } catch (e) {
      return { success: false, entries: [], error: String((e as Error)?.message ?? e) }
    }
  })

  // ── Рекурсивный поиск файлов по имени ────────────────────────────────
  // Обходит файловую систему от root, фильтрует по query (case-insensitive
  // substring match по имени файла). Возвращает до maxResults записей.
  // Игнорирует node_modules/.git/dist и т.п. (DEFAULT_IGNORE_DIRS).
  // Используется FileExplorer для поиска по всем файлам, а не только по
  // загруженным/раскрытым папкам.
  //
  // showAll:true — поиск по ВСЕМУ содержимому проекта (dot-файлы, .git,
  // node_modules...), без фильтров, с увеличенным лимитом. `truncated`
  // считается «пробой следующего совпадения»: обход останавливается на
  // maxResults+1 найденном файле, поэтому флаг честный и без полного скана.
  ipcMain.handle('fs:searchFiles', async (event, params: { root: string; query: string; maxResults?: number; scopeId?: string; showAll?: boolean }) => {
    const root = params.root
    if (!root) return { success: false, entries: [], error: 'root is required' }
    const query = params.query?.toLowerCase().trim() ?? ''
    if (!query) return { success: true, entries: [], truncated: false }
    const showAll = params.showAll === true

    const key = params.scopeId ? scopeKey(event.sender.id, params.scopeId) : null
    if (key) {
      const old = searches.get(key)
      if (old) old.cancelled = true
    }
    const job = { cancelled: false }
    if (key) searches.set(key, job)
    const cancelled = () => job.cancelled || event.sender.isDestroyed()
    const maxResults = params.maxResults ?? (showAll ? 1000 : 200)
    // +1 — проба следующего совпадения для честного truncated
    const probeLimit = maxResults + 1
    const results: FsEntry[] = []
    const visited = new Set<string>()

    const walk = async (dirPath: string): Promise<void> => {
      if (cancelled() || results.length >= probeLimit) return
      if (visited.has(dirPath)) return
      visited.add(dirPath)

      let dirents
      try {
        dirents = await fsReaddir(dirPath, { withFileTypes: true })
      } catch {
        return // нет прав / нет папки — пропускаем
      }

      for (const d of dirents) {
        if (cancelled() || results.length >= probeLimit) return
        if (!showAll) {
          if (DEFAULT_IGNORE_DIRS.has(d.name)) continue
          if (d.name.startsWith('.') && !VISIBLE_DOTFILES.has(d.name)) continue
        }

        const fullPath = join(dirPath, d.name)
        const relPath = relative(root, fullPath).split(sep).join('/')

        if (d.isDirectory()) {
          // Симлинк-папки не обходим в showAll: циклы и выход за root.
          if (showAll && d.isSymbolicLink()) continue
          await walk(fullPath)
        } else {
          if (d.name.toLowerCase().includes(query) || relPath.toLowerCase().includes(query)) {
            results.push({
              name: d.name,
              path: fullPath,
              relPath,
              isDir: false,
              isSymlink: d.isSymbolicLink(),
              size: 0,
              mtime: 0,
            })
          }
        }
      }
    }

    try {
      await walk(root)
      const truncated = results.length > maxResults
      if (truncated) results.length = maxResults
      results.sort((a, b) => compareNames(a.relPath, b.relPath))
      return { success: true, entries: results, truncated }
    } catch (e) {
      return { success: false, entries: [], error: String((e as Error)?.message ?? e) }
    } finally {
      if (key && searches.get(key) === job) searches.delete(key)
    }
  })

  ipcMain.handle('fs:readFile', async (_e, params: { root: string; relPath: string; maxBytes?: number }) => {
    const root = params.root
    if (!root) return { success: false, content: '', error: 'root is required' }
    const filePath = safeJoin(root, params.relPath)
    if (!filePath) return { success: false, content: '', error: 'Path outside root' }

    const maxBytes = params.maxBytes ?? 512 * 1024
    try {
      const st = await fsStat(filePath)
      if (st.isDirectory()) return { success: false, content: '', error: 'Is a directory' }
      if (st.size > maxBytes * 4) return { success: false, content: '', error: `File too large (${(st.size / 1024).toFixed(1)} KB). Max ${(maxBytes * 4 / 1024).toFixed(0)} KB.` }

      // Частичное чтение через handle.read — раньше fsReadFile читал ВЕСЬ файл
      // в память (до 2MB), потом slice. Бинарность проверяем прямо в прочитанном
      // буфере (раньше отдельный 8KB read через isBinaryFile).
      const readSize = Math.min(st.size, maxBytes)
      const handle = await fsOpen(filePath, 'r')
      try {
        const buf = Buffer.alloc(readSize)
        const { bytesRead } = await handle.read(buf, 0, readSize, 0)
        const data = buf.slice(0, bytesRead)

        if (data.includes(0)) {
          return { success: false, content: '', error: 'Binary file', isBinary: true, size: st.size }
        }

        const truncated = st.size > maxBytes
        let content = data.toString('utf8')

        // Кап строк — чтобы CodePreview/Prism не токенизировал огромные файлы
        const MAX_LINES = 2000
        const lines = content.split('\n')
        if (lines.length > MAX_LINES) {
          content = lines.slice(0, MAX_LINES).join('\n')
          return {
            success: true,
            content,
            truncated: true,
            size: st.size,
            mtime: st.mtimeMs,
            truncatedReason: `Показано ${MAX_LINES} из ${lines.length} строк`,
          }
        }

        return { success: true, content, truncated, size: st.size, mtime: st.mtimeMs }
      } finally {
        await handle.close()
      }
    } catch (e) {
      return { success: false, content: '', error: String((e as Error)?.message ?? e) }
    }
  })

  // ── fs:writeFile — запись файла (атомарная: tmp + rename) ──────────
  // Используется FileEditorPane (Monaco) для сохранения правок.
  // Атомарная запись через tmp+rename предотвращает повреждение файла
  // при краше/закрытии во время записи (tmp + rename).
  // После записи эмитит 'file:changed' событие в renderer — для live-
  // обновления открытых файловых табов.
  ipcMain.handle('fs:writeFile', async (_e, params: {
    root: string
    relPath: string
    content: string
  }) => {
    const root = params.root
    if (!root) return { success: false, error: 'root is required' }
    const filePath = safeJoin(root, params.relPath)
    if (!filePath) return { success: false, error: 'Path outside root' }

    try {
      // Создаём родительскую директорию если её нет
      await fsMkdir(dirname(filePath), { recursive: true })

      // Атомарная запись: tmp + rename
      const tmp = filePath + '.syntee-tmp'
      // BOM для .ps1 (как в writeWithOptionalBom — PowerShell 5.1 читает
      // файлы без BOM как cp1251)
      if (/\.ps1$/i.test(filePath)) {
        const buf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(params.content, 'utf-8')])
        await fsWriteFile(tmp, buf)
      } else {
        await fsWriteFile(tmp, params.content, 'utf-8')
      }
      await fsRename(tmp, filePath)

      const st = await fsStat(filePath)

      // Эмитим событие об изменении файла для live-обновления в renderer
      const win = BrowserWindow.getAllWindows()[0] ?? null
      win?.webContents.send('file:changed', { path: filePath, relPath: params.relPath, root })

      return { success: true, size: st.size, mtime: st.mtimeMs }
    } catch (e) {
      return { success: false, error: String((e as Error)?.message ?? e) }
    }
  })

  // ── fs:statPath — stat по абсолютному пути (вне зависимости от workdir) ──
  // Используется кликабельными путями в сообщениях: до открытия решаем,
  // файл это (→ правая панель) или папка (→ Проводник через shell:openPath),
  // и существует ли путь вообще (→ тост «не найдено» вместо сломанного таба).
  // Абсолютный путь обязателен — относительные резолвит renderer от workdir.
  // Возвращает resolved — путь с развёрнутым ~ (для shell.openPath и табов).
  ipcMain.handle('fs:statPath', async (_e, absPath: string) => {
    const empty = { exists: false, isDir: false, isFile: false, size: 0, resolved: '' }
    if (typeof absPath !== 'string' || !absPath) return empty
    // Только абсолютные пути: C:\... , C:/... , /... , \\server\... , ~/...
    if (!/^([a-zA-Z]:[\\/]|\\\\|\/|~\/)/.test(absPath)) return empty
    const resolved = absPath.startsWith('~')
      ? join(homedir(), absPath.slice(2))
      : absPath
    try {
      const st = await fsStat(resolved)
      return { exists: true, isDir: st.isDirectory(), isFile: st.isFile(), size: st.size, resolved }
    } catch {
      return { exists: false, isDir: false, isFile: false, size: 0, resolved }
    }
  })

  // ── fs:checkFilesExist — проверка существования файлов по списку путей ──
  // Принимает root + массив относительных путей, возвращает массив существующих.
  // Используется ProjectSettingsModal для отображения найденных авто-дискавери файлов.
  ipcMain.handle('fs:checkFilesExist', async (_e, params: { root: string; relPaths: string[] }) => {
    const root = params.root
    if (!root) return { success: false, existing: [], error: 'root is required' }
    const existing: string[] = []
    for (const relPath of params.relPaths ?? []) {
      const filePath = safeJoin(root, relPath)
      if (!filePath) continue
      try {
        const st = await fsStat(filePath)
        if (st.isFile()) existing.push(relPath)
      } catch { /* not found */ }
    }
    return { success: true, existing }
  })

  // ── Explorer watcher: fs:watchDirectories / fs:unwatchDirectories ─────
  // Per-renderer + per-scope (scopeId) набор НЕрекурсивных fs.watch на
  // конкретные ВИДИМЫЕ папки дерева. Renderer присылает только раскрытые
  // папки, поэтому число handles ограничено (MAX_WATCHED_DIRS). Изменения
  // дебаунсятся и отправляются одним событием 'fs:directoriesChanged' с
  // путями изменившихся папок — renderer перечитывает только их.
  // Удалённые/пересозданные папки: watcher снимается и пере-подключается
  // с backoff (MAX_WATCH_REATTACH попыток) — плюс у renderer есть
  // периодический recap как fallback. Симлинк-папки не отслеживаются.
  const explorerWatches = new Map<string, ExplorerWatchScope>()
  // Один 'destroyed'-listener на webContents, а не на каждый scope.
  const watchedSenders = new Set<number>()

  const disposeExplorerScope = (scope: ExplorerWatchScope): void => {
    scope.disposed = true
    if (scope.timer) {
      clearTimeout(scope.timer)
      scope.timer = null
    }
    for (const t of scope.retryTimers.values()) clearTimeout(t)
    scope.retryTimers.clear()
    for (const w of scope.watchers.values()) {
      try { w.close() } catch { /* уже закрыт */ }
    }
    scope.watchers.clear()
    scope.pending.clear()
    explorerWatches.delete(scope.key)
  }

  const disposeSenderScopes = (senderId: number): void => {
    watchedSenders.delete(senderId)
    for (const scope of [...explorerWatches.values()]) {
      if (scope.sender.id === senderId) disposeExplorerScope(scope)
    }
  }

  const flushExplorerScope = (scope: ExplorerWatchScope): void => {
    scope.timer = null
    if (scope.disposed || scope.pending.size === 0) return
    const relPaths = [...scope.pending].sort()
    scope.pending.clear()
    if (scope.sender.isDestroyed()) {
      disposeExplorerScope(scope)
      return
    }
    try {
      scope.sender.send('fs:directoriesChanged', { scopeId: scope.scopeId, relPaths })
    } catch {
      disposeExplorerScope(scope)
    }
  }

  const markExplorerChanged = (scope: ExplorerWatchScope, relPath: string): void => {
    if (scope.disposed) return
    scope.pending.add(relPath)
    if (scope.timer) return
    scope.timer = setTimeout(() => flushExplorerScope(scope), DIR_CHANGE_DEBOUNCE_MS)
    ;(scope.timer as unknown as { unref?: () => void }).unref?.()
  }

  const detachExplorerWatcher = (scope: ExplorerWatchScope, relPath: string): void => {
    const w = scope.watchers.get(relPath)
    if (!w) return
    try { w.close() } catch { /* уже закрыт */ }
    scope.watchers.delete(relPath)
  }

  const scheduleExplorerReattach = (scope: ExplorerWatchScope, relPath: string): void => {
    if (scope.disposed || scope.retryTimers.has(relPath)) return
    const attempts = scope.retries.get(relPath) ?? 0
    if (attempts >= MAX_WATCH_REATTACH) return
    scope.retries.set(relPath, attempts + 1)
    const timer = setTimeout(() => {
      scope.retryTimers.delete(relPath)
      if (scope.disposed) return
      attachExplorerWatcher(scope, relPath)
      if (scope.watchers.has(relPath)) markExplorerChanged(scope, relPath)
    }, WATCH_REATTACH_DELAY_MS * (attempts + 1))
    ;(timer as unknown as { unref?: () => void }).unref?.()
    scope.retryTimers.set(relPath, timer)
  }

  function attachExplorerWatcher(scope: ExplorerWatchScope, relPath: string): void {
    if (scope.disposed || scope.watchers.has(relPath)) return
    if (scope.watchers.size >= MAX_WATCHED_DIRS) return // bounded
    const abs = safeJoin(scope.root, relPath)
    if (!abs) return
    // Симлинк-папки не отслеживаем: fs.watch по ним уходит за пределы root
    // и легко порождает циклы/лавину событий.
    let watchedDir: ReturnType<typeof lstatSync>
    try {
      watchedDir = lstatSync(abs)
      if (!watchedDir.isDirectory() || watchedDir.isSymbolicLink()) return
    } catch {
      scheduleExplorerReattach(scope, relPath) // папка удалена/ещё не создана
      return
    }
    let watcher: FSWatcher
    try {
      watcher = fsWatch(abs, { persistent: false }, eventType => {
        if (scope.disposed || scope.watchers.get(relPath) !== watcher) return
        // Обычная запись не требует проверки самого каталога. После rename
        // проверяем также inode: по тому же пути могла появиться новая папка.
        if (eventType === 'rename') {
          try {
            const current = lstatSync(abs)
            if (!current.isDirectory() || current.dev !== watchedDir.dev || current.ino !== watchedDir.ino) {
              throw new Error('directory changed')
            }
          } catch {
            detachExplorerWatcher(scope, relPath)
            scheduleExplorerReattach(scope, relPath)
          }
        }
        markExplorerChanged(scope, relPath)
      })
    } catch {
      scheduleExplorerReattach(scope, relPath)
      return
    }
    watcher.on('error', () => {
      detachExplorerWatcher(scope, relPath)
      scheduleExplorerReattach(scope, relPath)
    })
    ;(watcher as unknown as { unref?: () => void }).unref?.()
    scope.watchers.set(relPath, watcher)
  }

  ipcMain.handle('fs:watchDirectories', (event, params: { root?: string; relPaths?: string[]; scopeId?: string }) => {
    const sender = event.sender
    if (sender.isDestroyed()) return { success: false, watching: [], error: 'sender destroyed' }
    const root = typeof params?.root === 'string' ? params.root : ''
    const scopeId = typeof params?.scopeId === 'string' ? params.scopeId : ''
    if (!root || !scopeId) return { success: false, watching: [], error: 'root and scopeId are required' }
    const rootNorm = pathResolve(root)
    const key = scopeKey(sender.id, scopeId)
    let scope = explorerWatches.get(key)
    if (scope && scope.root !== rootNorm) {
      disposeExplorerScope(scope)
      scope = undefined
    }
    if (!scope) {
      scope = {
        key,
        scopeId,
        root: rootNorm,
        sender,
        watchers: new Map(),
        retries: new Map(),
        retryTimers: new Map(),
        pending: new Set(),
        timer: null,
        disposed: false,
      }
      explorerWatches.set(key, scope)
      // Cleanup при уничтожении webContents — иначе handles утекают.
      if (!watchedSenders.has(sender.id)) {
        watchedSenders.add(sender.id)
        sender.once('destroyed', () => disposeSenderScopes(sender.id))
      }
    }

    const requested = new Set<string>()
    for (const raw of Array.isArray(params.relPaths) ? params.relPaths : []) {
      const relPath = normalizeWatchRelPath(raw)
      if (relPath !== null) requested.add(relPath)
      if (requested.size >= MAX_WATCHED_DIRS) break
    }

    // Папки, которые больше не видны — снимаем сразу (без утечки handles).
    for (const relPath of [...scope.watchers.keys()]) {
      if (!requested.has(relPath)) detachExplorerWatcher(scope, relPath)
    }
    for (const [relPath, timer] of [...scope.retryTimers.entries()]) {
      if (requested.has(relPath)) continue
      clearTimeout(timer)
      scope.retryTimers.delete(relPath)
    }

    for (const relPath of requested) {
      if (scope.watchers.has(relPath) || scope.retryTimers.has(relPath)) continue
      // Явный запрос (например, папку пересоздали) сбрасывает счётчик попыток.
      scope.retries.delete(relPath)
      attachExplorerWatcher(scope, relPath)
    }

    return { success: true, watching: [...scope.watchers.keys()].sort() }
  })

  ipcMain.on('fs:unwatchDirectories', (event, scopeId: string) => {
    if (typeof scopeId !== 'string' || !scopeId) return
    const scope = explorerWatches.get(scopeKey(event.sender.id, scopeId))
    if (scope) disposeExplorerScope(scope)
  })
}

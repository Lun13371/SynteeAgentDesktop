// ── ToolDispatcher: extracted from Agent.ts executeTool ────────────────
// Encapsulates the big tool-dispatch switch and all mutable state that
// executeTool needs (readProgress, fileCache, filesReadInSession,
// fileMap, lastShellCwd, commandsRun, etc.).
// The Agent class creates a ToolDispatcher and delegates executeTool calls.

import type Store from 'electron-store'
import { resolve, relative } from 'path'
import { existsSync } from 'fs'
import { stat } from 'fs/promises'
import {
  runCommand, readFile, writeFile, listDirectory,
  findFiles, DEFAULT_COMMAND_TIMEOUT_SEC,
  searchWeb, generateImage, analyzeImageFile, analyzeVideoFile, analyzeAudioFile,
  readFiles, searchCode,
  fetchPage, searchImages, getDiagnostics,
  projectMapQuery,
  type DiagnosticsMode,
  type SearchImagesOpts,
  type ToolResult, editFile,
} from '../tools'
import {
  getContextSettings,
} from '../context/contextManager'
import type { FileCacheEntry } from '../context/fileCacheTypes'
import type { DiffEntry } from '../context/structuredMemory'
import type { AgentCallbacks, AgentSummaryDetails } from './types'
import type { ToolDispatcherContext } from './types'
import { SECRET_PLACEHOLDER_PREFIX, SECRET_PLACEHOLDER_SUFFIX } from '../prompts/sections/secretsSection'

type LineRange = { start: number; end: number }
type ReadProgress = { version: string; ranges: LineRange[]; total: number }

async function fileStamp(path: string) {
  const info = await stat(path, { bigint: true }).catch(() => null)
  return info && {
    version: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/'),
    size: Number(info.size), mtimeMs: Number(info.mtimeNs) / 1e6,
  }
}

function includeRange(ranges: LineRange[], start: number, end: number): void {
  if (end < start) return
  let i = 0
  while (i < ranges.length && ranges[i].end + 1 < start) i++
  const first = i
  while (i < ranges.length && ranges[i].start <= end + 1) {
    start = Math.min(start, ranges[i].start)
    end = Math.max(end, ranges[i].end)
    i++
  }
  ranges.splice(first, i - first, { start, end })
}

function numberedPage(output: string) {
  const header = output.split('\n', 1)[0]
  const meta = / \| (?:Lines (\d+)-(\d+) of (\d+)|(\d+) lines)(?: \| full mode)?\]$/.exec(header)
  if (!meta) return
  const total = Number(meta[3] ?? meta[4])
  const start = Number(meta[1] ?? 1)
  const end = meta[2] ? Number(meta[2]) : Math.min(total, 400)
  return end >= start ? { total, range: { start, end } } : undefined
}

/**
 * ToolDispatcher — владеет всем mutable state, который нужен для выполнения
 * тулов (readProgress, fileCache, filesReadInSession,
 * fileMap, lastShellCwd, commandsRun, undoStack, pendingDiffEntries).
 * Agent.run() создаёт/сбрасывает dispatcher и делегирует executeTool ему.
 */
export class ToolDispatcher {
  private store: Store
  workdir?: string
  modelRole: 'main' | 'subagent' = 'main'
  /** Set to the current run signal by Agent before dispatching auxiliary media. */
  mediaSignal?: AbortSignal
  /** userData path — для fallback-поиска картинок-вложений в draft-attachments,
   *  когда AI вызывает analyze_image с именем файла-вложения (без полного пути). */
  userDataPath?: string
  projectId?: string
  chatId?: string
  gatewayToken?: string
  gatewayApiUrl?: string
  onUpdateWorkingMemory?: (chatId: string, content: string, mode: 'replace' | 'append') => void
  onGetWorkingMemory?: (chatId: string) => string
  /** Колбэк после записи/редактирования файла агентом — для live-обновления UI */
  onFileChanged?: (path: string) => void
  /** Защищённые переменные: key → decrypted value. Подстановка ${{KEY}} в
   *  аргументы тулов и обратная маскировка в результатах. */
  secretValues?: Map<string, string>
  /** Read-only ран (Ask/Planning, read-only роли-субагенты): get_diagnostics
   *  не запускает проверки, исполняющие сборку проекта. */
  readOnly = false

  // ── Mutable tool-execution state ──
  private historyPages?: () => Set<string>
  private readProgress = new Map<string, ReadProgress>()
  private pendingReads = new WeakMap<ToolResult, { progress: ReadProgress; range: LineRange }>()
  readFileCacheEnabled = true
  fileMap = new Map<string, { reads: number; writes: number; note: string }>()
  fileCache = new Map<string, FileCacheEntry>()
  dirtyFileCacheKeys = new Set<string>()
  filesReadInSession = new Set<string>()
  private invalidateReadCaches(rawPath: string, absPath: string): void {
    this.readProgress.delete(absPath)
    for (const key of this.fileCache.keys()) {
      if (key.startsWith(absPath + ':') || key.startsWith(rawPath + ':')) {
        this.fileCache.delete(key)
        this.dirtyFileCacheKeys.delete(key)
      }
    }
  }
  commandsRun: Array<{ command: string; exitCode?: string; success: boolean; cwd?: string }> = []
  lastShellCwd: string | undefined
  pendingDiffEntries: DiffEntry[] = []
  undoStack: Array<{ path: string; originalContent: string | null }> = []

  constructor(ctx: ToolDispatcherContext) {
    this.store = ctx.store
    this.workdir = ctx.workdir
    this.userDataPath = ctx.userDataPath
    this.projectId = ctx.projectId
    this.chatId = ctx.chatId
    this.gatewayToken = ctx.gatewayToken
    this.gatewayApiUrl = ctx.gatewayApiUrl
    this.onUpdateWorkingMemory = ctx.onUpdateWorkingMemory
    this.onGetWorkingMemory = ctx.onGetWorkingMemory
    this.secretValues = ctx.secretValues
  }

  /** Сброс per-run state (вызывается из Agent.run() в начале каждого turn'а). */
  resetForRun(options?: {
    readFileCacheEnabled?: boolean
    fileCacheSnapshot?: Record<string, FileCacheEntry>
    historyPages?: () => Set<string>
  }): void {
    this.readFileCacheEnabled = options?.readFileCacheEnabled !== false
    this.readProgress.clear()
    this.historyPages = options?.historyPages
    this.pendingDiffEntries = []
    this.fileMap = new Map()
    if (this.filesReadInSession.size > 200) this.filesReadInSession = new Set([...this.filesReadInSession].slice(-150))
    this.commandsRun = []
    this.lastShellCwd = undefined
    this.fileCache = new Map(Object.entries(options?.fileCacheSnapshot ?? {}))
    this.dirtyFileCacheKeys = new Set()
  }

  canAdvanceRead(filePath: string): boolean {
    const progress = this.readProgress.get(resolve(this.workdir ?? process.cwd(), filePath))
    const first = progress?.ranges[0]
    return !!progress && first?.start === 1 && first.end < progress.total
  }

  /** Commit only lines the model actually received. Explicit offsets remain available after compaction. */
  acknowledgeRead(result: ToolResult, visibleOutput: string): void {
    const page = this.pendingReads.get(result)
    if (!page) return
    this.pendingReads.delete(result)
    if (visibleOutput === result.output) {
      includeRange(page.progress.ranges, page.range.start, page.range.end)
      return
    }
    // The hard ceiling may split a numbered line on either side of its omission marker.
    const cut = /\n\n\.\.\.\[обрезано [0-9]+ симв, показано начало и конец\]\.\.\.\n\n/.exec(visibleOutput)
    if (!cut) return
    const head = visibleOutput.slice(0, cut.index)
    const tail = visibleOutput.slice(cut.index + cut[0].length)
    const headRows = head.slice(0, Math.max(0, head.lastIndexOf('\n'))).matchAll(/^([0-9]+)\|/gm)
    let last = 0
    for (const row of headRows) last = Number(row[1])
    includeRange(page.progress.ranges, page.range.start, Math.min(last, page.range.end))
    const newline = tail.indexOf('\n')
    const firstTail = newline < 0 ? undefined : /^([0-9]+)\|/m.exec(tail.slice(newline + 1))
    if (firstTail) includeRange(page.progress.ranges, Math.max(Number(firstTail[1]), page.range.start), page.range.end)
  }

  private async readPage(args: Record<string, unknown>): Promise<ToolResult> {
    const filePath = args.path as string
    const absPath = resolve(this.workdir ?? process.cwd(), filePath)
    const stamp = await fileStamp(absPath)
    let progress = this.readProgress.get(absPath)
    if (!stamp || stamp.version !== progress?.version) {
      if (progress) this.invalidateReadCaches(filePath, absPath)
      progress = undefined
      if (stamp) {
        progress = { version: stamp.version, ranges: [], total: 0 }
        this.readProgress.set(absPath, progress)
      }
    }

    let offset = args.offset as number | undefined
    let limit = args.limit as number | undefined
    const full = args.full === true
    let ranges = progress?.ranges ?? []
    if (offset === undefined && this.historyPages && stamp && progress && this.readFileCacheEnabled) {
      // History can be compacted between requests. Keep inherited coverage separate from this run's cursor.
      let visible: Set<string> | undefined
      for (const [key, entry] of this.fileCache) {
        if (this.dirtyFileCacheKeys.has(key) || !key.startsWith(absPath + ':') || entry.version !== stamp.version) continue
        const page = numberedPage(entry.output)
        if (!page || !entry.output.startsWith('[File: ' + absPath + ' | ')) continue
        visible ??= this.historyPages()
        if (!visible.has(entry.output)) continue
        if (ranges === progress.ranges) ranges = ranges.slice()
        includeRange(ranges, page.range.start, page.range.end)
        progress.total = page.total
      }
    }
    if (offset === undefined && progress && ranges.length) {
      const [first, second] = ranges
      const start = first.start === 1 ? first.end + 1 : 1
      if (start > progress.total) {
        return { success: true, output: `[All ${progress.total} lines of ${filePath} were already shown. Pass offset=1 or another line number to retrieve them again.]` }
      }
      const nextShown = first.start === 1 ? second : first
      offset = start
      if (nextShown && !full) limit = Math.min(limit ?? 400, nextShown.start - start)
    }

    const key = `${absPath}:${offset ?? 0}:${limit ?? 'all'}:${full ? 'full' : 'std'}`
    const cached = this.readFileCacheEnabled ? this.fileCache.get(key) : undefined
    const hit = !!stamp && !!cached && cached.version === stamp.version
    const result = hit
      ? { success: true, output: cached.output }
      : await readFile(absPath, offset, limit, this.workdir, full)
    if (!result.success) return result

    if (stamp && progress && (hit || (await fileStamp(absPath))?.version === stamp.version)) {
      const page = numberedPage(result.output)
      if (page) {
        progress.total = page.total
        this.pendingReads.set(result, { progress, range: page.range })
      }
      if (!hit && this.readFileCacheEnabled && result.output.length <= 200_000) {
        this.fileCache.set(key, { ...stamp, output: result.output, cachedAt: Date.now() })
        this.dirtyFileCacheKeys.add(key)
      }
    }
    this.filesReadInSession.add(absPath)
    if (getContextSettings(this.store.get('contextSettings') as Partial<import('../context/contextManager').ContextSettings> ?? {}).fileMapEnabled) {
      const existing = this.fileMap.get(filePath)
      this.fileMap.set(filePath, { reads: (existing?.reads ?? 0) + 1, writes: existing?.writes ?? 0, note: existing?.note || result.output.slice(0, 400).replace(/\n/g, ' ') })
    }
    return result
  }

  /**
   * Рекурсивная подстановка ${{KEY}} плейсхолдеров в аргументы тулов.
   * Заменяет все вхождения на реальные значения из secretValues.
   */
  private substituteSecrets(obj: unknown): unknown {
    if (!this.secretValues || this.secretValues.size === 0) return obj
    if (typeof obj === 'string') {
      let result = obj
      for (const [key, value] of this.secretValues) {
        const placeholder = `${SECRET_PLACEHOLDER_PREFIX}${key}${SECRET_PLACEHOLDER_SUFFIX}`
        // replaceAll для всех вхождений
        while (result.includes(placeholder)) {
          result = result.replace(placeholder, value)
        }
      }
      return result
    }
    if (Array.isArray(obj)) {
      return obj.map(item => this.substituteSecrets(item))
    }
    if (obj !== null && typeof obj === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        out[k] = this.substituteSecrets(v)
      }
      return out
    }
    return obj
  }

  /**
   * Обратная маскировка: заменяет реальные значения секретов на ${{KEY}}
   * в строке (результат тула). Чтобы AI никогда не видела значение.
   */
  maskSecretValuesInText(text: string): string {
    if (!this.secretValues || this.secretValues.size === 0) return text
    let result = text
    for (const [key, value] of this.secretValues) {
      if (!value || value.length < 2) continue // пропускаем пустые/короткие
      const placeholder = `${SECRET_PLACEHOLDER_PREFIX}${key}${SECRET_PLACEHOLDER_SUFFIX}`
      // Replace only source matches. A secret can also occur in its placeholder.
      result = result.replaceAll(value, () => placeholder)
    }
    return result
  }

  /**
   * Главный dispatch — switch по имени тула.
   * Извлечён из Agent.ts executeTool (строки 1276-1894).
   */
  async executeTool(
    name: string,
    args: Record<string, unknown>,
    callbacks?: AgentCallbacks,
    dryRun?: boolean,
    callId?: string,
    signal = callbacks?.signal,
  ): Promise<ToolResult> {
    // Подстановка ${{KEY}} → реальное значение в аргументах тула
    const resolvedArgs = this.substituteSecrets(args) as Record<string, unknown>

    // Уведомление о вызове любого тула (событие tool:call у плагинов).
    if (!dryRun) {
      try { callbacks?.onToolCall?.(name, resolvedArgs) } catch { /* ignore */ }
    }
    switch (name) {
      case 'run_command': {
        const cmd = (resolvedArgs.command ?? resolvedArgs.cmd ?? resolvedArgs.shell ?? resolvedArgs.script) as string | undefined
        if (!cmd || typeof cmd !== 'string') {
          return { success: false, output: '', error: `run_command: missing "command". Received: ${JSON.stringify(resolvedArgs)}` }
        }
        if (dryRun) {
          return { success: true, output: `[DRY RUN] Command not executed. Would have been run:\n${cmd}`.slice(0, 4000) }
        }
        const effectiveCwd = (resolvedArgs.cwd as string | undefined) ?? this.lastShellCwd ?? this.workdir
        const rawTimeout = resolvedArgs.timeout
        const timeoutSec = typeof rawTimeout === 'number' ? rawTimeout : Number(rawTimeout) || DEFAULT_COMMAND_TIMEOUT_SEC
        const cmdResult: ToolResult = await runCommand(
          cmd, effectiveCwd, resolvedArgs.shell as string | undefined, timeoutSec,
          // Отмена конкретного вызова (кнопка «Остановить» в карточке тула) —
          // сигнал приходит из Agent.executeTool, он же несёт chat-level abort.
          // maxOutputChars: 0 — без необратимой обрезки в самом тула: объёмом
          // выдачи управляет адаптивный бюджет контекста (ActiveContext),
          // полный оригинал сохраняется в recall-архиве.
          { signal, maxOutputChars: 0 },
        )
        if (cmdResult.cwd) {
          this.lastShellCwd = cmdResult.cwd
        }
        const exitMatch = cmdResult.output.match(/\[exit: (\d+)\]/)
        this.commandsRun.push({
          command: cmd,
          exitCode: exitMatch?.[1],
          success: cmdResult.success,
          cwd: cmdResult.cwd,
        })
        return cmdResult
      }
      case 'read_file':
        return this.readPage(resolvedArgs)
      case 'find_files':
        return findFiles(resolvedArgs.pattern as string, resolvedArgs.path as string, { maxResults: resolvedArgs.max_results as number | undefined, workdir: this.workdir })
      case 'get_diagnostics': {
        const projectId = this.projectId
        const projectRoot = resolve(this.workdir ?? process.cwd())
        const resolveAffected = projectId
          ? async (paths: string[]): Promise<string[]> => {
            // Граф кода хранит пути относительно корня проекта и живёт в main
            // (в worker-потоке БД нет) — идём тем же путём, что и project_map.
            const relPaths = paths.map(p => relative(projectRoot, p).replace(/\\/g, '/')).filter(p => p && !p.startsWith('..'))
            if (!relPaths.length) return []
            const result = callbacks?.onProjectMap
              ? await callbacks.onProjectMap({ action: 'affected_files', paths: relPaths, projectId, depth: 2 })
              : await projectMapQuery({ action: 'affected_files', paths: relPaths, depth: 2 }, projectId)
            if (!result.success) return []
            try {
              const parsed = JSON.parse(result.output) as { files?: string[] }
              return Array.isArray(parsed.files) ? parsed.files.map(f => resolve(projectRoot, f)) : []
            } catch { return [] }
          }
          : undefined
        return getDiagnostics(
          resolve(this.workdir ?? process.cwd(), (resolvedArgs.path ?? resolvedArgs.cwd ?? '.') as string),
          resolvedArgs.files as string[] | undefined,
          {
            offset: resolvedArgs.offset as number | undefined,
            limit: resolvedArgs.limit as number | undefined,
            max_chars: resolvedArgs.max_chars as number | undefined,
            mode: resolvedArgs.mode as DiagnosticsMode | undefined,
            include: resolvedArgs.include as 'new' | 'all' | undefined,
            severity: resolvedArgs.severity as 'error' | 'warning' | 'all' | undefined,
            report_id: resolvedArgs.report_id as string | undefined,
            allowProjectExecution: !this.readOnly,
            resolveAffected,
            signal,
          },
        )
      }
      case 'fetch_page':
        return fetchPage(resolvedArgs.url as string, {
          section: resolvedArgs.section as string | undefined,
          maxChars: resolvedArgs.max_chars as number | undefined,
          onRenderPage: callbacks?.onRenderPage,
          onLog: callbacks?.onLog,
        })
      case 'search_images':
        return searchImages(resolvedArgs.query as string, {
          size: resolvedArgs.size as SearchImagesOpts['size'],
          type: resolvedArgs.type as SearchImagesOpts['type'],
          color: resolvedArgs.color as string | undefined,
          maxResults: resolvedArgs.max_results as number | undefined,
          download: resolvedArgs.download as boolean | undefined,
          downloadIndex: resolvedArgs.download_index as number | undefined,
          userDataPath: this.userDataPath,
          onLog: callbacks?.onLog,
        })
      case 'write_file': {
        const wfResult = await writeFile(resolvedArgs.path as string, resolvedArgs.content as string, { dryRun, workdir: this.workdir })
        if (wfResult.success && !dryRun) {
          let absPath: string
          try { absPath = resolve(this.workdir ?? process.cwd(), resolvedArgs.path as string) } catch { absPath = resolvedArgs.path as string }
          this.invalidateReadCaches(resolvedArgs.path as string, absPath)
          this.onFileChanged?.(absPath)
        }
        return wfResult
      }
      case 'edit_file': {
        const editPath = resolvedArgs.path as string
        const createNew = resolvedArgs.create_if_not_exists === true
        let readWarning = ''
        if (editPath && !createNew) {
          let absPath: string
          try { absPath = resolve(this.workdir ?? process.cwd(), editPath) } catch { absPath = editPath }
          const fileExists = existsSync(absPath)
          if (fileExists && !this.filesReadInSession.has(absPath)) {
            readWarning = `[Hint: this file was not read via read_file in this session. If old_str did not match, use read_file to check the current content.]`
          }
        }
        const editResult = await editFile({ ...(resolvedArgs as Parameters<typeof editFile>[0]), dryRun, workdir: this.workdir })
        if (readWarning && !editResult.success) {
          editResult.error = `${readWarning}\n${editResult.error ?? ''}`
        }
        if (editResult.success && !dryRun) {
          let absPath: string
          try { absPath = resolve(this.workdir ?? process.cwd(), editPath) } catch { absPath = editPath }
          this.invalidateReadCaches(editPath, absPath)
          this.onFileChanged?.(absPath)
        }
        return editResult
      }
      case 'list_directory':
        return listDirectory(resolvedArgs.path as string, {
          recursive: resolvedArgs.recursive as boolean | undefined,
          depth: resolvedArgs.depth as number | undefined,
          workdir: this.workdir,
        })
      case 'search_web':
        return searchWeb(resolvedArgs.query as string, {
          tavilyKey: (this.store.get('integrations') as { tavily?: { key: string } } | undefined)?.tavily?.key,
          gatewayToken: this.gatewayToken,
          gatewayApiUrl: this.gatewayApiUrl ?? process.env.SYNTEE_API_URL,
        })
      case 'generate_image':
        // gatewayToken — JWT Syntee-Gateway для image-провайдера (worker-поток:
        // тул сам токен не достанет, electron-store недоступен). userDataPath —
        // куда сохранять b64_json-ответы gpt-image-*.
        return generateImage(resolvedArgs as { prompt: string; model?: string; size?: string; quality?: string; style?: string }, this.store, {
          gatewayToken: this.gatewayToken,
          userDataPath: this.userDataPath,
        })
      case 'analyze_video':
        if (dryRun) return { success: true, output: '[DRY RUN] Video analysis not requested; no file uploaded.' }
        // signal — per-call (кнопка «Остановить» в карточке тула), mediaSignal —
        // run-level (chat:stop). Берём per-call, он уже скомбинирован с ran-level.
        return analyzeVideoFile(resolvedArgs as { path: string; question?: string }, this.store, this.workdir, { signal: signal ?? this.mediaSignal, modelRole: this.modelRole })
      case 'analyze_audio':
        if (dryRun) return { success: true, output: '[DRY RUN] Audio analysis not requested; no file uploaded.' }
        return analyzeAudioFile(resolvedArgs as { path: string; question?: string; task?: 'analyze' | 'transcribe' }, this.store, this.workdir, { signal: signal ?? this.mediaSignal, modelRole: this.modelRole })
      case 'analyze_image':
        // Распознавание картинки с диска: прямой пас (imageParts) для
        // vision-способной основной модели, иначе — описание от vision-модели.
        // userDataPath + chatId — fallback-поиск вложений ограничен текущим
        // чатом (имена файлов коллизят между чатами).
        return analyzeImageFile(resolvedArgs as { path: string; question?: string }, this.store, this.workdir, this.userDataPath, this.modelRole, this.chatId)
      case 'read_files': {
        const rfResult = await readFiles(resolvedArgs.paths as string[], this.workdir)
        if (rfResult.success) {
          for (const p of (resolvedArgs.paths as string[])) {
            try { this.filesReadInSession.add(resolve(this.workdir ?? process.cwd(), p)) } catch { /* ok */ }
          }
        }
        return rfResult
      }
      case 'search_code':
        return searchCode(
          resolvedArgs.pattern as string,
          resolvedArgs.path as string | undefined,
          {
            fileGlob: resolvedArgs.file_glob as string | undefined,
            ignoreCase: resolvedArgs.ignore_case as boolean | undefined,
            literal: resolvedArgs.literal as boolean | undefined,
            filesOnly: resolvedArgs.files_only as boolean | undefined,
            maxResults: resolvedArgs.max_results as number | undefined,
            context: resolvedArgs.context as number | undefined,
            maxChars: resolvedArgs.max_chars as number | undefined,
            workdir: this.workdir,
          }
        )
      case 'project_map': {
        const args = {
          action: resolvedArgs.action as
            | 'search' | 'semantic' | 'callers' | 'callees' | 'file' | 'overview'
            | 'god' | 'communities' | 'path' | 'explain' | 'affected',
          query: resolvedArgs.query as string | undefined,
          // `to` — второй узел для action=path; depth/relations — обход;
          // budget — потолок ответа в токенах. Раньше белый список их терял,
          // и path всегда падал с «requires query and to».
          to: resolvedArgs.to as string | undefined,
          nodeId: resolvedArgs.nodeId as string | undefined,
          path: resolvedArgs.path as string | undefined,
          limit: resolvedArgs.limit as number | undefined,
          depth: resolvedArgs.depth as number | undefined,
          relations: resolvedArgs.relations as Array<'calls' | 'references' | 'imports'> | undefined,
          budget: resolvedArgs.budget as number | undefined,
        }
        // Worker-поток: БД там не инициализирована — round-trip в main (как
        // recall_memory). В main-контекстах (chatSendEngine) колбэка нет —
        // прямой вызов, БД доступна. projectId идёт в RPC отдельным полем:
        // main сам не знает projectId воркера чата.
        if (callbacks?.onProjectMap) return callbacks.onProjectMap({ ...args, projectId: this.projectId })
        return projectMapQuery(args, this.projectId)
      }
      case 'spawn_agent': {
        if (!callbacks?.onSpawnAgent) {
          return { success: false, output: '', error: 'spawn_agent is not supported in this context' }
        }
        const agentId = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
        const result = await callbacks.onSpawnAgent({
          id: agentId,
          task: resolvedArgs.task as string,
          model: resolvedArgs.model as string | undefined,
          isolation: resolvedArgs.isolation as 'auto' | 'worktree' | 'none' | undefined,
          role: resolvedArgs.role as string | undefined,
          callId,
        })
        if (result.error) return {
          success: false, output: '',
          error: `[AGENT:${agentId}] ${result.error}`,
        }
        return {
          success: true,
          output: `[AGENT:${agentId}] Subagent finished: ${result.summary}`,
        }
      }
      case 'get_agent_status': {
        if (!callbacks?.onGetAgentStatus) {
          return { success: false, output: '', error: 'get_agent_status is not supported' }
        }
        const agentId = resolvedArgs.agent_id as string
        const status = await callbacks.onGetAgentStatus(agentId)
        if (!status) return { success: false, output: '', error: `Agent ${agentId} not found` }
        return {
          success: true,
          output: `Agent ${agentId}: status=${status.status}, steps=${status.stepsCount}${status.currentStep ? `, current=${status.currentStep}` : ''}`,
        }
      }
      case 'update_working_memory': {
        const content = resolvedArgs.content as string
        const mode = (resolvedArgs.mode as 'replace' | 'append') ?? 'replace'
        if (!content) return { success: false, output: '', error: 'content is required' }
        if (this.chatId && this.onUpdateWorkingMemory) {
          this.onUpdateWorkingMemory(this.chatId, content, mode)
          return { success: true, output: `Working memory updated (${mode}, ${content.length} chars)`, hidden: true }
        }
        return { success: false, output: '', error: 'chatId is not set - update_working_memory unavailable' }
      }
      case 'save_memory': {
        const content = resolvedArgs.content as string
        if (!content) return { success: false, output: '', error: 'content is required' }
        const kind = resolvedArgs.kind as string
        if (!kind) return { success: false, output: '', error: 'kind is required' }
        if (!callbacks?.onSaveMemory) {
          return { success: false, output: '', error: 'save_memory unavailable (no memory backend)' }
        }
        try {
          const result = await callbacks.onSaveMemory({
            content, kind,
            scope: resolvedArgs.scope as string | undefined,
            key: resolvedArgs.key as string | undefined,
            category: resolvedArgs.category as string | undefined,
            importance: resolvedArgs.importance as number | undefined,
            projectId: this.projectId,
            chatId: this.chatId,
          })
          if (!result.success) return { success: false, output: '', error: result.error ?? 'save failed' }
          return { success: true, output: `Saved to memory (id: ${result.id ?? '?'}, kind: ${kind})` }
        } catch (e) {
          return { success: false, output: '', error: (e as Error).message }
        }
      }
      case 'recall_memory': {
        const mode = (resolvedArgs.mode as string | undefined) ?? 'search'
        const id = resolvedArgs.id as string | undefined
        const query = (resolvedArgs.query as string | undefined) ?? ''
        if (mode === 'read' && !id) return { success: false, output: '', error: 'id is required for mode=read' }
        if (mode === 'search' && !query) return { success: false, output: '', error: 'query is required (or use mode=resume/tasks/recent)' }
        if (!callbacks?.onRecallMemory) {
          return { success: false, output: '', error: 'recall_memory unavailable (no memory backend)' }
        }
        try {
          const result = await callbacks.onRecallMemory({
            query,
            mode,
            id,
            kind: resolvedArgs.kind as string | undefined,
            scope: resolvedArgs.scope as string | undefined,
            projectId: this.projectId,
            limit: resolvedArgs.limit as number | undefined,
            sources: resolvedArgs.sources as string[] | undefined,
            crossProject: resolvedArgs.crossProject as boolean | undefined,
          })
          if (!result.success) return { success: false, output: '', error: result.error ?? 'recall failed' }
          if (result.results.length === 0) {
            return { success: true, output: 'Nothing found in memory. Try a different query, use different keywords, or try crossProject: true to search across all projects.' }
          }
          const sourceLabels: Record<string, string> = {
            memory: '🧠 Memory', messages: '💬 Messages', summaries: '📋 Summaries',
            agent_logs: '⚡ Agent logs', pinned: '📌 Pinned', graph: '🔗 Graph', task: '📌 Task',
          }
          const sourceCounts: Record<string, number> = {}
          for (const r of result.results) {
            sourceCounts[r.source] = (sourceCounts[r.source] ?? 0) + 1
          }
          const sourceSummary = Object.entries(sourceCounts)
            .map(([s, c]) => `${sourceLabels[s] ?? s}: ${c}`)
            .join(', ')

          const lines: string[] = []
          let idx = 1
          // Sort by score — no source bias, pure relevance ranking
          const sorted = [...result.results].sort((a, b) => b.score - a.score)
          // В read-режиме отдаём полный текст записи (до 12000 символов), а не
          // первые 400 — иначе решение в конце длинной записи недостижимо.
          const contentCap = mode === 'read' ? 12_000 : 900
          for (const r of sorted) {
            const scoreStr = r.score.toFixed(2)
            const meta: string[] = []
            if (r.chatTitle) meta.push(`chat: ${r.chatTitle}`)
            if (r.role) meta.push(r.role)
            if (r.date) meta.push(new Date(r.date).toISOString().slice(0, 10))
            if (r.kind && r.source === 'memory') meta.push(r.kind)
            if (r.scope && r.source === 'memory') meta.push(r.scope)
            if (r.status && r.source === 'memory' && r.status !== 'active') meta.push(r.status)
            const metaStr = meta.length > 0 ? ` [${meta.join(', ')}]` : ''
            const titleStr = r.title ? `${r.title}: ` : ''
            const sourceLabel = sourceLabels[r.source] ?? r.source
            // id нужен, чтобы дочитать запись через mode=read
            const idStr = r.id ? ` {id: ${r.id}}` : ''
            const contentStr = r.content.length > contentCap
              ? r.content.slice(0, contentCap) + `\n…[обрезано, всего ${r.content.length} символов — используй mode=read с id]`
              : r.content
            lines.push(`${idx}. [${sourceLabel}] (релевантность: ${scoreStr})${metaStr}${idStr}`)
            lines.push(`   ${titleStr}${contentStr}`)
            idx++
          }
          return { success: true, output: `Found ${result.results.length} results across ${Object.keys(sourceCounts).length} sources (${sourceSummary}):\n\n${lines.join('\n')}` }
        } catch (e) {
          return { success: false, output: '', error: (e as Error).message }
        }
      }
      case 'manage_dots': {
        const action = resolvedArgs.action as string
        if (!action || !['create', 'list', 'get', 'update', 'delete', 'wake'].includes(action)) {
          return { success: false, output: '', error: 'action must be one of: create, list, get, update, delete, wake' }
        }
        if (!callbacks?.onManageDots) {
          return { success: false, output: '', error: 'manage_dots unavailable (no dots backend)' }
        }
        try {
          const result = await callbacks.onManageDots({
            action: action as 'create' | 'list' | 'get' | 'update' | 'delete' | 'wake',
            dotId: resolvedArgs.dot_id as string | undefined,
            name: resolvedArgs.name as string | undefined,
            purpose: resolvedArgs.purpose as string | undefined,
            rules: resolvedArgs.rules as string | undefined,
            scheduleKind: resolvedArgs.schedule_kind as 'cron' | 'interval' | undefined,
            scheduleValue: resolvedArgs.schedule_value as string | undefined,
            watchPaths: resolvedArgs.watch_paths as string[] | undefined,
            webhookEnabled: resolvedArgs.webhook_enabled as boolean | undefined,
            modelId: resolvedArgs.model_id as string | null | undefined,
            modelProvider: resolvedArgs.model_provider as string | null | undefined,
            enabled: resolvedArgs.enabled as boolean | undefined,
            icon: resolvedArgs.icon as string | undefined,
            color: resolvedArgs.color as string | undefined,
          })
          if (!result.success) return { success: false, output: '', error: result.error ?? 'manage_dots failed' }
          return { success: true, output: result.text ?? 'OK' }
        } catch (e) {
          return { success: false, output: '', error: (e as Error).message }
        }
      }
      case 'update_todo': {
        const items = (resolvedArgs.items as Array<{ text: string; status: 'pending' | 'in_progress' | 'done' | 'skipped' }>) ?? []
        if (callbacks?.onTodoUpdate) callbacks.onTodoUpdate(items)
        const done = items.filter(i => i.status === 'done').length
        const total = items.length
        return { success: true, output: `Todo updated: ${done}/${total} done`, hidden: true }
      }
      case 'save_plan': {
        return { success: false, output: '', error: 'save_plan is removed. Write the plan directly in the answer, wrapped in <plan title="..." summary="...">plan markdown</plan>. Do not call this tool.' }
      }
      case 'ask_user': {
        const questions = (resolvedArgs.questions as import('../../shared/types').QuestionSpec[]) ?? []
        if (questions.length === 0) {
          return { success: false, output: '', error: 'ask_user: questions array is empty' }
        }
        if (!callbacks?.onQuestion) {
          return { success: false, output: '', error: 'ask_user: нет UI-обработчика (onQuestion). Действуй по разумным предположениям.' }
        }
        const withIds = questions.map((q, i) => ({ ...q, id: q.id || `q_${Date.now()}_${i}` }))
        const typed = withIds.map(q => ({
          ...q,
          type: q.type || (q.options && q.options.length > 0 ? 'choice' : 'text'),
        }))
        try {
          const answers = await callbacks.onQuestion(typed)
          const lines = answers.map(a => {
            const parts: string[] = []
            if (a.value !== undefined) parts.push(`answer: ${a.value ? 'Yes' : 'No'}`)
            if (a.values && a.values.length > 0) parts.push(`selected: ${a.values.join(', ')}`)
            if (a.text) parts.push(`text: ${a.text}`)
            return `- [${a.id}] ${parts.join(' | ') || '(пропущено)'}`
          })
          return { success: true, output: `The user answered:\n${lines.join('\n')}\n\nJSON: ${JSON.stringify(answers)}` }
        } catch (e: unknown) {
          return { success: false, output: '', error: `ask_user: ${String(e)}` }
        }
      }
      case 'get_main_chat_messages': {
        if (!callbacks?.onGetMainChatMessages) {
          return { success: false, output: '', error: 'get_main_chat_messages: нет доступа к основному чату' }
        }
        const limit = Math.min(Math.max((resolvedArgs.limit as number) ?? 15, 1), 50)
        const search = (resolvedArgs.search as string) || undefined
        const result = await callbacks.onGetMainChatMessages({ limit, search })
        return { success: true, output: result }
      }
      case 'list_extensions': {
        if (!callbacks?.onListExtensions) {
          return { success: false, output: '', error: 'list_extensions: нет доступа к расширениям' }
        }
        const report = await callbacks.onListExtensions({
          scope: typeof resolvedArgs.scope === 'string' ? resolvedArgs.scope : undefined,
          query: typeof resolvedArgs.query === 'string' ? resolvedArgs.query.slice(0, 200) : undefined,
          offset: typeof resolvedArgs.offset === 'number' ? resolvedArgs.offset : undefined,
          limit: typeof resolvedArgs.limit === 'number' ? resolvedArgs.limit : undefined,
          includeDisabled: typeof resolvedArgs.include_disabled === 'boolean' ? resolvedArgs.include_disabled : undefined,
        }, signal)
        return { success: true, output: report }
      }
      case 'get_skill': {
        if (!callbacks?.onGetSkill) {
          return { success: false, output: '', error: 'get_skill: нет доступа к скиллам' }
        }
        const skillName = resolvedArgs.name as string
        if (!skillName) return { success: false, output: '', error: 'name обязательный параметр' }
        const section = typeof resolvedArgs.section === 'string' && resolvedArgs.section.trim()
          ? resolvedArgs.section.trim().slice(0, 120)
          : undefined
        const instructions = await callbacks.onGetSkill(skillName, { section }, signal)
        return { success: true, output: instructions }
      }
      // ── read_chat: чтение чата, прикреплённого к ТЕКУЩЕМУ запросу ──
      // Схема этого тула приходит в ран только при наличии вложения
      // kind='chat' (main фильтрует тулсет). Здесь — только нормализация
      // аргументов; allowlist chat_id проверяет main (аргументам модели не
      // доверяем) и отвечает ошибкой на чужой id.
      case 'read_chat': {
        if (!callbacks?.onReadChat) {
          return {
            success: false,
            output: '',
            error: 'read_chat доступен только когда пользователь прикрепил чат к текущему запросу',
          }
        }
        const mode = typeof resolvedArgs.mode === 'string' && resolvedArgs.mode ? resolvedArgs.mode : 'overview'
        const num = (value: unknown): number | undefined =>
          typeof value === 'number' && Number.isFinite(value) ? value : undefined
        const str = (value: unknown): string | undefined =>
          typeof value === 'string' && value.trim() ? value : undefined
        try {
          const result = await callbacks.onReadChat({
            params: {
              chat_id: str(resolvedArgs.chat_id),
              // Список режимов и валидацию держит main (READ_CHAT_MODES в
              // shared/readChat): здесь не дублируем и не тянем импорт в
              // воркер — неизвестный режим вернётся ошибкой из main.
              mode: mode as import('../../shared/readChat').ReadChatMode,
              query: str(resolvedArgs.query),
              message_id: str(resolvedArgs.message_id),
              from: num(resolvedArgs.from),
              to: num(resolvedArgs.to),
              tool: str(resolvedArgs.tool),
              limit: num(resolvedArgs.limit),
              offset: num(resolvedArgs.offset),
              max_chars: num(resolvedArgs.max_chars),
            },
          })
          if (!result.success) return { success: false, output: '', error: result.error ?? 'read_chat failed' }
          return {
            success: true,
            output: result.next_offset ? `${result.output}\n\n[Следующая страница: offset=${result.next_offset}]` : result.output,
          }
        } catch (e) {
          return { success: false, output: '', error: (e as Error).message }
        }
      }
      case 'manage_chats': {
        if (!callbacks?.onManageChats) return { success: false, output: '', error: 'manage_chats unavailable in this context' }
        if (dryRun && ['create', 'send', 'stop'].includes(String(resolvedArgs.action))) {
          return { success: true, output: '[DRY RUN] No chat/task was created, sent or stopped.' }
        }
        return callbacks.onManageChats(resolvedArgs as unknown as import('../../shared/delegatedChats').ManageChatsParams)
      }
      // ── Браузер: 15 тулов + request_access → один раунд-трип browser_op ──
      // Все кейсы маппятся в onBrowserAction (main: BrowserManager.execute).
      // Гейтинг browserMode — в main (execute), не здесь: request_access
      // доступен всегда, остальные возвращают подсказку вызвать request_access.
      case 'request_access':
      case 'browser_navigate':
      case 'browser_back':
      case 'browser_forward':
      case 'browser_reload':
      case 'browser_snapshot':
      case 'browser_click':
      case 'browser_type':
      case 'browser_press_key':
      case 'browser_scroll':
      case 'browser_screenshot':
      case 'browser_tabs_list':
      case 'browser_tab_new':
      case 'browser_tab_select':
      case 'browser_tab_close':
      case 'browser_wait_for':
      case 'browser_fill':
      case 'browser_double_click':
      case 'browser_right_click':
      case 'browser_hover':
      case 'browser_focus':
      case 'browser_select_option':
      case 'browser_check':
      case 'browser_uncheck':
      case 'browser_drag':
      case 'browser_frames':
      case 'browser_accessibility':
      case 'browser_evaluate':
      case 'browser_add_script':
      case 'browser_add_style':
      case 'browser_console':
      case 'browser_errors':
      case 'browser_network':
      case 'browser_dialog':
      case 'browser_downloads':
      case 'browser_upload':
      case 'browser_cookies':
      case 'browser_storage':
      case 'browser_set_user_agent':
      case 'browser_zoom':
      case 'browser_trace_start':
      case 'browser_trace_stop':
      case 'browser_performance':
      case 'browser_permissions':
      case 'browser_clear_cache':
      case 'browser_wait': {
        // Even diagnostic browser tools can attach a debugger or change page state.
        if (dryRun) return { success: true, output: '[DRY RUN] Browser operation was not executed.' }
        if (callbacks?.signal?.aborted) return { success: false, output: '', error: 'Browser operation aborted.' }
        // Secret interpolation in arbitrary page code would expose credentials to
        // the visited site. Do not silently reuse the general tool substitution.
        if (['browser_evaluate', 'browser_add_script', 'browser_wait_for'].includes(name)) {
          const source = String(resolvedArgs.source ?? (resolvedArgs.condition === 'function' ? resolvedArgs.value : '') ?? '')
          for (const secret of this.secretValues?.values() ?? []) {
            if (secret.length >= 2 && source.includes(secret)) {
              return { success: false, output: '', error: 'Protected secrets cannot be interpolated into arbitrary browser JavaScript.' }
            }
          }
        }
        if (!callbacks?.onBrowserAction) {
          return { success: false, output: '', error: 'browser tools unavailable (no browser backend)' }
        }
        const actionMap: Record<string, string> = {
          request_access: 'request_access',
          browser_navigate: 'navigate',
          browser_back: 'back',
          browser_forward: 'forward',
          browser_reload: 'reload',
          browser_snapshot: 'snapshot',
          browser_click: 'click',
          browser_type: 'type',
          browser_press_key: 'press_key',
          browser_scroll: 'scroll',
          browser_screenshot: 'screenshot',
          browser_tabs_list: 'tabs',
          browser_tab_new: 'tab_new',
          browser_tab_select: 'tab_select',
          browser_tab_close: 'tab_close',
          browser_wait: 'wait',
        }
        const action = actionMap[name] ?? name.replace(/^browser_/, '')
        try {
          const result = await callbacks.onBrowserAction({
            action,
            args: resolvedArgs,
            timeoutMs: resolvedArgs.timeout_ms as number | undefined,
            frameId: resolvedArgs.frame_id as number | undefined,
            snapshotId: resolvedArgs.snapshot_id as string | undefined,
            locator: resolvedArgs.locator as Parameters<NonNullable<AgentCallbacks['onBrowserAction']>>[0]['locator'],
            selector: resolvedArgs.selector as string | undefined,
            value: resolvedArgs.value as string | number | undefined,
            source: resolvedArgs.source as string | undefined,
            url: resolvedArgs.url as string | undefined,
            ref: resolvedArgs.ref as string | undefined,
            text: resolvedArgs.text as string | undefined,
            submit: resolvedArgs.submit as boolean | undefined,
            key: resolvedArgs.key as string | undefined,
            direction: resolvedArgs.direction as 'up' | 'down' | 'left' | 'right' | undefined,
            amount: resolvedArgs.amount as number | undefined,
            tabId: resolvedArgs.tab_id as string | undefined,
            reason: resolvedArgs.reason as string | undefined,
            capability: resolvedArgs.capability as 'browser_control' | 'image_generation' | 'skill' | 'mcp' | 'plugin' | undefined,
            extensionId: typeof resolvedArgs.id === 'string' ? resolvedArgs.id : undefined,
            ms: resolvedArgs.ms as number | undefined,
          })
          if (!result.success) {
            return { success: false, output: '', error: this.maskSecretValuesInText(result.error ?? `browser ${action} failed`) }
          }
          // Скриншот: PNG → imageParts (vision-пайплайн Agent'а, как analyze_image).
          if (result.imageBase64) {
            return {
              success: true,
              output: result.output ?? 'Screenshot captured.',
              imageParts: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${result.imageBase64}` } }],
            }
          }
          return { success: true, output: this.maskSecretValuesInText(result.output ?? 'OK') }
        } catch (e) {
          return { success: false, output: '', error: this.maskSecretValuesInText((e as Error).message) }
        }
      }
      default:
        if (name.startsWith('mcp__') && callbacks?.onMcpCall) {
          const result = await callbacks.onMcpCall(name, resolvedArgs, signal)
          return result
        }
        if (name.startsWith('plugin__') && callbacks?.onPluginCall) {
          const result = await callbacks.onPluginCall(name, resolvedArgs)
          return result
        }
        return { success: false, output: '', error: `Unknown tool: ${name}` }
    }
  }

  // ── Accessors for Agent.ts ──

  getFileCacheUpdates(): Record<string, FileCacheEntry> {
    const result: Record<string, FileCacheEntry> = {}
    for (const key of this.dirtyFileCacheKeys) {
      const entry = this.fileCache.get(key)
      if (entry) result[key] = entry
    }
    this.dirtyFileCacheKeys.clear()
    return result
  }

  getFileSnapshots(): Array<{ path: string; contentBefore: string | null }> {
    return this.undoStack.map(e => ({ path: e.path, contentBefore: e.originalContent }))
  }

  buildSummaryDetails(modifiedFiles: Set<string>): AgentSummaryDetails {
    return {
      modifiedFiles: Array.from(modifiedFiles),
      diffs: [...this.pendingDiffEntries],
      commandsRun: [...this.commandsRun],
      filesRead: Array.from(this.fileMap.keys()),
      fileSnapshots: this.undoStack.map(e => ({ path: e.path, contentBefore: e.originalContent })),
    }
  }
}

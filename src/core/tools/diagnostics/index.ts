import { existsSync, readdirSync, lstatSync, statSync } from 'fs'
import { join, relative, resolve, dirname, sep } from 'path'
import { execFileAsync, type ToolResult } from '../_shared'
import { DIAGNOSTIC_PROVIDERS } from './providers'
import { buildReport, recordKey } from './formatter'
import { withDiagnosticCommandTrace, type CommandTrace } from './runner'
import { classifyCheck, checkDetail, resolveCoverage, type TaskRecord } from './coverage'
import { diffKeys, entryKeys, loadSnapshot, saveSnapshot } from './snapshot'
import { newReportId, readReport, renderPage, storeReport, type StoredReport } from './reports'
import { groupEntries } from './grouping'
import type { DiagnosticCheck, DiagnosticEntry, DiagnosticProvider, FileCoverage } from './types'
import type { DiagnosticReportMeta, DiagnosticsStatus } from '../../../shared/types/diagnostics'

const IGNORES = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.venv', 'venv', 'vendor', 'target', '__pycache__'])
const EXTENSIONS: Record<string, string[]> = {
  typescript: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'], eslint: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
  python: ['.py', '.pyi'], go: ['.go'], rust: ['.rs'], dotnet: ['.cs', '.fs', '.vb'], kotlin: ['.kt', '.kts'], java: ['.java'],
  cpp: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp'], ruby: ['.rb'], php: ['.php'], lua: ['.lua'], swift: ['.swift'], shell: ['.sh', '.bash'],
  dart: ['.dart'], elixir: ['.ex', '.exs'], haskell: ['.hs', '.lhs'], scala: ['.scala', '.sc'], r: ['.r'], nim: ['.nim'], zig: ['.zig'],
  ocaml: ['.ml', '.mli'], crystal: ['.cr'], v: ['.v'], clojure: ['.clj', '.cljs', '.cljc'], groovy: ['.groovy'], perl: ['.pl', '.pm'],
  objc: ['.m', '.mm'], erlang: ['.erl', '.hrl'], fortran: ['.f', '.f90', '.f95'], julia: ['.jl'], graphql: ['.graphql', '.gql'], protobuf: ['.proto'],
  toml: ['.toml'], cmake: ['CMakeLists.txt', '.cmake'], bazel: ['BUILD', 'BUILD.bazel', '.bzl'], json: ['.json'], yaml: ['.yaml', '.yml'],
  docker: ['Dockerfile', '.dockerfile'], terraform: ['.tf', '.tfvars'], sql: ['.sql'], markdown: ['.md', '.markdown'],
  css: ['.css', '.scss', '.sass', '.less'],
}
const FILE_PROVIDERS = new Set(['json', 'yaml', 'toml', 'markdown', 'shell', 'docker', 'sql', 'cmake', 'protobuf', 'graphql', 'css', 'tsconfig'])
/**
 * Маркеры конфигурации для файловых линтеров. Каталог становится отдельным
 * «корнем» проверки только если в нём есть свой конфиг — иначе файлы
 * проверяются одним прогоном от корня проекта (раньше 116 CSS-каталогов давали
 * 116 отдельных проверок и теряли корневой .stylelintrc/.markdownlint.json).
 */
const CONFIG_MARKERS: Record<string, string[]> = {
  css: ['.stylelintrc', '.stylelintrc.json', '.stylelintrc.js', '.stylelintrc.cjs', '.stylelintrc.yaml', '.stylelintrc.yml', 'stylelint.config.js', 'stylelint.config.cjs', 'stylelint.config.mjs', 'stylelint.config.ts'],
  json: ['.jsonlintrc', '.jsonlintrc.json'],
  markdown: ['.markdownlint.json', '.markdownlint.yaml', '.markdownlint.yml', '.markdownlintignore', '.markdownlint-cli2.jsonc'],
  docker: ['.hadolint.yaml', '.hadolint.yml'],
  yaml: ['.yamllint', '.yamllint.yaml', '.yamllint.yml'],
  toml: ['.taplo.toml', 'taplo.toml'],
  shell: ['.shellcheckrc'],
}
/** Форматные/вспомогательные линтеры: их отсутствие не делает проверку кода неполной. */
const ADVISORY_PROVIDERS = new Set(['json', 'yaml', 'toml', 'markdown', 'docker', 'shell', 'sql', 'terraform', 'protobuf', 'graphql', 'cmake', 'bazel', 'css', 'electron-ipc'])
const isAdvisory = (p: DiagnosticProvider | string): boolean => {
  if (typeof p === 'string') return ADVISORY_PROVIDERS.has(p)
  return p.advisory ?? ADVISORY_PROVIDERS.has(p.name)
}

function filesFor(provider: DiagnosticProvider, files: string[]): string[] {
  if (provider.match) return files.filter(provider.match)
  const extensions = provider.extensions ?? EXTENSIONS[provider.name]
  if (!extensions) return []
  return files.filter(f => extensions.some(e => e.startsWith('.') ? f.toLowerCase().endsWith(e.toLowerCase()) : f.split(/[\\/]/).pop() === e))
}

function discover(root: string): { files: string[]; dirs: string[]; incomplete: boolean } {
  const files: string[] = [], dirs: string[] = []
  let incomplete = false
  function walk(dir: string, depth: number): void {
    if (depth > 8 || dirs.length >= 300 || files.length >= 5000) { incomplete = true; return }
    dirs.push(dir)
    try {
      for (const name of readdirSync(dir).sort()) {
        if (IGNORES.has(name)) continue
        const path = join(dir, name), stat = lstatSync(path)
        if (stat.isSymbolicLink()) continue
        if (stat.isDirectory()) walk(path, depth + 1)
        else if (stat.isFile()) {
          if (files.length >= 5000) { incomplete = true; break }
          files.push(path)
        }
      }
    } catch { incomplete = true }
  }
  walk(root, 0)
  return { files, dirs, incomplete }
}

async function getChangedFiles(dir: string): Promise<Set<string> | null> {
  try {
    const opts = { timeout: 8000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' as const, windowsHide: true }
    const { stdout: top } = await execFileAsync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], opts)
    const gitRoot = top.trim()
    const { stdout } = await execFileAsync('git', ['-C', gitRoot, 'diff', '--name-only', '-z', 'HEAD'], opts)
    const { stdout: untracked } = await execFileAsync('git', ['-C', gitRoot, 'ls-files', '--others', '--exclude-standard', '-z'], opts)
    return new Set((stdout + '\0' + untracked).split('\0').filter(Boolean).map(f => resolve(gitRoot, f)))
  } catch { return null }
}

// ── Кэш detect(): один readdir на каталог вместо 42 обходов ──
const detectCache = new Map<string, { token: string; value: boolean }>()
function listingToken(dir: string, perRun: Map<string, string>): string {
  const cached = perRun.get(dir)
  if (cached !== undefined) return cached
  let token = ''
  try { token = readdirSync(dir).join('\u0000') } catch { token = '\u0001' }
  perRun.set(dir, token)
  return token
}
function detectCached(provider: DiagnosticProvider, root: string, perRun: Map<string, string>): boolean {
  const key = `${provider.name}\u0002${root}`
  const token = listingToken(root, perRun)
  const hit = detectCache.get(key)
  if (hit && hit.token === token) return hit.value
  let value = false
  try { value = provider.detect(root) } catch { value = false }
  if (detectCache.size > 4000) detectCache.clear()
  detectCache.set(key, { token, value })
  return value
}

export type DiagnosticsMode = 'auto' | 'files' | 'changed' | 'affected' | 'project' | 'delta' | 'baseline' | 'all'

export interface GetDiagnosticsOptions {
  offset?: number
  limit?: number
  max_chars?: number
  maxChars?: number
  mode?: DiagnosticsMode
  severity?: 'error' | 'warning' | 'all'
  include?: 'new' | 'all'
  report_id?: string
  reportId?: string
  /** Разрешить проверки, запускающие сборку проекта (dotnet build, gradle, load-file). */
  allowProjectExecution?: boolean
  /** Расширение изменённых файлов зависимыми из графа кода (mode=affected). */
  resolveAffected?: (files: string[]) => Promise<string[]>
  signal?: AbortSignal
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

export async function getDiagnostics(cwd?: string, files?: string[], options: GetDiagnosticsOptions = {}): Promise<ToolResult> {
  const dir = resolve(cwd || process.cwd())
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return { success: false, output: '', error: 'Directory not found: ' + dir }
  const maxChars = Math.max(1000, Math.min(100000, options.max_chars ?? options.maxChars ?? 8000))
  const offset = Math.max(0, Math.floor(options.offset ?? 0))
  const limit = options.limit === undefined ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.floor(options.limit))

  // ── Пагинация по уже готовому отчёту: без перезапуска компиляторов ──
  const reportId = options.report_id ?? options.reportId
  if (reportId) {
    const stored = readReport(reportId)
    if (stored) {
      return {
        success: stored.meta.status !== 'unsupported' && stored.meta.status !== 'unavailable',
        output: renderPage(stored, offset, limit, maxChars).join('\n'),
        diagnostic: stored.meta,
      }
    }
  }

  const mode: DiagnosticsMode = options.mode ?? (files?.length ? 'files' : 'auto')
  // В project/affected/delta/baseline смотрим весь проект: ошибки в зависимостях
  // важнее, чем «чисто» в одном изменённом файле.
  const projectScope = mode === 'project' || mode === 'changed' || mode === 'affected' || mode === 'delta' || mode === 'baseline' || mode === 'all'
  const requested = files?.length ? files.map(f => resolve(dir, f)) : undefined
  const explicit = !projectScope ? requested : undefined

  const ancestors = new Set<string>([dir])
  for (const file of explicit ?? []) {
    let parent = dirname(file)
    while (parent.startsWith(dir + sep)) { ancestors.add(parent); parent = dirname(parent) }
  }
  const discovery = explicit ? { files: explicit, dirs: [...ancestors], incomplete: false } : discover(dir)
  const allFiles = explicit ?? discovery.files

  const entries: DiagnosticEntry[] = [], failures: string[] = [], notes: string[] = []
  const checks: DiagnosticCheck[] = []
  const tasks: TaskRecord[] = []
  if (discovery.incomplete) notes.push('Discovery reached a limit or unreadable directory; pass "path" or "files" for a narrower check.')

  const todo: { p: DiagnosticProvider; root: string; files?: string[] }[] = []
  const listingPerRun = new Map<string, string>()
  for (const p of DIAGNOSTIC_PROVIDERS) {
    if (p.explicitOnly && !explicit) continue
    const matches = filesFor(p, allFiles)
    const typed = !!(p.extensions || p.match || EXTENSIONS[p.name])
    // Типизированные провайдеры без единого подходящего файла не могут ничего найти.
    if (typed && !matches.length) continue
    if (explicit && !matches.length) continue
    let roots: string[]
    if (FILE_PROVIDERS.has(p.name)) {
      const markers = CONFIG_MARKERS[p.name]
      const markerRoots = (markers?.length ? discovery.dirs.filter(root => markers.some(m => existsSync(join(root, m)))) : [])
        .filter(root => detectCached(p, root, listingPerRun))
      roots = markerRoots.length ? markerRoots : (matches.length ? [dir] : [])
    } else {
      roots = discovery.dirs.filter(root => detectCached(p, root, listingPerRun))
    }
    // Standalone explicitly selected sources also get a best-effort language check.
    if (!roots.length && explicit && matches.length) roots.push(dir)
    for (const root of roots) {
      const nested = roots.filter(r => r !== root && r.startsWith(root + sep))
      const targets = matches.filter(f => f.startsWith(root + sep) && !nested.some(r => f.startsWith(r + sep)))
      if ((explicit || FILE_PROVIDERS.has(p.name)) && !targets.length) continue
      todo.push({ p, root, files: explicit || FILE_PROVIDERS.has(p.name) ? targets : undefined })
    }
  }

  if (!todo.length) {
    const meta = emptyMeta(explicit, 'unsupported', files?.length ?? 0)
    return {
      success: false,
      output: `Diagnostics: UNSUPPORTED — no supported check applies to the requested targets.\nReport: ${meta.reportId}`,
      error: 'No supported diagnostics check applies to the requested targets.',
      diagnostic: meta,
    }
  }

  const allowExecution = options.allowProjectExecution !== false
  /** Недоступные проверки агрегируем по провайдеру: иначе 8 markdown-каталогов дают 8 строк. */
  const unavailable = new Map<string, { roots: string[]; detail?: string }>()
  const unavailableBlocking = new Set<string>()
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(4, todo.length) }, async () => {
    while (cursor < todo.length) {
      const { p, root, files: targets } = todo[cursor++]
      const label = `${p.name} (${relative(dir, root).replace(/\\/g, '/') || '.'})`
      const advisory = isAdvisory(p)
      if (!allowExecution && p.executesProjectCode) {
        // Read-only режим: сборка проекта не запускается, но это не «чисто».
        checks.push({ label, provider: p.name, root, status: 'skipped', entries: 0, detail: 'read-only mode: this check runs project build logic', executesProjectCode: true })
        tasks.push({ root, provider: p, status: 'skipped', result: { entries: [], note: 'read-only mode' }, targets })
        notes.push(`${label}: skipped in read-only mode (runs project build logic)`)
        continue
      }
      const trace: CommandTrace = { failed: false, output: [], results: [], signal: options.signal }
      try {
        const result = await withDiagnosticCommandTrace(trace, () => p.run(root, targets), options.signal)
        const status = classifyCheck(trace, result)
        const detail = checkDetail(trace, result, status)
        checks.push({ label, provider: p.name, root, status, entries: result.entries.length, detail, executesProjectCode: !!p.executesProjectCode })
        tasks.push({ root, provider: p, status, result, targets })
        if (status === 'failed' || status === 'unparsed' || status === 'timeout') {
          failures.push(`${label}: ${status}${detail ? ' — ' + detail : ''}`)
        } else if (status === 'unavailable') {
          const entry = unavailable.get(p.name) ?? { roots: [], detail: undefined }
          entry.roots.push(relative(dir, root).replace(/\\/g, '/') || '.')
          if (!entry.detail && detail) entry.detail = detail
          unavailable.set(p.name, entry)
          if (!advisory) unavailableBlocking.add(p.name)
        } else if (detail) {
          notes.push(`[${label}] ${detail}`)
        }
        entries.push(...result.entries.map(e => ({ ...e, file: e.file ? resolve(root, e.file) : '' })))
      } catch (e) {
        failures.push(`${label}: crashed — ${String(e)}`)
        checks.push({ label, provider: p.name, root, status: 'failed', entries: 0, detail: String(e), executesProjectCode: !!p.executesProjectCode })
        tasks.push({ root, provider: p, status: 'failed', result: { entries: [], failed: String(e) }, targets })
      }
    }
  }))

  for (const [provider, info] of unavailable) {
    const where = info.roots.length > 1
      ? `at ${info.roots.length} roots (${info.roots.slice(0, 3).join(', ')}${info.roots.length > 3 ? ', …' : ''})`
      : `at ${info.roots[0]}`
    const text = `${provider} unavailable ${where}${info.detail ? ` — ${info.detail}` : ''}`
    if (unavailableBlocking.has(provider)) failures.push(text)
    else notes.push(text)
  }

  for (const file of explicit ?? []) {
    if (!existsSync(file)) failures.push(`requested file not found: ${file}`)
  }

  const deduped = [...new Map(entries.map(e => [JSON.stringify([e.file, e.line, e.col, e.source, e.message, e.severity, e.code ?? '']), e])).values()]
  const coverage: FileCoverage[] = explicit ? resolveCoverage(explicit, tasks, isFile) : []
  const unchecked = coverage.filter(c => !c.checked)

  // ── Фокус: изменённые/затронутые файлы ──
  const changedFiles = explicit ? null : await getChangedFiles(dir)
  let focus: Set<string> | null = null
  if (mode === 'changed' && changedFiles?.size) focus = changedFiles
  if (mode === 'affected') {
    // Семена — явно переданные файлы и/или изменённые в рабочем дереве.
    const seeds = new Set([...(requested ?? []), ...(changedFiles ?? [])])
    if (seeds.size && options.resolveAffected) {
      try {
        const dependents = await options.resolveAffected([...seeds])
        for (const d of dependents) seeds.add(resolve(dir, d))
        focus = seeds
        notes.push(`affected scope: ${seeds.size} file(s) (changed + dependents)`)
      } catch (e) { notes.push(`could not expand dependents: ${String(e)}`) }
    } else if (seeds.size) {
      focus = seeds
      if (!options.resolveAffected) notes.push('code graph unavailable: affected scope limited to the seeds')
    }
  }

  // ── Delta относительно предыдущего прохода ──
  const scopeKey = explicit ? 'files:' + explicit.map(f => relative(dir, f).replace(/\\/g, '/')).sort().join(',') : 'project'
  const keys = entryKeys(deduped, dir)
  const rows = deduped.map((entry, i) => ({ entry, key: keys[i] }))
  const previous = mode === 'baseline' ? undefined : loadSnapshot(dir, scopeKey)
  const deltaInfo = previous ? diffKeys(previous.keys, keys) : undefined
  // Режимы-осмотры (project/all) не двигают базовую линию: иначе следующий
  // delta-проход сравнивал бы правки с самим осмотром.
  if (mode === 'baseline' || (mode !== 'project' && mode !== 'all')) saveSnapshot(dir, scopeKey, keys)

  // ── Фильтры вывода ──
  const severity = options.severity ?? 'all'
  const severityRows = severity === 'error' ? rows.filter(r => r.entry.severity === 'error') : rows
  const newKeys = new Set<string>()
  if (deltaInfo) {
    for (const row of severityRows) if (deltaInfo.added.has(row.key)) newKeys.add(recordKey(row.entry, dir))
  }
  const focusSet = focus ? new Set([...focus].map(f => f.toLowerCase())) : null
  const inFocus = (file: string) => !!focusSet && focusSet.has(file.toLowerCase())
  const inspection = mode === 'project' || mode === 'all' || mode === 'baseline'
  const showExisting =
    options.include === 'new' ? false
    : options.include === 'all' ? true
    : explicit ? true
    : (mode === 'delta' || mode === 'changed' || mode === 'affected') ? false
    : inspection ? true
    : !deltaInfo
  const displayRows = severityRows.filter(row => showExisting || deltaInfo?.added.has(row.key) || inFocus(row.entry.file))
  const hiddenExisting = severityRows.length - displayRows.length

  const sorted = [...displayRows].sort((a, b) => {
    const changedA = !(changedFiles ? changedFiles.has(a.entry.file) : false)
    const changedB = !(changedFiles ? changedFiles.has(b.entry.file) : false)
    return Number(changedA) - Number(changedB) || a.entry.file.localeCompare(b.entry.file) || a.entry.line - b.entry.line
  })

  const errorCount = deduped.filter(e => e.severity === 'error').length
  const warningCount = deduped.length - errorCount
  const newCount = deltaInfo ? deltaInfo.added.size : 0
  const resolvedCount = deltaInfo ? deltaInfo.removed.size : 0
  const existingCount = deltaInfo ? deltaInfo.existing.size : 0

  // ── Итоговый статус ──
  const ranOk = checks.filter(c => c.status === 'clean' || c.status === 'findings')
  const blockingBad = checks.filter(c => (c.status === 'failed' || c.status === 'unparsed' || c.status === 'timeout') && !isAdvisory(c.provider))
  const blockingUnavailable = checks.filter(c => c.status === 'unavailable' && !isAdvisory(c.provider))
  const skipped = checks.filter(c => c.status === 'skipped')
  let status: DiagnosticsStatus
  if (!checks.length) status = 'unsupported'
  else if (!ranOk.length) status = blockingUnavailable.length ? 'unavailable' : 'partial'
  else if (blockingBad.length || blockingUnavailable.length || unchecked.length || skipped.length || failures.length) status = 'partial'
  else status = errorCount > 0 ? 'findings' : 'clean'
  const complete = blockingBad.length === 0 && blockingUnavailable.length === 0 && unchecked.length === 0 && skipped.length === 0 && failures.length === 0

  const reportIdNew = newReportId()
  const requestedFiles = explicit?.length ?? 0
  const meta: DiagnosticReportMeta = {
    status,
    reportId: reportIdNew,
    scope: explicit ? 'files' : mode === 'auto' ? 'project' : mode,
    errors: errorCount,
    warnings: warningCount,
    newCount,
    resolvedCount,
    existingCount,
    requestedFiles,
    checkedFiles: coverage.filter(c => c.checked).length,
    failedChecks: blockingBad.length + blockingUnavailable.length + unchecked.length,
    complete,
    baseline: mode === 'baseline',
  }

  const scopeText = explicit
    ? `Selected files (${explicit.length}) and their project configuration; findings in other files are hidden.`
    : discovery.incomplete
      ? 'Discovered project checks (bounded traversal — some directories were not scanned).'
      : 'Discovered project checks.'

  const groups = groupEntries(sorted.map(r => r.entry), changedFiles, dir)
  const { header, records } = buildReport({
    status,
    meta,
    checks,
    failures,
    notes,
    entries: sorted.map(r => r.entry),
    totalEntries: severityRows.length,
    hiddenExisting,
    newKeys,
    delta: deltaInfo ? { newCount, resolvedCount, existingCount } : undefined,
    coverage,
    changedFiles,
    cwd: dir,
    scope: scopeText,
    budget: maxChars,
    includeFrames: newKeys.size > 0 && sorted.length <= 20,
    groups,
  })

  const stored: StoredReport = { id: reportIdNew, createdAt: Date.now(), header, records, meta }
  storeReport(stored)
  const output = renderPage(stored, offset, limit, maxChars).join('\n')

  const success = status !== 'unsupported' && status !== 'unavailable'
  return {
    success,
    output,
    error: success ? undefined : status === 'unsupported'
      ? 'No supported diagnostics check applies to the requested targets.'
      : 'Diagnostic checks could not run (no checker executed).',
    diagnostic: meta,
  }
}

function emptyMeta(explicit: string[] | undefined, status: DiagnosticsStatus, requested: number): DiagnosticReportMeta {
  return {
    status,
    reportId: newReportId(),
    scope: explicit ? 'files' : 'project',
    errors: 0, warnings: 0, newCount: 0, resolvedCount: 0, existingCount: 0,
    requestedFiles: requested,
    checkedFiles: 0,
    failedChecks: explicit?.length ?? 0,
    complete: false,
    baseline: false,
  }
}

export type { DiagnosticEntry, DiagnosticProvider } from './types'

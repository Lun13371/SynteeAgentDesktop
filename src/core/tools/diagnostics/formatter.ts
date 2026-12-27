import { relative } from 'path'
import type { DiagnosticReportMeta, DiagnosticsStatus } from '../../../shared/types/diagnostics'
import type { DiagnosticCheck, DiagnosticEntry, FileCoverage } from './types'
import { renderFrame, type RootCauseGroup } from './grouping'

export interface FormatInput {
  status: DiagnosticsStatus
  meta: DiagnosticReportMeta
  checks: DiagnosticCheck[]
  failures: string[]
  notes: string[]
  /** Записи для показа (уже отфильтрованы по severity/режиму и отсортированы). */
  entries: DiagnosticEntry[]
  /** Всего записей после фильтра severity (до скрытия существующих). */
  totalEntries: number
  /** Сколько существовавших ранее записей скрыто. */
  hiddenExisting: number
  newKeys: Set<string>
  delta?: { newCount: number; resolvedCount: number; existingCount: number }
  coverage: FileCoverage[]
  changedFiles?: Set<string> | null
  cwd: string
  scope: string
  budget: number
  includeFrames: boolean
  groups: RootCauseGroup[]
}

const STATUS_LABEL: Record<DiagnosticsStatus, string> = {
  clean: 'CLEAN',
  findings: 'FINDINGS',
  partial: 'PARTIAL — cannot claim the project is clean',
  unsupported: 'UNSUPPORTED — no supported check applies to the requested targets',
  unavailable: 'UNAVAILABLE — no check could run',
}

const CHECK_MARK: Record<DiagnosticCheck['status'], string> = {
  clean: 'ok',
  findings: 'ok',
  unavailable: 'unavailable',
  failed: 'FAILED',
  timeout: 'timeout',
  unparsed: 'unparsed',
  skipped: 'skipped',
}

/** Порядок «худшести» статусов: итог по провайдеру берёт худший из его проверок. */
const STATUS_RANK: DiagnosticCheck['status'][] = ['clean', 'findings', 'skipped', 'unavailable', 'timeout', 'unparsed', 'failed']

/**
 * Одна строка на провайдера вместо строки на каждый корень проекта.
 * В проекте с 60 CSS-каталогами список проверок иначе занимал бы 12 КБ.
 */
export function aggregateChecks(checks: DiagnosticCheck[]): string[] {
  const byProvider = new Map<string, { roots: number; worst: DiagnosticCheck['status']; entries: number }>()
  for (const check of checks) {
    const current = byProvider.get(check.provider)
    if (!current) {
      byProvider.set(check.provider, { roots: 1, worst: check.status, entries: check.entries })
      continue
    }
    current.roots++
    current.entries += check.entries
    if (STATUS_RANK.indexOf(check.status) > STATUS_RANK.indexOf(current.worst)) current.worst = check.status
  }
  return [...byProvider.entries()].map(([provider, v]) => {
    const roots = v.roots > 1 ? `×${v.roots}` : ''
    const count = v.entries ? ` ${v.entries}` : ''
    return `${provider}${roots ? ' ' + roots : ''} ${CHECK_MARK[v.worst]}${count}`
  })
}

function rel(file: string, cwd: string): string {
  if (!file) return '<project>'
  const r = relative(cwd, file)
  return r && !r.startsWith('..') ? r.replace(/\\/g, '/') : file
}

export function buildReport(input: FormatInput): { header: string[]; records: string[] } {
  const { cwd, meta } = input
  const header: string[] = []

  header.push(`Diagnostics: ${STATUS_LABEL[input.status]}`)
  header.push(
    `Counts: ${meta.errors} error(s) (${meta.newCount} new), ${meta.warnings} warning(s)` +
    (meta.resolvedCount ? `, ${meta.resolvedCount} resolved since last pass` : '') + '.',
  )
  if (meta.requestedFiles > 0) {
    header.push(`Coverage: ${meta.checkedFiles}/${meta.requestedFiles} requested file(s) verified.`)
  } else {
    header.push('Coverage: project scope (bounded traversal).')
  }
  const checkText = aggregateChecks(input.checks)
  if (checkText.length) header.push(`Checks: ${checkText.join(' | ')}`)
  if (input.scope) header.push(`Scope: ${input.scope}`)

  const unchecked = input.coverage.filter(c => !c.checked)
  if (unchecked.length) {
    header.push(`Unchecked files (${unchecked.length}):`)
    for (const item of unchecked.slice(0, 10)) header.push(`  SKIP ${rel(item.file, cwd)} — ${item.reason ?? 'not checked'}`)
    if (unchecked.length > 10) header.push(`  … ${unchecked.length - 10} more unchecked file(s)`)
  }

  if (input.hiddenExisting > 0) {
    header.push(
      `Hidden: ${input.hiddenExisting} finding(s) not shown (pre-existing or outside the focus). ` +
      'Use mode="project" or include="all" to list them.',
    )
  }

  // Первопричины: только заметные группы, чтобы не раздувать шапку.
  const rootCauses = input.groups.filter(g => g.count >= 3).slice(0, 5)
  if (rootCauses.length) {
    header.push(`Root causes (${rootCauses.length} group(s)):`)
    for (const g of rootCauses) {
      const files = g.files.slice(0, 3).join(', ') + (g.files.length > 3 ? `, +${g.files.length - 3}` : '')
      const hint = g.referencesModified.length
        ? ` — message references modified file: ${g.referencesModified.join(', ')}`
        : ''
      header.push(`  ${g.code ?? g.source} ×${g.count} in ${g.files.length} file(s): ${g.sample.message.slice(0, 120)}${hint}`)
      header.push(`    files: ${files}`)
    }
  }

  if (input.delta) {
    header.push(
      `Delta: +${input.delta.newCount} new | -${input.delta.resolvedCount} resolved | ` +
      `${input.delta.existingCount} pre-existing`,
    )
  }

  header.push(`Report: ${meta.reportId} (pass report_id to page without re-running checks)`)

  // Детали сбоев и примечания — после шапки, в пределах бюджета.
  const details: string[] = []
  for (const failure of input.failures) details.push(`DIAGNOSTICS FAILURE: ${failure}`)
  for (const note of input.notes) details.push(`NOTE: ${note}`)

  // Шапка не должна съедать весь бюджет: записи важнее списка проверок.
  const cap = Math.max(600, Math.floor(input.budget * 0.6))
  const longest = header.reduce((a, b) => (b.length > a.length ? b : a), '')
  if (header.join('\n').length > cap && longest.length > 200) {
    const index = header.indexOf(longest)
    header[index] = longest.slice(0, Math.max(200, cap - 300)) + '… (raise max_chars for the full list)'
  }
  let used = header.join('\n').length
  let omitted = 0
  for (const line of details) {
    if (used + line.length > input.budget) { omitted++; continue }
    header.push(line); used += line.length + 1
  }
  if (omitted) header.push(`… ${omitted} detail(s) omitted (raise max_chars to see them; the full report is kept under report_id).`)

  const records: string[] = []
  const newEntries = input.entries.filter(e => input.newKeys.has(recordKey(e, cwd)))
  const frames = new Map<string, string>()
  if (input.includeFrames) {
    for (const entry of newEntries.slice(0, 3)) {
      if (!entry.file || entry.line < 1) continue
      const key = recordKey(entry, cwd)
      if (frames.has(key)) continue
      const frame = renderFrameSafe(entry)
      if (frame) frames.set(key, frame)
    }
  }

  for (const entry of input.entries) {
    const key = recordKey(entry, cwd)
    const isNew = input.newKeys.has(key)
    const location = entry.file ? `${rel(entry.file, cwd)}:${entry.line}${entry.col ? ':' + entry.col : ''}` : '<project>'
    const code = entry.code ? ` ${entry.code}` : ''
    records.push(
      `${isNew ? 'NEW ' : ''}[${entry.source}] ${entry.severity === 'error' ? 'ERROR' : 'WARN'} ${location}${code} — ${entry.message}`,
    )
    const frame = frames.get(key)
    if (frame) records.push(frame)
  }

  return { header, records }
}

function recordKey(entry: DiagnosticEntry, cwd: string): string {
  const file = entry.file ? relative(cwd, entry.file).replace(/\\/g, '/') : '<project>'
  return `${entry.source}|${entry.severity}|${file}|${entry.line}|${entry.col ?? 0}|${entry.code ?? ''}|${entry.message}`
}

function renderFrameSafe(entry: DiagnosticEntry): string | undefined {
  try { return renderFrame(entry.file, entry.line, entry.col) } catch { return undefined }
}

export { recordKey }

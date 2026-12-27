/**
 * Контракт достоверности диагностики.
 *
 * Раньше статус проверки зависел от того, вызвал ли провайдер commandFailure
 * (это делали 11 из 41 командных провайдеров). Из-за этого обычные находки
 * линтера превращались в «PARTIAL», а пустой/неразбираемый вывод — в «COMPLETE».
 * Здесь статус выводится централизованно из трассы команд, поэтому провайдеру
 * достаточно вернуть записи, а не подтверждать парсинг вручную.
 */
import { normalize, resolve } from 'path'
import type { CommandTrace } from './runner'
import type { CheckStatus, DiagnosticProvider, FileCoverage, ProviderRunResult } from './types'

export function normPath(value: string): string {
  const path = normalize(resolve(value))
  return process.platform === 'win32' ? path.toLowerCase() : path
}

/**
 * Статус одной проверки по трассе запущенных команд.
 *
 * Правила:
 *  - нет ни одной команды и провайдер не помечен unavailable → статическая проверка
 *    (json/css/ipc читают файлы сами): findings при записях, иначе clean;
 *  - таймаут → timeout;
 *  - инфраструктурный сбой (команда не стартовала / exit 127|9009) → failed;
 *  - провайдер сам подтвердил parsedCount===0 при exit!=0 → unparsed;
 *  - exit!=0 без единой распарсенной записи → unparsed (не «чисто»);
 *  - иначе findings при записях, clean при их отсутствии.
 */
export function classifyCheck(trace: CommandTrace, result: ProviderRunResult): CheckStatus {
  if (result.unavailable) return 'unavailable'
  const ran = trace.results
  if (ran.length === 0) {
    if (result.failed) return 'failed'
    return result.entries.length ? 'findings' : 'clean'
  }
  if (ran.some(r => r.timedOut)) return 'timeout'
  if (trace.failed || result.failed) return 'failed'
  // Провайдер сам подтвердил, что команда с ненулевым кодом не дала записей.
  if (ran.some(r => r.exitCode !== 0 && r.parsedCount === 0)) return 'unparsed'
  // Находки могли быть отфильтрованы по запрошенным файлам — тогда проверка
  // отработала, просто в цели ничего не попало.
  const filteredOut = trace.filteredOut ?? 0
  const total = result.entries.length + filteredOut
  if (total > 0) return 'findings'
  // Ненулевой код, провайдер не подтвердил парсинг и записей нет: отличить
  // «чисто» от «не разобрали» нельзя — честнее unparsed.
  if (ran.some(r => r.exitCode !== 0 && r.parsedCount === undefined)) return 'unparsed'
  return 'clean'
}

/** Пояснение к статусу: для сбоев — сырой вывод (ограничен), иначе note провайдера. */
export function checkDetail(trace: CommandTrace, result: ProviderRunResult, status: CheckStatus): string | undefined {
  if (status === 'clean' || status === 'findings') {
    const note = result.note?.trim()
    return note || undefined
  }
  const parts: string[] = []
  if (result.failed) parts.push(result.failed)
  const raw = trace.output.join('\n').trim()
  if (raw) parts.push(raw)
  if (!parts.length && result.note) parts.push(result.note)
  const text = parts.join('\n').trim()
  return text ? text.slice(0, 800) : undefined
}

export interface TaskRecord {
  root: string
  provider: DiagnosticProvider
  status: CheckStatus
  result: ProviderRunResult
  /** Файлы, переданные провайдеру (абсолютные). undefined — проверка всего проекта. */
  targets?: string[]
}

const COVERING: CheckStatus[] = ['clean', 'findings']

/**
 * Покрытие запрошенных файлов.
 *
 * Файл считается проверенным, только если какая-то отработавшая проверка
 * реально его обработала. Раньше файл, который провайдер молча пропустил
 * (tsconfig.json в JSON-провайдере, .css без провайдера), исчезал из отчёта,
 * а статус оставался COMPLETE.
 */
export function resolveCoverage(requested: string[], tasks: TaskRecord[], exists: (file: string) => boolean): FileCoverage[] {
  const checked = new Set<string>()
  const skipped = new Map<string, string>()
  /** Файл был передан проверке, но она не отработала — причина важнее «нет провайдера». */
  const attempted = new Map<string, string>()

  for (const task of tasks) {
    const reliable = COVERING.includes(task.status)
    const reported = task.result.checkedFiles?.map(f => normPath(resolve(task.root, f)))
    const skippedFiles = task.result.skippedFiles ?? []
    for (const s of skippedFiles) {
      const key = normPath(resolve(task.root, s.file))
      if (!skipped.has(key)) skipped.set(key, s.reason)
    }
    const skippedSet = new Set(skippedFiles.map(s => normPath(resolve(task.root, s.file))))
    const taskTargets = new Set((task.targets ?? []).map(t => normPath(t)))
    if (!reliable) {
      for (const target of taskTargets) {
        if (!attempted.has(target)) attempted.set(target, `${task.provider.name}: ${task.status}${task.result.failed ? ` — ${task.result.failed.slice(0, 160)}` : ''}`)
      }
      continue
    }
    if (reported) {
      // Провайдер отчитался пофайлово (даже пустым списком) — доверяем ему.
      for (const f of reported) if (!skippedSet.has(f)) checked.add(f)
      continue
    }
    // Провайдер не отчитывается пофайлово: считаем покрытыми его цели,
    // кроме тех, что он явно пропустил.
    for (const target of task.targets ?? []) {
      const key = normPath(target)
      if (!skippedSet.has(key)) checked.add(key)
    }
  }

  return requested.map(file => {
    const key = normPath(file)
    if (checked.has(key)) return { file, checked: true }
    if (!exists(file)) return { file, checked: false, reason: 'file not found' }
    const attempt = attempted.get(key)
    return { file, checked: false, reason: skipped.get(key) ?? (attempt ? `check did not complete (${attempt})` : 'no supported check applies to this file') }
  })
}

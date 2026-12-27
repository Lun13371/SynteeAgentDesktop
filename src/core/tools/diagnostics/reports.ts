/**
 * Кэш отчётов диагностики.
 *
 * Пагинация раньше перезапускала все компиляторы: «Pass offset=25 to continue»
 * приводило к повторному прогону tsc/eslint. Теперь полный отчёт остаётся в
 * памяти под своим id, и следующая страница читается без запуска проверок.
 */
import { randomBytes } from 'crypto'
import type { DiagnosticReportMeta } from '../../../shared/types/diagnostics'

export interface StoredReport {
  id: string
  createdAt: number
  /** Шапка: всегда показывается целиком. */
  header: string[]
  /** Отрисованные записи: одна запись может занимать несколько строк (фрагмент кода). */
  records: string[]
  meta: DiagnosticReportMeta
}

const MAX_REPORTS = 8
const cache = new Map<string, StoredReport>()

export function newReportId(): string {
  return `diag_${randomBytes(4).toString('hex')}`
}

export function storeReport(report: StoredReport): void {
  cache.set(report.id, report)
  while (cache.size > MAX_REPORTS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export function readReport(id: string): StoredReport | undefined {
  const report = cache.get(id)
  if (report) {
    // LRU: освежаем порядок, чтобы свежий отчёт не вытеснялся первым.
    cache.delete(id)
    cache.set(id, report)
  }
  return report
}

/** Страница отчёта по offset/limit в пределах бюджета символов. */
export function renderPage(report: StoredReport, offset: number, limit: number, maxChars: number): string[] {
  const start = Math.max(0, Math.floor(offset))
  const cap = Math.max(1, Math.floor(limit))
  const lines: string[] = [...report.header]
  let used = lines.join('\n').length
  let shown = 0
  for (const record of report.records.slice(start, start + cap)) {
    if (shown > 0 && used + record.length + 120 > maxChars) break
    lines.push(record)
    used += record.length + 1
    shown++
  }
  const total = report.records.length
  if (start + shown < total) {
    lines.push(`Showing records ${start + 1}-${start + shown} of ${total}. Continue: get_diagnostics with report_id=${report.id}, offset=${start + shown}.`)
    if (!shown) lines.push('Next record exceeds the response budget. Raise max_chars.')
  }
  return lines
}

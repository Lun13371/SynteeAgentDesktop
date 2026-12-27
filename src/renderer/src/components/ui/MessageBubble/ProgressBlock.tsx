// ── ProgressBlock: прогресс-бары из ```progress fence ─────────────────────
//
// Синтаксис (по строке на пункт):
//   ```progress
//   TypeScript: 100%
//   ESLint | 80
//   Unit Tests: 90 #34d399
//   ```
// Разделитель — `:` или `|`, процент опционален (число 0..100), в конце
// можно указать свой цвет (#hex). Тон по умолчанию — по значению.

import { memo, useMemo } from 'react'
import './MarkdownExtras.css'

export interface ProgressRow {
  label: string
  value: number
  color?: string
}

export function parseProgress(code: string): ProgressRow[] {
  const rows: ProgressRow[] = []
  for (const rawLine of code.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(.*?)\s*[:|]\s*(-?[\d.,]+)\s*%?\s*(#[0-9a-fA-F]{3,8})?\s*$/.exec(line)
    if (!m) continue
    const label = m[1].trim()
    if (!label) continue
    const value = Number(m[2].replace(',', '.'))
    if (!Number.isFinite(value)) continue
    rows.push({ label, value: Math.max(0, Math.min(100, value)), color: m[3] })
  }
  return rows
}

function toneOf(value: number): string {
  if (value >= 80) return 'ok'
  if (value >= 50) return 'warn'
  return 'low'
}

const ProgressBlock = memo(function ProgressBlock({ code }: { code: string }) {
  const rows = useMemo(() => parseProgress(code), [code])
  if (rows.length === 0) {
    return (
      <div className="md-progress md-progress--empty">
        <span>Нет данных для прогресс-баров. Формат: `Label: 80%`</span>
      </div>
    )
  }
  return (
    <div className="md-progress" role="group" aria-label="Прогресс">
      {rows.map((row, i) => (
        <div key={`${row.label}-${i}`} className="md-progress-row">
          <span className="md-progress-label" title={row.label}>{row.label}</span>
          <span className="md-progress-track">
            <span
              className={`md-progress-fill md-progress-fill--${row.color ? 'custom' : toneOf(row.value)}`}
              style={{ width: `${row.value}%`, ...(row.color ? { background: row.color } : null) }}
            />
          </span>
          <span className="md-progress-value">{Math.round(row.value)}%</span>
        </div>
      ))}
    </div>
  )
})

export default ProgressBlock

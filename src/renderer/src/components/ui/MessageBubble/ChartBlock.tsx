import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { jsonrepair } from 'jsonrepair'
import { useChatRemeasure } from './remeasure'
import { useChartPreviewStore } from '../../../store/chartPreview.store'
import { downloadSvgAsPng } from '../../../utils/downloadSvg'
import AppIcon from '../AppIcon/AppIcon'
import './ChartBlock.css'

// ── Chart-блок ```chart — JSON-спецификация, рендерим собственным SVG ──────
// Базовый контракт: { "type": "...", "title": "...", "labels": [...],
//   "series": [{ "name": "...", "data": [числа] }], "max"?: число }
//
// Типы: bar, line, area, stackedBar, horizontalBar, pie, donut, scatter,
//       radar, heatmap, gauge, sparkline, waterfall, treemap.
//
// Без внешних библиотек (echarts ~1MB+ в бандле): оси, сетка, бары, линии,
// сектора — чистый SVG. Тултипы — нативные <title>. Парсинг — jsonrepair
// (модель иногда пишет JSON с хвостами-запятыми). Во время стриминга
// незавершённый JSON показывает placeholder «···» (как MermaidBlock).

export type ChartType =
  | 'bar' | 'line' | 'area' | 'stackedBar' | 'horizontalBar'
  | 'pie' | 'donut'
  | 'scatter' | 'radar' | 'heatmap' | 'gauge' | 'sparkline' | 'waterfall' | 'treemap'

export interface ChartSpec {
  type: ChartType
  title?: string
  labels: string[]
  series: Array<{ name?: string; data: number[] }>
  /** Максимум для gauge (по умолчанию — сумма/100). */
  max?: number
}

const CHART_TYPES: readonly ChartType[] = [
  'bar', 'line', 'area', 'stackedBar', 'horizontalBar', 'pie', 'donut',
  'scatter', 'radar', 'heatmap', 'gauge', 'sparkline', 'waterfall', 'treemap',
]

/** Палитра серий — читается и на тёмной, и на светлой теме. */
const PALETTE = ['#7c8cff', '#f59e0b', '#34d399', '#f87171', '#22d3ee', '#a78bfa', '#fbbf24', '#fb7185']

/** Цвет серии по индексу. */
function color(i: number): string {
  return PALETTE[i % PALETTE.length]
}

/**
 * Парсинг спеки. Возвращает:
 *  - ChartSpec — валидная спека;
 *  - 'incomplete' — JSON ещё не дописан (стриминг) → placeholder;
 *  - null — структура есть, но данные некорректны → блок ошибки.
 * Экспортирован для ChartPreviewPanel (правая панель просмотра).
 */
export function parseChart(code: string): ChartSpec | 'incomplete' | null {
  const trimmed = code.trim()
  if (!trimmed) return 'incomplete'
  let obj: unknown
  try {
    obj = JSON.parse(jsonrepair(trimmed))
  } catch {
    return 'incomplete'
  }
  if (typeof obj !== 'object' || obj === null) return 'incomplete'
  const o = obj as Record<string, unknown>
  const type = String(o.type ?? 'bar')
  if (!(CHART_TYPES as readonly string[]).includes(type)) return null
  // gauge может не иметь labels: значение берётся из series[0].data[0]
  if (!o.series) return 'incomplete'
  if (!Array.isArray(o.series)) return null
  const labelsRaw = Array.isArray(o.labels) ? o.labels.map(String) : (type === 'gauge' ? [''] : null)
  if (!labelsRaw) return 'incomplete'
  const labels = labelsRaw
  const series: Array<{ name?: string; data: number[] }> = []
  for (const s of o.series) {
    if (typeof s !== 'object' || s === null || !Array.isArray((s as Record<string, unknown>).data)) return null
    const data = ((s as Record<string, unknown>).data as unknown[]).map(Number)
    if (data.some(n => !Number.isFinite(n))) return null
    series.push({
      name: (s as Record<string, unknown>).name !== undefined ? String((s as Record<string, unknown>).name) : undefined,
      data,
    })
  }
  if (series.length === 0) return null
  if (type !== 'gauge') {
    // Длины должны совпадать с labels (кроме pie с одной серией — там labels = сектора).
    for (const s of series) {
      if (s.data.length !== labels.length) return null
    }
  }
  const max = typeof o.max === 'number' && Number.isFinite(o.max) ? o.max : undefined
  return { type: type as ChartType, title: o.title !== undefined ? String(o.title) : undefined, labels, series, max }
}

/** Компактный формат числа для осей: 1200 → «1.2k». */
function fmt(n: number): string {
  const abs = Math.abs(n)
  if (abs >= 1_000_000) return (Math.round(n / 100_000) / 10) + 'M'
  if (abs >= 1_000) return (Math.round(n / 100) / 10) + 'k'
  return String(Math.round(n * 100) / 100)
}

/** «Красивый» максимум оси: round up до удобного числа, ≥4 делений. */
function niceMax(v: number): number {
  if (v <= 0) return 1
  const exp = Math.floor(Math.log10(v))
  const base = Math.pow(10, exp)
  const frac = v / base
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10
  return nice * base
}

// ── Геометрия общего каркаса (bar/line/area/stackedBar/scatter) ────────────
const W = 640
const PAD_L = 46   // подписи Y
const PAD_R = 14
const PAD_T = 16
const TITLE_H = 26
const PLOT_H = 220
const X_LABELS_H = 34
const LEGEND_H = 26

function seriesName(s: { name?: string; data: number[] }, i: number): string {
  return s.name ?? `Серия ${i + 1}`
}

// ── Bar / Line / Area / StackedBar / Scatter ───────────────────────────────
// Экспортированы для ChartPreviewPanel (правая панель) — там те же
// компоненты рендерятся крупно внутри zoom/pan-контейнера.
export function AxisChart({ spec }: { spec: ChartSpec }) {
  const isArea = spec.type === 'area'
  const isScatter = spec.type === 'scatter'
  const isLine = spec.type === 'line' || isArea
  const isStacked = spec.type === 'stackedBar'
  const hasLegend = spec.series.length > 1
  const H = TITLE_H + PAD_T + PLOT_H + X_LABELS_H + (hasLegend ? LEGEND_H : 6)
  const plotX = PAD_L
  const plotW = W - PAD_L - PAD_R
  const plotY = TITLE_H + PAD_T
  const maxRaw = isStacked
    ? Math.max(0, ...spec.labels.map((_, i) => spec.series.reduce((sum, s) => sum + Math.max(0, s.data[i] ?? 0), 0)))
    : Math.max(0, ...spec.series.flatMap(s => s.data))
  const maxV = niceMax(maxRaw)
  const ticks = 4
  const y = (v: number) => plotY + PLOT_H - (v / maxV) * PLOT_H
  const slot = plotW / spec.labels.length
  const cx = (i: number) => plotX + slot * (i + 0.5)

  const gridlines = Array.from({ length: ticks + 1 }, (_, t) => (maxV / ticks) * t)

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label={spec.title ?? 'Диаграмма'}>
      {/* Горизонтальная сетка + подписи Y */}
      {gridlines.map((v, t) => (
        <g key={t}>
          <line x1={plotX} x2={plotX + plotW} y1={y(v)} y2={y(v)} className="chart-grid" />
          <text x={plotX - 8} y={y(v) + 4} className="chart-axis-label" textAnchor="end">{fmt(v)}</text>
        </g>
      ))}
      {/* Ось X */}
      <line x1={plotX} x2={plotX + plotW} y1={plotY + PLOT_H} y2={plotY + PLOT_H} className="chart-axis" />
      {/* Подписи X — наклон при длинных/многочисленных метках */}
      {spec.labels.map((l, i) => {
        const crowded = spec.labels.length > 7 || spec.labels.some(x => x.length > 8)
        return (
          <text
            key={i}
            x={cx(i)}
            y={plotY + PLOT_H + 16}
            className="chart-axis-label"
            textAnchor="middle"
            transform={crowded ? `rotate(-25 ${cx(i)} ${plotY + PLOT_H + 16})` : undefined}
          >
            {l.length > 14 ? l.slice(0, 13) + '…' : l}
          </text>
        )
      })}
      {/* Данные */}
      {isLine
        ? spec.series.map((s, si) => (
            <g key={si}>
              {isArea && specsArea(s.data, cx, y, plotY + PLOT_H, color(si))}
              <polyline
                points={s.data.map((v, i) => `${cx(i)},${y(v)}`).join(' ')}
                fill="none"
                stroke={color(si)}
                strokeWidth="2.5"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {s.data.map((v, i) => (
                <circle key={i} cx={cx(i)} cy={y(v)} r="3.5" fill={color(si)} className="chart-dot">
                  <title>{`${spec.labels[i]} — ${seriesName(s, si)}: ${fmt(v)}`}</title>
                </circle>
              ))}
            </g>
          ))
        : isScatter
          ? spec.series.map((s, si) => (
              <g key={si}>
                {s.data.map((v, i) => {
                  const jitter = (si - (spec.series.length - 1) / 2) * 9
                  return (
                    <circle key={i} cx={cx(i) + jitter} cy={y(v)} r="5" fill={color(si)} opacity="0.85" className="chart-dot">
                      <title>{`${spec.labels[i]} — ${seriesName(s, si)}: ${fmt(v)}`}</title>
                    </circle>
                  )
                })}
              </g>
            ))
          : spec.series.map((s, si) => {
              const groupW = slot * 0.72
              const barW = isStacked ? groupW : groupW / spec.series.length
              // База стека для каждого label (накопленная сумма предыдущих серий)
              const baseByIndex = spec.labels.map((_, i) => {
                if (!isStacked) return 0
                let sum = 0
                for (let k = 0; k < si; k++) sum += Math.max(0, spec.series[k].data[i] ?? 0)
                return sum
              })
              return (
                <g key={si}>
                  {s.data.map((v, i) => {
                    const bx = plotX + slot * i + (slot - groupW) / 2 + (isStacked ? 0 : barW * si)
                    const base = baseByIndex[i]
                    const top = y(base + v)
                    const bottom = y(base)
                    const bh = Math.max(0, bottom - top)
                    return (
                      <rect
                        key={i}
                        x={bx}
                        y={top}
                        width={Math.max(2, barW - 2)}
                        height={bh}
                        rx="3"
                        fill={color(si)}
                        className="chart-bar"
                      >
                        <title>{`${spec.labels[i]} — ${seriesName(s, si)}: ${fmt(v)}`}</title>
                      </rect>
                    )
                  })}
                </g>
              )
            })}
      {/* Легенда (несколько серий) */}
      {hasLegend && (
        <g transform={`translate(${plotX}, ${H - LEGEND_H + 4})`}>
          {spec.series.map((s, si) => (
            <g key={si} transform={`translate(${(plotW / spec.series.length) * si}, 0)`}>
              <rect width="10" height="10" rx="2.5" y="-8" fill={color(si)} />
              <text x="16" y="1" className="chart-legend-label">{seriesName(s, si)}</text>
            </g>
          ))}
        </g>
      )}
    </svg>
  )
}

/** Заливка под линией (area): полигон от нулевой линии до точек ряда. */
function specsArea(data: number[], cx: (i: number) => number, y: (v: number) => number, baseY: number, c: string) {
  if (data.length === 0) return null
  const pts = data.map((v, i) => `${cx(i)},${y(v)}`).join(' L ')
  const d = `M ${cx(0)},${baseY} L ${pts} L ${cx(data.length - 1)},${baseY} Z`
  return <path d={d} fill={c} opacity="0.16" stroke="none" />
}

// ── Pie / Donut ────────────────────────────────────────────────────────────
export function PieChart({ spec }: { spec: ChartSpec }) {
  // Pie: одна серия (labels = сектора). Если серий несколько — берём первую.
  const data = spec.series[0].data
  const total = data.reduce((a, b) => a + b, 0)
  const donut = spec.type === 'donut'
  const size = 240
  const cx = size / 2 + 10
  const cy = size / 2 + 10
  const r = size / 2 - 10
  const innerR = donut ? r * 0.58 : 0
  const legendX = size + 24
  const W2 = legendX + 190
  const H2 = size + 20

  if (total <= 0) {
    return (
      <div className="chart-error">
        <span>⚠ Сумма значений должна быть &gt; 0</span>
      </div>
    )
  }

  // Сектора: угол каждого считается от накопленной доли (без мутации
  // внешней переменной — иначе react-hooks/immutability справедливо ругается).
  const fracs = data.map(v => v / total)
  const sectors = data.map((v, i) => {
    const before = fracs.slice(0, i).reduce((a, b) => a + b, 0)
    const frac = fracs[i]
    const a0 = -Math.PI / 2 + before * Math.PI * 2 // старт с 12 часов
    const a1 = a0 + frac * Math.PI * 2
    const large = a1 - a0 > Math.PI ? 1 : 0
    const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0)
    const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1)
    const xi1 = cx + innerR * Math.cos(a1), yi1 = cy + innerR * Math.sin(a1)
    const xi0 = cx + innerR * Math.cos(a0), yi0 = cy + innerR * Math.sin(a0)
    // Подпись процента — на середине сектора, радиус между inner и outer
    const mid = (a0 + a1) / 2
    const lr = (r + innerR) / 2
    return { i, v, frac, x0, y0, x1, y1, xi0, yi0, xi1, yi1, large, lx: cx + lr * Math.cos(mid), ly: cy + lr * Math.sin(mid) }
  })

  return (
    <svg viewBox={`0 0 ${W2} ${H2}`} className="chart-svg" role="img" aria-label={spec.title ?? 'Круговая диаграмма'}>
      {sectors.map(s => (
        <path
          key={s.i}
          d={
            donut
              ? `M ${s.x0} ${s.y0} A ${r} ${r} 0 ${s.large} 1 ${s.x1} ${s.y1} L ${s.xi1} ${s.yi1} A ${innerR} ${innerR} 0 ${s.large} 0 ${s.xi0} ${s.yi0} Z`
              : `M ${cx} ${cy} L ${s.x0} ${s.y0} A ${r} ${r} 0 ${s.large} 1 ${s.x1} ${s.y1} Z`
          }
          fill={color(s.i)}
          className="chart-sector"
        >
          <title>{`${spec.labels[s.i]}: ${fmt(s.v)} (${(s.frac * 100).toFixed(1)}%)`}</title>
        </path>
      ))}
      {/* Проценты на секторах ≥ 4% */}
      {sectors.filter(s => s.frac >= 0.04).map(s => (
        <text
          key={s.i}
          x={s.lx}
          y={s.ly + 4}
          className="chart-pie-pct"
          textAnchor="middle"
        >
          {Math.round(s.frac * 100)}%
        </text>
      ))}
      {/* Легенда справа: цвет + метка + значение */}
      {sectors.map((s, i) => (
        <g key={i} transform={`translate(${legendX}, ${cy - (sectors.length * 22) / 2 + i * 22 + 4})`}>
          <rect width="10" height="10" rx="2.5" y="-8" fill={color(s.i)} />
          <text x="16" y="1" className="chart-legend-label">
            {spec.labels[s.i].length > 18 ? spec.labels[s.i].slice(0, 17) + '…' : spec.labels[s.i]}
          </text>
          <text x="16" y="14" className="chart-legend-value">{fmt(s.v)} · {(s.frac * 100).toFixed(1)}%</text>
        </g>
      ))}
    </svg>
  )
}

// ── Horizontal bar ─────────────────────────────────────────────────────────
export function HorizontalBarChart({ spec }: { spec: ChartSpec }) {
  const rowH = 26
  const LABEL_W = 120
  const VALUE_W = 56
  const H = spec.labels.length * rowH * Math.max(1, spec.series.length) + 24
  const plotW = W - LABEL_W - VALUE_W - 10
  const maxV = niceMax(Math.max(0, ...spec.series.flatMap(s => s.data)))
  const barH = Math.max(6, rowH / Math.max(1, spec.series.length) - 3)

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label={spec.title ?? 'Диаграмма'}>
      {spec.labels.map((label, i) => (
        <g key={i}>
          <text x={LABEL_W - 8} y={i * rowH * spec.series.length + 18} className="chart-axis-label" textAnchor="end">
            {label.length > 16 ? label.slice(0, 15) + '…' : label}
          </text>
          {spec.series.map((s, si) => {
            const v = s.data[i] ?? 0
            const w = Math.max(0, (v / maxV) * plotW)
            const yPos = i * rowH * spec.series.length + si * rowH + 6
            return (
              <g key={si}>
                <rect x={LABEL_W} y={yPos} width={w} height={barH} rx="3" fill={color(si)} className="chart-bar">
                  <title>{`${label} — ${seriesName(s, si)}: ${fmt(v)}`}</title>
                </rect>
                <text x={LABEL_W + w + 6} y={yPos + barH - 2} className="chart-axis-label">{fmt(v)}</text>
              </g>
            )
          })}
        </g>
      ))}
    </svg>
  )
}

// ── Waterfall ──────────────────────────────────────────────────────────────
export function WaterfallChart({ spec }: { spec: ChartSpec }) {
  const data = spec.series[0].data
  const H = TITLE_H + PAD_T + PLOT_H + X_LABELS_H
  const plotX = PAD_L
  const plotW = W - PAD_L - PAD_R
  const plotY = TITLE_H + PAD_T
  const slot = plotW / Math.max(1, data.length)
  const cx = (i: number) => plotX + slot * (i + 0.5)

  // Накопительные значения: deltas → уровни (от 0 для первых)
  const levels = data.reduce<{ from: number; to: number }[]>((acc, v, i) => {
    const base = i === 0 ? 0 : acc[i - 1].to
    acc.push({ from: base, to: base + v })
    return acc
  }, [])
  const maxV = niceMax(Math.max(0, ...levels.flatMap(l => [l.from, l.to])))
  const minV = Math.min(0, ...levels.flatMap(l => [l.from, l.to]))
  const range = maxV - minV || 1
  const y = (v: number) => plotY + PLOT_H - ((v - minV) / range) * PLOT_H
  const ticks = 4
  const gridlines = Array.from({ length: ticks + 1 }, (_, t) => minV + (range / ticks) * t)

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label={spec.title ?? 'Waterfall'}>
      {gridlines.map((v, t) => (
        <g key={t}>
          <line x1={plotX} x2={plotX + plotW} y1={y(v)} y2={y(v)} className="chart-grid" />
          <text x={plotX - 8} y={y(v) + 4} className="chart-axis-label" textAnchor="end">{fmt(v)}</text>
        </g>
      ))}
      {levels.map((l, i) => {
        const v = data[i]
        const top = y(Math.max(l.from, l.to))
        const height = Math.max(1, Math.abs(y(l.to) - y(l.from)))
        const c = v >= 0 ? '#34d399' : '#f87171'
        return (
          <g key={i}>
            <rect x={cx(i) - slot * 0.3} y={top} width={slot * 0.6} height={height} rx="3" fill={c} className="chart-bar">
              <title>{`${spec.labels[i]}: ${v >= 0 ? '+' : ''}${fmt(v)} → ${fmt(l.to)}`}</title>
            </rect>
            <text x={cx(i)} y={plotY + PLOT_H + 16} className="chart-axis-label" textAnchor="middle">
              {spec.labels[i].length > 12 ? spec.labels[i].slice(0, 11) + '…' : spec.labels[i]}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

// ── Radar ──────────────────────────────────────────────────────────────────
export function RadarChart({ spec }: { spec: ChartSpec }) {
  const size = 300
  const cx = size / 2
  const cy = size / 2
  const r = size / 2 - 44
  const n = spec.labels.length
  if (n < 3) return <div className="chart-error"><span>⚠ Для radar нужно ≥ 3 меток</span></div>
  const maxV = niceMax(Math.max(0, ...spec.series.flatMap(s => s.data)))
  const angleOf = (i: number) => -Math.PI / 2 + (i * 2 * Math.PI) / n
  const pointAt = (i: number, value: number) => {
    const a = angleOf(i)
    const rr = (Math.max(0, value) / maxV) * r
    return { x: cx + rr * Math.cos(a), y: cy + rr * Math.sin(a) }
  }
  const rings = [0.25, 0.5, 0.75, 1]

  return (
    <svg viewBox={`0 0 ${size} ${size}`} className="chart-svg" role="img" aria-label={spec.title ?? 'Radar'}>
      {rings.map(t => (
        <polygon
          key={t}
          points={spec.labels.map((_, i) => { const a = angleOf(i); return `${cx + r * t * Math.cos(a)},${cy + r * t * Math.sin(a)}` }).join(' ')}
          fill="none"
          className="chart-grid"
        />
      ))}
      {spec.labels.map((l, i) => {
        const a = angleOf(i)
        const lx = cx + (r + 14) * Math.cos(a)
        const ly = cy + (r + 14) * Math.sin(a)
        return (
          <g key={i}>
            <line x1={cx} y1={cy} x2={cx + r * Math.cos(a)} y2={cy + r * Math.sin(a)} className="chart-grid" />
            <text x={lx} y={ly + 3} className="chart-axis-label" textAnchor={Math.abs(lx - cx) < 12 ? 'middle' : lx > cx ? 'start' : 'end'}>
              {l.length > 12 ? l.slice(0, 11) + '…' : l}
            </text>
          </g>
        )
      })}
      {spec.series.map((s, si) => (
        <g key={si}>
          <polygon
            points={s.data.map((v, i) => { const p = pointAt(i, v); return `${p.x},${p.y}` }).join(' ')}
            fill={color(si)}
            fillOpacity="0.16"
            stroke={color(si)}
            strokeWidth="2"
          />
          {s.data.map((v, i) => {
            const p = pointAt(i, v)
            return (
              <circle key={i} cx={p.x} cy={p.y} r="3" fill={color(si)} className="chart-dot">
                <title>{`${spec.labels[i]} — ${seriesName(s, si)}: ${fmt(v)}`}</title>
              </circle>
            )
          })}
        </g>
      ))}
    </svg>
  )
}

// ── Heatmap ────────────────────────────────────────────────────────────────
export function HeatmapChart({ spec }: { spec: ChartSpec }) {
  const cellW = 46
  const cellH = 30
  const LABEL_W = 90
  const cols = spec.labels.length
  const rows = spec.series.length
  const H = rows * cellH + 44
  const W3 = LABEL_W + cols * cellW + 12
  const values = spec.series.flatMap(s => s.data)
  const maxV = Math.max(...values.map(Math.abs), 1)

  return (
    <svg viewBox={`0 0 ${W3} ${H}`} className="chart-svg" role="img" aria-label={spec.title ?? 'Heatmap'}>
      {spec.labels.map((l, ci) => (
        <text key={ci} x={LABEL_W + ci * cellW + cellW / 2} y="16" className="chart-axis-label" textAnchor="middle">
          {l.length > 7 ? l.slice(0, 6) + '…' : l}
        </text>
      ))}
      {spec.series.map((s, ri) => (
        <g key={ri}>
          <text x={LABEL_W - 8} y={24 + ri * cellH + 19} className="chart-axis-label" textAnchor="end">
            {(s.name ?? `#${ri + 1}`).length > 12 ? (s.name ?? '').slice(0, 11) + '…' : (s.name ?? `#${ri + 1}`)}
          </text>
          {s.data.map((v, ci) => {
            const alpha = 0.12 + 0.82 * Math.min(1, Math.abs(v) / maxV)
            return (
              <rect
                key={ci}
                x={LABEL_W + ci * cellW + 1}
                y={24 + ri * cellH + 1}
                width={cellW - 2}
                height={cellH - 2}
                rx="4"
                fill={v >= 0 ? `rgba(124,140,255,${alpha.toFixed(2)})` : `rgba(248,113,113,${alpha.toFixed(2)})`}
              >
                <title>{`${s.name ?? `#${ri + 1}`} / ${spec.labels[ci]}: ${fmt(v)}`}</title>
              </rect>
            )
          })}
        </g>
      ))}
    </svg>
  )
}

// ── Gauge ──────────────────────────────────────────────────────────────────
export function GaugeChart({ spec }: { spec: ChartSpec }) {
  const value = spec.series[0]?.data[0] ?? 0
  const max = spec.max && spec.max > 0 ? spec.max : Math.max(100, value)
  const pct = Math.min(1, Math.max(0, value / max))
  const size = 240
  const cx = size / 2
  const cy = size / 2 + 16
  const r = size / 2 - 26
  const start = Math.PI
  const end = 0
  const arc = (t0: number, t1: number) => {
    const a0 = start + (end - start) * t0
    const a1 = start + (end - start) * t1
    const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0)
    const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1)
    return `M ${x0} ${y0} A ${r} ${r} 0 0 1 ${x1} ${y1}`
  }
  const c = pct >= 0.8 ? '#34d399' : pct >= 0.5 ? '#f59e0b' : '#f87171'

  return (
    <svg viewBox={`0 0 ${size} ${size - 10}`} className="chart-svg" role="img" aria-label={spec.title ?? 'Gauge'}>
      <path d={arc(0, 1)} fill="none" stroke="var(--overlay-3, rgba(255,255,255,0.1))" strokeWidth="16" strokeLinecap="round" />
      {pct > 0 && <path d={arc(0, pct)} fill="none" stroke={c} strokeWidth="16" strokeLinecap="round" />}
      <text x={cx} y={cy - 8} textAnchor="middle" className="chart-gauge-value">{fmt(value)}</text>
      <text x={cx} y={cy + 14} textAnchor="middle" className="chart-axis-label">
        {spec.labels[0] || `${Math.round(pct * 100)}%`}
      </text>
      <text x={cx} y={cy + 34} textAnchor="middle" className="chart-axis-label">из {fmt(max)}</text>
    </svg>
  )
}

// ── Sparkline ──────────────────────────────────────────────────────────────
export function SparklineChart({ spec }: { spec: ChartSpec }) {
  const w = 420
  const h = 72
  const pad = 6
  const maxV = Math.max(...spec.series.flatMap(s => s.data))
  const minV = Math.min(...spec.series.flatMap(s => s.data))
  const range = maxV - minV || 1
  const n = Math.max(2, spec.labels.length)
  const px = (i: number) => pad + (i / (n - 1)) * (w - pad * 2)
  const py = (v: number) => h - pad - ((v - minV) / range) * (h - pad * 2)
  const last = spec.series[0].data[spec.series[0].data.length - 1]

  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="chart-svg chart-svg--spark" role="img" aria-label={spec.title ?? 'Sparkline'}>
      {spec.series.map((s, si) => (
        <polyline
          key={si}
          points={s.data.map((v, i) => `${px(i)},${py(v)}`).join(' ')}
          fill="none"
          stroke={color(si)}
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      <circle cx={px(n - 1)} cy={py(last)} r="3.5" fill={color(0)} />
      <text x={w - 6} y={16} textAnchor="end" className="chart-spark-value">{fmt(last)}</text>
    </svg>
  )
}

// ── Treemap ────────────────────────────────────────────────────────────────
function squarify(values: number[], x: number, y: number, w: number, h: number): Array<{ x: number; y: number; w: number; h: number }> {
  const total = values.reduce((a, b) => a + b, 0) || 1
  const scale = (w * h) / total
  const areas = values.map(v => Math.max(0, v) * scale)
  const rects: Array<{ x: number; y: number; w: number; h: number }> = []
  let idx = 0
  let rx = x, ry = y, rw = w, rh = h
  const worst = (row: number[], side: number) => {
    const s = row.reduce((a, b) => a + b, 0) || 1
    const mx = Math.max(...row), mn = Math.min(...row)
    return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn))
  }
  while (idx < areas.length && rw > 0.5 && rh > 0.5) {
    const side = Math.min(rw, rh)
    const row: number[] = []
    let rsum = 0
    let i = idx
    while (i < areas.length) {
      const candidate = [...row, areas[i]]
      if (row.length > 0 && worst(candidate, side) > worst(row, side)) break
      row.push(areas[i])
      rsum += areas[i]
      i++
    }
    if (rw >= rh) {
      const colW = rsum / rh
      let cy = ry
      for (const a of row) {
        const hh = (a / rsum) * rh
        rects.push({ x: rx, y: cy, w: colW, h: hh })
        cy += hh
      }
      rx += colW
      rw -= colW
    } else {
      const rowH = rsum / rw
      let cx2 = rx
      for (const a of row) {
        const ww = (a / rsum) * rw
        rects.push({ x: cx2, y: ry, w: ww, h: rowH })
        cx2 += ww
      }
      ry += rowH
      rh -= rowH
    }
    idx = i
  }
  return rects
}

export function TreemapChart({ spec }: { spec: ChartSpec }) {
  const data = spec.series[0].data
  const order = data.map((v, i) => ({ v, i })).sort((a, b) => b.v - a.v)
  const rects = squarify(order.map(o => Math.max(0, o.v)), 0, 0, W, 300)
  return (
    <svg viewBox={`0 0 ${W} 300`} className="chart-svg" role="img" aria-label={spec.title ?? 'Treemap'}>
      {rects.map((r, k) => {
        const entry = order[k]
        const label = spec.labels[entry.i] ?? ''
        return (
          <g key={k}>
            <rect x={r.x + 1} y={r.y + 1} width={Math.max(0, r.w - 2)} height={Math.max(0, r.h - 2)} rx="5" fill={color(k)} fillOpacity="0.78">
              <title>{`${label}: ${fmt(entry.v)}`}</title>
            </rect>
            {r.w > 54 && r.h > 24 && (
              <>
                <text x={r.x + 8} y={r.y + 20} className="chart-treemap-label">
                  {label.length > 16 ? label.slice(0, 15) + '…' : label}
                </text>
                <text x={r.x + 8} y={r.y + 36} className="chart-treemap-value">{fmt(entry.v)}</text>
              </>
            )}
          </g>
        )
      })}
    </svg>
  )
}

/** Диспетчер: единый рендер любого типа спеки (используют ChartBlock и панель). */
export function ChartView({ spec }: { spec: ChartSpec }) {
  switch (spec.type) {
    case 'pie':
    case 'donut':
      return <PieChart spec={spec} />
    case 'horizontalBar':
      return <HorizontalBarChart spec={spec} />
    case 'waterfall':
      return <WaterfallChart spec={spec} />
    case 'radar':
      return <RadarChart spec={spec} />
    case 'heatmap':
      return <HeatmapChart spec={spec} />
    case 'gauge':
      return <GaugeChart spec={spec} />
    case 'sparkline':
      return <SparklineChart spec={spec} />
    case 'treemap':
      return <TreemapChart spec={spec} />
    default:
      return <AxisChart spec={spec} />
  }
}

// ── Компонент блока ────────────────────────────────────────────────────────
const ChartBlock = memo(function ChartBlock({ code }: { code: string }) {
  // 'incomplete' при стриминге → placeholder; null → ошибка; спека → график.
  // useMemo: парсинг на каждый code-апдейт (каждый токен внутри блока) —
  // jsonrepair быстрый (~мкс на <2кб), но не гоняем его на каждый рендер.
  const parsed = useMemo(() => parseChart(code), [code])
  const [remeasuredFor, setRemeasuredFor] = useState<string | null>(null)
  // Перемер ряда виртуализатора после появления графика (высота блока
  // меняется с placeholder на SVG — RO может не успеть). Как у MermaidBlock.
  const remeasure = useChatRemeasure()
  // Кнопки на блоке: ⤢ открыть в панели просмотра, ⬇ скачать PNG.
  const openPreview = useChartPreviewStore(s => s.open)
  const blockRef = useRef<HTMLDivElement>(null)

  // Скачать график как PNG (SVG из DOM → canvas → файл).
  const handleDownload = useCallback(() => {
    const svg = blockRef.current?.querySelector('svg')
    if (svg instanceof SVGSVGElement) {
      void downloadSvgAsPng(svg, parsed && parsed !== 'incomplete' ? parsed.title : undefined).catch(() => {})
    }
  }, [parsed])

  useEffect(() => {
    if (parsed && parsed !== 'incomplete' && remeasuredFor !== code) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- перемер виртуализатора после смены высоты блока
      setRemeasuredFor(code)
      requestAnimationFrame(() => remeasure?.())
    }
  }, [parsed, code, remeasuredFor, remeasure])

  if (parsed === null) {
    return (
      <div className="chart-error">
        <span>⚠ Некорректная спека графика</span>
        <pre>{code.slice(0, 400)}</pre>
      </div>
    )
  }
  if (parsed === 'incomplete') {
    return (
      <div className="chart-block chart-block--loading">
        <span className="chart-dots">···</span>
      </div>
    )
  }

  return (
    <div className="chart-block" ref={blockRef}>
      <div className="chart-actions">
        <button
          className="chart-action-btn"
          title="Скачать PNG"
          onClick={handleDownload}
        >
          <AppIcon name="download" size="xs" />
        </button>
        <button
          className="chart-action-btn"
          title="Открыть в панели просмотра"
          onClick={() => openPreview({ kind: 'chart', title: parsed.title, code })}
        >
          <AppIcon name="maximize" size="xs" />
        </button>
      </div>
      {parsed.title && <div className="chart-title">{parsed.title}</div>}
      <ChartView spec={parsed} />
    </div>
  )
})

export default ChartBlock

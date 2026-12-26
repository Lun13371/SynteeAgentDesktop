/**
 * Снимки диагностики для delta-режима.
 *
 * Агенту важнее не «сколько ошибок в проекте», а «что сломалось после моих
 * правок». Здесь храним ключи найденных проблем (без номеров строк — они
 * сдвигаются после правок) и сравниваем текущий проход с предыдущим.
 */
import { createHash } from 'crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import type { DiagnosticEntry } from './types'

const MAX_ENTRIES = 4000

interface Snapshot {
  ts: number
  dir: string
  scopeKey: string
  keys: string[]
}

const REPORT_DIR = join(tmpdir(), 'syntee-diagnostics')

/** Ключ проблемы: источник + файл + код + сообщение. Номер строки намеренно не входит. */
export function entryKey(entry: DiagnosticEntry, cwd: string): string {
  const file = entry.file ? relative(cwd, entry.file).replace(/\\/g, '/') : '<project>'
  const message = entry.message.replace(/\s+/g, ' ').trim()
  return `${entry.source}|${entry.severity}|${file}|${entry.code ?? ''}|${message}`
}

/** Ключи с учётом дублей: одинаковые сообщения на разных строках различимы по счётчику. */
export function entryKeys(entries: DiagnosticEntry[], cwd: string): string[] {
  const seen = new Map<string, number>()
  return entries.map(entry => {
    const base = entryKey(entry, cwd)
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return n === 1 ? base : `${base}#${n}`
  })
}

function snapshotPath(dir: string, scopeKey: string): string {
  const hash = createHash('sha1').update(`${dir}|${scopeKey}`).digest('hex').slice(0, 16)
  return join(REPORT_DIR, `snap-${hash}.json`)
}

export function loadSnapshot(dir: string, scopeKey: string): Snapshot | undefined {
  try {
    const raw = readFileSync(snapshotPath(dir, scopeKey), 'utf8')
    const parsed = JSON.parse(raw) as Snapshot
    if (!parsed || !Array.isArray(parsed.keys)) return undefined
    return parsed
  } catch { return undefined }
}

export function saveSnapshot(dir: string, scopeKey: string, keys: string[]): void {
  try {
    mkdirSync(REPORT_DIR, { recursive: true })
    const snapshot: Snapshot = { ts: Date.now(), dir, scopeKey, keys: keys.slice(0, MAX_ENTRIES) }
    writeFileSync(snapshotPath(dir, scopeKey), JSON.stringify(snapshot), 'utf8')
  } catch { /* снимок — оптимизация, не критичный ресурс */ }
}

export interface DeltaResult {
  /** Ключи, которых не было в предыдущем снимке. */
  added: Set<string>
  /** Ключи, которые были и исчезли. */
  removed: Set<string>
  /** Ключи, которые были и остались. */
  existing: Set<string>
}

export function diffKeys(previous: string[], current: string[]): DeltaResult {
  const prevCount = new Map<string, number>()
  for (const key of previous) prevCount.set(key, (prevCount.get(key) ?? 0) + 1)
  const added = new Set<string>()
  const existing = new Set<string>()
  for (const key of current) {
    const left = prevCount.get(key) ?? 0
    if (left > 0) { prevCount.set(key, left - 1); existing.add(key) }
    else added.add(key)
  }
  const removed = new Set<string>()
  for (const [key, count] of prevCount) for (let i = 0; i < count; i++) removed.add(key)
  return { added, removed, existing }
}

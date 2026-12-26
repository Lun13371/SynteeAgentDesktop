/**
 * Группировка находок и локальный контекст.
 *
 * 100 одинаковых ошибок «нет экспорта X» — это одна причина, а не 100 задач.
 * Группы считаются детерминированно по коду/шаблону сообщения, без нейросети;
 * «первопричина» помечается как предполагаемая и только когда сообщение
 * ссылается на файл, изменённый в текущей задаче.
 */
import { readFileSync, statSync } from 'fs'
import { basename, extname, relative } from 'path'
import type { DiagnosticEntry } from './types'

export interface RootCauseGroup {
  key: string
  source: string
  code?: string
  count: number
  files: string[]
  sample: DiagnosticEntry
  /** Изменённые в задаче файлы, на которые ссылается сообщение. */
  referencesModified: string[]
}

export function groupKey(entry: DiagnosticEntry): string {
  if (entry.code) return `${entry.source}|${entry.code}`
  const shape = entry.message
    .replace(/['"`][^'"`]*['"`]/g, '…')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return `${entry.source}|${shape}`
}

function modifiedRefs(message: string, changed: Set<string> | null, cwd: string): string[] {
  if (!changed?.size) return []
  const hits: string[] = []
  for (const file of changed) {
    const rel = relative(cwd, file).replace(/\\/g, '/')
    const stem = basename(file, extname(file))
    if (!stem || stem.length < 4) continue
    if (message.includes(rel) || message.includes(stem)) hits.push(rel)
    if (hits.length >= 3) break
  }
  return hits
}

export function groupEntries(entries: DiagnosticEntry[], changed: Set<string> | null, cwd: string): RootCauseGroup[] {
  const groups = new Map<string, RootCauseGroup>()
  for (const entry of entries) {
    const key = groupKey(entry)
    const group = groups.get(key)
    if (group) {
      group.count++
      const rel = entry.file ? relative(cwd, entry.file).replace(/\\/g, '/') : '<project>'
      if (!group.files.includes(rel)) group.files.push(rel)
    } else {
      groups.set(key, {
        key,
        source: entry.source,
        code: entry.code,
        count: 1,
        files: [entry.file ? relative(cwd, entry.file).replace(/\\/g, '/') : '<project>'],
        sample: entry,
        referencesModified: modifiedRefs(entry.message, changed, cwd),
      })
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count)
}

/**
 * Небольшой фрагмент кода вокруг находки (только для новых ошибок).
 * Возвращает готовый многострочный блок или undefined, если файл недоступен.
 */
export function renderFrame(file: string, line: number, col?: number, context = 2): string | undefined {
  if (!file || line < 1) return undefined
  try {
    if (statSync(file).size > 512 * 1024) return undefined
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    if (line > lines.length) return undefined
    const from = Math.max(1, line - context)
    const to = Math.min(lines.length, line + context)
    const width = String(to).length
    const out: string[] = []
    for (let n = from; n <= to; n++) {
      const raw = lines[n - 1] ?? ''
      const text = raw.length > 160 ? raw.slice(0, 157) + '…' : raw
      out.push(`  ${n === line ? '>' : ' '} ${String(n).padStart(width)} | ${text}`)
      if (n === line && col && col >= 1) {
        const caretPos = Math.min(col - 1, text.length)
        out.push(`    ${' '.repeat(width)} | ${' '.repeat(caretPos)}^`)
      }
    }
    return out.join('\n')
  } catch { return undefined }
}

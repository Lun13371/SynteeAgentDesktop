import { basename, resolve } from 'path'
import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { hasAnyMarker } from './_utils'
import type { DiagnosticProvider, DiagnosticEntry } from '../types'

/** Lock-файлы и огромные JSON не проверяем построчно: пользы нет, память ест. */
const MAX_JSON_BYTES = 2 * 1024 * 1024
const TS_CONFIG_RE = /^(tsconfig|jsconfig)(\..*)?\.json$/i
/** Файлы, где комментарии и висячие запятые — часть формата (JSONC). */
const JSONC_PATH_RE = /(^|[\\/])\.vscode[\\/]|\.code-workspace$|(^|[\\/])devcontainer\.json$|(^|[\\/])settings\.json$|\.jsonc$/i

/**
 * Убирает комментарии и висячие запятые, сохраняя длину текста: позиции из
 * JSON.parse остаются валидными для сообщения line:col.
 */
export function stripJsonc(input: string): string {
  const out = input.split('')
  let inString = false
  let quote = ''
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]
    if (inString) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) inString = false
      continue
    }
    if (ch === '"') { inString = true; quote = ch; continue }
    if (ch === '/' && out[i + 1] === '/') {
      for (let j = i; j < out.length && out[j] !== '\n'; j++) out[j] = ' '
      continue
    }
    if (ch === '/' && out[i + 1] === '*') {
      let j = i
      while (j < out.length && !(out[j] === '*' && out[j + 1] === '/')) {
        if (out[j] !== '\n') out[j] = ' '
        j++
      }
      if (j < out.length) { out[j] = ' '; out[j + 1] = ' ' }
      i = j + 1
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < out.length && /\s/.test(out[j])) j++
      if (out[j] === '}' || out[j] === ']') out[i] = ' '
    }
  }
  return out.join('')
}

export const jsonProvider: DiagnosticProvider = {
  name: 'json',
  extensions: ['.json', '.jsonc'],
  static: true,
  advisory: true,
  detect(dir) {
    if (hasAnyMarker(dir, ['.jsonlintrc', '.jsonlintrc.json'])) return true
    try { return readdirSync(dir).some(f => f.endsWith('.json')) } catch { return false }
  },
  async run(dir, files?) {
    const entries: DiagnosticEntry[] = [], failures: string[] = [], skipped: Array<{ file: string; reason: string }> = []
    const checked: string[] = []
    let targets: string[]
    try {
      targets = files?.length
        ? files.map(f => resolve(dir, f))
        : readdirSync(dir).filter(f => f.endsWith('.json')).map(f => resolve(dir, f))
    } catch (e) { return { entries, failed: String(e) } }

    for (const file of targets) {
      // tsconfig/jsconfig — JSONC-конфиги; их валидирует tsc (провайдер tsconfig/typescript).
      if (TS_CONFIG_RE.test(basename(file))) {
        skipped.push({ file, reason: 'TypeScript config (JSONC) is validated by the tsconfig/tsc provider' })
        continue
      }
      let text: string
      try {
        if (!existsSync(file)) {
          // Отсутствие файла сообщает оркестратор (он знает, что файл запрошен явно).
          skipped.push({ file, reason: 'file not found' })
          continue
        }
        const size = statSync(file).size
        if (size > MAX_JSON_BYTES) {
          skipped.push({ file, reason: `file too large for JSON diagnostics (${Math.round(size / 1024)} KB)` })
          continue
        }
        text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      } catch (e) {
        failures.push(`${file}: ${String(e)}`)
        continue
      }
      const source = JSONC_PATH_RE.test(file) ? stripJsonc(text) : text
      try {
        JSON.parse(source)
        checked.push(file)
      } catch (e) {
        const message = String(e), position = message.match(/position\s+(\d+)/i)
        const location = message.match(/line (\d+) column (\d+)/i)
        let line = location ? Number(location[1]) : 0, col = location ? Number(location[2]) : undefined
        if (position) {
          const prefix = source.slice(0, Number(position[1]))
          line = prefix.split('\n').length
          col = prefix.length - prefix.lastIndexOf('\n')
        }
        entries.push({
          file, line, col, severity: 'error',
          message: message.replace(/^SyntaxError:\s*/, ''), source: 'json-parse', code: 'JSON_PARSE',
        })
        checked.push(file)
      }
    }
    return {
      entries,
      checkedFiles: checked,
      skippedFiles: skipped,
      failed: failures.length ? failures.join('; ') : undefined,
    }
  },
}

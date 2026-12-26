/**
 * CSS / SCSS / LESS провайдер.
 *
 * В проекте сотни .css-файлов, а get_diagnostics их вообще не видел: для .css
 * не было ни одного провайдера. Здесь два уровня:
 *  1. встроенная статическая проверка структуры (скобки/строки/комментарии) —
 *     работает без внешних зависимостей и всегда даёт покрытие;
 *  2. stylelint, если он установлен и есть конфиг — настоящие правила.
 */
import { existsSync, readFileSync, statSync } from 'fs'
import { resolve } from 'path'
import { isCommandAvailable, runDiagnosticCommand, toolCommand } from '../runner'
import { commandFailure, hasFileMatching, parseJsonStrict } from './_utils'
import type { DiagnosticEntry, DiagnosticProvider } from '../types'

const MAX_SIZE = 512 * 1024
const OPEN: Record<string, string> = { '{': '}', '(': ')', '[': ']' }
const CLOSERS = new Set(['}', ')', ']'])

/** Статическая проверка структуры файла: баланс скобок, строк, комментариев. */
export function checkCssStructure(text: string, file: string): DiagnosticEntry[] {
  const entries: DiagnosticEntry[] = []
  const stack: Array<{ ch: string; line: number; col: number }> = []
  let line = 1
  let col = 0
  const push = (message: string, code: string, atLine = line, atCol = col): void => {
    entries.push({ file, line: atLine, col: atCol, severity: 'error', message, source: 'css', code })
  }
  const advance = (from: number, to: number): void => {
    for (let k = from; k <= to && k < text.length; k++) {
      if (text[k] === '\n') { line++; col = 0 } else col++
    }
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    col++
    if (ch === '\n') { line++; col = 0; continue }

    if (ch === '/' && text[i + 1] === '*') {
      const startLine = line, startCol = col
      const end = text.indexOf('*/', i + 2)
      if (end < 0) { push('unterminated /* comment', 'CSS_COMMENT', startLine, startCol); break }
      advance(i, end + 1)
      i = end + 1
      continue
    }
    // Строчный комментарий (//) допустим в scss/less и не внутри url(...).
    if (ch === '/' && text[i + 1] === '/' && stack[stack.length - 1]?.ch !== '(') {
      const end = text.indexOf('\n', i)
      if (end < 0) break
      advance(i, end)
      i = end
      continue
    }
    if (ch === '"' || ch === "'") {
      const startLine = line, startCol = col
      let j = i + 1
      let closed = false
      for (; j < text.length; j++) {
        if (text[j] === '\\') { j++; continue }
        if (text[j] === '\n') break
        if (text[j] === ch) { closed = true; break }
      }
      if (!closed) {
        push(`unterminated ${ch === '"' ? 'double' : 'single'}-quoted string`, 'CSS_STRING', startLine, startCol)
        // Не проглатываем перевод строки: ошибка выше уже зафиксирована.
        i = j - 1
        continue
      }
      advance(i, j)
      i = j
      continue
    }
    if (ch in OPEN) { stack.push({ ch, line, col }); continue }
    if (CLOSERS.has(ch)) {
      const top = stack.pop()
      if (!top) push(`unexpected '${ch}' without a matching opening bracket`, 'CSS_UNBALANCED')
      else if (OPEN[top.ch] !== ch) push(`'${ch}' does not match '${top.ch}' opened at ${top.line}:${top.col}`, 'CSS_MISMATCH')
    }
  }
  for (const left of stack) {
    push(`unclosed '${left.ch}' — expected '${OPEN[left.ch]}'`, 'CSS_UNBALANCED', left.line, left.col)
  }
  return entries
}

function hasStylelintConfig(dir: string): boolean {
  const candidates = ['.stylelintrc', '.stylelintrc.json', '.stylelintrc.js', '.stylelintrc.cjs', '.stylelintrc.yaml', '.stylelintrc.yml',
    'stylelint.config.js', 'stylelint.config.cjs', 'stylelint.config.mjs', 'stylelint.config.ts']
  if (candidates.some(name => existsSync(resolve(dir, name)))) return true
  try { return readFileSync(resolve(dir, 'package.json'), 'utf8').includes('stylelint') } catch { return false }
}

interface StylelintWarning { line?: number; column?: number; text?: string; severity?: string; rule?: string }
interface StylelintFile { source?: string; warnings?: StylelintWarning[] }

function parseStylelint(text: string): { entries: DiagnosticEntry[]; error?: string } {
  const parsed = parseJsonStrict<StylelintFile[]>(text, 'stylelint')
  if (parsed.error) return { entries: [], error: parsed.error }
  if (!Array.isArray(parsed.value)) return { entries: [], error: 'stylelint: expected a JSON array' }
  const entries: DiagnosticEntry[] = []
  for (const file of parsed.value) {
    for (const w of file.warnings ?? []) {
      entries.push({
        file: file.source ?? '',
        line: w.line ?? 0,
        col: w.column,
        severity: w.severity === 'error' ? 'error' : 'warning',
        message: w.text ?? '',
        source: 'stylelint',
        code: w.rule,
      })
    }
  }
  return { entries }
}

export const cssProvider: DiagnosticProvider = {
  name: 'css',
  extensions: ['.css', '.scss', '.sass', '.less'],
  static: true,
  advisory: true,
  detect(dir) {
    return hasFileMatching(dir, ['.css', '.scss', '.sass', '.less'])
  },
  async run(dir, files) {
    const targets = (files?.length ? files.map(f => resolve(dir, f)) : [])
      .filter(f => existsSync(f))
    if (!targets.length) return { entries: [], unavailable: true, note: 'no CSS files found' }

    const entries: DiagnosticEntry[] = []
    const checked: string[] = []
    for (const file of targets) {
      try {
        if (statSync(file).size > MAX_SIZE) continue
        entries.push(...checkCssStructure(readFileSync(file, 'utf8'), file))
        checked.push(file)
      } catch { /* файл исчез между сканированием и чтением */ }
    }

    // stylelint — только если он реально есть: проба стоит запуска процесса.
    if (checked.length && hasStylelintConfig(dir) && await isCommandAvailable(toolCommand('stylelint', '--version', dir), dir)) {
      const list = checked.map(f => `"${f}"`).join(' ')
      const res = await runDiagnosticCommand(toolCommand('stylelint', `${list} --formatter json --allow-empty-input`, dir), dir, 90_000)
      const output = res.stdout.trim()
      if (output) {
        const parsed = parseStylelint(output)
        if (parsed.error) {
          return { entries, checkedFiles: checked, note: `stylelint output not parsed: ${parsed.error.slice(0, 200)}` }
        }
        entries.push(...parsed.entries)
        const failure = commandFailure(res, 'stylelint', parsed.entries.length)
        if (failure) return { entries, checkedFiles: checked, failed: failure }
        return { entries, checkedFiles: checked }
      }
    }
    return { entries, checkedFiles: checked }
  },
}

// ── R провайдер: lintr → R parse (syntax only) ──

import { resolve } from 'path'
import { runDiagnosticCommand, isCommandAvailable } from '../runner'
import { hasAnyMarker, hasFileMatching, commandFailure } from './_utils'
import type { DiagnosticProvider, DiagnosticEntry } from '../types'

// lintr text output: "file.R:line:col: MESSAGE"
// MESSAGE often starts with style keyword: "style: ...", "warning: ...", "error: ..."
const LINTR_RE = /^(.+?):(\d+):(\d+):\s*(.+)$/

function parseLintr(output: string): DiagnosticEntry[] {
  const entries: DiagnosticEntry[] = []
  for (const line of output.split('\n')) {
    const m = line.match(LINTR_RE)
    if (!m) continue
    const [, file, lineNum, col, rest] = m
    const lower = rest.toLowerCase()
    let severity: 'error' | 'warning' = 'warning'
    let message = rest
    if (lower.startsWith('error')) {
      severity = 'error'
      message = rest.replace(/^error[:\s]+/i, '')
    } else if (lower.startsWith('warning')) {
      severity = 'warning'
      message = rest.replace(/^warning[:\s]+/i, '')
    } else if (lower.startsWith('style')) {
      severity = 'warning'
      message = rest.replace(/^style[:\s]+/i, '')
    }
    entries.push({
      file: file.trim(),
      line: Number(lineNum),
      col: Number(col),
      severity,
      message: message.trim(),
      source: 'lintr',
    })
  }
  return entries
}

// R parse error: "Error in parse("file.R") : <message>"
// или "file.R:line:col: message" (lintr)
// или "path/file.R:<message>" — именно так печатает per-file fallback ниже
// (cat(paste0(f, ':', conditionMessage(e)))). Раньше этот формат не матчился
// вообще, и синтаксические ошибки R молча превращались в «clean».
const R_PARSE_RE = /^Error in parse\(["'](.+?)["']\)\s*:\s*(.+)$/
const R_NUMBERED_RE = /^(.+?):(\d+):(\d+):\s*(.+)$/
const R_PLAIN_RE = /^(.+?\.(?:R|r|Rmd|rmd)):\s*(.+)$/

function parseRParseError(output: string, file: string): DiagnosticEntry[] {
  const entries: DiagnosticEntry[] = []
  for (const line of output.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parse = trimmed.match(R_PARSE_RE)
    if (parse) {
      entries.push({ file: file || parse[1], line: 0, severity: 'error', message: parse[2].trim(), source: 'r-parse', code: 'R_PARSE' })
      continue
    }
    const numbered = trimmed.match(R_NUMBERED_RE)
    if (numbered) {
      entries.push({
        file: numbered[1].trim(), line: Number(numbered[2]), col: Number(numbered[3]),
        severity: 'error', message: numbered[4].trim(), source: 'r-parse', code: 'R_PARSE',
      })
      continue
    }
    const plain = trimmed.match(R_PLAIN_RE)
    if (plain) {
      entries.push({ file: plain[1].trim(), line: 0, severity: 'error', message: plain[2].trim(), source: 'r-parse', code: 'R_PARSE' })
    }
  }
  return entries
}

export const rProvider: DiagnosticProvider = {
  name: 'r',

  detect(dir) {
    return hasAnyMarker(dir, ['DESCRIPTION', 'renv.lock', '.Rprofile']) ||
      hasFileMatching(dir, ['.Rproj', '.R'])
  },

  async run(dir, files?) {
    const entries: DiagnosticEntry[] = []

    const rAvailable = await isCommandAvailable('R --version', dir)
    if (!rAvailable) {
      return { entries: [], unavailable: true, note: 'R not installed — R diagnostics skipped' }
    }

    // 1. lintr (если доступен)
    const lintrAvailable = await isCommandAvailable('R -e "library(lintr)"', dir)
    if (lintrAvailable) {
      const cmd = files && files.length > 0
        ? `R -e "lintr::lint(c(${files.map((f) => `'${resolve(dir, f)}'`).join(',')}))"`
        : `R -e "lintr::lint_dir('.')"`
      const res = await runDiagnosticCommand(cmd, dir, 120_000)
      if (res.failed) return { entries: [], failed: res.failureReason, checkedFiles: [] }
      let lintrEntries = parseLintr(res.stdout + '\n' + res.stderr)
      if (files && files.length > 0) {
        // lintr уже запущен на конкретных файлах, но всё равно фильтруем
        lintrEntries = lintrEntries.filter((e) =>
          files.some((f) => e.file.endsWith(f) || resolve(dir, f).endsWith(e.file)),
        )
      }
      const failure = commandFailure(res, 'lintr', lintrEntries.length)
      if (failure) return { entries: lintrEntries, failed: failure }
      return { entries: lintrEntries, checkedFiles: files?.map(f => resolve(dir, f)) }
    }

    // 2. Fallback: R parse (per-file syntax only)
    if (files && files.length > 0) {
      const failures: string[] = []
      let ran = 0
      for (const f of files) {
        if (!f.endsWith('.R') && !f.endsWith('.r')) continue
        const fp = resolve(dir, f)
        const res = await runDiagnosticCommand(`R -e "parse('${fp}')"`, dir, 30_000)
        ran++
        if (res.failed) { failures.push(`R parse (${f}): ${res.failureReason}`); continue }
        const parsed = parseRParseError(res.stderr + '\n' + res.stdout, f)
        entries.push(...parsed)
        const failure = commandFailure(res, `R parse (${f})`, parsed.length)
        if (failure) failures.push(failure)
      }
      if (!ran) return { entries: [], unavailable: true, note: 'no .R files among the requested targets' }
      return {
        entries,
        checkedFiles: files.filter(f => f.endsWith('.R') || f.endsWith('.r')).map(f => resolve(dir, f)),
        failed: failures.length ? failures.join('; ') : undefined,
      }
    } else {
      // Без files — проверяем все .R файлы в корне
      const res = await runDiagnosticCommand(
        `R -e "files <- list.files('.', pattern='\\\\\\\\.R$', full.names=TRUE); for (f in files) { tryCatch(parse(f), error=function(e) cat(paste0(f, ':', conditionMessage(e), '\\\\n'), file=stderr())) }"`,
        dir, 60_000,
      )
      if (res.failed) return { entries: [], failed: res.failureReason, checkedFiles: [] }
      const parsed = parseRParseError(res.stderr + '\n' + res.stdout, '')
      const failure = commandFailure(res, 'R parse', parsed.length)
      return { entries: parsed, failed: failure }
    }
  },
}

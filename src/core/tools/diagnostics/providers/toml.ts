// ── TOML провайдер: taplo → tomlcheck → python tomllib ──

import { resolve } from 'path'
import { readdirSync } from 'fs'
import { runDiagnosticCommand, isCommandAvailable } from '../runner'
import { hasAnyMarker, hasFileMatching, commandFailure } from './_utils'
import type { DiagnosticProvider, DiagnosticEntry } from '../types'

const CONFIG_MARKERS = ['.taplo.toml', 'taplo.toml']

// taplo/tomlcheck: "file.toml:line:col: message"
const LOCATED_RE = /^(.+?):(\d+):(\d+):\s*(.+)$/
// Служебная ошибка CLI без привязки к файлу: "Error: message (at line N)".
const CLI_ERROR_RE = /(?:^|\s)(?:Error|error):\s*(.+?)(?:\s*\(?at\s+line\s+(\d+)\)?)?$/
const TOMLLIB_RE = /TOMLDecodeError:\s*(.+?)(?:\s*\(at\s+line\s+(\d+)(?:,\s+column\s+(\d+))?\))?\s*$/i

function parseLocated(output: string, source: string, severity: 'error' | 'warning' = 'error'): DiagnosticEntry[] {
  const entries: DiagnosticEntry[] = []
  for (const line of output.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const located = trimmed.match(LOCATED_RE)
    if (located) {
      entries.push({
        file: located[1].trim(), line: Number(located[2]), col: Number(located[3]),
        severity, message: located[4].trim(), source,
      })
      continue
    }
    // Раньше такая строка приписывалась КАЖДОМУ целевому файлу (N файлов → N
    // ложных ошибок). Теперь это глобальная запись без файла.
    const cli = trimmed.match(CLI_ERROR_RE)
    if (cli) {
      entries.push({
        file: '', line: cli[2] ? Number(cli[2]) : 0, severity: 'error',
        message: cli[1].trim(), source, code: 'TOML_CLI',
      })
    }
  }
  return entries
}

function parseTomllib(stderr: string, file: string, source: string): DiagnosticEntry[] {
  const entries: DiagnosticEntry[] = []
  for (const line of stderr.split('\n')) {
    const m = line.match(TOMLLIB_RE)
    if (!m) continue
    entries.push({
      file, line: m[2] ? Number(m[2]) : 0, col: m[3] ? Number(m[3]) : undefined,
      severity: 'error', message: m[1].trim(), source, code: 'TOML_PARSE',
    })
  }
  return entries
}

export const tomlProvider: DiagnosticProvider = {
  name: 'toml',
  extensions: ['.toml'],
  advisory: true,
  detect(dir) {
    // Cargo.toml/pyproject.toml детектятся Rust/Python, но TOML-провайдер
    // тоже срабатывает на любые .toml в корне (порядок регистрации решит).
    return hasFileMatching(dir, ['.toml']) || hasAnyMarker(dir, CONFIG_MARKERS)
  },

  async run(dir, files?) {
    let targets = files && files.length > 0 ? files.map((f) => resolve(dir, f)) : []
    if (targets.length === 0) {
      try { targets = readdirSync(dir).filter((f: string) => f.endsWith('.toml')).map((f: string) => resolve(dir, f)) }
      catch { /* ignore */ }
    }
    if (targets.length === 0) return { entries: [], unavailable: true, note: 'no .toml files found in project root' }

    // 1. taplo check (file-level)
    if (await isCommandAvailable('taplo --version', dir)) {
      const fileList = targets.map((f) => `"${f}"`).join(' ')
      const res = await runDiagnosticCommand(`taplo check ${fileList}`, dir, 60_000)
      if (res.failed) return { entries: [], failed: res.failureReason, checkedFiles: [] }
      // Один разбор общего вывода: раньше он парсился N раз (по разу на файл)
      // и давал N× дублей.
      const entries = parseLocated(res.stdout + '\n' + res.stderr, 'taplo')
      const failure = commandFailure(res, 'taplo', entries.length)
      return { entries, checkedFiles: targets, failed: failure }
    }

    // 2. tomlcheck (file-level)
    if (await isCommandAvailable('tomlcheck --version', dir)) {
      const fileList = targets.map((f) => `"${f}"`).join(' ')
      const res = await runDiagnosticCommand(`tomlcheck ${fileList}`, dir, 60_000)
      if (res.failed) return { entries: [], failed: res.failureReason, checkedFiles: [] }
      const entries = parseLocated(res.stdout + '\n' + res.stderr, 'tomlcheck')
      const failure = commandFailure(res, 'tomlcheck', entries.length)
      return { entries, checkedFiles: targets, failed: failure, note: 'taplo not found — used tomlcheck' }
    }

    // 3. Fallback: python tomllib (per-file, syntax only, python 3.11+).
    // Путь передаётся аргументом, а не вклеивается в строку: на Windows
    // 'C:\...' внутри одинарных кавычек Python трактовал \t как табуляцию.
    if (await isCommandAvailable('python --version', dir)) {
      const entries: DiagnosticEntry[] = []
      const failures: string[] = []
      for (const f of targets) {
        const quoted = `"${String(f).replace(/"/g, '\\"')}"`
        const cmd = `python -c "import sys, tomllib; tomllib.load(open(sys.argv[1], 'rb'))" ${quoted}`
        const res = await runDiagnosticCommand(cmd, dir, 30_000)
        if (/No module named ['"]?tomllib['"]?/i.test(res.stderr)) {
          return { entries: [], unavailable: true, note: 'python tomllib is unavailable (needs Python 3.11+); install taplo or tomlcheck' }
        }
        const parsed = parseTomllib(res.stderr, f, 'python-tomllib')
        entries.push(...parsed)
        const failure = commandFailure(res, `python tomllib (${f})`, parsed.length)
        if (failure) failures.push(failure)
      }
      return {
        entries,
        checkedFiles: targets,
        failed: failures.length ? failures.join('; ') : undefined,
        note: 'taplo/tomlcheck not found — used python tomllib (syntax check only)',
      }
    }

    return {
      entries: [],
      unavailable: true,
      note: 'taplo/tomlcheck not installed — TOML diagnostics skipped. Install: cargo install taplo-cli or pip install tomlcheck',
    }
  },
}

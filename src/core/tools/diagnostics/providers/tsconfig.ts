/**
 * Провайдер tsconfig/jsconfig.
 *
 * Раньше запрос `files: ["tsconfig.json"]` давал `COMPLETE, 0 entries`: JSON-провайдер
 * намеренно пропускает конфиги TypeScript (они JSONC), а tsc-провайдер на .json
 * не запускается. Файл не проверялся, а отчёт утверждал обратное. Теперь конфиг
 * валидируется настоящим `tsc -p`, а результат привязывается к запрошенному файлу.
 */
import { existsSync, readdirSync } from 'fs'
import { basename, relative, resolve } from 'path'
import { runDiagnosticCommand, toolCommand } from '../runner'
import { commandFailure } from './_utils'
import type { DiagnosticProvider, DiagnosticEntry } from '../types'

const TS_DIAGNOSTIC_RE = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s*(.+)$/

export const isTsConfigName = (file: string): boolean => /^(tsconfig|jsconfig)(\.[^\\/]+)?\.json$/i.test(basename(file))

function parseConfigErrors(text: string, configFile: string): DiagnosticEntry[] {
  const entries: DiagnosticEntry[] = []
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const match = line.match(TS_DIAGNOSTIC_RE)
    if (match) {
      entries.push({
        file: match[1].trim(), line: Number(match[2]), col: Number(match[3]),
        severity: match[4] as 'error' | 'warning', message: `${match[5]}: ${match[6].trim()}`,
        source: 'tsc-config', code: match[5],
      })
      continue
    }
    // Ошибки самого конфига идут без позиции: "error TS5023: Unknown option".
    if (/^error TS\d+:/.test(line.trim())) {
      const code = line.trim().match(/^error (TS\d+):/)?.[1]
      entries.push({ file: configFile, line: 0, severity: 'error', message: line.trim(), source: 'tsc-config', code })
    }
  }
  return entries
}

export const tsconfigProvider: DiagnosticProvider = {
  name: 'tsconfig',
  match: isTsConfigName,
  explicitOnly: true,
  detect(dir) {
    try { return readdirSync(dir).some(isTsConfigName) } catch { return false }
  },
  async run(dir, files) {
    // explicitOnly: цели всегда заданы. Без целей проверять нечего.
    const targets = (files ?? []).map(f => resolve(dir, f)).filter(f => existsSync(f))
    if (!targets.length) return { entries: [], checkedFiles: [] }
    const entries: DiagnosticEntry[] = []
    const failures: string[] = []
    for (const config of targets) {
      const rel = relative(dir, config).replace(/\\/g, '/')
      const result = await runDiagnosticCommand(toolCommand('tsc', `-p "${rel}" --noEmit --pretty false`, dir), dir, 120_000)
      // Конфиг без единого входного файла tsc считает ошибкой TS18003 — это честный
      // результат проверки конфига, а не сбой инструмента.
      const parsed = parseConfigErrors(`${result.stdout}\n${result.stderr}`, rel)
      const failure = commandFailure(result, `tsc -p ${rel}`, parsed.length)
      if (failure) failures.push(failure)
      entries.push(...parsed.map(e => (e.file === rel ? { ...e, file: rel } : e)))
    }
    return {
      entries,
      checkedFiles: targets,
      failed: failures.length ? failures.join('; ') : undefined,
    }
  },
}

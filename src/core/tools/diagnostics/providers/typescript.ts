import { existsSync, readdirSync, statSync } from 'fs'
import { join, dirname, relative, resolve } from 'path'
import ts from 'typescript'
import { runDiagnosticCommand, toolCommand } from '../runner'
import { commandFailure, filterEntriesByFiles } from './_utils'
import { normPath } from '../coverage'
import type { DiagnosticProvider, DiagnosticEntry } from '../types'

const DIAGNOSTIC_RE = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s*(.+)$/

function parse(text: string): DiagnosticEntry[] {
  const entries: DiagnosticEntry[] = []
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const match = line.match(DIAGNOSTIC_RE)
    if (match) {
      // Продолжение сообщения tsc печатает следующей строкой с отступом:
      // без него модель видела только «Type 'X' is not assignable to type 'Y'».
      let message = `${match[5]}: ${match[6].trim()}`
      const continuation: string[] = []
      for (let j = i + 1; j < lines.length && /^\s{2,}\S/.test(lines[j]) && continuation.length < 3; j++) {
        continuation.push(lines[j].trim())
      }
      if (continuation.length) message += ` ${continuation.join(' ')}`
      entries.push({
        file: match[1].trim(), line: Number(match[2]), col: Number(match[3]),
        severity: match[4] as 'error' | 'warning', message,
        source: 'tsc', code: match[5],
      })
      continue
    }
    if (/^error TS\d+:/.test(line.trim())) {
      const code = line.trim().match(/^error (TS\d+):/)?.[1]
      entries.push({ file: '', line: 0, severity: 'error', message: line.trim(), source: 'tsc', code })
    }
  }
  return entries
}

interface ConfigInfo {
  path: string
  mtimeMs: number
  references: string[]
  /** Абсолютные нормализованные пути входов; null — конфиг не разобрался. */
  fileNames: string[] | null
}

const configCache = new Map<string, ConfigInfo>()

function configInfo(configPath: string): ConfigInfo | undefined {
  let mtimeMs: number
  try { mtimeMs = statSync(configPath).mtimeMs } catch { return undefined }
  const hit = configCache.get(configPath)
  if (hit && hit.mtimeMs === mtimeMs) return hit

  const raw = ts.readConfigFile(configPath, ts.sys.readFile)
  if (raw.error) {
    const info: ConfigInfo = { path: configPath, mtimeMs, references: [], fileNames: null }
    configCache.set(configPath, info)
    return info
  }
  const rawConfig = raw.config as { references?: Array<{ path?: string }> }
  const references = (rawConfig.references ?? [])
    .map(r => r.path)
    .filter((p): p is string => !!p)
    .map(p => resolve(dirname(configPath), /\.json$/i.test(p) ? p : join(p, 'tsconfig.json')))

  // parseJsonConfigFileContent понимает JSONC и резолвит compilerOptions относительно конфига.
  // fileNames есть даже когда в конфиге есть ошибки (например пустой files):
  // ошибки парсинга — повод показать их, а не считать конфиг неопознанным.
  const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, dirname(configPath), undefined, configPath)
  const fileNames = parsed.fileNames.map(normPath)
  const info: ConfigInfo = { path: configPath, mtimeMs, references, fileNames }
  if (configCache.size > 500) configCache.clear()
  configCache.set(configPath, info)
  return info
}

function configs(dir: string): string[] {
  const discovered: string[] = []
  try {
    for (const name of readdirSync(dir)) {
      // Start only from the conventional project config; referenced configs are added below.
      if (name.toLowerCase() === 'tsconfig.json') discovered.push(join(dir, name))
    }
  } catch { return [] }

  const visited = new Set<string>()
  const ordered: string[] = []
  const visit = (file: string): void => {
    const absolute = resolve(file)
    if (visited.has(absolute) || !existsSync(absolute)) return
    visited.add(absolute)
    ordered.push(absolute)
    const info = configInfo(absolute)
    for (const reference of info?.references ?? []) visit(reference)
  }
  if (!discovered.length) {
    for (const name of ['tsconfig.node.json', 'tsconfig.web.json']) {
      if (existsSync(join(dir, name))) discovered.push(join(dir, name))
    }
  }
  discovered.sort((a, b) => a.localeCompare(b)).forEach(visit)
  return ordered
}

export const typescriptProvider: DiagnosticProvider = {
  name: 'typescript',
  extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'],
  detect: (dir) => configs(dir).length > 0,
  async run(dir, files?) {
    const foundConfigs = configs(dir)
    if (!foundConfigs.length) {
      return { entries: [], unavailable: true, note: 'No TypeScript project config found; diagnostics skipped' }
    }

    const requested = files?.length ? files.map(f => normPath(resolve(dir, f))) : undefined
    let selected = foundConfigs
    let skippedFiles: Array<{ file: string; reason: string }> = []

    if (requested) {
      const parsedConfigs = foundConfigs.map(path => ({ path, info: configCache.get(path) }))
      // Раньше на один файл запускались ВСЕ конфиги (три процесса tsc), и только
      // потом вывод фильтровался. Теперь запускаются только те, что включают файл.
      const unknown = parsedConfigs.some(c => !c.info || c.info.fileNames === null)
      if (!unknown) {
        selected = parsedConfigs.filter(c => requested.some(f => c.info!.fileNames!.includes(f))).map(c => c.path)
      }
      if (!selected.length && !unknown) {
        skippedFiles = (files ?? []).map(f => ({
          file: resolve(dir, f),
          reason: 'not part of any tsconfig include/files set — tsc does not check it',
        }))
        return { entries: [], checkedFiles: [], skippedFiles }
      }
    }

    // Конфиги независимы: параллельный запуск tsc.node + tsc.web заметно
    // быстрее последовательного.
    const runs = await Promise.all(selected.map(async (config) => {
      const rel = relative(dir, config).replace(/\\/g, '/')
      const result = await runDiagnosticCommand(toolCommand('tsc', `-p "${rel}" --noEmit --pretty false`, dir), dir, 120_000)
      const parsed = parse(`${result.stdout}\n${result.stderr}`)
      return { rel, parsed, failure: commandFailure(result, `tsc (${rel})`, parsed.length) }
    }))

    const entries: DiagnosticEntry[] = []
    const failures: string[] = []
    for (const run of runs) {
      entries.push(...run.parsed)
      if (run.failure) failures.push(run.failure)
    }

    const checkedFiles = requested
      ? (files ?? []).map(f => resolve(dir, f)).filter(f => {
        const key = normPath(f)
        return selected.some(c => configCache.get(c)?.fileNames?.includes(key))
      })
      : undefined

    return {
      entries: files?.length ? filterEntriesByFiles(entries, dir, files) : entries,
      checkedFiles,
      skippedFiles,
      failed: failures.length ? failures.join('; ') : undefined,
    }
  },
}

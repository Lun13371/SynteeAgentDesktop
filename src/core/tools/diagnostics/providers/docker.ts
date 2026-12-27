// ── Docker провайдер: hadolint ──

import { basename, resolve } from 'path'
import { readdirSync } from 'fs'
import { runDiagnosticCommand, isCommandAvailable } from '../runner'
import { commandFailure, hasFileMatching, parseJsonStrict } from './_utils'
import type { DiagnosticProvider, DiagnosticEntry } from '../types'

type HadolintIssue = { file?: string; line?: number; column?: number; code?: string; message?: string; level?: string }

function parseHadolintJson(stdout: string): { entries: DiagnosticEntry[]; error?: string } {
  const parsed = parseJsonStrict<HadolintIssue[]>(stdout, 'hadolint')
  if (parsed.error) return { entries: [], error: parsed.error }
  if (!Array.isArray(parsed.value)) return { entries: [], error: 'hadolint: expected a JSON array' }
  const entries: DiagnosticEntry[] = []
  for (const item of parsed.value) {
    if (!item || typeof item !== 'object') continue
    entries.push({
      file: item.file || '',
      line: item.line ?? 0,
      col: item.column,
      severity: item.level === 'error' ? 'error' : 'warning',
      message: item.code ? `${item.code}: ${item.message ?? ''}` : (item.message ?? ''),
      source: 'hadolint',
      code: item.code,
    })
  }
  return { entries }
}

const isDockerfile = (file: string): boolean => /^(Dockerfile(\..+)?|.+\.dockerfile)$/i.test(basename(file))

export const dockerProvider: DiagnosticProvider = {
  name: 'docker',
  match: isDockerfile,
  advisory: true,
  detect(dir) {
    return hasFileMatching(dir, ['Dockerfile']) ||
      hasFileMatching(dir, ['.dockerfile']) ||
      hasFileMatching(dir, ['.hadolint.yaml'])
  },

  async run(dir, files?) {
    if (!await isCommandAvailable('hadolint --version')) {
      return { entries: [], unavailable: true, note: 'hadolint not installed — Docker diagnostics skipped. Install: https://github.com/hadolint/hadolint' }
    }

    // Если files не передан, ищем Dockerfile в корне
    let targets = files && files.length > 0 ? files.map((f) => resolve(dir, f)) : []

    if (targets.length === 0) {
      try {
        targets = readdirSync(dir)
          .filter(isDockerfile)
          .map((f: string) => resolve(dir, f))
      } catch { /* ignore */ }
    }

    if (targets.length === 0) {
      return { entries: [], unavailable: true, note: 'no Dockerfile found in project root' }
    }

    const cmd = `hadolint --format json ${targets.map((f) => `"${f}"`).join(' ')}`
    const res = await runDiagnosticCommand(cmd, dir, 30_000)
    if (res.failed) return { entries: [], failed: res.failureReason, checkedFiles: [] }

    const parsed = parseHadolintJson(res.stdout)
    if (parsed.error) {
      const failure = commandFailure(res, 'hadolint', 0) || parsed.error
      return { entries: [], failed: failure, checkedFiles: [] }
    }
    // hadolint штатно выходит с кодом != 0, когда есть замечания: без
    // commandFailure это превращалось в «unparsed» / ложный PARTIAL.
    const failure = commandFailure(res, 'hadolint', parsed.entries.length)
    return {
      entries: parsed.entries,
      checkedFiles: targets,
      failed: failure,
    }
  },
}

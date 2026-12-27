import { execAsync } from '../_shared'
import { resolve, join, dirname } from 'path'
import { existsSync } from 'fs'
import { AsyncLocalStorage } from 'async_hooks'
import type { DiagRunResult } from './types'

export interface CommandTrace {
  failed: boolean
  output: string[]
  results: DiagRunResult[]
  /** Отмена рана агентом: дочерние компиляторы/линтеры должны умереть вместе с ним. */
  signal?: AbortSignal
  /** Сколько находок провайдер отбросил фильтром по запрошенным файлам. */
  filteredOut?: number
}
const traceStorage = new AsyncLocalStorage<CommandTrace>()

/**
 * Учитывает находки, отфильтрованные по запрошенным файлам.
 *
 * Проверка, нашедшая 15 ошибок в других файлах, отработала успешно — просто
 * в запрошенный файл ничего не попало. Без этого счётчика такой прогон
 * выглядел как «unparsed» (exit!=0, записей 0).
 */
export function noteFilteredEntries(count: number): void {
  const trace = traceStorage.getStore()
  if (trace && count > 0) trace.filteredOut = (trace.filteredOut ?? 0) + count
}

/** Локальный бинарь проекта: node_modules/.bin/<tool> — без npx и его накладных расходов. */
export function localBin(tool: string, cwd: string): string | undefined {
  let dir = resolve(cwd)
  const name = process.platform === 'win32' ? `${tool}.cmd` : tool
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'node_modules', '.bin', name)
    if (existsSync(candidate)) return `"${candidate}"`
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/** Команда локального инструмента: локальный бинарь, иначе npx без установки. */
export function toolCommand(tool: string, args: string, cwd: string): string {
  const bin = localBin(tool, cwd)
  return bin ? `${bin} ${args}` : `npx --no-install ${tool} ${args}`
}

export function withDiagnosticCommandTrace<T>(trace: CommandTrace, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return traceStorage.run(signal ? { ...trace, signal } : trace, run)
}

function shell(): string {
  return process.platform === 'win32'
    ? (process.env.ComSpec || join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'))
    : '/bin/bash'
}

function safeCommand(command: string): string {
  return command.replace(/(^|[&|;]\s*)npx\s+(?!--no-install\b)/g, '$1npx --no-install ')
}

export async function runDiagnosticCommand(cmd: string, cwd: string, timeoutMs = 120_000): Promise<DiagRunResult> {
  const trace = traceStorage.getStore()
  let outcome: DiagRunResult
  if (trace?.signal?.aborted) {
    outcome = {
      stdout: '', stderr: '', rawStdout: '', rawStderr: '',
      exitCode: null, signal: null, timedOut: false, failed: true, failureReason: 'cancelled by the agent',
    }
    trace.results.push(outcome)
    trace.failed = true
    return outcome
  }
  try {
    const result = await execAsync(safeCommand(cmd), {
      cwd: resolve(cwd), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024,
      shell: shell(), windowsHide: true, encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', npm_config_yes: 'false' },
      ...(trace?.signal ? { signal: trace.signal } : {}),
    })
    const stdout = String(result.stdout ?? ''), stderr = String(result.stderr ?? '')
    outcome = { stdout, stderr, rawStdout: stdout, rawStderr: stderr, exitCode: 0, signal: null, timedOut: false, failed: false, failureReason: '' }
  } catch (error: any) {
    const stdout = String(error?.stdout ?? ''), stderr = String(error?.stderr ?? '')
    const aborted = error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
    const timedOut = !aborted && (error?.killed === true || error?.code === 'ETIMEDOUT')
    const exitCode = typeof error?.code === 'number' ? error.code : null
    const signal = error?.signal ?? null
    const infrastructure = aborted || typeof error?.code === 'string' || signal !== null || exitCode === 127 || exitCode === 9009
    const reason = aborted ? 'cancelled by the agent'
      : timedOut ? `command exceeded ${timeoutMs / 1000}s timeout`
      : infrastructure ? `command failed (${error.code ?? signal}): ${error.message}` : ''
    outcome = { stdout, stderr, rawStdout: stdout, rawStderr: stderr, exitCode, signal, timedOut, failed: timedOut || infrastructure, failureReason: reason }
  }
  outcome.stdout = outcome.stdout.replace(/\r\n/g, '\n')
  outcome.stderr = outcome.stderr.replace(/\r\n/g, '\n')
  if (trace) {
    trace.results.push(outcome)
    if (outcome.failed) trace.failed = true
    if (outcome.failed || outcome.exitCode !== 0) {
      trace.output.push(`${cmd}: exit=${outcome.exitCode}; ${outcome.failureReason}\n${outcome.stdout}\n${outcome.stderr}`)
    }
  }
  return outcome
}

/** Callers supply the complete probe (for example, 'ruff --version'). */
export async function isCommandAvailable(cmd: string, cwd = process.cwd()): Promise<boolean> {
  try {
    await execAsync(safeCommand(cmd), { cwd: resolve(cwd), timeout: 10_000, maxBuffer: 256 * 1024,
      shell: shell(), windowsHide: true, encoding: 'utf8', env: { ...process.env, npm_config_yes: 'false' } })
    return true
  } catch { return false }
}

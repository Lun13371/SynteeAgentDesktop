/**
 * Проверка контрактов Electron IPC.
 *
 * Типичная ошибка рефакторинга: канал переименован в main, а preload/renderer
 * всё ещё вызывает старое имя. TypeScript её не ловит, потому что имя канала —
 * строка. Проверка статическая и консервативная:
 *  - комментарии вырезаются (примеры `ipcRenderer.invoke('x')` в доках — не находки);
 *  - имена каналов из констант (`ipcMain.on(IPC_EVENTS.NOTIFICATION_ACTION)`)
 *    резолвятся через карту строковых констант проекта;
 *  - динамические регистрации (`\`chat:${id}\``) не считаются ошибкой, а каналы
 *    с тем же статическим префиксом исключаются из проверки.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { join, relative, resolve } from 'path'
import { hasAnyMarker } from './_utils'
import type { DiagnosticEntry, DiagnosticProvider } from '../types'

const IGNORES = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.venv', 'vendor'])
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/
const MAX_FILES = 2500
const MAX_SIZE = 512 * 1024

/** ipcMain.handle|handleOnce|on|once(<channel>) */
const MAIN_RE = /ipcMain\s*\.\s*(handle|handleOnce|on|once)\s*\(\s*(?:(['"`])((?:\\[\s\S]|(?!\2)[^\\])*?)\2|([^,)\n]*?)\s*[,)])/g
/** ipcRenderer.invoke|send|sendSync(<channel>) */
const RENDERER_RE = /ipcRenderer\s*\.\s*(invoke|send|sendSync)\s*\(\s*(?:(['"`])((?:\\[\s\S]|(?!\2)[^\\])*?)\2|([^,)\n]*?)\s*[,)])/g
const CONST_RE = /(?:^|[\s,{;])([A-Za-z_$][\w$]*)\s*[:=]\s*(['"])([^'"\n]{2,80})\2/g
const CHANNEL_VALUE_RE = /^[a-z][a-z0-9-]*(?::[\w.:-]+)+$/i
const SCREAMING_RE = /^[A-Z][A-Z0-9_]{3,}$/

interface ChannelUse { channel: string; file: string; line: number; method: string }

/** Вырезает комментарии, сохраняя длину текста (номера строк не сдвигаются). */
export function stripComments(text: string): string {
  const out = text.split('')
  let quote = ''
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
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
    }
  }
  return out.join('')
}

function lineOf(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') line++
  return line
}

function collect(dir: string): { sources: string[]; truncated: boolean } {
  const sources: string[] = []
  let truncated = false
  const walk = (current: string, depth: number): void => {
    if (depth > 6 || sources.length >= MAX_FILES) { truncated = true; return }
    let names: string[]
    try { names = readdirSync(current) } catch { return }
    for (const name of names) {
      if (IGNORES.has(name)) continue
      const full = join(current, name)
      let info
      try { info = statSync(full) } catch { continue }
      if (info.isDirectory()) walk(full, depth + 1)
      else if (info.isFile() && SOURCE_EXT.test(name) && info.size <= MAX_SIZE) {
        if (sources.length >= MAX_FILES) { truncated = true; return }
        sources.push(full)
      }
    }
  }
  walk(dir, 0)
  return { sources, truncated }
}

/** Карта «имя константы → строковое значение канала»; неоднозначные имена отбрасываются. */
function collectConstants(texts: string[]): Map<string, string> {
  const values = new Map<string, Set<string>>()
  for (const text of texts) {
    CONST_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = CONST_RE.exec(text))) {
      const [, name, , value] = m
      if (!CHANNEL_VALUE_RE.test(value) && !(SCREAMING_RE.test(name) && /^[a-z][\w-]*$/i.test(value))) continue
      const set = values.get(name) ?? new Set<string>()
      set.add(value)
      values.set(name, set)
    }
  }
  const resolved = new Map<string, string>()
  for (const [name, set] of values) if (set.size === 1) resolved.set(name, [...set][0])
  return resolved
}

function resolveChannel(
  literal: string | undefined,
  expression: string | undefined,
  constants: Map<string, string>,
): { channel?: string; dynamic?: string } {
  if (literal !== undefined) {
    if (literal.includes('${')) return { dynamic: literal }
    return { channel: literal }
  }
  const raw = (expression ?? '').trim()
  if (!raw) return {}
  const name = (raw.split('.').pop() ?? '').replace(/[^\w$]/g, '')
  const resolved = constants.get(name)
  if (resolved) return { channel: resolved }
  if (raw.includes('`') || raw.includes('${')) return { dynamic: raw }
  return {}
}

export const electronIpcProvider: DiagnosticProvider = {
  name: 'electron-ipc',
  static: true,
  advisory: true,
  detect(dir) {
    if (!hasAnyMarker(dir, ['package.json'])) return false
    try {
      const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
      if (!deps.electron) return false
    } catch { return false }
    return ['src/main', 'src/preload', 'src/renderer', 'electron', 'app', 'main'].some(d => existsSync(resolve(dir, d)))
  },
  async run(dir) {
    const { sources, truncated } = collect(dir)
    if (!sources.length) return { entries: [], unavailable: true, note: 'no Electron sources found' }

    const texts: Array<{ file: string; text: string }> = []
    for (const file of sources) {
      try {
        const raw = readFileSync(file, 'utf8')
        if (!raw.includes('ipc')) continue
        texts.push({ file, text: stripComments(raw) })
      } catch { /* файл исчез между сканированием и чтением */ }
    }
    const constants = collectConstants(texts.map(t => t.text))

    const handlers = new Map<string, ChannelUse>()
    const callers = new Map<string, ChannelUse>()
    const dynamicRegistrations: string[] = []
    /** Статические префиксы шаблонных каналов: `chat:${id}` → "chat:". */
    const dynamicPrefixes = new Set<string>()

    for (const { file, text } of texts) {
      if (!text.includes('ipcMain') && !text.includes('ipcRenderer')) continue
      const rel = relative(dir, file).replace(/\\/g, '/')

      MAIN_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = MAIN_RE.exec(text))) {
        const resolved = resolveChannel(m[3], m[4], constants)
        const line = lineOf(text, m.index)
        if (resolved.dynamic !== undefined) {
          dynamicRegistrations.push(`${rel}:${line}`)
          const prefix = resolved.dynamic.slice(0, resolved.dynamic.indexOf('${'))
          if (prefix) dynamicPrefixes.add(prefix)
          continue
        }
        if (resolved.channel && !handlers.has(resolved.channel)) {
          handlers.set(resolved.channel, { channel: resolved.channel, file: rel, line, method: m[1] })
        }
      }

      RENDERER_RE.lastIndex = 0
      while ((m = RENDERER_RE.exec(text))) {
        const resolved = resolveChannel(m[3], m[4], constants)
        if (!resolved.channel) continue
        if (!callers.has(resolved.channel)) {
          callers.set(resolved.channel, { channel: resolved.channel, file: rel, line: lineOf(text, m.index), method: m[1] })
        }
      }
    }

    const entries: DiagnosticEntry[] = []
    if (handlers.size === 0 && callers.size === 0) {
      return { entries: [], unavailable: true, note: 'no ipcMain/ipcRenderer channel literals found' }
    }

    const dynamicNote = dynamicRegistrations.length
      ? `dynamic channel registrations: ${dynamicRegistrations.slice(0, 3).join(', ')}${dynamicRegistrations.length > 3 ? ' …' : ''}`
      : undefined
    const handledDynamically = (channel: string): boolean =>
      [...dynamicPrefixes].some(prefix => prefix.length > 1 && channel.startsWith(prefix))

    // 1. Renderer вызывает канал, которого никто не обрабатывает.
    for (const [channel, use] of callers) {
      if (handlers.has(channel)) continue
      if (dynamicRegistrations.length && handledDynamically(channel)) continue
      entries.push({
        file: resolve(dir, use.file), line: use.line, severity: 'warning',
        message: `ipcRenderer.${use.method}("${channel}") has no matching ipcMain.handle/on("${channel}") — the invoke will reject or never resolve`,
        source: 'electron-ipc', code: 'IPC_NO_HANDLER',
      })
    }

    // 2. Обработчик есть, вызовов нет. При динамических вызовах не проверяем:
    //    вызов мог быть собран из шаблона.
    for (const [channel, use] of handlers) {
      if (callers.has(channel)) continue
      if (dynamicRegistrations.length) continue
      entries.push({
        file: resolve(dir, use.file), line: use.line, severity: 'warning',
        message: `ipcMain.${use.method}("${channel}") has no ipcRenderer caller in the scanned sources`,
        source: 'electron-ipc', code: 'IPC_NO_CALLER',
      })
    }

    return {
      entries,
      note: [
        `channels: ${handlers.size} handler(s), ${callers.size} caller(s), ${constants.size} channel constant(s) resolved`,
        dynamicNote,
        truncated ? 'scan truncated at limits — some sources were not read' : undefined,
        dynamicRegistrations.length ? `caller-side check suppressed; prefixes: ${[...dynamicPrefixes].slice(0, 4).join(', ') || 'none'}` : undefined,
      ].filter(Boolean).join('; '),
    }
  },
}

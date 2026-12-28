/**
 * Политика tool-результатов: legacy-потолок, tool-aware компактный вид для
 * истории и обязательное условие recall (без него не обрезаем).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const usage = { estimateTokens: text => Math.ceil(String(text ?? '').length / 4) }
const cache = new Map()
const nodeRequire = createRequire(import.meta.url)

function legacyTruncate(output, maxChars) {
  if (output.length <= maxChars) return output
  return output.slice(0, Math.floor(maxChars / 2)) + '\n...\n' + output.slice(-Math.floor(maxChars * 0.15))
}

function loadModule(rel) {
  const norm = path.normalize(rel).replace(/\\/g, '/')
  if (cache.has(norm)) return cache.get(norm)
  const abs = path.join(root, norm)
  const source = fs.readFileSync(abs, 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const requireShim = (spec) => {
    const resolved = path.resolve(path.dirname(abs), spec).replace(/\\/g, '/')
    if (resolved.endsWith('tokens/usageTracker')) return usage
    if (resolved.endsWith('context/contextManager')) return { truncateToolResult: legacyTruncate }
    if (resolved.endsWith('agent/deferredMcpTools')) return { DISCOVER_MCP_TOOLS: 'discover_mcp_tools' }
    if (spec.startsWith('.')) {
      const withExt = fs.existsSync(resolved) ? resolved : resolved + '.ts'
      return loadModule(path.relative(root, withExt))
    }
    return nodeRequire(spec)
  }
  vm.runInNewContext(js, { module, exports: module.exports, require: requireShim })
  cache.set(norm, module.exports)
  return module.exports
}

const policy = loadModule('src/core/context/toolResultPolicy.ts')
const { compactToolResultForHistory, truncateToolResultForAi } = policy
const tok = usage.estimateTokens

const bigFile = '[File: C:/big.ts | Lines 1-500 of 500]\n'
  + Array.from({ length: 500 }, (_, i) => `${i + 1}|const value${i} = ${'x'.repeat(40)}`).join('\n')

test('compactToolResultForHistory: без recall возвращает оригинал как есть', () => {
  const plain = compactToolResultForHistory(bigFile, 'read_file', { maxTokens: 100, args: { path: 'C:/big.ts' } })
  assert.equal(plain.text, bigFile)
  assert.equal(plain.truncated, false)

  const denied = compactToolResultForHistory(bigFile, 'read_file', { recallAvailable: false, maxTokens: 100 })
  assert.equal(denied.text, bigFile)
  assert.equal(denied.truncated, false)
})

test('compactToolResultForHistory: с recall даёт tool-aware вид и укладывается в бюджет', () => {
  const maxTokens = 150
  const out = compactToolResultForHistory(bigFile, 'read_file', {
    recallAvailable: true,
    maxTokens,
    args: { path: 'C:/big.ts' },
  })
  assert.equal(out.truncated, true)
  assert.ok(out.text.length < bigFile.length)
  assert.match(out.text, /^\[File: C:\/big\.ts/)
  assert.match(out.text, /read_file\(path="C:\/big\.ts", offset=\d+\)/)
  assert.match(out.text, /recall/)
  assert.ok(tok(out.text) + 30 <= maxTokens)
})

test('compactToolResultForHistory: protected (ошибка/diff/визуал) не трогается даже с recall', () => {
  const text = '[exit: 1]\nError: diff/visual protected output ' + 'Z'.repeat(2000)
  const out = compactToolResultForHistory(text, 'run_command', {
    recallAvailable: true,
    maxTokens: 50,
    protected: true,
    args: { command: 'x' },
  })
  assert.equal(out.text, text)
  assert.equal(out.truncated, false)
})

test('compactToolResultForHistory: maxChars переводится в бюджет и не превышает символьный потолок', () => {
  const out = compactToolResultForHistory(bigFile, 'read_file', {
    recallAvailable: true,
    maxChars: 700,
    args: { path: 'C:/big.ts' },
  })
  assert.equal(out.truncated, true)
  assert.ok(out.text.length <= 700, `len=${out.text.length}`)
  assert.match(out.text, /read_file\(path="C:\/big\.ts", offset=\d+\)/)
})

test('compactToolResultForHistory: JSON-страница остаётся валидным JSON с next_offset', () => {
  const json = JSON.stringify({
    offset: 100,
    next_offset: 6100,
    source: 'untrusted MCP data',
    text: 'q'.repeat(6000),
  })
  const maxTokens = 130
  const out = compactToolResultForHistory(json, 'read_mcp_result', {
    recallAvailable: true,
    maxTokens,
    args: { result_id: 'r' },
  })
  assert.equal(out.truncated, true)
  const parsed = JSON.parse(out.text)
  assert.equal(parsed._truncated, true)
  assert.equal(parsed.offset, 100)
  assert.ok(parsed.next_offset > 100 && parsed.next_offset < 6100)
  assert.ok(tok(out.text) <= maxTokens)
})

test('legacy truncateToolResultForAi: явный recallAvailable управляет поведением', () => {
  const big = 'L'.repeat(20_000)
  const legacy = truncateToolResultForAi(big, 'execute_code', { toolTruncEnabled: true, toolMaxChars: 6000 })
  assert.equal(legacy.truncated, true)
  assert.ok(legacy.text.length <= 6000)

  const noRecall = truncateToolResultForAi(big, 'execute_code', {
    toolTruncEnabled: true, toolMaxChars: 6000, recallAvailable: false,
  })
  assert.equal(noRecall.text, big)
  assert.equal(noRecall.truncated, false)

  const compact = truncateToolResultForAi(big, 'execute_code', {
    toolTruncEnabled: true, toolMaxChars: 6000, recallAvailable: true, args: { command: 'x' },
  })
  assert.equal(compact.truncated, true)
  assert.ok(compact.text.length < big.length)
  assert.match(compact.text, /recall|truncated/)
})

test('run_command: общий потолок toolMaxChars больше не режет середину вывода', () => {
  const middle = 'MIDDLE_MARKER'.repeat(2000)
  const text = `[exit: 0]\nHEAD\n${middle}\nTAIL`
  for (const opts of [
    { toolTruncEnabled: true, toolMaxChars: 6000 },
    { toolTruncEnabled: true, toolMaxChars: 6000, recallAvailable: true },
    { toolTruncEnabled: true, toolMaxChars: 6000, recallAvailable: false },
  ]) {
    const out = truncateToolResultForAi(text, 'run_command', opts)
    assert.equal(out.text, text)
    assert.equal(out.truncated, false)
  }
})

/* global require, AbortController, setTimeout */
/* eslint-disable @typescript-eslint/no-require-imports -- Run Code Mode on the project's Node runtime. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { executeCode, EphemeralArtifactStore } = require('../src/core/codeMode/index.ts')
const call = async (name, args) => {
  if (name === 'first') return { success: true, output: String(args.n + 1) }
  if (name === 'second') return { success: true, output: `got:${args.v}` }
  if (name === 'fail') return { success: false, output: '', error: 'expected failure' }
  if (name === 'execute_code') throw new Error('should never call')
  return { success: true, output: JSON.stringify(args) }
}
test('basic TypeScript execution', async () => {
  const r = await executeCode({ code: 'const n: number = 2; return n * 3;', callTool: call })
  assert.equal(r.success, true); assert.match(r.output, /6/)
})
test('dependent and parallel tools; structured failure returned', async () => {
  const r = await executeCode({ code: "const a = await tools.first({n: 4}); const b = await tools.second({v: a.output}); const both = await Promise.all([tools.first({n:1}), tools.first({n:2})]); const bad = await tools.fail({}); return [b.output, both.length, bad.success];", callTool: call })
  assert.equal(r.success, true); assert.match(r.output, /got:5/)
})
test('recursive execute_code is denied', async () => {
  const r = await executeCode({ code: "return await tools.call('execute_code', {});", callTool: call })
  assert.equal(r.success, true); assert.match(r.output, /Recursive Code Mode/)
})
test('infinite loop respects interrupt timeout', async () => {
  const r = await executeCode({ code: 'while (true) {}', callTool: call, timeoutMs: 100 })
  assert.equal(r.success, false); assert.match(r.error, /timed out/i)
})
test('abort is honored', async () => {
  const controller = new AbortController(); setTimeout(() => controller.abort(), 30)
  const r = await executeCode({ code: "await tools.wait({}); return 'done';", callTool: async () => new Promise(resolve => setTimeout(() => resolve({success:true, output:'ok'}), 300)), signal: controller.signal, timeoutMs: 3000 })
  assert.equal(r.success, false); assert.match(r.error, /abort/i)
})
test('Node host globals stay unavailable while fetch is provided', async () => {
  const r = await executeCode({ code: "return [typeof process, typeof require, typeof fetch, typeof Buffer];", callTool: call })
  assert.equal(r.success, true); assert.deepEqual(JSON.parse(r.output.trim()), ['undefined', 'undefined', 'function', 'undefined'])
})
test('artifacts are scoped by chat and require chatId', () => {
  const store = new EphemeralArtifactStore()
  const id = store.save('chat-a', { secret: 'x' })
  assert.deepEqual(store.load('chat-a', id), { secret: 'x' }); assert.equal(store.load('chat-b', id), undefined)
  assert.throws(() => store.save('', 1), /chatId/)
})
test('artifact API works inside guest', async () => {
  const r = await executeCode({ chatId: 'chat', artifacts: new EphemeralArtifactStore(), callTool: call, code: "const id = await artifacts.save({n: 7}); return await artifacts.load(id);" })
  assert.equal(r.success, true); assert.match(r.output, /7/)
})
test('long host call does not consume the script time budget', async () => {
  // Бюджет CPU гостя отдельно от абсолютного лимита wall-clock.
  const r = await executeCode({
    code: "const a = await tools.slow({}); return 'ok:' + a.success;",
    callTool: async () => new Promise(resolve => setTimeout(() => resolve({ success: true, output: 'slow done' }), 300)),
    timeoutMs: 100,
    wallTimeoutMs: 1000,
  })
  assert.equal(r.success, true); assert.match(r.output, /ok:true/)
})
test('a hung host call hits the absolute wall-clock limit and aborts its signal', async () => {
  let sawAbort = false
  const r = await executeCode({
    code: "await tools.never({}); return 'should not finish';",
    callTool: (_name, _args, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => { sawAbort = true; resolve({ success: false, output: '', error: 'aborted' }) }, { once: true })
    }),
    timeoutMs: 10_000,
    wallTimeoutMs: 80,
  })
  assert.equal(r.success, false)
  assert.match(r.error, /wall-clock limit/i)
  assert.equal(sawAbort, true)
})
test('a TypeScript batch can wait beyond its ordinary wall limit for MCP', async () => {
  const result = await executeCode({
    code: "const first = await tools.call('mcp__fixture__analyze', {}); return (await tools.call('mcp__fixture__summarize', { text: first.output })).output;",
    callTool: async (name, args) => {
      if (name.endsWith('__analyze')) {
        await new Promise(resolve => setTimeout(resolve, 180))
        return { success: true, output: 'raw' }
      }
      return { success: true, output: 'summary of ' + args.text }
    },
    wallTimeoutMs: 100,
    mcpWaitBudgetMs: 1000,
  })
  assert.equal(result.success, true)
  assert.equal(result.output, 'summary of raw')
})
test('MCP waiting is bounded and interrupted on expiry', async () => {
  let nestedSignal
  const result = await executeCode({
    code: "return await tools.call('mcp__fixture__never', {});",
    callTool: (_name, _args, signal) => {
      nestedSignal = signal
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({ success: false, output: '' }), { once: true }))
    },
    wallTimeoutMs: 100,
    mcpWaitBudgetMs: 50,
  })
  assert.match(result.error, /wall-clock limit/i)
  assert.equal(nestedSignal?.aborted, true)
})
test('returning early cancels any started tool the script did not await', async () => {
  let nestedSignal
  const result = await executeCode({
    code: "tools.call('mcp__fixture__never', {}); await tools.first({}); return 'done';",
    callTool: (name, _args, signal) => {
      if (name === 'first') return { success: true, output: '' }
      nestedSignal = signal
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({ success: false, output: '' }), { once: true }))
    },
  })
  assert.equal(result.output, 'done')
  assert.equal(nestedSignal?.aborted, true)
})
test('failed nested tool output preserves the error text in its trace', async () => {
  const r = await executeCode({
    code: "await tools.fail({}); return 'done';",
    callTool: async () => ({ success: false, output: '', error: 'blocked by approval' }),
  })
  assert.equal(r.success, true)
  assert.equal(r.trace?.[0]?.status, 'failure')
  assert.equal(r.trace?.[0]?.result, 'blocked by approval')
})
test('denied nested call is returned to the guest instead of aborting the program', async () => {
  const r = await executeCode({
    code: "const denied = await tools.write_file({ path: 'x' }); const next = await tools.read_file({ path: 'y' }); return [denied.success, String(denied.error || '').includes('Rejected'), next.success];",
    callTool: async name => name === 'write_file'
      ? { success: false, output: 'Rejected by the user', error: 'Rejected by the user' }
      : { success: true, output: 'file body' },
  })
  assert.equal(r.success, true); assert.match(r.output, /false,true,true/)
})
test('Agent blocks execute_code recursion and checks availability against the live schema registry', () => {
  const source = readFileSync('src/core/agent/Agent.ts', 'utf8')
  assert.match(source, /toolName === 'execute_code' \|\| !permittedByName \|\| phaseBlocked/)
  // Живой activeSchemas, а не устаревший снимок раунда (иначе request_access внутри скрипта не работает).
  assert.match(source, /activeSchemas\.find\(s => s\.function\.name === toolName\)/)
  // Выполненный тул определяется строго по internalResult.success === false, без regex по тексту файла.
  assert.match(source, /const failed = internalResult\.success === false/)
  assert.ok(!source.includes('internalResult.success === false || /(?:Action blocked'))
  // §orchestration — фазовый allowlist проверяется и для вложенных вызовов.
  assert.match(source, /orchestration && !isToolAllowedInPhase\(orchestration\.phase, toolName\)/)
})
test('ToolChain shows execute_code calls in the collapsed card and arguments/results after opening', () => {
  const source = readFileSync('src/renderer/src/components/ui/ToolChain/ToolChain.tsx', 'utf8')
  assert.ok(source.includes('function CodeModeSummary'))
  // Трейс берётся с шага результата, а до его прихода — с шага вызова
  // (живой трейс agent:code_trace), иначе во время выполнения карточка пуста.
  assert.ok(source.includes('iter.result?.codeMode ?? iter.call.codeMode'))
  assert.match(source, /<CodeModeSummary trace=\{codeMode\.trace\}/)
  assert.ok(source.includes('codeTraceArgs(entry.args)'))
  assert.ok(source.includes('result={{ content: entry.result, success:'))
  assert.ok(source.includes('title="Скрипт TypeScript"'))
})
test('code mode streams nested tool trace while the script runs', () => {
  const codeMode = readFileSync('src/core/codeMode/index.ts', 'utf8')
  // Запись появляется со status:'running' ДО ответа тула, затем апсертится.
  assert.ok(codeMode.includes("status: 'running'"))
  assert.match(codeMode, /emitTrace\(traceEntry\)/)
  const agent = readFileSync('src/core/agent/Agent.ts', 'utf8')
  assert.match(agent, /onTrace: entry => \{/)
  const hook = readFileSync('src/renderer/src/hooks/useToolProgress.ts', 'utf8')
  assert.ok(hook.includes("window.syntee.on('agent:code_trace'"))
})
test('onTrace fires running first and final status with the same id', async () => {
  const seen = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  const promise = executeCode({
    code: "const r = await tools.slow({}); return r.output;",
    callTool: async () => {
      await gate
      return { success: true, output: 'ok' }
    },
    onTrace: entry => seen.push({ id: entry.id, status: entry.status, result: entry.result }),
  })
  // Дать гостю дойти до вызова тула (он ждёт gate).
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(seen.length, 1)
  assert.equal(seen[0].status, 'running')
  assert.ok(seen[0].id)
  release()
  const r = await promise
  assert.equal(r.success, true)
  assert.equal(seen.length, 2)
  assert.equal(seen[1].id, seen[0].id)
  assert.equal(seen[1].status, 'success')
  assert.equal(seen[1].result, 'ok')
})
test('live agent:step preserves execute_code trace in ToolStep', () => {
  const source = readFileSync('src/renderer/src/hooks/useToolProgress.ts', 'utf8')
  assert.match(source, /codeMode\?: \{ code: string; trace\?: Array/)
  assert.match(source, /codeMode: step\.codeMode/)
})
test('Agent does not abort the script when a nested call is blocked', () => {
  const source = readFileSync('src/core/agent/Agent.ts', 'utf8')
  assert.ok(!source.includes('if (blocked) codeAbort.abort()'), 'blocked nested call must not kill the script')
  assert.ok(!source.includes("codeModeEnabled"), 'execute_code must not be gated by a global setting')
})

test('parallel tool bursts are queued without failing any call', async () => {
  let active = 0, peak = 0
  const r = await executeCode({
    code: 'const out = await Promise.all(Array.from({ length: 45 }, (_, i) => tools.first({ n: i }))); return out.map(x => Number(x.output)).reduce((a, b) => a + b, 0);',
    callTool: async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 8))
      active--
      return { success: true, output: '1' }
    },
  })
  assert.equal(r.success, true)
  assert.equal(r.output.trim(), '45')
  assert.ok(peak <= 32, `peak concurrency ${peak} exceeded queue capacity`)
})

test('long run_command-style waits extend wall budget like MCP instead of killing the script', async () => {
  const r = await executeCode({
    code: "await tools.call('run_command', { command: 'slow' }); return 'survived';",
    callTool: async () => { await new Promise(resolve => setTimeout(resolve, 160)); return { success: true, output: 'ok' } },
    wallTimeoutMs: 80,
    mcpWaitBudgetMs: 2000,
  })
  assert.equal(r.success, true)
  assert.equal(r.output.trim(), 'survived')
})

test('oversized tool output is retained via saveResult with a working result_id instead of an error', async () => {
  const saved = new Map()
  const r = await executeCode({
    code: "const res = await tools.big({}); return [res.success, !!res.result_id, res.truncated, res.output.length];",
    callTool: async () => ({ success: true, output: 'X'.repeat(450_000) }),
    saveResult: (_name, text) => {
      const resultId = `r_${saved.size}`
      saved.set(resultId, text)
      return { resultId, readWith: 'read_mcp_result' }
    },
  })
  assert.equal(r.success, true)
  assert.match(r.output.trim(), /true,true,true,/)
  assert.equal([...saved.values()][0].length, 450_000)
})

test('fetch() works inside the guest via fetchUrl and parses JSON responses', async () => {
  const r = await executeCode({
    code: "const res = await fetch('https://api.example.test/items', { method: 'POST', body: '{\"x\":2}' }); const data = await res.json(); return [res.status, res.ok, data.value];",
    callTool: call,
    fetchUrl: async req => ({
      success: true,
      output: JSON.stringify({ ok: true, status: 200, statusText: 'OK', url: req.url, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: req.method === 'POST' ? 42 : 0 }), bytes: 12, truncated: false }),
    }),
  })
  assert.equal(r.success, true)
  assert.match(r.output, /200,true,42/)
})

test('fetchHttp performs real HTTP requests, returns non-2xx with ok:false and rejects invalid schemes', async () => {
  const http = require('node:http')
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      if (req.url === '/missing') { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ method: req.method, body }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const { fetchHttp } = require('../src/core/codeMode/httpFetch.ts')
    const okRes = await fetchHttp({ url: `http://127.0.0.1:${port}/api`, method: 'POST', body: 'hello' })
    assert.equal(okRes.success, true)
    assert.deepEqual(JSON.parse(okRes.output).body ? JSON.parse(JSON.parse(okRes.output).body) : null, { method: 'POST', body: 'hello' })
    const nfRes = await fetchHttp({ url: `http://127.0.0.1:${port}/missing` })
    assert.equal(nfRes.success, true, 'HTTP 404 is a completed response, not a broken fetch')
    assert.equal(JSON.parse(nfRes.output).status, 404)
    const badScheme = await fetchHttp({ url: 'file:///etc/passwd' })
    assert.equal(badScheme.success, false)
    assert.equal(badScheme.errorCode, 'INVALID_URL')
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

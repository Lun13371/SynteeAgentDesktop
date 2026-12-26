const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ts = require('typescript')

const root = path.resolve(__dirname, '..', 'src/core/tools/diagnostics')

function makeLoader(overrides = {}) {
  const cache = new Map()
  function load(file) {
    file = path.resolve(file)
    if (cache.has(file)) return cache.get(file).exports
    const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
    }).outputText
    const mod = { exports: {} }
    cache.set(file, mod)
    const req = id => {
      const key = `${file}::${id}`
      if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key]
      if (Object.prototype.hasOwnProperty.call(overrides, id)) return overrides[id]
      if (['path', 'fs', 'fs/promises', 'os', 'async_hooks', 'child_process', 'util', 'crypto'].includes(id)) return require(id)
      if (id.startsWith('.')) {
        const base = path.resolve(path.dirname(file), id)
        const target = fs.existsSync(base + '.ts') ? base + '.ts' : base + '/index.ts'
        return load(target)
      }
      return require(id)
    }
    new Function('require', 'module', 'exports', '__filename', '__dirname', js)(req, mod, mod.exports, file, path.dirname(file))
    return mod.exports
  }
  return load
}

function meta(overrides = {}) {
  return {
    status: 'clean', reportId: 'diag_test', scope: 'project', errors: 0, warnings: 0,
    newCount: 0, resolvedCount: 0, existingCount: 0, requestedFiles: 0, checkedFiles: 0,
    failedChecks: 0, complete: true, baseline: false, ...overrides,
  }
}

async function testReport() {
  const load = makeLoader()
  const { buildReport, recordKey } = load(path.join(root, 'formatter.ts'))
  const groupEntries = load(path.join(root, 'grouping.ts')).groupEntries

  const cwd = process.cwd()
  const entry = { file: path.join(cwd, 'src/a.ts'), line: 3, col: 7, severity: 'error', message: 'Type X is not assignable', source: 'tsc', code: 'TS2322' }

  const clean = buildReport({
    status: 'clean', meta: meta(), checks: [{ label: 'tsc (.)', provider: 'typescript', root: cwd, status: 'clean', entries: 0, executesProjectCode: false }],
    failures: [], notes: [], entries: [], totalEntries: 0, hiddenExisting: 0, newKeys: new Set(),
    coverage: [], cwd, scope: 'project', budget: 8000, includeFrames: false, groups: [],
  })
  assert.match(clean.header.join('\n'), /Diagnostics: CLEAN/, 'clean status must be explicit')

  const finding = buildReport({
    status: 'findings', meta: meta({ status: 'findings', errors: 1 }),
    checks: [{ label: 'tsc (.)', provider: 'typescript', root: cwd, status: 'findings', entries: 1, executesProjectCode: false }],
    failures: [], notes: [], entries: [entry], totalEntries: 1, hiddenExisting: 0,
    newKeys: new Set([recordKey(entry, cwd)]), coverage: [], cwd, scope: 'project', budget: 8000,
    includeFrames: false, groups: groupEntries([entry], null, cwd),
  })
  assert.match(finding.records[0], /^NEW \[tsc\] ERROR src\/a\.ts:3:7 TS2322 — /, 'new findings are marked NEW with code and location')

  const partial = buildReport({
    status: 'partial', meta: meta({ status: 'partial', complete: false, failedChecks: 1 }), checks: [], failures: ['json (.): unparsed'],
    notes: [], entries: [], totalEntries: 0, hiddenExisting: 4, newKeys: new Set(), coverage: [], cwd, scope: 'project',
    budget: 8000, includeFrames: false, groups: [],
  })
  const partialText = partial.header.join('\n')
  assert.match(partialText, /PARTIAL — cannot claim the project is clean/, 'partial must never look clean')
  assert.match(partialText, /Hidden: 4 finding\(s\) not shown/, 'hidden findings are counted')
  assert.match(partialText, /DIAGNOSTICS FAILURE: json \(\.\): unparsed/, 'failures are shown as failures')

  // Группировка: три одинаковых кода → одна первопричина в шапке.
  const repeated = Array.from({ length: 3 }, (_, i) => ({ ...entry, file: path.join(cwd, `src/f${i}.ts`), message: "Module has no exported member 'ChatMessage'" }))
  const grouped = buildReport({
    status: 'findings', meta: meta({ status: 'findings', errors: 3 }), checks: [], failures: [], notes: [],
    entries: repeated, totalEntries: 3, hiddenExisting: 0, newKeys: new Set(), coverage: [], cwd, scope: 'project',
    budget: 8000, includeFrames: false, groups: groupEntries(repeated, null, cwd),
  })
  assert.match(grouped.header.join('\n'), /Root causes \(1 group\(s\)\)/, 'repeated codes collapse into a root cause')
  assert.match(grouped.header.join('\n'), /TS2322 ×3 in 3 file\(s\)/)
}

async function testReports() {
  const load = makeLoader()
  const reports = load(path.join(root, 'reports.ts'))
  const report = {
    id: reports.newReportId(), createdAt: Date.now(), header: ['Diagnostics: FINDINGS'], records: ['r1', 'r2', 'r3', 'r4'],
    meta: meta({ status: 'findings', errors: 4 }),
  }
  reports.storeReport(report)
  const stored = reports.readReport(report.id)
  assert.equal(stored.records.length, 4, 'report survives for paging')
  const page1 = reports.renderPage(stored, 0, 2, 10000)
  assert.deepEqual(page1.slice(1), ['r1', 'r2', `Showing records 1-2 of 4. Continue: get_diagnostics with report_id=${report.id}, offset=2.`])
  const page2 = reports.renderPage(stored, 2, 2, 10000)
  assert.deepEqual(page2.slice(1), ['r3', 'r4'])
  const budgeted = reports.renderPage(stored, 0, 4, 30)
  assert.match(budgeted.join('\n'), /Showing records 1-1 of 4/, 'budget stops paging before the cap')
}

async function testCoverage() {
  const load = makeLoader()
  const coverage = load(path.join(root, 'coverage.ts'))

  assert.equal(coverage.classifyCheck({ failed: false, output: [], results: [] }, { entries: [] }), 'clean', 'static check with no findings is clean')
  assert.equal(coverage.classifyCheck({ failed: false, output: [], results: [{ exitCode: 1, parsedCount: 2 }] }, { entries: [{}, {}] }), 'findings', 'nonzero exit with parsed findings is not a failure')
  assert.equal(coverage.classifyCheck({ failed: false, output: ['raw'], results: [{ exitCode: 2 }] }, { entries: [] }), 'unparsed', 'nonzero exit without parsed findings is unparsed, not clean')
  assert.equal(coverage.classifyCheck({ failed: true, output: [], results: [{ failed: true, exitCode: 9009 }] }, { entries: [] }), 'failed', 'missing tool is failed')
  assert.equal(coverage.classifyCheck({ failed: false, output: [], results: [{ exitCode: null, timedOut: true }] }, { entries: [] }), 'timeout', 'timeout is distinct')
  assert.equal(coverage.classifyCheck({ failed: false, output: [], results: [] }, { entries: [], unavailable: true }), 'unavailable', 'provider-declared unavailability')

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-cov-'))
  try {
    const present = path.join(temp, 'ok.ts')
    const missing = path.join(temp, 'gone.ts')
    const skippedFile = path.join(temp, 'tsconfig.json')
    fs.writeFileSync(present, '')
    fs.writeFileSync(skippedFile, '{}')
    const provider = { name: 'typescript', detect: () => true, run: async () => ({ entries: [] }) }
    const tasks = [
      { root: temp, provider, status: 'clean', result: { entries: [] }, targets: [present] },
      { root: temp, provider: { ...provider, name: 'json' }, status: 'clean', result: { entries: [], skippedFiles: [{ file: skippedFile, reason: 'TypeScript config (JSONC)' }] }, targets: [skippedFile] },
    ]
    const result = coverage.resolveCoverage([present, skippedFile, missing], tasks, file => fs.existsSync(file))
    assert.equal(result.find(r => r.file === present).checked, true, 'target handed to a working provider is covered')
    assert.equal(result.find(r => r.file === skippedFile).checked, false, 'a file the provider skipped is not covered')
    assert.match(result.find(r => r.file === skippedFile).reason, /TypeScript config/)
    assert.equal(result.find(r => r.file === missing).checked, false)
    assert.equal(result.find(r => r.file === missing).reason, 'file not found')
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

async function testSnapshot() {
  const load = makeLoader()
  const snapshot = load(path.join(root, 'snapshot.ts'))
  const cwd = process.cwd()
  const e = { file: path.join(cwd, 'a.ts'), line: 10, severity: 'error', message: 'boom', source: 'tsc', code: 'TS1' }
  const moved = { ...e, line: 99 }
  assert.equal(snapshot.entryKey(e, cwd), snapshot.entryKey(moved, cwd), 'line shifts do not create a false new error')
  const keys = snapshot.entryKeys([e, { ...e, line: 2 }], cwd)
  assert.notEqual(keys[0], keys[1], 'duplicate findings stay distinguishable')
  const delta = snapshot.diffKeys(['a', 'b', 'c'], ['b', 'c', 'd'])
  assert.deepEqual([...delta.added], ['d'])
  assert.deepEqual([...delta.removed], ['a'])
  assert.equal(delta.existing.size, 2)
}

async function testJsonProvider() {
  const load = makeLoader()
  const { jsonProvider } = load(path.join(root, 'providers/json.ts'))
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-json-'))
  try {
    const plain = path.join(temp, 'plain.json')
    fs.writeFileSync(plain, '{"a": 1}')
    const broken = path.join(temp, 'broken.json')
    fs.writeFileSync(broken, '{"a": }')
    const tsconfig = path.join(temp, 'tsconfig.json')
    fs.writeFileSync(tsconfig, '{ "compilerOptions": { "strict": true } }')
    const vscodeDir = path.join(temp, '.vscode')
    fs.mkdirSync(vscodeDir)
    const vscode = path.join(vscodeDir, 'settings.json')
    fs.writeFileSync(vscode, '{\n  // comment\n  "editor.tabSize": 2,\n}')

    const all = await jsonProvider.run(temp, [plain, broken, tsconfig, vscode])
    assert.equal(all.entries.length, 1, 'only the truly broken JSON is reported')
    assert.equal(all.entries[0].file, broken)
    assert(all.checkedFiles.includes(plain))
    assert(vscode.startsWith(temp) && !all.entries.some(e => e.file === vscode), 'JSONC in .vscode is parsed with comments and trailing commas')
    assert(!all.checkedFiles.includes(tsconfig), 'tsconfig is not claimed as checked by the JSON provider')
    assert.equal(all.skippedFiles.find(s => s.file === tsconfig).reason.includes('TypeScript config'), true)
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

async function testCssProvider() {
  const load = makeLoader()
  const { checkCssStructure, cssProvider } = load(path.join(root, 'providers/css.ts'))
  const good = checkCssStructure('.a { content: "}"; /* } */ }\n', 'a.css')
  assert.equal(good.length, 0, 'braces inside strings/comments are ignored')
  const bad = checkCssStructure('.a { color: red;\n', 'a.css')
  assert.equal(bad.length, 1)
  assert.equal(bad[0].source, 'css')
  assert.match(bad[0].message, /unclosed '\{'/)
  const mismatched = checkCssStructure('.a { color: red; ) }\n', 'a.css')
  assert.equal(mismatched.length, 2, 'wrong closer is reported and the stray brace after it too')
  assert.match(mismatched[0].message, /does not match/)
  assert.match(mismatched[1].message, /without a matching opening bracket/)
  const scss = checkCssStructure('// } comment\n.a { color: red; }\n', 'a.scss')
  assert.equal(scss.length, 0, 'scss line comments are skipped')
  const url = checkCssStructure('.a { background: url(//cdn/x.png); }\n', 'a.css')
  assert.equal(url.length, 0, 'slashes inside url() are not a comment')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-css-'))
  try {
    const file = path.join(temp, 'broken.css')
    fs.writeFileSync(file, '.a { color: red;\n')
    const result = await cssProvider.run(temp, ['broken.css'])
    assert.equal(result.entries.length, 1)
    assert.deepEqual(result.checkedFiles, [file])
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

async function testRunner() {
  const load = makeLoader()
  const runner = load(path.join(root, 'runner.ts'))
  assert.equal(await runner.isCommandAvailable('diagnostics-command-that-does-not-exist-xyz', process.cwd()), false)
  const command = process.platform === 'win32' ? 'exit /b 7' : 'exit 7'
  const failed = await runner.runDiagnosticCommand(command, process.cwd())
  assert.equal(failed.exitCode, 7)
  assert.equal(failed.failed, false, 'ordinary tool exit codes are distinct from infrastructure failure')
  assert.equal(await runner.isCommandAvailable(process.platform === 'win32' ? 'cmd /c exit 0' : 'node --version'), true)
  const source = fs.readFileSync(path.join(root, 'runner.ts'), 'utf8')
  assert.match(source, /npx --no-install/, 'runner must never auto-install probes')
  assert.ok(source.includes("process.env.SystemRoot || 'C:\\\\Windows'"), 'Windows shell must have a SystemRoot fallback')
  assert.match(source, /signal: trace\.signal/, 'cancelled runs must abort child processes')
}

async function testIndex() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-index-'))
  const calls = [], active = { n: 0, max: 0 }, state = { trace: null }
  const provider = (name, marker, extensions, run) => ({
    name, extensions,
    detect(dir) { return fs.existsSync(path.join(dir, marker)) },
    async run(...args) { return run(...args) }
  })
  const mocks = [
    provider('python', 'backend.marker', ['.py'], async (dir, files) => {
      calls.push(['python', dir, files]); active.n++; active.max = Math.max(active.max, active.n)
      await new Promise(r => setTimeout(r, 20)); active.n--
      return { entries: [{ file: '', line: 0, severity: 'error', message: 'global', source: 'python' }] }
    }),
    provider('typescript', 'frontend.marker', ['.ts'], async (dir, files) => {
      calls.push(['typescript', dir, files]); active.n++; active.max = Math.max(active.max, active.n)
      await new Promise(r => setTimeout(r, 10)); active.n--
      return { entries: [{ file: 'src/app.ts', line: 1, severity: 'error', message: 'frontend', source: 'tsc', code: 'TS2322' }] }
    }),
    provider('json', '.github', ['.json'], async (dir, files) => {
      calls.push(['json', dir, files]);
      await new Promise(r => setTimeout(r, 5))
      return { entries: [] }
    }),
    provider('trace', 'trace.marker', ['.trace'], async () => {
      state.trace.results.push({ exitCode: 9 })
      state.trace.failed = true
      state.trace.output.push('unparsed failure')
      return { entries: [] }
    })
  ]
  // The index's custom transpile-loader seam replaces the provider registry and runner.
  const runnerMock = {
    withDiagnosticCommandTrace(trace, fn) { state.trace = trace; return fn() },
    async runDiagnosticCommand() { state.trace.results.push({ exitCode: 9 }); state.trace.failed = true; state.trace.output.push('unparsed failure') }
  }
  const providersMock = { DIAGNOSTIC_PROVIDERS: mocks }
  const indexFile = path.join(root, 'index.ts')
  const load = makeLoader({ [`${indexFile}::./providers`]: providersMock, [`${indexFile}::./runner`]: runnerMock })
  try {
    const backend = path.join(temp, 'backend'), frontend = path.join(temp, 'frontend')
    fs.mkdirSync(path.join(backend, 'nested'), { recursive: true }); fs.mkdirSync(path.join(frontend, 'src', 'nested'), { recursive: true })
    fs.writeFileSync(path.join(backend, 'backend.marker'), ''); fs.writeFileSync(path.join(backend, 'nested', 'service.py'), '')
    fs.writeFileSync(path.join(frontend, 'frontend.marker'), ''); fs.writeFileSync(path.join(frontend, 'src', 'app.ts'), '')
    fs.writeFileSync(path.join(frontend, 'src', 'nested', 'frontend.marker'), ''); fs.writeFileSync(path.join(frontend, 'src', 'nested', 'other.ts'), '')
    fs.writeFileSync(path.join(frontend, 'junk.txt'), '')
    fs.mkdirSync(path.join(temp, '.github', 'workflows'), { recursive: true }); fs.writeFileSync(path.join(temp, '.github', 'workflows', 'config.json'), '{}')
    fs.writeFileSync(path.join(temp, 'trace.marker'), ''); fs.writeFileSync(path.join(temp, 'x.trace'), '')
    const { getDiagnostics } = load(indexFile)
    const result = await getDiagnostics(temp)
    assert.equal(result.success, true)
    assert.match(result.output, /PARTIAL/, 'a crashed check makes the pass partial')
    assert.match(result.output, /unparsed failure/)
    assert.match(result.output, /DIAGNOSTICS FAILURE: trace/, 'failed check is named')
    assert.equal(result.diagnostic.status, 'partial', 'structured status is exposed for UI/task summary')
    assert.equal(result.diagnostic.complete, false)
    assert.equal(calls.filter(c => c[0] === 'python').length, 1)
    assert.equal(calls.filter(c => c[0] === 'typescript').length, 2, 'both frontend configs must run')
    assert.equal(calls.find(c => c[0] === 'python')[2], undefined, 'project providers receive no unrelated file list')
    assert.ok(calls.filter(c => c[0] === 'typescript').every(c => c[2] === undefined), 'frontend project checks receive no unrelated file list')
    assert.ok(calls.find(c => c[0] === 'json')[2].some(f => f.includes('.github')))
    assert.ok(calls.every(c => !c[2] || c[2].every(f => !f.endsWith('junk.txt'))), 'unrelated files must not be passed')
    assert.equal(calls.filter(c => c[0] === 'python').length, 1, 'nested backend marker must not duplicate parent run')
    assert.ok(active.max <= 4, 'diagnostic execution must be bounded')
    assert.ok(calls.find(c => c[0] === 'python'), 'nested provider marker must be detected')
    assert.ok(result.output.includes('global'), 'global file="" entries must be retained')

    // Пагинация по report_id не перезапускает проверки.
    const before = calls.length
    const paged = await getDiagnostics(temp, undefined, { report_id: result.diagnostic.reportId, limit: 1 })
    assert.equal(calls.length, before, 'paging must not re-run any checker')
    assert.match(paged.output, /Showing records 1-1 of/, 'paged output reports the slice')
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

async function testExplicitCoverageFlow() {
  // Файл, который провайдер пропустил, не должен давать COMPLETE.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-explicit-'))
  const indexFile = path.join(root, 'index.ts')
  const provider = {
    name: 'skipper', match: f => f.endsWith('.skip'), static: true,
    detect: () => true,
    async run(dir, files) {
      return { entries: [], checkedFiles: [], skippedFiles: (files || []).map(f => ({ file: path.resolve(dir, f), reason: 'not supported by this provider' })) }
    },
  }
  const load = makeLoader({
    [`${indexFile}::./providers`]: { DIAGNOSTIC_PROVIDERS: [provider] },
    [`${indexFile}::./runner`]: { withDiagnosticCommandTrace: (_t, fn) => fn() },
  })
  try {
    const target = path.join(temp, 'thing.skip')
    fs.writeFileSync(target, '')
    const { getDiagnostics } = load(indexFile)
    const result = await getDiagnostics(temp, ['thing.skip'])
    assert.equal(result.diagnostic.status, 'partial', 'a skipped file is not a clean pass')
    assert.equal(result.diagnostic.checkedFiles, 0)
    assert.equal(result.diagnostic.requestedFiles, 1)
    assert.match(result.output, /Unchecked files \(1\)/, 'unchecked files are listed')
    assert.match(result.output, /SKIP thing\.skip — not supported by this provider/)

    const missing = await getDiagnostics(temp, ['nope.skip'])
    assert.match(missing.output, /requested file not found/, 'missing files are reported, not silently clean')
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

async function testElectronIpcProvider() {
  const load = makeLoader()
  const { electronIpcProvider, stripComments } = load(path.join(root, 'providers/electronIpc.ts'))
  // Комментарий с примером вызова не должен становиться находкой.
  const stripped = stripComments("// ipcRenderer.invoke('x')\nconst a = 'ipcRenderer.invoke(\"y\")'\n/* ipcMain.handle('z') */")
  assert(!stripped.includes("invoke('x')"), 'line comments are stripped')
  assert(!stripped.includes("handle('z')"), 'block comments are stripped')
  assert(stripped.includes('"y"'), 'string literals survive comment stripping')

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-ipc-'))
  try {
    fs.writeFileSync(path.join(temp, 'package.json'), JSON.stringify({ name: 'x', devDependencies: { electron: '39.0.0' } }))
    fs.mkdirSync(path.join(temp, 'src', 'main'), { recursive: true })
    fs.mkdirSync(path.join(temp, 'src', 'preload'), { recursive: true })
    fs.writeFileSync(path.join(temp, 'src', 'main', 'ipc.ts'), [
      "export const IPC_EVENTS = { NOTIFY: 'notify:action' }",
      "ipcMain.on(IPC_EVENTS.NOTIFY, () => {})",
      "ipcMain.handle('chat:send', () => {})",
      "// ipcMain.handle('ghost:comment', () => {})",
    ].join('\n'))
    fs.writeFileSync(path.join(temp, 'src', 'preload', 'index.ts'), [
      "ipcRenderer.send('notify:action', {})",
      "ipcRenderer.invoke('chat:send', {})",
      "ipcRenderer.invoke('agent:run', {})",
      "// ipcRenderer.invoke('ghost:comment')",
    ].join('\n'))
    assert.equal(electronIpcProvider.detect(temp), true)
    const result = await electronIpcProvider.run(temp)
    const channels = result.entries.map(e => e.message)
    assert.equal(result.entries.length, 1, 'only the truly unhandled channel is reported')
    assert.match(channels[0], /"agent:run"/)
    assert.match(result.note, /channel constant\(s\) resolved/)
    assert(!channels.some(m => m.includes('notify:action')), 'constant-registered channel is resolved, not reported')
    assert(!channels.some(m => m.includes('ghost:comment')), 'commented-out channels are ignored')
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

async function testReadOnlyPolicy() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-ro-'))
  const indexFile = path.join(root, 'index.ts')
  const builder = {
    name: 'builder', extensions: ['.bld'], executesProjectCode: true,
    detect: () => true,
    async run() { return { entries: [] } },
  }
  const loader = makeLoader({
    [`${indexFile}::./providers`]: { DIAGNOSTIC_PROVIDERS: [builder] },
    [`${indexFile}::./runner`]: { withDiagnosticCommandTrace: (_t, fn) => fn() },
  })
  try {
    fs.writeFileSync(path.join(temp, 'app.bld'), '')
    const { getDiagnostics } = loader(indexFile)
    const allowed = await getDiagnostics(temp, ['app.bld'])
    assert.equal(allowed.diagnostic.status, 'clean', 'normal run executes the build-based check')
    const readOnly = await getDiagnostics(temp, ['app.bld'], { allowProjectExecution: false })
    assert.equal(readOnly.diagnostic.status, 'partial', 'skipped build check is not a clean pass')
    assert.equal(readOnly.diagnostic.complete, false)
    assert.match(readOnly.output, /read-only mode/, 'reason is stated')
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

async function testFramesAndAffectedScope() {
  const load = makeLoader()
  const { buildReport, recordKey } = load(path.join(root, 'formatter.ts'))

  // Фрагмент кода вокруг новой ошибки.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-frames-'))
  try {
    const source = path.join(temp, 'app.ts')
    fs.writeFileSync(source, 'const a = 1\nconst b: number = "oops"\nconst c = 3\n')
    const entry = { file: source, line: 2, col: 7, severity: 'error', message: 'Type string is not assignable', source: 'tsc', code: 'TS2322' }
    const report = buildReport({
      status: 'findings', meta: meta({ status: 'findings', errors: 1 }), checks: [], failures: [], notes: [],
      entries: [entry], totalEntries: 1, hiddenExisting: 0, newKeys: new Set([recordKey(entry, temp)]),
      coverage: [], cwd: temp, scope: 'files', budget: 8000, includeFrames: true, groups: [],
    })
    const frame = report.records[1]
    assert.ok(frame, 'new error gets a code frame')
    assert.match(frame, />  ?2 \| const b: number = "oops"/, 'frame marks the offending line')
    assert.match(frame, /\^/, 'frame prints a caret at the column')
    const existing = buildReport({
      status: 'findings', meta: meta({ status: 'findings', errors: 1 }), checks: [], failures: [], notes: [],
      entries: [entry], totalEntries: 1, hiddenExisting: 0, newKeys: new Set(), coverage: [], cwd: temp,
      scope: 'files', budget: 8000, includeFrames: true, groups: [],
    })
    assert.equal(existing.records.length, 1, 'pre-existing errors do not get a frame')
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }

  // mode=affected: в выдаче остаются только затронутые файлы.
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-affected-'))
  const indexFile = path.join(root, 'index.ts')
  const provider = {
    name: 'mockts', extensions: ['.ts'], detect: () => true,
    async run() {
      return {
        entries: [
          { file: 'a.ts', line: 1, severity: 'error', message: 'in seed', source: 'tsc', code: 'TS1' },
          { file: 'b.ts', line: 1, severity: 'error', message: 'in dependent', source: 'tsc', code: 'TS2' },
          { file: 'c.ts', line: 1, severity: 'error', message: 'unrelated', source: 'tsc', code: 'TS3' },
        ],
      }
    },
  }
  const loader = makeLoader({
    [`${indexFile}::./providers`]: { DIAGNOSTIC_PROVIDERS: [provider] },
    [`${indexFile}::./runner`]: { withDiagnosticCommandTrace: (_t, fn) => fn() },
  })
  try {
    for (const name of ['a.ts', 'b.ts', 'c.ts']) fs.writeFileSync(path.join(workdir, name), 'export {}\n')
    let askedFor = null
    const { getDiagnostics } = loader(indexFile)
    const result = await getDiagnostics(workdir, ['a.ts'], {
      mode: 'affected', max_chars: 6000,
      resolveAffected: async (seeds) => { askedFor = seeds; return ['b.ts'] },
    })
    assert.ok(askedFor && askedFor.some(p => p.endsWith('a.ts')), 'seeds are project-relative candidates')
    assert.match(result.output, /in seed/)
    assert.match(result.output, /in dependent/)
    assert(!result.output.includes('in unrelated'), 'findings in unrelated files are hidden')
    assert.match(result.output, /Hidden: 1 finding\(s\) not shown/, 'hidden findings are counted')
    assert.match(result.output, /affected scope: 2 file\(s\)/)
  } finally { fs.rmSync(workdir, { recursive: true, force: true }) }
}

;(async () => {
  await testReport(); await testReports(); await testCoverage(); await testSnapshot()
  await testJsonProvider(); await testCssProvider(); await testElectronIpcProvider(); await testReadOnlyPolicy()
  await testFramesAndAffectedScope()
  await testRunner(); await testIndex(); await testExplicitCoverageFlow()
  if (process.argv.includes('--smoke')) {
    const repo = path.resolve(__dirname, '..')
    const { getDiagnostics } = makeLoader()(path.join(root, 'index.ts'))
    const result = await getDiagnostics(repo, [
      'src/core/tools/diagnostics/index.ts', 'src/core/tools/diagnostics/runner.ts',
      'src/core/tools/diagnostics/formatter.ts', 'src/core/tools/diagnostics/providers/go.ts',
      'src/core/tools/diagnostics/providers/python.ts', 'src/core/tools/diagnostics/providers/typescript.ts',
      'src/core/agent/toolDispatcher.ts', 'src/shared/toolSchemas/command.ts',
    ], { max_chars: 10000 })
    assert.equal(result.success, true)
    assert(!result.output.includes('[json-parse]'), 'TypeScript files must not reach JSON provider')
    console.log(result.output)

    // Реальные сценарии, которые раньше давали ложный COMPLETE.
    const tsconfig = await getDiagnostics(repo, ['tsconfig.json'], { max_chars: 2000 })
    assert.equal(tsconfig.diagnostic.checkedFiles, 1, 'tsconfig.json is actually validated now')
    assert.match(tsconfig.output, /tsconfig /, 'tsconfig provider ran')

    const missing = await getDiagnostics(repo, ['tsconfig.__diagnostics_probe__.json'], { max_chars: 2000 })
    assert.equal(missing.diagnostic.status, 'partial', 'a missing requested file is not a clean pass')
    assert.equal(missing.diagnostic.checkedFiles, 0)

    const css = await getDiagnostics(repo, ['src/renderer/src/components/ui/ChatMinimap/ChatMinimap.css'], { max_chars: 2000 })
    assert.equal(css.diagnostic.checkedFiles, 1, 'CSS files have a provider now')
    assert.match(css.output, /css /)

    const paged = await getDiagnostics(repo, undefined, { report_id: tsconfig.diagnostic.reportId, limit: 1 })
    assert.match(paged.output, /Diagnostics: /, 'report_id serves the stored report')
  }
  console.log('diagnostics core regression: PASS')
})().catch(error => { console.error(error); process.exitCode = 1 })

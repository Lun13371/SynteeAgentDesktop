/* global require, __dirname, process */
/* eslint-disable @typescript-eslint/no-require-imports -- Exercise the real command wrapper with a child process. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { exec } = require('node:child_process')
const { readFileSync, realpathSync } = require('node:fs')
const { resolve } = require('node:path')
const { promisify } = require('node:util')
const ts = require('typescript')

const commandFile = resolve(__dirname, '../src/core/tools/command.ts')
const source = readFileSync(commandFile, 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const bindings = {}
new Function('require', 'exports', js)(
  name => name === './_shared' ? { execAsync: promisify(exec), stripAnsi: text => String(text).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '') } : require(name),
  bindings,
)
const { runCommand } = bindings

for (const shell of process.platform === 'win32' ? ['powershell', 'cmd'] : ['bash']) {
  test(`${shell} retains the real command status and the working directory`, async () => {
    const cwd = realpathSync(resolve(__dirname, '..'))
    const failed = await runCommand('node -e "process.exit(7)"', cwd, shell, 10)
    assert.equal(failed.success, false, failed.output)
    assert.match(failed.output, /^\[exit: 7\]/)
    assert.equal(realpathSync(failed.cwd), cwd)

    const passed = await runCommand('node -e "process.exit(0)"', cwd, shell, 10)
    assert.equal(passed.success, true, passed.output)
    assert.equal(realpathSync(passed.cwd), cwd)
    // CLIXML-прогресс PowerShell («Подготовка модулей…») — шум, не часть вывода.
    assert.ok(!passed.output.includes('CLIXML'), passed.output)
    assert.ok(!passed.output.includes('S="progress"'), passed.output)
  })
}

if (process.platform === 'win32') {
  test('powershell: stderr of a native command does not turn exit 0 into a failure', async () => {
    // PS 5.1: native-вывод в stderr при перенаправлении (2>&1, пайп) делает $?
    // false даже при коде выхода 0 — раньше это давало [exit: 1] и красный
    // крестик на успешной команде.
    const cwd = realpathSync(resolve(__dirname, '..'))
    const res = await runCommand(`node -e "console.error('warn'); process.exit(0)" 2>&1 | Out-String`, cwd, 'powershell', 20)
    assert.equal(res.success, true, res.output)
    assert.match(res.output, /^\[exit: 0\]/)
  })

  test('powershell: a failing cmdlet still reports a failure', async () => {
    const cwd = realpathSync(resolve(__dirname, '..'))
    const res = await runCommand('Get-Item "C:\\__syntee_missing_path__"', cwd, 'powershell', 20)
    assert.equal(res.success, false, res.output)
    assert.match(res.output, /^\[exit: 1\]/)
  })

  test('powershell: warnings survive CLIXML unwrapping', async () => {
    const cwd = realpathSync(resolve(__dirname, '..'))
    const res = await runCommand('Write-Warning "test warning"', cwd, 'powershell', 20)
    assert.equal(res.success, true, res.output)
    assert.match(res.output, /test warning/)
    assert.ok(!res.output.includes('<Objs'), res.output)
  })

  test('run_command keeps the middle of large output intact (no 800+2000 head/tail cut)', async () => {
    const cwd = realpathSync(resolve(__dirname, '..'))
    const res = await runCommand(`node -e "process.stdout.write('P'.repeat(15000) + 'MIDDLE_ANCHOR' + 'T'.repeat(15000))"`, cwd, process.platform === 'win32' ? 'powershell' : 'bash', 20)
    assert.equal(res.success, true, res.output)
    assert.ok(res.output.includes('MIDDLE_ANCHOR'), 'middle of 30KB output must survive runCommand')
    assert.ok(res.output.length > 30_000)
  })

  test('powershell: a literal CLIXML mention in output is not rewritten', async () => {
    // Лог/документация/сообщение коммита может упоминать этот шум — такой
    // текст не должен приниматься за CLIXML и переписываться.
    const cwd = realpathSync(resolve(__dirname, '..'))
    const res = await runCommand('Write-Output "docs: #< CLIXML and <Objs> sample"', cwd, 'powershell', 20)
    assert.equal(res.success, true, res.output)
    assert.match(res.output, /#< CLIXML/)
    assert.match(res.output, /<Objs>/)
  })
}

// com/bridge — запуск PowerShell-скриптов (COM-автоматизация Office).
//
// Скрипт пишется в {pluginDir}/cache/*.ps1 и запускается файлом: юникод в
// аргументах командной строки ненадёжен, а файл — надёжен. BOM обязателен:
// PowerShell 5.1 без BOM читает .ps1 как cp1251.
//
// Кодировка вывода: раньше PowerShell печатал ошибки в OEM-кодировке консоли,
// а Node декодировал их как UTF-8 — сообщения Word приходили «ERR: ०.».
// Теперь: (1) принудительно UTF-8 на выходе, (2) результат возвращается
// одной строкой OT_RESULT <base64(UTF8 JSON)> — её нельзя испортить
// кодировкой консоли.

const path = require('path')
const state = require('../../state')

const PS_UTF8_PRELUDE = [
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
].join('\n')

const PS_HELPERS = [
  'function Out-Result($obj) {',
  '  $json = $obj | ConvertTo-Json -Compress -Depth 6',
  "  Write-Output ('OT_RESULT ' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json)))",
  '}',
  'function Emit-Fail($stage, $err) {',
  "  $msg = ''; $inner = ''; $h = ''",
  "  try { $msg = [string]$err.Exception.Message } catch { $msg = [string]$err }",
  "  try { if ($err.Exception.InnerException) { $inner = [string]$err.Exception.InnerException.Message } } catch {}",
  "  try { $h = ('0x{0:X8}' -f $err.Exception.HResult) } catch {}",
  '  Out-Result @{ success = $false; stage = [string]$stage; message = $msg; inner = $inner; hresult = $h }',
  '}',
].join('\n')

/** Экранирование одинарных кавычек PS-строки. */
function q(s) {
  return String(s).replace(/'/g, "''")
}

/**
 * Запускает PS-скрипт. Возвращает { stdout, stderr, code }.
 * Прелюдия с UTF-8 и помощниками Out-Result/Emit-Fail добавляется сама.
 */
async function runPs(script, { timeoutMs = 60000 } = {}) {
  const api = state.api
  const dir = path.join(api.pluginDir, 'cache')
  await api.fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, 'com-' + Date.now() + '.ps1')
  const fullScript = '\uFEFF' + PS_UTF8_PRELUDE + '\n' + PS_HELPERS + '\n' + script
  await api.fs.writeFile(file, fullScript)

  const cmd = 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + file + '"'
  let r
  try {
    r = await api.process.exec(cmd, { timeoutMs })
  } finally {
    try { await api.fs.delete(file) } catch { /* ignore */ }
  }
  const out = { stdout: String((r && r.stdout) || ''), stderr: String((r && r.stderr) || ''), code: (r && r.code) || 0 }
  out.result = parseResult(out)
  return out
}

/** Разбор OT_RESULT (base64 JSON) с откатом на старый формат OK / ERR: … */
function parseResult(r) {
  const out = String((r && r.stdout) || '')
  const line = out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('OT_RESULT '))
  if (line) {
    try {
      const json = Buffer.from(line.trim().slice('OT_RESULT '.length), 'base64').toString('utf8')
      return JSON.parse(json)
    } catch { /* fall through на legacy */ }
  }
  if (/(^|\r?\n)OK(:|\r?$)/m.test(out)) return { success: true }
  const err = /ERR:\s*([^\r\n]*)/.exec(out)
  if (err) return { success: false, message: err[1].trim() }
  return null
}

function formatError(label, r, res) {
  const msg = res && res.message
    ? res.message
    : (String((r && r.stderr) || '').trim() || String((r && r.stdout) || '').trim() || ('код ' + ((r && r.code) || 0)))
  const parts = [label + ': ' + (msg || 'неизвестная ошибка')]
  if (res && res.stage && res.stage !== 'run') parts.push('этап: ' + res.stage)
  if (res && res.inner) parts.push('подробности: ' + res.inner)
  if (res && res.hresult) parts.push('HRESULT ' + res.hresult)
  return new Error(parts.join(' | '))
}

/** Проверяет результат PS-скрипта, бросает понятную Error при провале. */
function assertOk(r, label) {
  const res = r && r.result !== undefined ? r.result : parseResult(r)
  if (res && res.success) return r
  if (r && r.code === 0 && res === null) {
    // скрипт ничего не напечатал — считаем ошибкой (раньше падало по отсутствию OK)
    throw formatError(label, r, null)
  }
  throw formatError(label, r, res)
}

module.exports = { runPs, assertOk, parseResult, formatError, q, PS_UTF8_PRELUDE, PS_HELPERS }

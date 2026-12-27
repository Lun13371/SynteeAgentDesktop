// com/word — сценарии Word.Application через PowerShell COM.
//
// Общий исполнитель (wordScript) делает одинаково для ВСЕХ операций:
//   • DisplayAlerts = 0 и Visible = $false (никаких диалогов и окон);
//   • try/catch вокруг каждого этапа (create / open / run) с понятным
//     сообщением «этап» — агент видит, на что именно ругнулся Word;
//   • finally: документ закрывается, Quit(0), ReleaseComObject, GC —
//     после ошибки не остаётся висящий WINWORD.EXE;
//   • подчистка сирот: убиваются ТОЛЬКО невидимые процессы Word
//     (без главного окна), появившиеся после старта этого скрипта.
//     Открытые пользователем документы не затрагиваются.

const { runPs, assertOk, q } = require('./bridge')

/**
 * Собрать PS-скрипт работы с Word.
 * @param {object} o { path, visible, readOnly, keepOpen, body:[lines], result:'PS-expr', timeoutMs }
 */
function buildWordScript(o) {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "$path = '" + q(o.path) + "'",
    ...(o.vars || []),
    '$beforeWord = @(Get-Process WINWORD -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })',
    '$word = $null',
    '$doc = $null',
    "$stage = 'start'",
    '$ok = $true',
    '$keepOpen = $' + (o.keepOpen ? 'true' : 'false'),
    'try {',
    "  $stage = 'create'",
    '  $word = New-Object -ComObject Word.Application',
    '  $word.Visible = $' + (o.visible ? 'true' : 'false'),
    '  $word.DisplayAlerts = 0',
    "  $stage = 'open'",
    '  $doc = $word.Documents.Open($path, $false, $' + (o.readOnly ? 'true' : 'false') + ')',
    "  $stage = 'run'",
    ...(o.body || []).map((l) => '  ' + l),
    '  Out-Result (' + (o.result || '@{ success = $true }') + ')',
    '} catch {',
    '  $ok = $false',
    '  Emit-Fail $stage $_',
    '} finally {',
    '  if ((-not $keepOpen) -or (-not $ok)) {',
    '    try { if ($doc -ne $null) { try { $doc.Close(0) } catch {} } } catch {}',
    '    try { if ($word -ne $null) { try { $word.Quit(0) } catch {} } } catch {}',
    '    try { if ($doc -ne $null) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($doc) } } catch {}',
    '    try { if ($word -ne $null) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) } } catch {}',
    '    try { $doc = $null; $word = $null; [GC]::Collect(); [GC]::WaitForPendingFinalizers() } catch {}',
    '    try {',
    '      foreach ($p in @(Get-Process WINWORD -ErrorAction SilentlyContinue)) {',
    '        if ($beforeWord -notcontains $p.Id) {',
    '          if ([string]::IsNullOrEmpty($p.MainWindowTitle)) { try { $p.Kill() } catch {} }',
    '        }',
    '      }',
    '    } catch {}',
    '  }',
    '}',
    'if (-not $ok) { exit 1 }',
  ]
  return lines.join('\n')
}

async function runWord(o, timeoutMs, label) {
  const r = await runPs(buildWordScript(o), { timeoutMs: timeoutMs || 120000 })
  assertOk(r, label)
  return r
}

/** Открыть документ в видимом Word (окно остаётся у пользователя). */
async function openDoc(filePath) {
  await runWord({ path: filePath, visible: true, keepOpen: true, body: [], result: '@{ success = $true }' }, 30000, 'Word COM open')
  return true
}

/** Быстрый тест: Word может открыть документ? (для валидации результата) */
async function probe(filePath) {
  const r = await runWord({ path: filePath, readOnly: true, body: [], result: '@{ success = $true }' }, 60000, 'Word не смог открыть документ')
  return !!(r.result && r.result.success)
}

/** Экспорт .docx → .pdf (ExportAsFixedFormat, формат 17 = PDF). */
async function exportPdf(srcPath, outPath) {
  const vars = ["$out = '" + q(outPath) + "'"]
  await runWord({
    path: srcPath,
    readOnly: true,
    vars,
    body: ['$doc.ExportAsFixedFormat($out, 17)'],
    result: '@{ success = $true; out = $out }',
  }, 120000, 'Word PDF export')
  return outPath
}

/** Обновить все поля (TOC, PAGE, DATE, нумерация, ссылки) и сохранить. */
async function updateFields(srcPath) {
  await runWord({
    path: srcPath,
    body: [
      '$doc.Fields.Update() | Out-Null',
      'foreach ($sec in $doc.Sections) {',
      '  foreach ($hdr in $sec.Headers) { try { $hdr.Range.Fields.Update() | Out-Null } catch {} }',
      '  foreach ($ftr in $sec.Footers) { try { $ftr.Range.Fields.Update() | Out-Null } catch {} }',
      '}',
      '$doc.Save()',
    ],
  }, 120000, 'Word update fields')
  return true
}

/** Сохранить документ в другом формате (SaveAs2). Format: 0=doc, 12=docx, 17=pdf, 8=html, 2=txt, 7=rtf */
async function saveAs(srcPath, outPath, format) {
  const vars = ["$out = '" + q(outPath) + "'", '$fmt = ' + Number(format)]
  await runWord({
    path: srcPath,
    readOnly: true,
    vars,
    body: ['$doc.SaveAs2($out, $fmt)'],
    result: '@{ success = $true; out = $out }',
  }, 120000, 'Word SaveAs')
  return outPath
}

/** Поиск/замена во всём документе (включая колонтитулы/сноски). */
async function findReplace(srcPath, find, replace, matchCase, wholeWord) {
  const vars = [
    "$find = '" + q(find) + "'",
    "$replace = '" + q(replace == null ? '' : replace) + "'",
    '$mc = $' + (matchCase ? 'true' : 'false'),
    '$ww = $' + (wholeWord ? 'true' : 'false'),
  ]
  const r = await runWord({
    path: srcPath,
    vars,
    body: [
      '$range = $doc.Content',
      '$range.Find.ClearFormatting()',
      '$range.Find.Replacement.ClearFormatting()',
      '$range.Find.Text = $find',
      '$range.Find.Replacement.Text = $replace',
      '$range.Find.MatchCase = $mc',
      '$range.Find.MatchWholeWord = $ww',
      '$range.Find.Forward = $true',
      '$range.Find.Wrap = 1',
      '$done = $range.Find.Execute($find, $mc, $ww, $false, $false, $false, $true, 1, $false, $replace, 2)',
      '$doc.Save()',
    ],
    result: '@{ success = $true; replaced = [bool]$done }',
  }, 120000, 'Word find/replace')
  const res = r.result || {}
  return res.replaced ? 'замена выполнена' : 'совпадений не найдено'
}

/** Принять все отслеживаемые изменения и сохранить. */
async function acceptChanges(srcPath) {
  await runWord({
    path: srcPath,
    body: ['if ($doc.Revisions.Count -gt 0) { $doc.AcceptAllRevisions() }', '$doc.Save()'],
  }, 120000, 'Word accept changes')
  return true
}

/** Отклонить все отслеживаемые изменения и сохранить. */
async function rejectChanges(srcPath) {
  await runWord({
    path: srcPath,
    body: ['if ($doc.Revisions.Count -gt 0) { $doc.RejectAllRevisions() }', '$doc.Save()'],
  }, 120000, 'Word reject changes')
  return true
}

module.exports = { openDoc, probe, exportPdf, updateFields, saveAs, findReplace, acceptChanges, rejectChanges, buildWordScript }

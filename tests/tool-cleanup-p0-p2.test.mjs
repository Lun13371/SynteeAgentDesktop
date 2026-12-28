/**
 * Сжатие инструментов: P0–P2 аудита (июль-2026).
 *
 * Покрывает:
 *  • P0-3 — light-очистка/откат не стирают индекс прошлых резюме;
 *  • P0-4 — smart-трим хвоста не режет защищённые результаты;
 *  • P0-5/P0-6 — архив пишется до замены результатов, без «пустых» отчётов;
 *  • P1-8…P1-13 — глобальный поиск повторов, дедуп по содержимому,
 *    объединение покрытий чтения, частичная чистка read_files, пути;
 *  • P1-14 — адаптивная защита свежих ходов;
 *  • P1-15 — пакетная экономия мелких повторов;
 *  • P1-16 — одинаковая AI-копия результата при пересборке истории;
 *  • P2-25/26 — длинные диалоги и идемпотентность повторного прохода.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')

const loadCache = new Map()
function loadModule(rel) {
  const norm = path.normalize(rel).replace(/\\/g, '/')
  if (loadCache.has(norm)) return loadCache.get(norm)
  const source = fs.readFileSync(path.join(root, norm), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  const requireShim = (spec) => {
    if (spec === 'fs' || spec === 'node:fs') return fs
    if (spec === 'path' || spec === 'node:path') return path
    const resolved = path.join(path.dirname(norm), spec).replace(/\\/g, '/')
    if (resolved.endsWith('tokens/usageTracker')) {
      return {
        estimateTokens: t => Math.ceil((t ?? '').length / 4),
        estimateTokensCalibrated: t => Math.ceil((t ?? '').length / 4),
      }
    }
    if (resolved.endsWith('context/contextManager')) {
      // Та же формула обрезки, что в оригинале (нужна политике P1-16).
      return {
        truncateToolResult: (output, maxChars) => {
          if (output.length <= maxChars) return output
          const half = Math.floor(maxChars / 2)
          const head = output.slice(0, half)
          const tail = output.slice(-Math.floor(half * 0.3))
          const removed = output.length - half - Math.floor(half * 0.3)
          return `${head}\n\n...[обрезано ${removed} симв, показано начало и конец]...\n\n${tail}`
        },
      }
    }
    return loadModule(resolved.endsWith('.ts') ? resolved : resolved + '.ts')
  }
  vm.runInNewContext(js, { module, exports: module.exports, require: requireShim })
  loadCache.set(norm, module.exports)
  return module.exports
}

const janitorMod = loadModule('src/core/context/janitor.ts')
const compressorMod = loadModule('src/core/context/historyCompressor.ts')
const { Janitor } = janitorMod
const { projectRequestHistory } = compressorMod
const { buildContextHistory } = loadModule('src/main/ipc/chatContextHelpers.ts')

const SETTINGS = {
  enabled: true, janitorEnabled: true, janitorScanInterval: 8,
  janitorTailSteps: 10, janitorMinSavingsTokens: 0,
}

// ── Фикстуры ────────────────────────────────────────────────────────────────

function readResult(p, from, to, total, lineChars = 60) {
  const body = Array.from({ length: to - from + 1 }, (_, i) => `${from + i}|${'x'.repeat(lineChars)}`).join('\n')
  return `[File: ${p} | Lines ${from}-${to} of ${total}]\n${body}`
}

function msg(id, steps) {
  return { id, chatId: 'c', role: 'assistant', content: '', createdAt: 0, isPinned: 0, toolSteps: steps }
}

function callStep(i, name, args) {
  return { id: `cs${i}`, type: 'tool_call', toolName: name, toolArgs: args, content: '', timestamp: 0, callId: `call${i}` }
}

function resultStep(i, content, extra = {}) {
  return { id: `rs${i}`, type: 'tool_result', content, timestamp: 0, callId: `call${i}`, ...extra }
}

function projectStored(rows, { minSavingsTokens = 0, tailKeep = 1 } = {}) {
  const raw = buildContextHistory(rows)
  return projectRequestHistory(raw, { ...SETTINGS, janitorMinSavingsTokens: minSavingsTokens, janitorTailSteps: tailKeep })
}

function toolResult(messages, callId) {
  return messages.find(message => message.role === 'tool' && message.tool_call_id === callId)
}

function isCollapsed(messages, callId) {
  return toolResult(messages, callId)?.janitorCollapsed === true
}

const searchOutput = (tag) => `[search_code: 30 matches in 2 files]\n${Array.from({ length: 40 }, (_, i) => `● src/f${i}.ts\n  > ${i}: ${tag} ${'y'.repeat(50)}`).join('\n')}`

// ── P1-8/P1-9: глобальный поиск повторов ────────────────────────────────────

test('P1-9: повтор находится и тогда, когда между вызовами была команда или правка', () => {
  const args = { pattern: 'needle' }
  const out = searchOutput('alpha')
  const rows = [
    msg('m1', [callStep(1, 'search_code', args), resultStep(1, out)]),
    msg('m2', [callStep(2, 'run_command', { command: 'git status' }), resultStep(2, 'clean\n' + 'z'.repeat(1300))]),
    msg('m3', [callStep(3, 'edit_file', { path: 'C:/p/other.ts' }), resultStep(3, 'Updated 1 line')]),
    msg('m4', [callStep(4, 'search_code', args), resultStep(4, out)]),
    msg('m5', [callStep(5, 'update_todo', {}), resultStep(5, 'ok')]),
  ]
  const plans = projectStored(rows, { tailKeep: 1 })
  // Раньше индекс повторов сбрасывался на каждой команде/правке — старое
  // чтение оставалось в контексте навсегда.
  assert.equal(isCollapsed(plans, 'call1'), true, 'повтор через run_command/edit_file должен сворачиваться')
  assert.equal(toolResult(plans, 'call1').content.includes('тот же результат сохранён ниже'), true)
  assert.equal(isCollapsed(plans, 'call4'), false, 'свежий результат — источник правды')
})

test('P1-9: разные результаты одного вызова не склеиваются даже без мутаций', () => {
  const args = { pattern: 'changing' }
  const rows = [
    msg('m1', [callStep(1, 'search_code', args), resultStep(1, searchOutput('one'))]),
    msg('m2', [callStep(2, 'search_code', args), resultStep(2, searchOutput('two'))]),
  ]
  const plans = projectStored(rows, { tailKeep: 1 })
  assert.equal(isCollapsed(plans, 'call1'), false)
})

// ── P1-10: дедуп по содержимому ─────────────────────────────────────────────

test('P1-10: тот же результат с другими аргументами сворачивается как дубликат', () => {
  const out = searchOutput('same')
  const rows = [
    msg('m1', [callStep(1, 'search_code', { pattern: 'first' }), resultStep(1, out)]),
    msg('m2', [callStep(2, 'search_code', { pattern: 'second' }), resultStep(2, out)]),
    msg('m3', [callStep(3, 'update_todo', {}), resultStep(3, 'ok')]),
  ]
  const plans = projectStored(rows, { tailKeep: 1 })
  assert.equal(isCollapsed(plans, 'call1'), true)
  assert.match(toolResult(plans, 'call1').content, /тот же результат/i)
  assert.equal(isCollapsed(plans, 'call2'), false)
})

// ── P1-11: объединение покрытий чтения ──────────────────────────────────────

test('P1-11: старое чтение покрывается НЕСКОЛЬКИМИ новыми диапазонами', () => {
  const p = 'C:/__p1__/union.ts'
  const rows = [
    msg('m1', [callStep(1, 'read_file', { path: p }), resultStep(1, readResult(p, 1, 400, 400))]),
    msg('m2', [callStep(2, 'read_file', { path: p }), resultStep(2, readResult(p, 1, 200, 400))]),
    msg('m3', [callStep(3, 'read_file', { path: p }), resultStep(3, readResult(p, 201, 400, 400))]),
  ]
  const plans = projectStored(rows, { tailKeep: 1 })
  assert.equal(isCollapsed(plans, 'call1'), true, '1–400 покрыто чтениями 1–200 и 201–400')
  const collapsed = toolResult(plans, 'call1')
  assert.match(collapsed.content, /перекрыт свежим чтением/)
  assert.equal(isCollapsed(plans, 'call2'), false)
})

test('P1-11: несогласованные версии файла не объединяются в покрытие', () => {
  const p = 'C:/__p1__/conflict.ts'
  const v1 = readResult(p, 1, 200, 400)
  const v2 = readResult(p, 201, 400, 400).replace('250|', '250|CHANGED ')
  const rows = [
    msg('m1', [callStep(1, 'read_file', { path: p }), resultStep(1, readResult(p, 1, 400, 400))]),
    msg('m2', [callStep(2, 'read_file', { path: p }), resultStep(2, v1)]),
    msg('m3', [callStep(3, 'read_file', { path: p }), resultStep(3, v2)]),
  ]
  const plans = projectStored(rows, { tailKeep: 1 })
  // Строка 250 в старом чтении не совпадает с v2 → покрытия нет.
  assert.equal(isCollapsed(plans, 'call1'), false)
})

test('P1-13: относительный и абсолютный путь — один файл', () => {
  const abs = 'C:/Projects/SynteeHelper/src/core/agent/Agent.ts'
  const rel = 'src/core/agent/Agent.ts'
  const body = Array.from({ length: 120 }, (_, i) => `${i + 1}|${'z'.repeat(60)}`).join('\n')
  const absoluteRead = `[File: ${abs} | Lines 1-120 of 120]\n${body}`
  const relativeBatch = `=== ${rel} | 120 lines ===\n${body}`
  const rows = [
    msg('m1', [callStep(1, 'read_file', { path: abs }), resultStep(1, absoluteRead)]),
    msg('m2', [callStep(2, 'read_files', { paths: [rel] }), resultStep(2, relativeBatch)]),
  ]
  const plans = projectStored(rows, { tailKeep: 1 })
  assert.equal(isCollapsed(plans, 'call1'), true, 'тот же файл в другой форме пути всё равно перечитан')
})

// ── P1-12: частичная чистка read_files ──────────────────────────────────────

test('P1-12: у пакетного чтения сворачивается только перечитанный файл', () => {
  const a = 'C:/__p1__/batch-a.ts'
  const b = 'C:/__p1__/batch-b.ts'
  const rowsA = Array.from({ length: 20 }, (_, i) => `${i + 1}|${'a'.repeat(70)}`).join('\n')
  const rowsB = Array.from({ length: 250 }, (_, i) => `${i + 1}|${'b'.repeat(70)}`).join('\n')
  const batch = `=== ${a} | 20 lines ===\n${rowsA}\n=== ${b} | 300 lines ===\n${rowsB}\n...[shown 250 of 300 lines | use read_file with offset to continue]`
  const rows = [
    msg('m1', [callStep(1, 'read_files', { paths: [a, b] }), resultStep(1, batch)]),
    // Перечитывание того же файла: содержимое строк совпадает с секцией пакета.
    msg('m2', [callStep(2, 'read_file', { path: a }), resultStep(2, `[File: ${a} | Lines 1-20 of 20]\n${rowsA}`)]),
    msg('m3', [callStep(3, 'update_todo', {}), resultStep(3, 'ok')]),
  ]
  const plans = projectStored(rows, { tailKeep: 1 })
  assert.equal(isCollapsed(plans, 'call1'), true)
  const content = toolResult(plans, 'call1').content
  assert.match(content, /очищен частично/)
  assert.match(content, /batch-a\.ts/, 'перечитанный файл заменён ссылкой')
  assert.match(content, /перекрыт|Те же строки сохранены|строки 1–20/, 'для a.ts есть указание на сохранённые строки')
  assert.match(content, /=== C:\/__p1__\/batch-b\.ts \| 300 lines ===/, 'непокрытая секция осталась дословно')
  assert.match(content, /b{40}/, 'содержимое b.ts не потеряно')
})

// ── P1-14: адаптивная защита свежих ходов ───────────────────────────────────

test('P1-14: последние ходы защищены, а дубли чуть старше — уже сворачиваются', () => {
  const out = searchOutput('tail')
  const args = { pattern: 'tail' }
  const messages = flatten(
    runMsg(1, 'search_code', args, out),
    runMsg(2, 'search_code', args, out),
    runMsg(3, 'search_code', { pattern: 'unique' }, searchOutput('other')),
    runMsg(4, 'run_command', { command: 'echo tail' }, 'tail\n' + 'q'.repeat(1400)),
  )
  const janitor = new Janitor(SETTINGS) // janitorTailSteps = 10
  const report = janitor.scan(messages, 8, 'deep', undefined)
  const applied = janitor.apply(messages, report)
  assert.equal(isCollapsed(applied, 'call1'), true, 'дубль вне двух последних ходов сворачивается')
  assert.equal(isCollapsed(applied, 'call2'), false, 'якорь остаётся дословным')
  assert.equal(isCollapsed(applied, 'call4'), false, 'свежий ход неприкосновенен')
})

// ── P1-15: пакетная экономия мелких повторов ────────────────────────────────

test('P1-15: много мелких одинаковых результатов сворачиваются пакетом', () => {
  const small = 'ok: build finished. ' + 'q'.repeat(300)
  assert.ok(small.length < 800 && small.length > 200)
  const messages = flatten(...Array.from({ length: 30 }, (_, i) =>
    runMsg(i + 1, 'fetch_page', { url: 'https://example.test/small' }, small)))
  const janitor = new Janitor(SETTINGS)
  const report = janitor.scan(messages, 8, 'deep')
  assert.ok(report.actions.length >= 10, `мелкие повторы должны сворачиваться пакетом (${report.actions.length})`)
  assert.ok(report.actions.every(action => action.kind === 'dedup_tool_call'))
})

test('P1-15: единичный мелкий повтор без суммарной экономии не трогается', () => {
  const small = 'done: ' + 'q'.repeat(210)
  const messages = flatten(
    runMsg(1, 'fetch_page', { url: 'https://example.test/tiny' }, small),
    runMsg(2, 'fetch_page', { url: 'https://example.test/tiny' }, small),
    runMsg(3, 'update_todo', {}, 'ok'),
  )
  const janitor = new Janitor({ ...SETTINGS, janitorTailSteps: 1 })
  const report = janitor.scan(messages, 8, 'deep')
  assert.equal(report.actions.length, 0)
})

// ── P2-25/26: длинный диалог и идемпотентность ──────────────────────────────

test('P2-25/26: длинный многоходовый диалог чистится один раз и дальше не меняется', () => {
  const rows = []
  let seq = 0
  for (let round = 1; round <= 40; round++) {
    const file = `C:/__p2__/file${round % 5}.ts`
    const page = readResult(file, 1, 200, 200)
    const step = () => {
      const i = ++seq
      return [callStep(i, 'read_file', { path: file }), resultStep(i, page)]
    }
    rows.push(msg(`r${round}a`, step()))
    if (round % 3 === 0) rows.push(msg(`r${round}b`, [callStep(++seq, 'search_code', { pattern: 'audit' }), resultStep(seq, searchOutput('audit'))]))
    if (round % 4 === 0) rows.push(msg(`r${round}c`, [callStep(++seq, 'run_command', { command: 'git status' }), resultStep(seq, 'clean\n' + 'w'.repeat(1200))]))
  }
  const raw = buildContextHistory(rows)
  const janitor = new Janitor(SETTINGS)
  const first = janitor.scan(raw, 8, 'deep')
  assert.ok(first.actions.length >= 20, `ожидалась заметная чистка, получено ${first.actions.length}`)
  const applied = janitor.apply(raw, first)
  const second = janitor.scan(applied, 16, 'deep')
  assert.equal(second.actions.length, 0, 'повторный проход по очищенной истории ничего не меняет')
  assert.ok(first.totalTokensSaved > 10_000, `экономия должна быть существенной (${first.totalTokensSaved})`)
})

// ── P0-4: smart-трим не режет защищённые результаты ────────────────────────

test('P0-4: trimTailToolResults пропускает janitorProtected/визуал/синтетику', () => {
  const src = read('src/core/context/contextManager.ts')
  assert.match(src, /if \(m\.janitorProtected \|\| m\.imagePaths\?\.length \|\| m\.synthesizedContent\) continue/)
  const guardIdx = src.indexOf('if (m.janitorProtected || m.imagePaths?.length || m.synthesizedContent) continue')
  const trimIdx = src.indexOf('next[i] = { ...m, content: truncateToolResult(m.content, TAIL_TOOL_CAP_CHARS) }')
  assert.ok(guardIdx > 0 && trimIdx > guardIdx, 'проверка защиты обязана стоять до обрезки')
})

// ── P0-3/P0-5/P0-6: персист состояния, архива и «пустых» отчётов ────────────

test('P0-3: saveAssistantState не стирает индекс прошлых резюме и сообщает об ошибке', () => {
  const { saveAssistantState, loadAssistantState } = loadModule('src/core/context/assistantState.ts')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-state-p0-'))
  try {
    const ok = saveAssistantState(temp, 'chat', {
      compactSummaries: [{ id: 'full:1', ts: 1, mode: 'full', text: 'резюме' }],
      janitorArchive: [],
    })
    assert.equal(ok, true, 'успешная запись возвращает true')
    // Обновление только архива (как в лёгкой очистке) не должно терять резюме.
    const ok2 = saveAssistantState(temp, 'chat', {
      janitorArchive: [{ id: 'jan-1-1', originalMessages: [{ role: 'tool', content: 'x' }], summary: 's', ts: 1 }],
    })
    assert.equal(ok2, true)
    const loaded = loadAssistantState(temp, 'chat')
    assert.equal(loaded.compactSummaries.length, 1, 'compactSummaries сохранились')
    assert.equal(loaded.janitorArchive.length, 1)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
  // Отказ записи (путь — существующий файл) → false, вызывающий отменит очистку.
  const blockerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-state-p0-b-'))
  try {
    const file = path.join(blockerDir, 'not-a-dir')
    fs.writeFileSync(file, 'x')
    assert.equal(saveAssistantState(file, 'chat', { janitorArchive: [] }), false)
  } finally {
    fs.rmSync(blockerDir, { recursive: true, force: true })
  }
})

test('P0-3: откат архива сохраняет compactSummaries', () => {
  const restore = read('src/main/ipc/chatCompactRestore.ts')
  const idx = restore.indexOf('janitorArchive: kept,')
  assert.ok(idx > 0)
  assert.match(restore.slice(idx, idx + 300), /compactSummaries: state\.compactSummaries \?\? \[\]/)
})

test('P0-5/P0-6: архив пишется до замены результатов; пустая очистка не отчитывается', () => {
  const light = read('src/main/ipc/chatCompactLight.ts')
  const archiveIdx = light.indexOf('const archiveSaved = saveAssistantState(')
  const txIdx = light.indexOf('const tx = db.transaction(')
  const saveMsgIdx = light.indexOf('saveMessage(divider)')
  assert.ok(archiveIdx > 0 && txIdx > archiveIdx, 'архив оригиналов пишется ДО транзакции')
  assert.ok(!light.includes('saveAssistantState(userDataPath, chatId, {\n      constitution: state?.constitution ?? [],\n      janitorArchive: mergeJanitorArchive(state?.janitorArchive, cleanup.archive),\n    })\n\n    // Кэш истории'), 'архив больше не пишется после коммита')
  assert.match(light, /if \(!archiveSaved\)/)
  assert.match(light, /countPersistedTrims\(cleanup\.messages, measured\.liveMessages\) === 0/)
  assert.match(light, /if \(trim\.count === 0\) return trim/, 'транзакция не ставит плашку без применённых правок')
  assert.ok(saveMsgIdx > 0)
  // Плашка получает число обработанных сообщений и разбивку (P2-21/22).
  assert.match(light, /scannedMessages: cleanup\.scannedMessages/)
  assert.match(light, /byKind: cleanup\.byKind/)
})

test('P2-21/22: у плашки очистки есть обработанные сообщения и разбивка', () => {
  const compaction = read('src/main/ipc/chatCompaction.ts')
  assert.match(compaction, /обработано \$\{opts\.scannedMessages\} сообщ\./)
  assert.match(compaction, /scannedMessages: opts\.scannedMessages/)
  assert.match(compaction, /byKind: opts\.byKind/)
})

test('P2-23: персист сжатия не переписывает originals/iterations, а хранит AI-проекцию отдельно', () => {
  const compaction = read('src/main/ipc/chatCompaction.ts')
  assert.doesNotMatch(compaction, /updateMessageToolSteps\(/)
  assert.doesNotMatch(compaction, /applyToolTrimToIterations\(clonedIterations, trimByCallId, keys\)/)
  assert.match(compaction, /saveToolProjection\(projection\)/)
  assert.match(compaction, /applyToolProjection\(/)
})

test('P0-6: шаги без callId получают синтетический id при персисте', () => {
  const { toolResultKeys, applyToolTrimToSteps } = loadCompactionModule()
  const steps = [
    { type: 'tool_call', toolName: 'read_file' },
    { type: 'tool_result', content: 'full' },
  ]
  const keys = toolResultKeys(steps)
  assert.equal(keys.length, 1)
  assert.equal(keys[0], 'call_1_0', 'та же нумерация, что у messageToContextMessages')
  const trim = new Map([[keys[0], 'stub']])
  assert.equal(applyToolTrimToSteps(steps, trim, keys), true)
  assert.equal(steps[1].content, 'stub')
})

// ── P1-16: одинаковая AI-копия результата ───────────────────────────────────

test('P1-16: пересборка истории применяет тот же потолок, что ран, и не портит БД', () => {
  const big = 'L'.repeat(20_000)
  const row = {
    id: 'row', chatId: 'c', role: 'assistant', content: '', createdAt: 0, isPinned: 0,
    toolSteps: [
      { type: 'tool_call', callId: 'c1', toolName: 'run_command', toolArgs: { command: 'ls' } },
      { type: 'tool_result', callId: 'c1', toolName: 'run_command', content: big },
      { type: 'tool_call', callId: 'c2', toolName: 'read_file', toolArgs: { path: 'C:/x.ts' } },
      { type: 'tool_result', callId: 'c2', toolName: 'read_file', content: big },
    ],
  }
  // run_command с собственной адаптивной политикой при пересборке истории НЕ режется
  // слепым потолком (иначе потеряется середина уже сохранённого вывода). Проверяем
  // на execute_code, который по-прежнему подчиняется toolMaxChars.
  const rowCmd = {
    ...row,
    toolSteps: [
      { type: 'tool_call', callId: 'c1', toolName: 'execute_code', toolArgs: { code: 'x' } },
      { type: 'tool_result', callId: 'c1', toolName: 'execute_code', content: big },
      { type: 'tool_call', callId: 'c2', toolName: 'read_file', toolArgs: { path: 'C:/x.ts' } },
      { type: 'tool_result', callId: 'c2', toolName: 'read_file', content: big },
    ],
  }
  const view = buildContextHistory([rowCmd], { toolTruncEnabled: true, toolMaxChars: 6000 })
  const command = view.find(m => m.role === 'tool' && m.tool_call_id === 'c1')
  const read = view.find(m => m.role === 'tool' && m.tool_call_id === 'c2')
  assert.ok(command.content.length < big.length, 'execute_code усечён до потолка')
  assert.equal(command.viewTruncated, true)
  const cmdView = buildContextHistory([row], { toolTruncEnabled: true, toolMaxChars: 6000 })
  assert.equal(cmdView.find(m => m.tool_call_id === 'c1').content, big, 'run_command не режется общим потолком 6000')
  assert.equal(read.content, big, 'read_file исключён из потолка')
  assert.equal(read.viewTruncated, undefined)
  // Без настроек (как в части стендов) история не меняется.
  const plain = buildContextHistory([row])
  assert.equal(plain.find(m => m.tool_call_id === 'c1').content, big)
})

test('P1-16: персист сжатия не пишет view-усечённый текст в БД', () => {
  const compaction = read('src/main/ipc/chatCompaction.ts')
  assert.match(compaction, /if \(cm\.viewTruncated && !cm\.janitorCollapsed\) continue/)
})

test('P1-16: список исключений политики совпадает со списком в Agent', () => {
  const policy = read('src/core/context/toolResultPolicy.ts')
  const agent = read('src/core/agent/Agent.ts')
  const names = ['search_code', 'get_file_outline', 'read_file', 'read_files', 'spawn_agent',
    'manage_chats', 'recall_context', 'get_diagnostics', 'fetch_page']
  for (const name of names) {
    assert.ok(policy.includes(`'${name}'`), `политика: нет ${name}`)
    assert.ok(agent.includes(`'${name}'`), `Agent: нет ${name}`)
  }
  assert.match(policy, /read_mcp_result/)
  assert.match(agent, /READ_MCP_RESULT/)
  for (const prefix of ['plugin__', 'mcp__']) {
    assert.ok(policy.includes(`'${prefix}'`), `политика: нет ${prefix}`)
    assert.ok(agent.includes(`'${prefix}'`), `Agent: нет ${prefix}`)
  }
  assert.match(policy, /DISCOVER_MCP_TOOLS/)
  assert.match(agent, /mcpDiscovery\.isDiscovery/)
})

test('P1-18: лимиты архива согласованы между janitor и assistantState', () => {
  const janitor = read('src/core/context/janitor.ts')
  const state = read('src/core/context/assistantState.ts')
  const limit = Number(/export const MAX_JANITOR_ARCHIVE_ENTRIES = (\d+)/.exec(janitor)[1])
  assert.equal(limit, 200)
  assert.match(state, new RegExp(`const MAX_ARCHIVE_ENTRIES = ${limit}\\b`))
})

test('P2-24: предпросмотр очистки кэшируется и сбрасывается с кэшем истории', () => {
  const preview = read('src/main/ipc/chatCompactPreview.ts')
  assert.match(preview, /onHistoryInvalidated\(chatId => \{ _previewCache\.delete\(chatId\) \}\)/)
  assert.match(preview, /if \(cached\) return cached/)
  const history = read('src/main/ipc/historyCache.ts')
  assert.match(history, /export function onHistoryInvalidated/)
})

test('P2-19: IPC предпросмотра и превью-подпись кнопки подключены', () => {
  const ipc = read('src/main/ipc/chat.ipc.ts')
  assert.match(ipc, /ipcMain\.handle\('chat:compactPreview'/)
  const preload = read('src/preload/index.ts')
  assert.match(preload, /compactPreview: \(chatId: string\) => ipcRenderer\.invoke\('chat:compactPreview'/)
  const page = read('src/renderer/src/pages/Chat/ChatPage.tsx')
  assert.match(page, /useCleanupPreview\(\{/)
  assert.match(page, /cleanupPreview=\{cleanupPreview\}/)
})

// ── P0 (аудит 2): сохранность оригиналов и честность доказательств ──────────

test('P0: усечённая AI-копия не считается доказательством дубликата', () => {
  // Два разных вывода команд: одинаковое начало и хвост, разная середина.
  // В AI-копии (per-tool потолок) они выглядят идентично — дедуп по такой
  // копии потерял бы уникальную середину.
  const head = 'start '.repeat(200)
  const tail = ' end'.repeat(200)
  const truncate = (text) => text.slice(0, 2400) + '\n\n...[обрезано]...\n\n' + text.slice(-720)
  const cmdTurn = (i, text) => [
    { role: 'assistant', content: '', tool_calls: [{ id: `call${i}`, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'npm run build' }) } }] },
    { role: 'tool', tool_call_id: `call${i}`, name: 'run_command', content: truncate(text), viewTruncated: true },
  ]
  const reads = Array.from({ length: 11 }, (_, i) => [
    { role: 'assistant', content: '', tool_calls: [{ id: `callR${i}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `C:/p/f${i}.ts` }) } }] },
    { role: 'tool', tool_call_id: `callR${i}`, name: 'read_file', content: readResult(`C:/p/f${i}.ts`, 1, 40, 40) },
  ]).flat()
  const history = [...cmdTurn(1, `${head} UNIQUE-A ${tail}`), ...cmdTurn(2, `${head} UNIQUE-B ${tail}`), ...reads]
  const out = projectRequestHistory(history, { ...SETTINGS, janitorMinSavingsTokens: 0, janitorTailSteps: 1 })
  const cmdResults = out.filter(m => m.role === 'tool' && m.name === 'run_command')
  assert.equal(cmdResults.length, 2)
  assert.ok(cmdResults.every(m => m.janitorCollapsed !== true), 'усечённые копии не сворачиваются как дубликаты')
})

test('P0: гидратация архива отдаёт приоритет записям с живыми ссылками', () => {
  const { Janitor, collectRecallRefs } = janitorMod
  const entries = Array.from({ length: 5 }, (_, i) => ({
    id: `jan-${i + 1}-1`,
    originalMessages: [{ role: 'tool', tool_call_id: `call${i}`, content: `original-${i}` }],
    summary: `[janitor] свёрнуто ${i} [recall:jan-${i + 1}-1]`,
    ts: i,
  }))
  const janitor = new Janitor(SETTINGS)
  janitor.hydrateArchive(entries, { keepIds: ['jan-1-1'] })
  const ids = janitor.getArchiveEntries().map(e => e.id)
  assert.equal(ids.length, 5)
  assert.equal(ids[0], 'jan-1-1', 'запись с живой ссылкой восстановлена первой')
  // Дальше — свежие записи: при упоре в бюджет старые уходят первыми.
  assert.equal(JSON.stringify(ids.slice(1)), JSON.stringify(['jan-5-1', 'jan-4-1', 'jan-3-1', 'jan-2-1']))

  const refs = collectRecallRefs([{ content: 'текст [recall:jan-7-9] и [recall:jan-8-9]' }, { content: 42 }])
  assert.equal(JSON.stringify([...refs].sort()), JSON.stringify(['jan-7-9', 'jan-8-9']))
})

test('P0: обрезка архива при персисте не выбрасывает записи с живыми [recall:id]', () => {
  const stateMod = loadModule('src/core/context/assistantState.ts')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-state-'))
  try {
    const entries = Array.from({ length: 260 }, (_, i) => ({
      id: `jan-${i + 1}-1`,
      originalMessages: [{ role: 'tool', tool_call_id: `call${i}`, content: `x${i}` }],
      summary: `[janitor] свёрнуто [recall:jan-${i + 1}-1]`,
      ts: i,
    }))
    // Живая ссылка — на САМУЮ СТАРУЮ запись (её обычный slice(-200) выбросил бы).
    assert.equal(stateMod.saveAssistantState(dir, 'chat-1', { janitorArchive: entries }, { keepIds: ['jan-1-1'] }), true)
    const saved = stateMod.loadAssistantState(dir, 'chat-1')
    const ids = saved.janitorArchive.map(e => e.id)
    assert.ok(ids.includes('jan-1-1'), 'запись с живой ссылкой сохранена')
    assert.ok(ids.includes('jan-260-1'), 'самые свежие записи сохранены')
    assert.ok(ids.length <= 200, `архив не разросся: ${ids.length}`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('P2: адаптивный порог минимальной экономии фоновой очистки', () => {
  const lightMod = loadModule('src/core/context/lightCompaction.ts')
  assert.equal(lightMod.adaptiveMinSavingsTokens(50_000), 1_000)
  assert.equal(lightMod.adaptiveMinSavingsTokens(150_000), 2_000)
  assert.equal(lightMod.adaptiveMinSavingsTokens(300_000), 4_000)
  assert.equal(lightMod.adaptiveMinSavingsTokens(500_000), 6_000)
  assert.equal(lightMod.adaptiveMinSavingsTokens(900_000), 8_000)
  // Пользовательский порог выше адаптивного — уважаем его.
  assert.equal(lightMod.adaptiveMinSavingsTokens(150_000, 9_000), 9_000)
  // Мусор на входе не ломает: нижняя граница.
  assert.equal(lightMod.adaptiveMinSavingsTokens(Number.NaN), 1_000)
})

test('P1: структурное резюме поиска сохраняет file:line', () => {
  const content = '[search_code: 42 matches in 3 files (regex, smart-case)]\n\n● src/app.ts (20 matches, showing 5)\n  > 10: foo\n  - 42: bar\n\n● src/lib/bar.ts\n  - 7: baz'
  const summary = janitorMod.summarizeToolResult('search_code', content, 'janitorTailSteps')
  assert.match(summary, /src\/app\.ts:10/)
  assert.match(summary, /src\/lib\/bar\.ts:7/)
  assert.match(summary, /42 matches in 3 files/)
})

test('P1: структурное резюме команды сохраняет итоги тестов, TS-ошибки и сборку', () => {
  const tests = 'ℹ pass 854\nℹ fail 7\n[exit: 1]'
  const s1 = janitorMod.summarizeToolResult('run_command', tests, 'npm test')
  assert.match(s1, /pass 854/)
  assert.match(s1, /fail 7/)

  const ts = 'src/a.ts(10,5): error TS2339: Property x does not exist.\nsrc/b.ts(2,1): error TS1005: ; expected.\n[exit: 1]'
  const s2 = janitorMod.summarizeToolResult('run_command', ts, 'npm run typecheck')
  assert.match(s2, /TS-ошибок: 2/)

  const build = 'vite v5 building for production...\n✓ built in 36.32s\n[exit: 0]'
  const s3 = janitorMod.summarizeToolResult('run_command', build, 'npm run build')
  assert.match(s3, /сборка: ок \(36\.32s\)/)
})


/** Ход агента в формате ChatMessage[] (assistant с tool_calls + tool-результат). */
function runMsg(i, name, args, content) {
  return [
    { role: 'assistant', content: '', tool_calls: [{ id: `call${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', tool_call_id: `call${i}`, name, content },
  ]
}

function flatten(...turns) {
  return turns.flat()
}
function loadCompactionModule() {
  const source = fs.readFileSync(path.join(root, 'src/main/ipc/chatCompaction.ts'), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  const requireShim = (spec) => {
    if (spec === 'electron') return { app: { getPath: () => os.tmpdir() } }
    if (spec === 'uuid') return { v4: () => '00000000-0000-4000-8000-000000000000' }
    return new Proxy({}, { get: () => () => undefined })
  }
  vm.runInNewContext(js, { module, exports: module.exports, require: requireShim })
  return module.exports
}

/**
 * context-economics — измеритель цены восстановления после сжатия.
 *
 * Синтетическая длинная сессия с несколькими сжатиями: проверяем, что
 * повторным считается только фактическое пересечение неизменённых строк,
 * правки/повторы/пропуски учитываются, шаги и время считаются до полезного
 * действия, а оценка восстановления робастна и заменяет константу только
 * при наличии наблюдений.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { measureRecovery, estimateRecoveryTokens, parseReadSections } from '../src/core/context/contextEconomics.ts'

const READ_FILE = (path, lines, total) =>
  `[File: ${path} | Lines 1-${lines.length} of ${total}]\n` + lines.map((t, i) => `${i + 1}|${t}`).join('\n')
const READ_FILES = (entries) =>
  entries.map(([path, lines, total]) =>
    `=== ${path} | ${total} lines ===\n` + lines.map((t, i) => `${i + 1}|${t}`).join('\n'),
  ).join('\n\n')

const readCall = (id, path) => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path }) } }],
})
const toolResult = (id, name, content, timestamp) => ({
  role: 'tool', tool_call_id: id, name, content, ...(timestamp ? { timestamp } : {}),
})

// Файл из 6 строк, который читается до первого сжатия.
const FILE_A = ['export function alpha() {', '  const x = 1', '  return x', '}', '', 'export const end = true']
const FILE_B = ['export function beta() {', '  return 2', '}', '', 'export const b = true']

test('parseReadSections разбирает оба реальных формата и игнорирует мусор', () => {
  const single = parseReadSections(READ_FILE('src/a.ts', ['const a = 1', 'const b = 2'], 50))
  assert.equal(single.length, 1)
  assert.equal(single[0].key, 'src/a.ts')
  assert.deepEqual(single[0].lines.map(l => [l.n, l.text]), [[1, 'const a = 1'], [2, 'const b = 2']])

  const multi = parseReadSections(READ_FILES([['src/a.ts', ['x'], 10], ['src/b.ts', ['y', 'z'], 20]]))
  assert.deepEqual(multi.map(s => s.key), ['src/a.ts', 'src/b.ts'])
  assert.deepEqual(multi[1].lines.map(l => l.text), ['y', 'z'])

  // Сводка/указатель/архив без реального заголовка с нумерацией — не чтение.
  assert.equal(parseReadSections('[recall:seg-1] свёрнуто').length, 0)
  const pointer = '[File: src/a.ts | Lines 1-2 of 50] Эти строки уже есть в контексте выше'
  assert.equal(parseReadSections(pointer).length, 0)
})

test('пересечение считается по точным строкам, а не по пути', () => {
  const before = [
    readCall('c1', 'src/a.ts'),
    toolResult('c1', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
  ]
  const after = [
    readCall('c2', 'src/a.ts'),
    toolResult('c2', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
  ]
  const s = measureRecovery(before, after)
  assert.equal(s.observed, true)
  assert.equal(s.readTokens, Math.ceil(before[1].content.length / 4))
  assert.ok(s.rereadCount === 1 && s.rereadTokens > 0)

  // Тот же путь, но одна строка изменена (файл изменился до сжатия) —
  // в зачёт идут только реально совпавшие строки, не весь путь.
  const changed = FILE_A.map((line, i) => (i === 1 ? '  const x = 42' : line))
  const afterChanged = [
    readCall('c3', 'src/a.ts'),
    toolResult('c3', 'read_file', READ_FILE('src/a.ts', changed, 6)),
  ]
  const s2 = measureRecovery(before, afterChanged)
  assert.equal(s2.observed, true)
  assert.equal(s2.rereadCount, 1)
  assert.ok(s2.rereadTokens > 0 && s2.rereadTokens < s.rereadTokens)
})

test('пересечение по строкам не зависит от номера строки: сдвиг и пропуски', () => {
  const before = [
    readCall('c1', 'src/a.ts'),
    toolResult('c1', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
  ]
  // Прочитаны только 2 из 6 строк, текст совпадает, но нумерация другая.
  const after = [
    readCall('c2', 'src/a.ts'),
    toolResult('c2', 'read_file', `[File: src/a.ts | Lines 10-11 of 20]\n10|${FILE_A[0]}\n11|${FILE_A[2]}`),
  ]
  const s = measureRecovery(before, after)
  const full = measureRecovery(before, [
    readCall('c3', 'src/a.ts'),
    toolResult('c3', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
  ])
  assert.ok(s.rereadCount === 1 && s.rereadTokens > 0 && s.rereadTokens < full.rereadTokens)
})

test('правки: прочитанное до правки устаревает, чтение после правки не повтор', () => {
  const before = [
    readCall('c1', 'src/a.ts'),
    toolResult('c1', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
    // Правка после чтения внутри того же среза: индекс строк устарел.
    { role: 'assistant', content: '', tool_calls: [{ id: 'e1', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'src/a.ts', old_str: 'x', new_str: 'y' }) } }] },
    toolResult('e1', 'edit_file', 'File updated: src/a.ts (1 lines changed)'),
  ]
  const after = [
    readCall('c2', 'src/a.ts'),
    toolResult('c2', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
  ]
  assert.equal(measureRecovery(before, after).rereadCount, 0)

  // Чтение до правки засчитывается; после правки горизонт замера
  // заканчивается на успешной правке, поэтому «чтение после правки» уже не
  // попадает в замер цены восстановления.
  const beforeClean = [
    readCall('c1', 'src/a.ts'),
    toolResult('c1', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
  ]
  const afterReadThenEdit = [
    readCall('c2', 'src/a.ts'),
    toolResult('c2', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
    { role: 'assistant', content: '', tool_calls: [{ id: 'e2', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'src/a.ts', old_str: 'x', new_str: 'y' }) } }] },
    toolResult('e2', 'edit_file', 'File updated: src/a.ts (1 lines changed)'),
  ]
  const s = measureRecovery(beforeClean, afterReadThenEdit)
  assert.equal(s.rereadCount, 1)
  assert.equal(s.steps, 2)

  // Правка (а не чтение) в начале среза: результирующее чтение того же файла
  // в замер не попадает — горизонт закрыт полезным действием.
  const afterEditFirst = afterReadThenEdit
    .slice(2)
    .concat([readCall('c3', 'src/a.ts'), toolResult('c3', 'read_file', READ_FILE('src/a.ts', FILE_A, 6))])
  const s2 = measureRecovery(beforeClean, afterEditFirst)
  assert.equal(s2.observed, false)
  assert.equal(s2.rereadTokens, 0)
})

test('многократное повторение засчитывается один раз; пропуски не в зачёт', () => {
  const before = [
    readCall('c1', 'src/a.ts'),
    toolResult('c1', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
    readCall('c2', 'src/b.ts'),
    toolResult('c2', 'read_file', READ_FILE('src/b.ts', FILE_B, 5)),
  ]
  const after = [
    readCall('c3', 'src/a.ts'),
    toolResult('c3', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
    // Тот же текст ещё раз — новые токены чтения есть, повторного зачёта нет.
    readCall('c4', 'src/a.ts'),
    toolResult('c4', 'read_file', READ_FILE('src/a.ts', FILE_A, 6)),
    // Только новые строки (4-6) — не пересечение с прочитанным.
    readCall('c5', 'src/a.ts'),
    toolResult('c5', 'read_file', '[File: src/a.ts | Lines 4-6 of 6]\n4|}\n5|\n6|export const end = true'),
  ]
  const s = measureRecovery(before, after)
  const once = measureRecovery(before, after.slice(0, 2))
  assert.equal(s.rereadTokens, once.rereadTokens)
  assert.equal(s.rereadCount, 1)
  assert.ok(s.readTokens === once.readTokens * 2 + Math.ceil(after[5].content.length / 4))
  assert.ok(s.readTokens > s.rereadTokens)
})

test('шаги и время считаются до полезного действия; незавершённая история наблюдается', () => {
  const before = [
    readCall('c1', 'src/a.ts'),
    toolResult('c1', 'read_file', READ_FILE('src/a.ts', FILE_A, 6), 1000),
  ]
  const after = [
    { ...readCall('c2', 'src/a.ts'), timestamp: 10_000 },
    toolResult('c2', 'read_file', READ_FILE('src/a.ts', FILE_A, 6), 10_200),
    { role: 'assistant', content: '', timestamp: 10_400, tool_calls: [{ id: 't1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'npm test' }) } }] },
    toolResult('t1', 'run_command', '[exit: 0]\nall tests passed', 12_000),
  ]
  const done = measureRecovery(before, after)
  assert.equal(done.observed, true)
  assert.equal(done.steps, 2)                 // раунд чтения + раунд тестов
  assert.equal(done.timeToProgressMs, 2000)   // 10_000 → 12_000

  // Незавершённая: только чтение, полезного действия ещё нет.
  const partial = measureRecovery(before, after.slice(0, 2))
  assert.equal(partial.observed, true)
  assert.equal(partial.steps, 1)
  assert.equal(partial.timeToProgressMs, undefined)
  assert.equal(partial.rereadCount, 1)

  // Пустой/несжатый срез — наблюдений нет.
  const none = measureRecovery(before, [])
  assert.equal(none.observed, false)
  assert.equal(estimateRecoveryTokens([none]), 0)
})

test('горизонт шагов ограничен: хвост после полезного действия не учитывается', () => {
  const before = [
    readCall('c1', 'src/b.ts'),
    toolResult('c1', 'read_file', READ_FILE('src/b.ts', FILE_B, 5)),
  ]
  const tail = []
  for (let i = 0; i < 20; i++) {
    tail.push({ role: 'assistant', content: '', tool_calls: [{ id: `x${i}`, type: 'function', function: { name: 'search_code', arguments: '{}' } }] })
    tail.push(toolResult(`x${i}`, 'search_code', 'match'))
  }
  const after = [
    readCall('c2', 'src/b.ts'),
    toolResult('c2', 'read_file', READ_FILE('src/b.ts', FILE_B, 5)),
    { role: 'assistant', content: 'Готово: файл b.ts не менялся.' },
    ...tail,
    readCall('c9', 'src/b.ts'),
    toolResult('c9', 'read_file', READ_FILE('src/b.ts', FILE_B, 5)),
  ]
  const s = measureRecovery(before, after)
  const onlyHead = measureRecovery(before, after.slice(0, 3))
  assert.equal(s.steps, onlyHead.steps)
  assert.equal(s.rereadTokens, onlyHead.rereadTokens)

  const capped = measureRecovery(before, [
    readCall('c2', 'src/b.ts'),
    toolResult('c2', 'read_file', READ_FILE('src/b.ts', FILE_B, 5)),
    ...tail,
  ], { maxSteps: 1 })
  assert.equal(capped.observed, true)
  assert.equal(capped.steps, 1)
  assert.ok(capped.rereadTokens > 0)
})

test('estimateRecoveryTokens: медиана вместо константы, 0 без данных', () => {
  const sample = (rereadTokens, observed = true) => ({
    rereadTokens, rereadCount: rereadTokens > 0 ? 1 : 0, readTokens: rereadTokens * 2, steps: 2, observed,
  })
  assert.equal(estimateRecoveryTokens([]), 0)
  assert.equal(estimateRecoveryTokens([sample(5000, false)]), 0)
  assert.equal(estimateRecoveryTokens([sample(4000)]), 4000)

  // Выброс не тянет оценку: медиана из 5 значений.
  const robust = estimateRecoveryTokens([sample(3000), sample(4000), sample(4200), sample(5000), sample(90_000)])
  assert.equal(robust, 4200)
  // Верхняя граница.
  assert.equal(estimateRecoveryTokens([sample(10_000_000)]), 100_000)
})

test('синтетическая длинная сессия: несколько сжатий, замер и практическая экономия', () => {
  // Строим длинную сессию: 3 сжатия. Каждое сжатие выкидывает старые чтения,
  // после чего агент либо перечитывает неизменённые строки (восстановление),
  // либо продолжает с уже известным текстом.
  const estimate = (text) => Math.ceil(String(text ?? '').length / 4)
  const bigFile = Array.from({ length: 120 }, (_, i) => `  const value${i} = compute(${i})`)
  const readBig = READ_FILE('src/core/big.ts', bigFile, 120)
  assert.ok(readBig.length > 2000)

  const rounds = []
  // Сжатие 1: агент перечитывает тот же файл (плохой день).
  const c1Before = [
    readCall('r1', 'src/core/big.ts'),
    toolResult('r1', 'read_file', readBig, 100),
  ]
  const c1After = [
    { ...readCall('r2', 'src/core/big.ts'), timestamp: 1000 },
    toolResult('r2', 'read_file', readBig, 1100),
    // Полезное действие: правка реально меняет строку и удаётся.
    { role: 'assistant', content: '', timestamp: 1300, tool_calls: [{ id: 'e1', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'src/core/big.ts', old_str: 'value1', new_str: 'valueOne' }) } }] },
    toolResult('e1', 'edit_file', 'File updated: src/core/big.ts (1 lines changed)', 1600),
  ]
  rounds.push(measureRecovery(c1Before, c1After, { estimate }))

  // Сжатие 2: потомок читает диапазон, который частично пересекается с уже
  // показанным до сжатия — в зачёт идёт только реальное пересечение строк.
  const c2Before = [
    readCall('r3', 'src/core/big.ts'),
    toolResult('r3', 'read_file', READ_FILE('src/core/big.ts', bigFile.slice(55, 65), 120), 2000),
  ]
  const c2After = [
    { ...readCall('r4', 'src/core/big.ts'), timestamp: 5000 },
    toolResult('r4', 'read_file', READ_FILE('src/core/big.ts', bigFile.slice(60, 71), 120), 5100),
    { role: 'assistant', content: 'Обновление завершено.', timestamp: 5200 },
  ]
  rounds.push(measureRecovery(c2Before, c2After, { estimate }))

  // Сжатие 3: агент не перечитывает ничего из показанного ранее, а читает
  // новый файл — пересечения нет (чистое восстановление = 0).
  const newFile = Array.from({ length: 60 }, (_, i) => `  export const fresh${i} = make(${i})`)
  const c3Before = [
    readCall('r5', 'src/core/big.ts'),
    toolResult('r5', 'read_file', readBig, 9000),
  ]
  const c3After = [
    { ...readCall('r6', 'src/core/new.ts'), timestamp: 9000 },
    toolResult('r6', 'read_file', READ_FILE('src/core/new.ts', newFile, 60), 9050),
    { role: 'assistant', content: 'Дальше правлю по уже известному тексту.' },
  ]
  rounds.push(measureRecovery(c3Before, c3After, { estimate }))

  // Первое сжатие дорогое (перечитан весь файл), второе частично, третье — ноль.
  assert.ok(rounds[0].rereadTokens > 0 && rounds[0].readTokens >= rounds[0].rereadTokens)
  assert.ok(rounds[1].rereadTokens > 0 && rounds[1].rereadTokens < rounds[0].rereadTokens)
  assert.equal(rounds[2].rereadTokens, 0)
  assert.ok(rounds.every(r => r.observed))
  assert.equal(rounds[0].steps, 2)
  assert.equal(rounds[0].timeToProgressMs, 600)

  // Средняя доля повторно полученного текста в реальных чтениях после сжатия.
  const totalRead = rounds.reduce((a, r) => a + r.readTokens, 0)
  const totalReread = rounds.reduce((a, r) => a + r.rereadTokens, 0)
  const rereadShare = totalReread / totalRead
  assert.ok(rereadShare > 0.4 && rereadShare < 0.9, `доля повторов=${rereadShare.toFixed(2)}`)

  // Робастная оценка берёт медиану наблюдений, а не фиксированную константу.
  const robust = estimateRecoveryTokens(rounds)
  assert.equal(robust, [rounds[0].rereadTokens, rounds[1].rereadTokens, rounds[2].rereadTokens].sort((a, b) => a - b)[1])
  assert.notEqual(robust, 2000)

  // Практическая демонстрация: при тарифе 3$/M input экономия = (1 - share) * readTokens.
  const rate = 3 / 1_000_000
  const withoutFixCost = totalRead * rate
  const withFixCost = (totalRead - totalReread) * rate
  assert.ok(withFixCost < withoutFixCost)
  assert.ok(Math.abs(withFixCost - withoutFixCost * (1 - rereadShare)) < 1e-12)
})

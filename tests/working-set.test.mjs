import test from 'node:test'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { buildWorkingSet } from '../src/core/context/workingSet.ts'

function readResult(file, from, lines) {
  const body = lines.map((t, i) => `${from + i}|${t}`).join('\n')
  return `[File: ${file} | Lines ${from}-${from + lines.length - 1} of 50]\n${body}`
}

function readResultB(file, from, lines) {
  const body = lines.map((t, i) => `${from + i}|${t}`).join('\n')
  return `=== ${file} | ${lines.length} lines ===\n${body}`
}

function assistantWithTool(id, name, args) {
  return {
    role: 'assistant',
    content: '',
    tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
  }
}

function toolResult(id, content) {
  return { role: 'tool', tool_call_id: id, content }
}

const AGENT_FILE = '/work/src/core/agent/Agent.ts'
const CONTEXT_FILE = '/work/src/core/context/contextManager.ts'

function longHistory() {
  const agentLines = [
    'import { ActiveContext } from "../context/activeContext"',
    'export async function runTurn(agent: Agent) {',
    '  const ctx = new ActiveContext(budget)',
    '  ctx.prepare(messages)',
    '  return ctx.commit()',
    '}',
  ]
  const ctxLines = [
    'export function applyRollingWindowAsync(messages: ChatMessage[]) {',
    '  const segments: ChatMessage[][] = []',
    '  return segments',
    '}',
  ]
  return [
    { role: 'user', content: 'Продолжай работу над управлением контекстом' },
    assistantWithTool('t1', 'read_file', { path: AGENT_FILE }),
    toolResult('t1', readResult(AGENT_FILE, 10, agentLines)),
    assistantWithTool('t2', 'read_file', { path: CONTEXT_FILE }),
    toolResult('t2', readResultB(CONTEXT_FILE, 994, ctxLines)),
    { role: 'assistant', content: 'План:\n- [x] Ответить на вопрос\n- [ ] Проверить ActiveContext\nСледующий шаг: прогнать тест контекста' },
  ]
}

test('работает без runtime импортов (только import type)', () => {
  const source = fs.readFileSync('src/core/context/workingSet.ts', 'utf8')
  const imports = source.split('\n').filter((l) => /^\s*import\b/.test(l))
  for (const line of imports) {
    assert.match(line, /^\s*import\s+type\b/, 'runtime import найден: ' + line)
  }
})

test('«продолжай» берёт последнюю задачу с реальными номерами строк', () => {
  const res = buildWorkingSet(longHistory(), 'продолжай', [], 5000)
  assert.ok(res.fragments.length >= 1)
  const file = res.fragments.find((f) => f.path === CONTEXT_FILE)
  assert.ok(file, 'ожидаем свежий фрагмент contextManager.ts')
  assert.equal(file.start, 994)
  assert.ok(file.lines.some((l) => l.includes('applyRollingWindowAsync')))
})

test('поддерживаются оба формата заголовка read_file', () => {
  const res = buildWorkingSet(longHistory(), 'Продолжай', [], 5000)
  const agent = res.fragments.find((f) => f.path === AGENT_FILE)
  const ctx = res.fragments.find((f) => f.path === CONTEXT_FILE)
  assert.ok(agent, 'формат [File: ... | Lines N-M of X]')
  assert.ok(ctx, 'формат === path | N lines ===')
})

test('явный возврат к предыдущей задаче выбирает связанную', () => {
  const history = [
    { role: 'user', content: 'Исправь ошибку в Agent.ts: падает runTurn' },
    assistantWithTool('a1', 'read_file', { path: AGENT_FILE }),
    toolResult('a1', readResult(AGENT_FILE, 1, ['export async function runTurn(agent: Agent) {', '  return agent.run()', '}'])),
    { role: 'user', content: 'Теперь почини вёрстку кнопок в настройках' },
    assistantWithTool('a2', 'read_file', { path: '/work/src/renderer/SettingsTab.tsx' }),
    toolResult('a2', readResult('/work/src/renderer/SettingsTab.tsx', 5, ['export function SettingsTab() {', '  return null', '}'])),
  ]
  const res = buildWorkingSet(history, 'вернёмся к Agent.ts, продолжай исправление', [], 5000)
  assert.ok(res.fragments.every((f) => f.path === AGENT_FILE), 'только связанный файл')
  assert.ok(res.fragments.some((f) => f.lines.some((l) => l.includes('runTurn'))))
})

test('новая несвязанная тема — пустой результат', () => {
  const res = buildWorkingSet(longHistory(), 'сделай мне рецепт борща из свеклы', [], 5000)
  assert.deepEqual(res.fragments, [])
  assert.equal(res.progress, '')
})

test('не возвращает строки, уже имеющиеся в живом хвосте', () => {
  const live = [{ role: 'tool', tool_call_id: 'x', content: readResultB(CONTEXT_FILE, 994, ['export function applyRollingWindowAsync(messages: ChatMessage[]) {', '  const segments: ChatMessage[][] = []']) }]
  const res = buildWorkingSet(longHistory(), 'продолжай', live, 5000)
  const ctx = res.fragments.find((f) => f.path === CONTEXT_FILE)
  if (ctx) {
    assert.ok(!ctx.lines.some((l) => l.includes('applyRollingWindowAsync')))
  }
})

test('после edit_file возвращает точные строки new_str, а не устаревшие', () => {
  const history = [
    { role: 'user', content: 'Поправь runTurn в Agent.ts' },
    assistantWithTool('e0', 'read_file', { path: AGENT_FILE }),
    toolResult('e0', readResult(AGENT_FILE, 1, [
      'export async function runTurn(agent: Agent) {',
      '  const oldLine = 1',
      '  return agent.run()',
      '}',
    ])),
    assistantWithTool('e1', 'edit_file', {
      path: AGENT_FILE,
      old_str: '  const oldLine = 1',
      new_str: '  const newLine = 2',
    }),
    toolResult('e1', 'ok'),
    { role: 'assistant', content: 'Следующий шаг: запустить тесты' },
  ]
  const res = buildWorkingSet(history, 'продолжай', [], 5000)
  const all = res.fragments.flatMap((f) => f.lines)
  assert.ok(all.some((l) => l.includes('const newLine = 2')), 'строки new_str присутствуют')
  assert.ok(!all.some((l) => l.includes('const oldLine = 1')), 'устаревшие строки исключены')
  const edited = res.fragments.find((f) => f.lines.some((l) => l.includes('newLine')))
  assert.ok(edited, 'есть фрагмент с правкой')
  assert.ok(edited.start >= 1)
  assert.ok(edited.score > 0)
})

test('учитывает бюджет токенов', () => {
  const history = []
  for (let i = 0; i < 5; i++) {
    history.push(assistantWithTool('r' + i, 'read_file', { path: '/work/src/f' + i + '.ts' }))
    history.push(toolResult('r' + i, readResult('/work/src/f' + i + '.ts', 1, Array.from({ length: 20 }, (_, k) => `const value${i}_${k} = ${k} // padding line`))))
  }
  history.push({ role: 'user', content: 'продолжай' })
  const small = buildWorkingSet(history, 'продолжай', [], 60)
  const big = buildWorkingSet(history, 'продолжай', [], 20000)
  assert.ok(small.fragments.length < big.fragments.length)
  const chars = small.fragments.reduce((n, f) => n + f.path.length + f.lines.reduce((m, l) => m + l.length, 0), 0)
  assert.ok(chars <= 60 * 4)
})

test('не отдаёт строки с секретами', () => {
  const history = [
    { role: 'user', content: 'проверь конфиг' },
    assistantWithTool('s1', 'read_file', { path: '/work/env.ts' }),
    toolResult('s1', readResult('/work/env.ts', 1, [
      'export const apiKey = "sk-abcdefghijklmnopqrstuvwxyz"',
      'export const host = "localhost"',
    ])),
  ]
  const res = buildWorkingSet(history, 'продолжай', [], 5000)
  const all = res.fragments.flatMap((f) => f.lines)
  assert.ok(!all.some((l) => l.includes('sk-abcdefghijklmnopqrstuvwxyz')))
})

test('прогресс содержит план, следующий шаг и факты', () => {
  const history = [
    { role: 'assistant', content: '- [x] Прочитать agent\n- [ ] Поправить turn\nФакт: Agent.ts использует ActiveContext\nОтклонено: вариант с полным отключением сжатия\nСледующий шаг: написать тесты' },
    { role: 'user', content: 'продолжай' },
  ]
  const res = buildWorkingSet(history, 'продолжай', [], 5000)
  assert.match(res.progress, /План:/)
  assert.match(res.progress, /Поправить turn/)
  assert.match(res.progress, /Следующий шаг/)
  assert.match(res.progress, /Установлено/)
  assert.match(res.progress, /Отклонено/)
  assert.ok(res.progress.length <= 920)
})

test('учитывает ошибки и итоги тестов', () => {
  const history = [
    { role: 'user', content: 'исправь контекст' },
    { role: 'assistant', content: 'Тесты: 1039 passed, 6 failed\nError: task-summary canvas failed' },
  ]
  const res = buildWorkingSet(history, 'продолжай', [], 5000)
  assert.match(res.progress, /Ошибки|Тесты/)
})

test('учитывает связи символов из project_map', () => {
  const history = [
    { role: 'user', content: 'продолжай' },
    assistantWithTool('m1', 'project_map', { action: 'explain', query: 'runTurn' }),
    toolResult('m1', 'runTurn -> ActiveContext.commit -> contextGovernor.contextBudget'),
    assistantWithTool('r1', 'read_file', { path: AGENT_FILE }),
    toolResult('r1', readResult(AGENT_FILE, 1, ['export async function runTurn(agent: Agent) {', '  return agent.run()', '}'])),
  ]
  const res = buildWorkingSet(history, 'продолжай', [], 5000)
  assert.ok(res.fragments.some((f) => f.path === AGENT_FILE))
})

test('продолжай после смены темы в живом хвосте не возвращает старую задачу', () => {
  const live = [{ role: 'user', content: 'Настрой голосовой режим и переключение микрофона' }]
  assert.deepEqual(buildWorkingSet(longHistory(), 'Продолжай', live, 5000), { fragments: [], progress: '' })
})

test('при малом бюджете фрагмент с нужной функцией выигрывает у начала файла', () => {
  const lines = Array.from({length: 200}, (_, i) => `const line${i} = ${i}`)
  lines[167] = 'export function retryResume() { return 1 }'
  const result = buildWorkingSet([
    assistantWithTool('late', 'read_file', {path: AGENT_FILE}),
    toolResult('late', readResult(AGENT_FILE, 601, lines)),
  ], 'проверь retryResume', [], 200)
  assert.ok(result.fragments[0].lines.includes(lines[167]))
})

test('пустая история — пустой результат', () => {
  assert.deepEqual(buildWorkingSet([], 'продолжай', [], 1000), { fragments: [], progress: '' })
})

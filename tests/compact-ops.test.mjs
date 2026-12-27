/**
 * Реестр операций сжатия (compactOps) — инварианты, на которых держится
 * исправление бага «сжал → нажал Сжать сейчас в кольце → отменить нечего».
 *
 * Проверяется поведение, а не наличие строк:
 *   • один слот на чат: пока операция в реестре, второй запуск видит её;
 *   • отмена идемпотентна и НЕ удаляет слот (иначе abort потерял бы
 *     controller до проверки signal.aborted);
 *   • отмена во время коммита (фаза saving) отклоняется — прерывать
 *     синхронную транзакцию поздно;
 *   • фазы эмитятся один раз на переход (без спама на каждый токен);
 *   • отмена-ошибка отличима от сбоя модели.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import Module from 'node:module'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

const previousLoader = Module._extensions['.ts']
Module._extensions['.ts'] = (mod, filename) => {
  const out = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  })
  mod._compile(out.outputText, filename)
}
const ops = require(path.join(root, 'src/main/ipc/compactOps.ts'))
const { IPC_EVENTS } = require(path.join(root, 'src/shared/constants.ts'))
if (previousLoader) Module._extensions['.ts'] = previousLoader
else delete Module._extensions['.ts']

// Фейковое окно: копит отправленные события (win.webContents.send).
function fakeWin() {
  const sent = []
  return {
    sent,
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
  }
}

test('compactOps: операция создаётся с фазой analyzing и резолвит done', async () => {
  const op = ops.createCompactOperation('chat-1', 'auto', 12345)
  assert.equal(op.chatId, 'chat-1')
  assert.equal(op.trigger, 'auto')
  assert.equal(op.phase, 'analyzing')
  assert.equal(op.tokensBefore, 12345)
  assert.ok(op.runId.startsWith('chat-1:'), op.runId)
  assert.equal(op.controller.signal.aborted, false)
  let resolved = false
  op.done.then(() => { resolved = true })
  op.resolveDone()
  await Promise.resolve()
  assert.equal(resolved, true)
})

test('compactOps: runId уникален для каждого запуска (renderer сверяет свои/чужие)', () => {
  const a = ops.createCompactOperation('c', 'manual', 0)
  const b = ops.createCompactOperation('c', 'manual', 0)
  assert.notEqual(a.runId, b.runId)
})

test('compactOps: слот один на чат — вторая операция видит первую', () => {
  ops.compactRuns.clear()
  const first = ops.createCompactOperation('chat-a', 'manual', 100)
  ops.compactRuns.set('chat-a', first)
  // Ровно то, что делает runChatCompact перед запуском: второй запуск
  // отклоняется, НЕ трогая состояние первого.
  const existing = ops.compactRuns.get('chat-a')
  assert.ok(existing)
  assert.equal(existing.runId, first.runId)
  assert.equal(existing.controller.signal.aborted, false, 'первая операция не должна быть тронута')
  assert.equal(ops.compactRuns.get('chat-b'), undefined, 'слоты разных чатов независимы')
  ops.compactRuns.clear()
})

test('compactOps: acquireCompactSlot атомарен — два запуска подряд дают один слот', () => {
  ops.compactRuns.clear()
  // Сценарий бага: ручной /compact начался, пользователь жмёт «Сжать сейчас»
  // в кольце контекста, пока первый ещё собирает системный промпт.
  const first = ops.acquireCompactSlot('chat-a', 'manual', 1000)
  const second = ops.acquireCompactSlot('chat-a', 'manual', 1000)
  assert.equal(first.ok, true)
  assert.equal(second.ok, false, 'второй запуск обязан получить отказ')
  assert.equal(second.existing?.runId, first.op.runId, 'слот принадлежит первой операции')
  assert.equal(first.op.controller.signal.aborted, false, 'первая операция не тронута')
  assert.equal(ops.compactRuns.size, 1)

  // Автосжатие и ручной запуск конкурируют за тот же слот.
  const auto = ops.acquireCompactSlot('chat-a', 'auto', 0)
  assert.equal(auto.ok, false)
  assert.equal(auto.existing?.trigger, 'manual')

  // Освобождение чужим runId — no-op (слот нельзя «украсть»).
  ops.releaseCompactSlot('chat-a', 'чужой-runId')
  assert.equal(ops.compactRuns.has('chat-a'), true)
  ops.releaseCompactSlot('chat-a', first.op.runId)
  assert.equal(ops.compactRuns.has('chat-a'), false)
  assert.equal(ops.acquireCompactSlot('chat-a', 'auto', 0).ok, true, 'после освобождения слот свободен')
  ops.compactRuns.clear()
})

test('compactOps: отмена не удаляет слот и идемпотентна', () => {
  ops.compactRuns.clear()
  const op = ops.createCompactOperation('chat-a', 'auto', 0)
  ops.compactRuns.set('chat-a', op)
  assert.equal(ops.abortCompactOperation(op), true)
  assert.equal(op.controller.signal.aborted, true)
  // Повторная отмена — не ошибка.
  assert.equal(ops.abortCompactOperation(op), true)
  assert.equal(ops.compactRuns.get('chat-a')?.runId, op.runId, 'слот живёт до finally операции')
  ops.compactRuns.clear()
})

test('compactOps: отмена во время сохранения отклоняется (коммит не рвём)', () => {
  const op = ops.createCompactOperation('chat-a', 'manual', 0)
  op.phase = 'saving'
  assert.equal(ops.abortCompactOperation(op), false)
  assert.equal(op.controller.signal.aborted, false, 'сигнал не тронут — транзакция допишется целиком')
})

test('compactOps: смена фазы эмитит событие один раз на переход', () => {
  const win = fakeWin()
  const op = ops.createCompactOperation('chat-a', 'auto', 5000)
  ops.setCompactPhase(win, op, 'summarizing')
  ops.setCompactPhase(win, op, 'summarizing') // повтор — без события
  ops.setCompactPhase(win, op, 'verifying')
  const stateEvents = win.sent.filter(e => e.channel === IPC_EVENTS.CHAT_COMPACT_STATE)
  assert.equal(stateEvents.length, 2)
  assert.deepEqual(stateEvents.map(e => e.payload.phase), ['summarizing', 'verifying'])
  assert.equal(stateEvents[1].payload.chatId, 'chat-a')
  assert.equal(stateEvents[1].payload.trigger, 'auto')
  assert.equal(stateEvents[1].payload.active, true)
  assert.equal(stateEvents[1].payload.runId, op.runId)
})

test('compactOps: финальное событие active=false несёт тот же runId', () => {
  const win = fakeWin()
  const op = ops.createCompactOperation('chat-a', 'manual', 0)
  ops.emitOperationState(win, op, false)
  const [event] = win.sent
  assert.equal(event.channel, IPC_EVENTS.CHAT_COMPACT_STATE)
  assert.equal(event.payload.active, false)
  assert.equal(event.payload.runId, op.runId)
})

test('compactOps: emitCompactState молча пропускает отсутствующее/уничтоженное окно', () => {
  assert.doesNotThrow(() => ops.emitCompactState(null, { chatId: 'x', active: false }))
  assert.doesNotThrow(() => ops.emitCompactState({ isDestroyed: () => true, webContents: { send() { throw new Error('no') } } }, { chatId: 'x', active: false }))
})

test('compactOps: отмена отличима от сбоя модели', () => {
  assert.equal(ops.isCompactAbortError(new ops.CompactAbortedError()), true)
  const abortErr = new Error('aborted'); abortErr.name = 'AbortError'
  assert.equal(ops.isCompactAbortError(abortErr), true)
  assert.equal(ops.isCompactAbortError(new Error('boom')), false)
  assert.equal(ops.isCompactAbortError(null), false)
  assert.equal(ops.isCompactAbortError('string'), false)
  assert.equal(new ops.CompactAbortedError().code, ops.COMPACT_ABORT_CODE)
})

// ── raceCompactAbort: отмена обязана освобождать чат сразу ──────────────────
// Баг: «Отменить» ничего не меняла — ожидание стрима/подсчёта токенов
// продолжалось до таймаута провайдера, слот чата оставался занятым.

test('compactOps: raceCompactAbort отдаёт результат, если отмены не было', async () => {
  const op = ops.createCompactOperation('chat-race', 'manual', 0)
  const value = await ops.raceCompactAbort(Promise.resolve('summary'), op.controller.signal)
  assert.equal(value, 'summary')
})

test('compactOps: raceCompactAbort отклоняется сразу по отмене, не дожидаясь работы', async () => {
  const op = ops.createCompactOperation('chat-race', 'manual', 0)
  let finishWork
  const work = new Promise(resolve => { finishWork = resolve })
  const raced = ops.raceCompactAbort(work, op.controller.signal)
  const startedAt = Date.now()
  assert.equal(ops.abortCompactOperation(op), true)
  await assert.rejects(raced, e => ops.isCompactAbortError(e))
  assert.ok(Date.now() - startedAt < 200, 'ожидание не должно тянуться до конца работы')
  // Покинутая работа завершилась позже — результат уже никому не нужен.
  finishWork('late summary')
  await new Promise(r => globalThis.setTimeout(r, 10))
})

test('compactOps: raceCompactAbort на уже отменённом сигнале не ждёт работу', async () => {
  const op = ops.createCompactOperation('chat-race', 'manual', 0)
  ops.abortCompactOperation(op)
  const never = new Promise(() => {})
  await assert.rejects(ops.raceCompactAbort(never, op.controller.signal), e => ops.isCompactAbortError(e))
})

test('compactOps: отказ покинутой работы после отмены не всплывает как unhandledRejection', async () => {
  const op = ops.createCompactOperation('chat-race', 'manual', 0)
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  const nodeProcess = globalThis.process
  nodeProcess.on('unhandledRejection', onUnhandled)
  try {
    let failWork
    const work = new Promise((_, reject) => { failWork = reject })
    const raced = ops.raceCompactAbort(work, op.controller.signal)
    ops.abortCompactOperation(op)
    await assert.rejects(raced, e => ops.isCompactAbortError(e))
    failWork(new Error('orphan failure'))
    await new Promise(r => globalThis.setTimeout(r, 20))
  } finally {
    nodeProcess.off('unhandledRejection', onUnhandled)
  }
  assert.equal(unhandled.length, 0)
})

test('compactOps: ошибка работы до отмены пробрасывается как есть (не маскируется отменой)', async () => {
  const op = ops.createCompactOperation('chat-race', 'manual', 0)
  await assert.rejects(
    ops.raceCompactAbort(Promise.reject(new Error('boom')), op.controller.signal),
    e => e.message === 'boom',
  )
})

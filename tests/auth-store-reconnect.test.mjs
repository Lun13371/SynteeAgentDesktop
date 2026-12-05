/**
 * auth.store: обрыв сети/падение gateway НЕ должен выглядеть как logout.
 *
 * Проверяем:
 *  1. status 'unavailable' сохраняет профиль и планирует фоновую попытку;
 *  2. фоновая попытка реально выполняется по таймеру и восстанавливает сессию;
 *  3. 'unauthenticated' (сервер отверг refresh) очищает профиль и не ретраит;
 *  4. offline помечает причину как 'offline' (другой текст плашки).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const USER = { id: 'u1', email: 'a@b.c', role: 'user', display_name: 'Test' }

/** Минимальный zustand: create(set, get) → { getState, setState } (merge). */
function fakeZustand() {
  return {
    create(init) {
      let state
      const set = (partial) => {
        const patch = typeof partial === 'function' ? partial(state) : partial
        state = { ...state, ...patch }
      }
      const get = () => state
      const api = {
        getState: get,
        setState: (partial) => set(partial),
      }
      state = init(set, get)
      return api
    },
  }
}

/**
 * Загружает auth.store.ts в vm с управляемыми таймерами и моком IPC.
 * Возвращает стор + ручку для «проигрывания» отложенной попытки.
 */
function loadStore({ me, online = true } = {}) {
  const source = fs.readFileSync(path.join(root, 'src/renderer/src/store/auth.store.ts'), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText

  const timers = new Map()
  let timerSeq = 0
  const module = { exports: {} }
  const context = {
    module,
    exports: module.exports,
    require: (id) => {
      if (id === 'zustand') return fakeZustand()
      throw new Error(`unexpected import: ${id}`)
    },
    navigator: { onLine: online },
    Date,
    Promise,
    console,
    setTimeout: (fn, ms) => {
      const id = ++timerSeq
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => timers.delete(id),
    window: {
      syntee: {
        auth: {
          me,
          logout: async () => ({ ok: true }),
        },
      },
    },
  }
  vm.runInNewContext(js, context)
  const store = module.exports.useAuthStore
  return {
    store,
    timers,
    /** Проиграть ближайшую отложенную попытку. */
    async runNextTimer() {
      const [id, entry] = [...timers.entries()][0] ?? []
      if (!entry) return null
      timers.delete(id)
      entry.fn()
      // Дать промисам внутри load() доехать.
      await new Promise(r => setImmediate(r))
      return entry.ms
    },
  }
}

test('unavailable сохраняет профиль и планирует фоновую попытку', async () => {
  let calls = 0
  const { store, timers } = loadStore({
    me: async () => {
      calls += 1
      return calls === 1
        ? { user: USER, status: 'unavailable' }
        : { user: USER, status: 'authenticated' }
    },
  })

  await store.getState().load()

  const state = store.getState()
  assert.equal(state.availability, 'unavailable')
  assert.equal(state.reason, 'gateway')
  assert.deepEqual(state.user, USER, 'профиль не должен затираться при сетевом сбое')
  assert.equal(state.loading, false)
  assert.equal(state.attempt, 1)
  assert.ok(state.nextRetryAt > Date.now() - 1000, 'должна быть запланирована попытка')
  assert.equal(timers.size, 1)
})

test('фоновая попытка выполняется по таймеру и восстанавливает сессию', async () => {
  let calls = 0
  const { store, runNextTimer, timers } = loadStore({
    me: async () => {
      calls += 1
      return calls === 1
        ? { user: USER, status: 'unavailable' }
        : { user: USER, status: 'authenticated' }
    },
  })

  await store.getState().load()
  assert.equal(store.getState().availability, 'unavailable')

  const delay = await runNextTimer()
  assert.equal(delay, 5000, 'первая пауза backoff — 5 с')

  const state = store.getState()
  assert.equal(calls, 2, 'фоновая попытка должна дойти до IPC')
  assert.equal(state.availability, 'authenticated')
  assert.equal(state.nextRetryAt, null, 'после успеха таймер не нужен')
  assert.equal(state.attempt, 0)
  assert.equal(timers.size, 0)
})

test('backoff растёт при повторных неудачах', async () => {
  const { store, runNextTimer } = loadStore({
    me: async () => ({ user: USER, status: 'unavailable' }),
  })

  await store.getState().load()
  const first = await runNextTimer()
  const second = await runNextTimer()
  const third = await runNextTimer()
  assert.deepEqual([first, second, third], [5000, 10000, 20000])
  assert.equal(store.getState().attempt, 4)
})

test('unauthenticated очищает профиль и не ретраит', async () => {
  let calls = 0
  const { store, timers } = loadStore({
    me: async () => {
      calls += 1
      return calls === 1
        ? { user: USER, status: 'unavailable' }
        : { user: null, status: 'unauthenticated' }
    },
  })

  await store.getState().load()
  assert.ok(store.getState().user, 'до сбоя профиль есть')

  await store.getState().retryNow()

  const state = store.getState()
  assert.equal(state.availability, 'unauthenticated')
  assert.equal(state.user, null)
  assert.equal(state.nextRetryAt, null)
  assert.equal(timers.size, 0, 'после реального logout ретраев быть не должно')
})

test('offline помечает причину как offline и ретраит редко', async () => {
  const { store, runNextTimer } = loadStore({
    me: async () => ({ user: USER, status: 'unavailable' }),
    online: false,
  })

  await store.getState().load()
  assert.equal(store.getState().reason, 'offline')
  assert.equal(await runNextTimer(), 20000)
})

test('markUnavailable не воскрешает сессию и не трогает профиль', async () => {
  const { store, timers } = loadStore({
    me: async () => ({ user: USER, status: 'authenticated' }),
  })

  await store.getState().load()
  assert.equal(store.getState().availability, 'authenticated')

  store.getState().markUnavailable()
  const state = store.getState()
  assert.equal(state.availability, 'unavailable')
  assert.equal(state.reason, 'offline')
  assert.deepEqual(state.user, USER)
  assert.equal(timers.size, 1)
})

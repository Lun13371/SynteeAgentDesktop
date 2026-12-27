/**
 * Мини-рантайм React-хуков для юнит-тестов (без react-test-renderer/jsdom).
 *
 * Проект не тянет react-test-renderer, а проверять хуки на настоящем React
 * всё же нужно: именно порядок микрозадач в `useVoiceInput.start` ломал
 * запись. Здесь реализованы ровно те хуки, которые использует тестируемый
 * код: useState / useRef / useCallback / useEffect / useMemo — с той же
 * семантикой зависимостей и очистки эффектов, что и в React.
 *
 * Использование:
 *   const mini = createMiniReact()
 *   const hook = mini.renderHook(() => useVoiceInput({}))
 *   await hook.act(async () => { await hook.current.start() })
 *   hook.current.state // последнее значение хука
 */
'use strict'

function depsChanged(prev, next) {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

function createMiniReact() {
  /** Текущий рендерящийся компонент (для диспетчера). */
  let current = null

  /**
   * Ячейка хука по текущему индексу. Слоты резервируются позиционно, поэтому
   * holes от useEffect (который не создаёт ячейку на рендере) не ломают
   * порядок остальных хуков.
   */
  function nextCell(init) {
    const inst = current
    const i = inst.index++
    if (!inst.present.has(i)) {
      inst.hooks[i] = init()
      inst.present.add(i)
    }
    return inst.hooks[i]
  }

  const dispatcher = {
    useState(init) {
      const inst = current
      const cell = nextCell(() => ({ value: typeof init === 'function' ? init() : init }))
      const setState = value => {
        const next = typeof value === 'function' ? value(cell.value) : value
        if (Object.is(next, cell.value)) return
        cell.value = next
        inst.dirty = true
        queueMicrotask(() => inst.flush())
      }
      return [cell.value, setState]
    },
    useRef(init) {
      // Сама ячейка и есть ref-объект { current }.
      return nextCell(() => ({ current: init }))
    },
    useMemo(factory, deps) {
      const cell = nextCell(() => ({ value: undefined, deps: undefined }))
      if (depsChanged(cell.deps, deps)) {
        cell.value = factory()
        cell.deps = deps
      }
      return cell.value
    },
    useCallback(fn, deps) {
      const cell = nextCell(() => ({ value: fn, deps: undefined }))
      if (depsChanged(cell.deps, deps)) {
        cell.value = fn
        cell.deps = deps
      }
      return cell.value
    },
    useEffect(fn, deps) {
      const inst = current
      const i = inst.index++
      inst.queuedEffects.push({ i, deps, fn })
    },
    useLayoutEffect(fn, deps) {
      dispatcher.useEffect(fn, deps)
    },
    useContext(ctx) {
      return ctx._currentValue
    },
    useReducer(reducer, init) {
      const [value, setValue] = dispatcher.useState(init)
      const dispatch = action => setValue(state => reducer(state, action))
      return [value, dispatch]
    },
  }

  function createInstance(renderFn) {
    const inst = {
      hooks: [],
      present: new Set(),
      effects: new Map(),
      index: 0,
      queuedEffects: [],
      dirty: false,
      running: false,
      runningEffect: false,
      latest: undefined,
      renderFn,
      flush() {
        if (inst.running) return
        inst.running = true
        try {
          let guard = 0
          while (inst.dirty || guard === 0) {
            inst.dirty = false
            guard++
            if (guard > 50) throw new Error('mini-hooks: слишком много перерисовок подряд')
            inst.index = 0
            inst.queuedEffects = []
            current = inst
            try {
              inst.latest = inst.renderFn()
            } finally {
              current = null
            }
            for (const eff of inst.queuedEffects) {
              if (!inst.effects.has(eff.i)) {
                inst.effects.set(eff.i, { deps: undefined, cleanup: undefined })
              }
              const slot = inst.effects.get(eff.i)
              if (!depsChanged(slot.deps, eff.deps)) continue
              if (typeof slot.cleanup === 'function') {
                try { slot.cleanup() } catch { /* эффект мог уже упасть */ }
              }
              slot.deps = eff.deps
              slot.fn = eff.fn
              try {
                slot.cleanup = eff.fn()
              } catch (e) {
                slot.cleanup = undefined
                throw e
              }
            }
          }
        } finally {
          inst.running = false
        }
        return inst.latest
      },
      unmount() {
        for (const slot of inst.effects.values()) {
          if (typeof slot.cleanup === 'function') {
            try { slot.cleanup() } catch { /* ignore */ }
            slot.cleanup = undefined
          }
        }
      },
    }
    return inst
  }

  function renderHook(renderFn) {
    const inst = createInstance(renderFn)
    inst.dirty = true
    inst.flush()
    return {
      get current() {
        inst.flush()
        return inst.latest
      },
      /** Выполняет sync/async тело и дожидается всех перерисовок и эффектов. */
      async act(fn) {
        const result = fn()
        if (result && typeof result.then === 'function') await result
        // Микрозадачи (queueMicrotask из setState) отработают на этом await.
        await Promise.resolve()
        await new Promise(resolve => setTimeout(resolve, 0))
        inst.flush()
        await Promise.resolve()
        await new Promise(resolve => setTimeout(resolve, 0))
        inst.flush()
        return result
      },
      unmount() {
        inst.unmount()
      },
    }
  }

  return { dispatcher, renderHook }
}

module.exports = { createMiniReact }

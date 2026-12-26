import test from 'node:test'
import assert from 'node:assert/strict'
import {
  defaultCompletionEffect, normalizeCompletionEffect, queueCompletionEffect, playPendingEffect,
} from '../src/renderer/src/store/completionEffect.ts'

const answer = { id: 'm1', role: 'assistant', finishReason: 'done' }

test('Шейдер завершения: значения по умолчанию и восстановление повреждённых настроек', () => {
  assert.deepEqual(normalizeCompletionEffect(undefined), {
    enabled: true, style: 'tide', direction: 'up', color: 'accent', intensity: 65, duration: 1800,
  })
  assert.deepEqual(normalizeCompletionEffect({
    enabled: 'false', color: 'invalid', style: 'invalid', duration: NaN, direction: null, intensity: Infinity,
  }), defaultCompletionEffect)
  const custom = { enabled: false, style: 'aurora', direction: 'down', color: '#41ffdb', duration: 50, intensity: 300 }
  assert.deepEqual(normalizeCompletionEffect(custom), { ...custom, duration: 600, intensity: 100 })
  // Старые четыре стиля мигрируют в два шейдера.
  assert.equal(normalizeCompletionEffect({ style: 'wave' }).style, 'tide')
  assert.equal(normalizeCompletionEffect({ style: 'shimmer' }).style, 'tide')
  assert.equal(normalizeCompletionEffect({ style: 'pulse' }).style, 'tide')
  assert.equal(normalizeCompletionEffect({ style: 'aurora' }).style, 'aurora')
})

test('Шейдер завершения: только один раз после успешного ответа, без повтора при перемонтировании', t => {
  const frames = new Set()
  const timers = []
  const played = []
  globalThis.document = { hidden: false }
  globalThis.window = { matchMedia: () => ({ matches: false }), setTimeout: fn => timers.push(fn) }
  globalThis.requestAnimationFrame = fn => frames.add(fn) && fn
  globalThis.cancelAnimationFrame = fn => frames.delete(fn)
  t.after(() => {
    delete globalThis.window
    delete globalThis.document
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
  })
  const mount = message => playPendingEffect(message, effect => played.push(effect))
  const flush = () => { frames.forEach(fn => fn()); frames.clear() }
  for (const msg of [{ ...answer, role: 'user' }, ...['error', 'stopped', undefined].map(finishReason => ({ ...answer, finishReason }))]) {
    queueCompletionEffect(msg)
    mount(msg)
  }
  queueCompletionEffect(answer, { enabled: false })
  globalThis.document.hidden = true
  queueCompletionEffect(answer)
  globalThis.document.hidden = false
  globalThis.window.matchMedia = () => ({ matches: true })
  queueCompletionEffect(answer)
  globalThis.window.matchMedia = () => ({ matches: false })
  mount(answer)
  flush()
  assert.equal(played.length, 0)

  queueCompletionEffect(answer, { style: 'aurora' })
  mount({ ...answer }) // история с тем же id
  const unmount = mount(answer)
  unmount() // StrictMode
  flush()
  assert.equal(played.length, 0)
  mount(answer)
  mount(answer)
  flush()
  mount(answer)
  flush()
  assert.deepEqual(played, [{ ...defaultCompletionEffect, style: 'aurora' }])

  const offscreen = { ...answer, id: 'm2' }
  queueCompletionEffect(offscreen)
  timers.forEach(fn => fn())
  mount(offscreen)
  flush()
  assert.equal(played.length, 1)
})

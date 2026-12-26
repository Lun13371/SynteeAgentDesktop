/**
 * Smart Scroll: первичное позиционирование ленты (переключение чата).
 *
 * Именно это ломалось в UI и не видно глазам в коде: после прыжка в низ
 * виртуализатор перемеряет ряды, высота ленты «плывёт», и плавный догон с
 * капом шага (maxStepPx за кадр) за ней не успевал — длинный чат открывался
 * где-то в середине. Здесь проверяем окно удержания низа (stick):
 *   • низ держится МГНОВЕННО при росте/сжатии содержимого;
 *   • движение scrollTop вверх от перемеров НЕ считается «пользователь ушёл»;
 *   • окно закрывается само, когда низ устоялся (rAF-цикл останавливается);
 *   • жест пользователя (колесо вверх) отменяет удержание и остаётся главным;
 *   • onScroll (догрузка старых сообщений у верха) в окне удержания не дёргается.
 *
 * Движок транспилируется на лету и живёт на фейковом DOM/часах — как в
 * tests/git-branches-hook.test.mjs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)

function transpile(relPath, shim = {}) {
  const source = fs.readFileSync(path.join(root, relPath), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const requireShim = spec => (shim[spec] ? shim[spec] : nodeRequire(spec))
  new Function('exports', 'require', 'module', js)(module.exports, requireShim, module)
  return module.exports
}

// ── Фейковая среда ──────────────────────────────────────────────────────────

class FakeElement {
  constructor(clientHeight = 800) {
    this.clientHeight = clientHeight
    this.contentHeight = 0
    this.top = 0
  }
  get scrollHeight() { return Math.max(this.contentHeight, this.clientHeight) }
  /** Как в браузере: чтение всегда кламплено к допустимому диапазону. */
  get scrollTop() {
    const max = Math.max(0, this.scrollHeight - this.clientHeight)
    return Math.min(Math.max(0, this.top), max)
  }
  set scrollTop(v) {
    const max = Math.max(0, this.scrollHeight - this.clientHeight)
    this.top = Math.min(Math.max(0, v), max)
  }
  addEventListener() {}
  removeEventListener() {}
  querySelectorAll() { return [] }
  getBoundingClientRect() { return { top: 0, bottom: this.clientHeight } }
}

function installEnvironment() {
  const state = { now: 0, rafs: new Map(), nextRaf: 1 }
  globalThis.HTMLElement = FakeElement
  globalThis.performance = { now: () => state.now }
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: id => globalThis.clearTimeout(id),
  }
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.requestAnimationFrame = fn => {
    const id = state.nextRaf++
    state.rafs.set(id, fn)
    return id
  }
  globalThis.cancelAnimationFrame = id => { state.rafs.delete(id) }
  /** Прокрутить один кадр: сначала часы, потом колбэки этого кадра. */
  state.frame = (dt = 16) => {
    state.now += dt
    const due = [...state.rafs.values()]
    state.rafs.clear()
    for (const fn of due) fn(state.now)
  }
  state.flush = (frames = 4, dt = 16) => { for (let i = 0; i < frames; i++) state.frame(dt) }
  return state
}

const env = installEnvironment()
const geometry = transpile('src/renderer/src/hooks/scroll/scrollGeometry.ts')
const anchor = transpile('src/renderer/src/hooks/scroll/scrollAnchor.ts')
const presets = transpile('src/renderer/src/hooks/scroll/scrollPresets.ts')
const { ScrollEngine } = transpile('src/renderer/src/hooks/scroll/scrollEngine.ts', {
  './scrollGeometry': geometry,
  './scrollAnchor': anchor,
})

/** Движок с чат-пресетом; followGate настраивается каждым тестом. */
function makeEngine({ gate = () => false, onScroll = () => {} } = {}) {
  const el = new FakeElement(800)
  const engine = new ScrollEngine({
    preset: presets.SCROLL_PRESETS.chat,
    getElement: () => el,
    followGate: gate,
    onScroll,
  })
  engine.attach()
  return { el, engine }
}

// ── Тесты ───────────────────────────────────────────────────────────────────

test('прыжок в низ + удержание: рост высоты ленты не оставляет ленту в середине', () => {
  const { el, engine } = makeEngine()
  // Длинный чат: открылся с унаследованным scrollTop от предыдущего чата.
  el.contentHeight = 6000
  el.scrollTop = 2400

  engine.pin(true)
  assert.equal(el.scrollTop, 6000 - 800, 'pin(true) обязан прыгнуть в низ')

  // Виртуализатор перемерил ряды: лента стала выше, scrollTop остался на месте.
  el.contentHeight = 12000
  engine.notifyLayout()
  env.frame()
  assert.equal(el.scrollTop, 12000 - 800, 'низ держится мгновенно, без капа шага')

  // Ещё два витка перемера (высота растёт рывками, как при монтировании рядов).
  el.contentHeight = 20000
  engine.notifyLayout()
  env.frame()
  assert.equal(el.scrollTop, 20000 - 800)

  el.contentHeight = 32000
  engine.notifyLayout()
  env.frame()
  assert.equal(el.scrollTop, 32000 - 800)

  // Лента устоялась — окно удержания закрывается, rAF-цикл останавливается.
  env.flush(30)
  assert.equal(env.rafs.size, 0, 'после стабилизации цикл не крутится вхолостую')
})

test('движение scrollTop вверх от перемеров не считается уходом пользователя', () => {
  const { el, engine } = makeEngine()
  el.contentHeight = 8000
  engine.pin(true)
  assert.equal(engine.state, 'follow')

  // Виртуализатор перемерил ряды: высота выросла, а scrollTop уехал ВВЕРХ
  // (компенсация размера рядов выше вьюпорта) — раньше это отлепляло ленту.
  el.contentHeight = 9000
  el.top = 6000
  engine.handleScroll()
  env.flush(3)
  assert.equal(engine.state, 'follow', 'сдвиг от перемеров не должен снимать привязку')
  assert.equal(el.scrollTop, 9000 - 800, 'лента возвращается в низ')
})

test('жест пользователя (колесо вверх) отменяет удержание', () => {
  const { el, engine } = makeEngine()
  el.contentHeight = 8000
  engine.pin(true)
  assert.equal(el.scrollTop, 7200)

  engine.wheelIntent(-120, null)
  assert.equal(engine.state, 'reading', 'вверх = чтение, привязка снимается')

  // Рост содержимого больше не тащит ленту в низ.
  el.contentHeight = 12000
  engine.notifyLayout()
  env.flush(3)
  assert.ok(el.scrollTop < 12000 - 800, 'пользователя не выдёргивает к низу')
})

test('во время удержания низа старые сообщения у верха не догружаются', () => {
  let scrollCalls = 0
  const { el, engine } = makeEngine({ onScroll: () => { scrollCalls++ } })
  el.contentHeight = 6000
  engine.pin(true)

  // Лента стартует «с нуля» при переключении чата — scrollTop проходит 0.
  el.scrollTop = 0
  engine.handleScroll()
  env.flush(2)
  assert.equal(scrollCalls, 0, 'в окне удержания onScroll молчит (нет лишней страницы истории)')

  el.contentHeight = 9000
  engine.notifyLayout()
  env.frame()
  assert.equal(el.scrollTop, 9000 - 800)

  // Окно закрылось — обычный скролл снова отдаёт события догрузки.
  env.flush(30)
  engine.handleScroll()
  env.flush(2)
  assert.equal(scrollCalls, 1)
})

test('в работающем чате (followGate=true) после удержания продолжается плавный догон', () => {
  const { el, engine } = makeEngine({ gate: () => true })
  el.contentHeight = 6000
  engine.pin(true)
  env.flush(30)  // удержание закрылось

  // Новый контент пришёл, а scrollTop не догнал: догон плавный, шаг ограничен.
  el.contentHeight = 6600
  el.top = 4600
  engine.notifyLayout()
  env.frame()   // RO-кадр: движок решает догонять и запускает rAF-цикл
  env.frame()   // первый шаг догона
  const firstStep = el.scrollTop - 4600
  assert.ok(firstStep > 0, 'догон начался')
  assert.ok(firstStep <= presets.SCROLL_PRESETS.chat.maxStepPx, 'шаг в пределах maxStepPx')
  env.flush(60)
  assert.equal(el.scrollTop, 6600 - 800, 'в итоге лента всё равно у низа')
})

import { clamp, readMetrics, wheelConsumedByNested } from './scrollGeometry'
import { captureReadingAnchor, restoreReadingAnchor, type ReadingAnchor } from './scrollAnchor'
import type { ScrollPreset } from './scrollPresets'

// ── Smart Scroll: единый движок прокрутки ───────────────────────────────────
// Одна машина состояний на все прокручиваемые области приложения (чат,
// split-чат, ToolChain, рассуждения, вывод команд). Компоненты не считают
// «прилип/отлип» каждый по-своему — они только сообщают, где контейнер и
// когда автодоводка разрешена.
//
// Состояния:
//   follow     — следуем за последним содержимым (плавный догон низа);
//   reading    — пользователь читает: позицию держит якорь чтения, ничего
//                не двигается под глазами;
//   navigating — программный переход (миникарта/поиск): движок не вмешивается.
//
// Принципы:
//   • Намерение важнее автодоводки: изменение размеров контента НЕ переключает
//     состояние — переключает только жест пользователя (или pin()).
//   • Нет постоянного опроса: rAF-цикл живёт лишь пока есть что догонять или
//     активно окно «липкого низа»; рост контента ловит ResizeObserver.
//   • Скорость догона зависит от времени (exp), а не от частоты монитора.
//   • Магнит: движение ВНИЗ в пределах snapZone мягко доводит до низа и
//     возвращает автоскролл. Движение вверх никогда не тянет обратно.
//   • Кнопка «вниз» — производная от реальной геометрии: вычисляется только
//     здесь, с гистерезисом и задержкой. В состоянии follow её не бывает.

export type ScrollState = 'follow' | 'reading' | 'navigating'

export interface ScrollEngineOptions {
  preset: ScrollPreset
  /** Прокручиваемый контейнер (может появиться позже — движок дождётся). */
  getElement: () => HTMLElement | null
  /** Внутренний контент: его рост/сжатие ловит ResizeObserver. */
  getContent?: () => HTMLElement | null
  /** Разрешена ли автодоводка к низу (идёт стрим / живой прогон). */
  followGate?: () => boolean
  /** Можно ли сейчас показывать кнопку «вниз» (булев флаг UI-состояния). */
  buttonEnabled?: boolean
  onButtonChange?: (visible: boolean) => void
  /** rAF-throttled отклик на scroll (догрузка старых сообщений у верха). */
  onScroll?: () => void
}

const KEY_SCROLL = new Set(['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '])
/** Сколько раз пробуем прикрепиться, если контейнер ещё не смонтирован. */
const MAX_ATTACH_ATTEMPTS = 40
/** Сколько низ должен простоять неподвижно, чтобы окно удержания закрылось. */
const STICK_SETTLE_MS = 220
/** Жёсткий предел продления окна удержания низа (перемеры виртуализатора). */
const STICK_MAX_MS = 5000

export class ScrollEngine {
  private opts: ScrollEngineOptions
  private el: HTMLElement | null = null
  private content: HTMLElement | null = null
  private ro: ResizeObserver | null = null
  private attached = false

  private _state: ScrollState = 'follow'
  private btnVisible = false

  private rafId: number | null = null
  private lastFrameAt = 0
  private scrollRaf: number | null = null
  private layoutRaf: number | null = null
  private showTimer: number | null = null
  private attachTimer: number | null = null
  private attachAttempts = 0

  private lastTop = 0
  private lastHeight = 0

  private gestureAt = 0
  private pointerDown = false
  /** Окно удержания низа: после прыжка/первичного позиционирования низ держится
   *  МГНОВЕННО (без капа шага), пока виртуализатор перемеряет ряды и высота
   *  ленты «плывёт». `stickUntil` продлевается, пока низ не устоится,
   *  `stickMaxUntil` — жёсткий предел, `stickSettleAt` — когда низ встал. */
  private stickUntil = 0
  private stickMaxUntil = 0
  private stickSettleAt = 0
  private navUntil = 0
  private anchor: ReadingAnchor | null = null
  private touchY: number | null = null

  constructor(opts: ScrollEngineOptions) {
    this.opts = opts
  }

  // ── Публичное состояние ──────────────────────────────────────────────────

  get state(): ScrollState { return this._state }
  get buttonVisible(): boolean { return this.btnVisible }
  isFollowing(): boolean { return this._state === 'follow' }
  isNavigating(): boolean { return this._state === 'navigating' }

  setOptions(patch: Partial<ScrollEngineOptions>): void {
    const prevPreset = this.opts.preset
    const prevButtons = this.opts.buttonEnabled
    this.opts = { ...this.opts, ...patch }
    // Гейт кнопки/пресет сменился (окно ToolChain свернулось, прогон
    // закончился) — пересчитываем видимость сразу, а не до следующего scroll.
    if (prevPreset !== this.opts.preset || prevButtons !== this.opts.buttonEnabled) {
      this.updateButton()
    }
  }

  private get preset(): ScrollPreset { return this.opts.preset }

  private followAllowed(): boolean {
    return this.opts.followGate ? this.opts.followGate() : true
  }

  private buttonAllowed(): boolean {
    const preset = this.preset
    if (!preset.buttonEnabled) return false
    return this.opts.buttonEnabled !== false
  }

  // ── Удержание низа ───────────────────────────────────────────────────────

  /** Завести окно удержания низа (прыжок/первичное позиционирование ленты). */
  private armStick(): void {
    const now = performance.now()
    this.stickUntil = now + this.preset.stickMs
    this.stickMaxUntil = now + STICK_MAX_MS
    this.stickSettleAt = 0
  }

  /** Продлить окно, пока геометрия «плывёт» (но не дальше жёсткого предела). */
  private extendStick(now: number): void {
    if (this.preset.stickMs <= 0) return
    this.stickUntil = Math.min(now + this.preset.stickMs, this.stickMaxUntil)
  }

  private stickActive(now = performance.now()): boolean {
    return this.preset.stickMs > 0 && now < this.stickUntil && now < this.stickMaxUntil
  }

  private releaseStick(): void {
    this.stickUntil = 0
    this.stickMaxUntil = 0
    this.stickSettleAt = 0
  }

  // ── Жизненный цикл ───────────────────────────────────────────────────────

  /** Вызывается на каждом рендере: дожидается контейнера и следит за сменой DOM. */
  ensure(): void {
    this.attachAttempts = 0
    const el = this.opts.getElement()
    if (!el) return
    if (this.attached && this.el === el) {
      this.ensureContent()
      return
    }
    this.attach()
  }

  attach(): void {
    const el = this.opts.getElement()
    if (!el) {
      this.scheduleAttachRetry()
      return
    }
    if (this.attached && this.el === el) {
      this.ensureContent()
      return
    }
    this.releaseListeners()
    this.el = el
    this.attached = true
    this.attachAttempts = 0

    el.addEventListener('scroll', this.onScrollNative, { passive: true })
    el.addEventListener('wheel', this.onWheelNative, { passive: true })
    el.addEventListener('pointerdown', this.onPointerDownNative, { passive: true })
    el.addEventListener('touchstart', this.onTouchStartNative, { passive: true })
    el.addEventListener('touchmove', this.onTouchMoveNative, { passive: true })
    window.addEventListener('pointerup', this.onPointerUpNative)
    window.addEventListener('mouseup', this.onPointerUpNative)
    window.addEventListener('blur', this.onWindowBlurNative)
    window.addEventListener('keydown', this.onKeyNative)

    this.content = this.opts.getContent?.() ?? null
    this.reobserve()
    this.syncGeometry()
    // Контейнер появился (или окно раскрылось), а мы «прилипли» к низу —
    // показываем хвост. Но только если автодоводка вообще разрешена: иначе
    // раскрытие исторического блока уводило бы к последним строкам.
    if (this._state === 'follow' && this.followAllowed()) this.jumpToBottom()
    this.updateButton()
  }

  detach(): void {
    this.releaseListeners()
    this.stopLoop()
    this.cancelShow()
    this.releaseStick()
    if (this.layoutRaf !== null) { cancelAnimationFrame(this.layoutRaf); this.layoutRaf = null }
    if (this.scrollRaf !== null) { cancelAnimationFrame(this.scrollRaf); this.scrollRaf = null }
    if (this.attachTimer !== null) { clearTimeout(this.attachTimer); this.attachTimer = null }
    this.ro?.disconnect()
    this.ro = null
  }

  private releaseListeners(): void {
    const el = this.el
    if (el) {
      el.removeEventListener('scroll', this.onScrollNative)
      el.removeEventListener('wheel', this.onWheelNative)
      el.removeEventListener('pointerdown', this.onPointerDownNative)
      el.removeEventListener('touchstart', this.onTouchStartNative)
      el.removeEventListener('touchmove', this.onTouchMoveNative)
    }
    window.removeEventListener('pointerup', this.onPointerUpNative)
    window.removeEventListener('mouseup', this.onPointerUpNative)
    window.removeEventListener('blur', this.onWindowBlurNative)
    window.removeEventListener('keydown', this.onKeyNative)
    this.el = null
    this.content = null
    this.attached = false
  }

  private scheduleAttachRetry(): void {
    if (this.attachTimer !== null) return
    if (this.attachAttempts >= MAX_ATTACH_ATTEMPTS) return
    this.attachAttempts++
    this.attachTimer = window.setTimeout(() => {
      this.attachTimer = null
      this.attach()
    }, 120)
  }

  private ensureContent(): void {
    const next = this.opts.getContent?.() ?? null
    if (next === this.content) return
    this.content = next
    this.reobserve()
  }

  private reobserve(): void {
    if (typeof ResizeObserver === 'undefined') return
    this.ro?.disconnect()
    const ro = new ResizeObserver(this.onResize)
    if (this.el) ro.observe(this.el)
    if (this.content) ro.observe(this.content)
    this.ro = ro
  }

  private onResize = (): void => {
    if (this.layoutRaf !== null) return
    this.layoutRaf = requestAnimationFrame(() => {
      this.layoutRaf = null
      this.onLayout()
    })
  }

  // ── Команды ──────────────────────────────────────────────────────────────

  /** Прилипнуть и (опционально) прыгнуть в низ мгновенно. */
  pin(instant = false): void {
    this._state = 'follow'
    this.anchor = null
    this.navUntil = 0
    this.cancelShow()
    this.setButton(false)
    const el = this.el ?? this.opts.getElement()
    if (!el) {
      this.attach()
      return
    }
    if (el !== this.el) this.attach()
    const gate = this.followAllowed()
    if (instant || !gate) {
      this.jumpToBottom()
      this.armStick()
    }
    this.startLoop()
  }

  /** Отпустить низ: пользователь читает. */
  unpin(): void {
    if (this._state === 'reading') return
    this._state = 'reading'
    this.releaseStick()
    this.stopLoop()
    this.capture()
    this.updateButton()
  }

  /** Начать программный переход к сообщению (миникарта/поиск/«вернуться»). */
  beginNavigate(): void {
    this._state = 'navigating'
    this.anchor = null
    this.releaseStick()
    this.stopLoop()
    this.navUntil = performance.now() + this.preset.navSuppressMs
    this.cancelShow()
    this.setButton(false)
  }

  /** Завершить программный переход: якорь — по фактической позиции. */
  endNavigate(): void {
    if (this._state === 'navigating') this._state = 'reading'
    this.navUntil = 0
    this.syncGeometry()
    this.capture()
    this.updateButton()
  }

  /** Мгновенно в низ без смены состояния (первичная установка позиции). */
  scrollToBottomInstant(): void {
    this.jumpToBottom()
  }

  /** Внешний сигнал «контент изменился» — для областей без узла-контента (RO
   *  на самом скроллере рост содержимого не видит: его бокс не меняется). */
  notifyLayout(): void {
    this.onResize()
  }

  /** Перечитать геометрию после внешней записи scrollTop (prepend-компенсация). */
  syncGeometry(): void {
    const el = this.el
    if (!el) return
    this.lastTop = el.scrollTop
    this.lastHeight = el.scrollHeight
  }

  // ── Жесты пользователя ───────────────────────────────────────────────────

  /** Колесо (нативное или из React-обработчика). */
  wheelIntent(deltaY: number, target: EventTarget | null): void {
    const el = this.el
    if (!el) return
    // Жест внутри вложенной области (терминал, reasoning, тело тула) — не наш.
    if (wheelConsumedByNested(target, el, deltaY)) return
    this.gestureAt = performance.now()
    // Пользователь взялся за колесо — окно удержания низа закрываем: дальше
    // его намерение важнее (вверх — чтение, вниз — обычный follow-догон).
    this.releaseStick()
    const m = readMetrics(el)
    if (deltaY < 0) {
      if (this._state !== 'reading') this.unpin()
      else this.capture()
      return
    }
    if (deltaY > 0 && this._state === 'follow' && m.distance > this.preset.snapZone) {
      // Крутим вниз, но мы далеко от низа — это чтение, а не «хочу вниз».
      this.unpin()
      return
    }
    if (this._state === 'reading' && !this.anchor) this.capture()
  }

  pointerDownIntent(button: number): void {
    this.gestureAt = performance.now()
    if (button !== 0 && button !== 1) return
    this.pointerDown = true
    this.releaseStick()
    if (this._state === 'reading' && !this.anchor) this.capture()
    if (button === 1) this.unpin()
  }

  touchStartIntent(clientY: number | null): void {
    this.gestureAt = performance.now()
    this.touchY = clientY
    this.releaseStick()
    if (this._state === 'reading' && !this.anchor) this.capture()
  }

  touchMoveIntent(clientY: number | null): void {
    this.gestureAt = performance.now()
    const start = this.touchY
    if (start === null || clientY === null) return
    // Палец тянет вниз — контент едет вверх: чтение.
    if (clientY > start + 6 && this._state === 'follow') this.unpin()
  }

  /** Внешний scroll-обработчик (React onScroll) — просто планирует проверку. */
  handleScroll(): void {
    this.scheduleScrollCheck()
  }

  // ── Внутренние обработчики ───────────────────────────────────────────────

  private onScrollNative = (): void => {
    this.scheduleScrollCheck()
  }

  private onWheelNative = (e: WheelEvent): void => {
    this.wheelIntent(e.deltaY, e.target)
  }

  private onPointerDownNative = (e: PointerEvent): void => {
    this.pointerDownIntent(e.button)
  }

  private onPointerUpNative = (): void => {
    if (!this.pointerDown) return
    this.pointerDown = false
    this.gestureAt = performance.now()
    if (this._state === 'reading') this.capture()
  }

  // Потеря фокуса окна (alt-tab посреди перетаскивания) — отпускаем «кнопка
  // зажата», иначе потом любой программный сдвиг считался бы жестом.
  private onWindowBlurNative = (): void => {
    this.pointerDown = false
    this.touchY = null
  }

  private onTouchStartNative = (e: TouchEvent): void => {
    this.touchStartIntent(e.touches[0]?.clientY ?? null)
  }

  private onTouchMoveNative = (e: TouchEvent): void => {
    this.touchMoveIntent(e.touches[0]?.clientY ?? null)
  }

  private onKeyNative = (e: KeyboardEvent): void => {
    if (!KEY_SCROLL.has(e.key)) return
    const el = this.el
    if (!el) return
    const target = e.target as Node | null
    if (!target || !(el === target || el.contains(target))) return
    this.gestureAt = performance.now()
    this.releaseStick()
    if (this._state === 'reading') this.capture()
  }

  private scheduleScrollCheck(): void {
    if (this.scrollRaf !== null) return
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = null
      this.onScrollCheck()
    })
  }

  private onScrollCheck(): void {
    const el = this.el
    if (!el) return
    const preset = this.preset
    const now = performance.now()
    const stick = this.stickActive(now)
    // В окне удержания низа scroll-события идут от перемеров виртуализатора:
    // при переключении чата лента стартует с scrollTop≈0/сжатой высоты, и
    // догрузка старых сообщений у верха тут не нужна (лишняя страница истории).
    if (!stick) this.opts.onScroll?.()

    const m = readMetrics(el)
    const prevTop = this.lastTop
    const prevHeight = this.lastHeight
    this.lastTop = m.scrollTop
    this.lastHeight = m.scrollHeight

    const shrank = m.scrollHeight < prevHeight - 1
    const userActive = now - this.gestureAt < preset.gestureWindowMs || this.pointerDown
    const movedDown = m.scrollTop > prevTop + 0.5
    const movedUp = m.scrollTop < prevTop - 2

    // ── Программная навигация ────────────────────────────────────────────
    if (this._state === 'navigating') {
      if (userActive) {
        // Пользователь взялся за скролл — переход отменяется, управление его.
        this.navUntil = 0
        this._state = 'reading'
        this.capture()
      }
      this.updateButton()
      return
    }

    // ── Читаем ────────────────────────────────────────────────────────────
    if (this._state === 'reading') {
      if (userActive) {
        // Магнит: доехал почти до низа ДВИЖЕНИЕМ ВНИЗ — прилипаем.
        if (movedDown && m.distance <= preset.snapZone) {
          this.pin(false)
          return
        }
        if (!this.anchor || movedUp || movedDown) this.capture()
        this.updateButton()
        return
      }
      // Сдвиг без жеста: виртуализатор перемерил ряды, схлопнулся шаг,
      // Chromium клампнул scrollTop — держим читаемое место.
      if (!this.restore() && movedDown) {
        el.scrollTop = prevTop
        this.syncGeometry()
      }
      this.updateButton()
      return
    }

    // ── Прилипли к низу ───────────────────────────────────────────────────
    // Движение вверх не из-за сжатия контента — пользователь ушёл читать.
    // Но в окне удержания низа (первичное позиционирование ленты) это не
    // пользователь, а перемеры виртуализатора: высота ленты уточнилась, и
    // scrollTop отклонился от низа. Возвращаем низ и продлеваем окно.
    if (movedUp && !shrank) {
      if (stick) {
        this.jumpToBottom()
        this.stickSettleAt = 0
        this.extendStick(now)
        this.updateButton()
        this.startLoop()
        return
      }
      this.unpin()
      return
    }
    this.updateButton()
    if (m.distance > 0.5) this.startLoop()
  }

  // ── Лента: рост/сжатие контента ──────────────────────────────────────────

  private onLayout(): void {
    const el = this.el
    if (!el) return
    const m = readMetrics(el)

    if (this._state === 'navigating') return

    if (this._state === 'follow') {
      if (m.distance <= 0.5) return
      const now = performance.now()
      if (this.stickActive(now)) {
        // Удержание низа: содержимое выросло (виртуализатор перемерил ряды) —
        // прыгаем в низ мгновенно и продлеваем окно, пока высота не устоится.
        this.jumpToBottom()
        this.stickSettleAt = 0
        this.extendStick(now)
        this.startLoop()
        return
      }
      if (!this.followAllowed()) {
        // Автодоводка выключена (idle) — просто держим низ, без анимации.
        this.jumpToBottom()
        return
      }
      this.startLoop()
      return
    }

    // reading: рост/сжатие выше вьюпорта — возвращаем якорь на место.
    if (!this.anchor) this.capture()
    else this.restore()
    this.updateButton()
  }

  // ── Догон низа ───────────────────────────────────────────────────────────

  private startLoop(): void {
    if (this.rafId !== null || this._state !== 'follow') return
    if (!this.el) return
    const now = performance.now()
    if (!this.stickActive(now) && !this.followAllowed()) return
    this.lastFrameAt = now
    this.rafId = requestAnimationFrame(this.tick)
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
  }

  private tick = (): void => {
    this.rafId = null
    const el = this.el
    if (!el || this._state !== 'follow') return
    const now = performance.now()
    const stick = this.stickActive(now)
    if (!stick && !this.followAllowed()) return

    const m = readMetrics(el)
    if (stick) {
      // Удержание низа (первичное позиционирование ленты / прыжок): держим низ
      // МГНОВЕННО, без капа шага. Пока виртуализатор перемеряет ряды, высота
      // ленты растёт/сжимается, и плавный догон (maxStepPx за кадр) за ней не
      // успевает — лента оставалась где-то в середине чата.
      if (m.distance > 0.5) {
        this.jumpToBottom()
        this.stickSettleAt = 0
        this.extendStick(now)
        this.rafId = requestAnimationFrame(this.tick)
        return
      }
      this.lastTop = el.scrollTop
      this.lastHeight = m.scrollHeight
      // Низ встал — окно закрываем после короткой паузы (перемеры идут
      // асинхронно, и следующий кадр может снова увести scrollTop вверх).
      if (this.stickSettleAt === 0) this.stickSettleAt = now
      if (now - this.stickSettleAt >= STICK_SETTLE_MS) {
        this.releaseStick()
        if (this.followAllowed()) this.rafId = requestAnimationFrame(this.tick)
        return
      }
      this.rafId = requestAnimationFrame(this.tick)
      return
    }

    if (m.distance <= 0.5) {
      this.lastTop = el.scrollTop
      this.lastHeight = m.scrollHeight
      return
    }

    const dt = clamp(now - this.lastFrameAt, 1, 64)
    this.lastFrameAt = now
    const factor = 1 - Math.exp(-dt / Math.max(1, this.preset.smoothingMs))
    const step = Math.min(
      clamp(m.distance * factor, this.preset.minStepPx, this.preset.maxStepPx),
      m.distance,
    )
    el.scrollTop = m.scrollTop + step
    this.syncGeometry()
    this.rafId = requestAnimationFrame(this.tick)
  }

  private jumpToBottom(): void {
    const el = this.el
    if (!el) return
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
    this.syncGeometry()
  }

  // ── Якорь чтения ─────────────────────────────────────────────────────────

  private capture(): void {
    const el = this.el
    if (!el) return
    const preset = this.preset
    this.anchor = captureReadingAnchor(el, preset.anchorSelector, preset.anchorAttr)
  }

  private restore(): boolean {
    const el = this.el
    const anchor = this.anchor
    if (!el || !anchor || this._state === 'follow') return false
    const ok = restoreReadingAnchor(el, anchor)
    if (ok) this.syncGeometry()
    return ok
  }

  // ── Кнопка «вниз» ────────────────────────────────────────────────────────

  private updateButton(): void {
    const el = this.el
    const preset = this.preset
    if (!el || !this.buttonAllowed() || this._state !== 'reading' || performance.now() < this.navUntil) {
      this.cancelShow()
      this.setButton(false)
      return
    }
    const m = readMetrics(el)
    if (!m.scrollable) {
      this.cancelShow()
      this.setButton(false)
      return
    }
    if (this.btnVisible) {
      // Скрытие — мгновенное и только по фактическому приближению к низу.
      if (m.distance <= preset.hideBtnDist) this.setButton(false)
      return
    }
    if (m.distance > preset.showBtnDist) this.scheduleShow()
    else this.cancelShow()
  }

  private scheduleShow(): void {
    if (this.showTimer !== null) return
    this.showTimer = window.setTimeout(() => {
      this.showTimer = null
      const el = this.el
      if (!el || this._state !== 'reading') return
      if (performance.now() < this.navUntil) return
      if (!this.buttonAllowed()) return
      const m = readMetrics(el)
      if (m.distance > this.preset.showBtnDist) this.setButton(true)
    }, this.preset.showBtnDelay)
  }

  private cancelShow(): void {
    if (this.showTimer !== null) {
      clearTimeout(this.showTimer)
      this.showTimer = null
    }
  }

  private setButton(visible: boolean): void {
    if (this.btnVisible === visible) return
    this.btnVisible = visible
    this.opts.onButtonChange?.(visible)
  }
}

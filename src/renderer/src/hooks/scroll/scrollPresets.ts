// ── Пресеты Smart Scroll ────────────────────────────────────────────────────
// Один движок, разные настройки под характер области прокрутки.
//
//   repinDist      — зазор, на котором ручной доезд считается «я пришёл в низ»
//   snapZone       — зона магнита: движение ВНИЗ в пределах зоны мягко доводит
//                    до низа и возвращает автоскролл
//   showBtnDist    — на каком расстоянии показывается кнопка «вниз»
//   hideBtnDist    — при каком расстоянии она гаснет (гистерезис: разные
//                    пороги не дают кнопке мигать на границе одного значения)
//   showBtnDelay   — кнопка появляется только если расстояние держится
//   smoothingMs    — постоянная времени сглаживания (не зависит от герцовки)
//   maxStepPx      — кап скорости догона за кадр (без телепортов)
//   stickMs        — окно «липкого низа» после мгновенного прыжка: виртуализатор
//                    перемеряет высоты рядов уже ПОСЛЕ прыжка
//   gestureWindowMs— сколько живёт «свежий жест» пользователя
//   navSuppressMs  — окно программной навигации (переход к сообщению)

export type ScrollPresetName = 'chat' | 'toolchain' | 'terminal' | 'thinking'

export interface ScrollPreset {
  /** Зазор, на котором ручной доезд до низа включает автоскролл. */
  repinDist: number
  /** Зона магнитной привязки к низу при движении вниз. */
  snapZone: number
  showBtnDist: number
  hideBtnDist: number
  showBtnDelay: number
  smoothingMs: number
  maxStepPx: number
  minStepPx: number
  stickMs: number
  gestureWindowMs: number
  navSuppressMs: number
  /** Показывать ли кнопку возврата к низу. */
  buttonEnabled: boolean
  /** Селектор «строк» для якоря чтения. */
  anchorSelector?: string
  /** Атрибут стабильного ключа строки. */
  anchorAttr?: string
}

export const SCROLL_PRESETS: Record<ScrollPresetName, ScrollPreset> = {
  chat: {
    repinDist: 8,
    snapZone: 32,
    showBtnDist: 80,
    hideBtnDist: 32,
    showBtnDelay: 120,
    smoothingMs: 60,
    maxStepPx: 90,
    minStepPx: 1.5,
    stickMs: 700,
    gestureWindowMs: 600,
    navSuppressMs: 1200,
    buttonEnabled: true,
    anchorSelector: '[data-msg-id]',
    anchorAttr: 'data-msg-id',
  },
  toolchain: {
    repinDist: 2,
    snapZone: 24,
    showBtnDist: 56,
    hideBtnDist: 24,
    showBtnDelay: 120,
    smoothingMs: 70,
    maxStepPx: 64,
    minStepPx: 1.2,
    stickMs: 400,
    gestureWindowMs: 600,
    navSuppressMs: 1200,
    buttonEnabled: true,
    anchorSelector: '[data-tc-step]',
    anchorAttr: 'data-tc-step',
  },
  terminal: {
    repinDist: 4,
    snapZone: 16,
    showBtnDist: 0,
    hideBtnDist: 0,
    showBtnDelay: 0,
    smoothingMs: 50,
    maxStepPx: 120,
    minStepPx: 2,
    stickMs: 0,
    gestureWindowMs: 600,
    navSuppressMs: 0,
    buttonEnabled: false,
  },
  thinking: {
    repinDist: 4,
    snapZone: 16,
    showBtnDist: 0,
    hideBtnDist: 0,
    showBtnDelay: 0,
    smoothingMs: 70,
    maxStepPx: 80,
    minStepPx: 1.5,
    stickMs: 0,
    gestureWindowMs: 600,
    navSuppressMs: 0,
    buttonEnabled: false,
  },
}

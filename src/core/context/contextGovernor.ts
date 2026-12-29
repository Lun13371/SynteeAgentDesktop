/**
 * Context Governor — единый локальный расчёт бюджета контекста и выгоды очистки.
 *
 * Модуль не зависит от Node/Electron: его можно использовать и в main, и в
 * renderer, и в тестах. Здесь только арифметика, без обращений к настройкам
 * приложения, сети или файловой системе.
 */

export type ContextProfile = 'economy' | 'balanced' | 'maximum'

export interface ContextBudget {
  /** Пора готовиться к сжатию и показать рекомендацию. */
  prepare: number
  /** Лёгкая очистка инструментов без AI-резюме. */
  light: number
  /** Полная smart-компакция (если очистка/сжатие окупается). */
  auto: number
  /** Высокое давление: очистка важнее экономии кэша. */
  pressure: number
  /** Желаемый объём контекста после сжатия, включая системные токены. */
  target: number
  /** Бюджет свежего связного хвоста. */
  tail: number
  /** Аварийный предел: резерв на вывод модели и ошибку оценки. */
  hard: number
}

export interface ContextBudgetSettings {
  contextProfile?: string
  /** Ручной порог полной компакции; 0/мусор = автоматический. */
  compactAutoTokens?: number
  /** Ручной порог подготовки; 0/мусор = автоматический. */
  compactRecommendTokens?: number
  /** Вернуть прежние пороги и прежний хвост (режим сравнения/отката). */
  contextShadow?: boolean
}

interface ProfileSpec {
  preparePct: number
  lightPct: number
  autoPct: number
  pressurePct: number
  targetPct: number
  tailPct: number
  /** Доля окна, остающаяся резервом на вывод и погрешность оценки. */
  reservePct: number
}

// Проценты заданы от окна 1M и ограничены сверху якорями 1M: на больших
// окнах бюджет не растёт (модель не должна накапливать больше рабочего
// объёма), на меньших — пропорционально уменьшается.
const PROFILE_SPECS: Record<ContextProfile, ProfileSpec> = {
  economy:    { preparePct: 6,  lightPct: 9,  autoPct: 13, pressurePct: 19, targetPct: 6,  tailPct: 3, reservePct: 14 },
  balanced:   { preparePct: 10, lightPct: 14, autoPct: 20, pressurePct: 28, targetPct: 9,  tailPct: 5, reservePct: 12 },
  maximum:    { preparePct: 18, lightPct: 20, autoPct: 72, pressurePct: 82, targetPct: 15, tailPct: 8, reservePct: 8 },
}

const ANCHOR_WINDOW = 1_000_000
const DEFAULT_WINDOW = 128_000
const LEGACY_TAIL_PCT = 10
const LEGACY_TAIL_MIN = 3000

function normalizeWindow(windowTokens: number): number {
  const n = Number(windowTokens)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_WINDOW
}

export function normalizeContextProfile(value: unknown): ContextProfile {
  return value === 'economy' || value === 'maximum' || value === 'balanced'
    ? value
    : 'balanced'
}

function positiveOverride(value: unknown): number | undefined {
  const n = Number(value)
  return typeof value === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

function clampWindow(value: number, window: number): number {
  return Math.max(1, Math.min(Math.floor(value), window))
}

/** Порог по проценту окна с потолком на якоре 1M. */
function anchored(window: number, pct: number): number {
  const scaled = Math.floor(window * pct / 100)
  const cap = Math.floor(ANCHOR_WINDOW * pct / 100)
  return Math.max(1, Math.min(scaled, cap))
}

function legacyHard(window: number): number {
  return Math.max(1, window - Math.floor(window * 12 / 100))
}

/**
 * Прежние ступени (до профилей): рекомендация 50%/220k, повтор 60%/280k,
 * лёгкая очистка 70%/200k, полная компакция 75% окна, но не ниже
 * min(80% окна, 500k). Ручные пороги валидируются и клампятся по окну.
 */
function legacyThresholds(
  window: number,
  compactRecommendTokens?: number,
  compactAutoTokens?: number,
): { recommendAt: number; repeatAt: number; lightAt: number; autoAt: number } {
  const base = (pct: number, cap = Number.POSITIVE_INFINITY): number =>
    Math.max(1, Math.min(Math.floor(window * pct / 100), cap))
  const pick = (override: unknown, auto: number): number => {
    const n = positiveOverride(override)
    return clampWindow(n === undefined ? auto : n, window)
  }

  let recommendAt = pick(compactRecommendTokens, base(50, 220_000))
  const autoAt = pick(compactAutoTokens, Math.max(base(80, 500_000), base(75)))
  const gap = window >= 4 ? 1 : 0
  const below = (value: number, upper: number): number => Math.max(1, Math.min(value, upper - gap))
  const lightAt = below(base(70, 200_000), autoAt)
  const repeatBase = below(base(60, 280_000), autoAt)
  const repeatAt = repeatBase > lightAt ? repeatBase : below(repeatBase, lightAt)
  recommendAt = below(recommendAt, repeatAt)
  return { recommendAt, repeatAt, lightAt, autoAt }
}

/**
 * Единый бюджет контекста.
 *
 * balanced на окне 1M: prepare 100k, light 140k, auto 200k, pressure 280k,
 * target 90k (включая системные токены), tail 50k. economy ниже, maximum
 * близок к прежней политике. contextShadow === true возвращает прежние
 * пороги и прежний tail (10% окна, минимум 3000).
 */
export function contextBudget(
  windowTokens: number,
  settings: ContextBudgetSettings = {},
): ContextBudget {
  const window = normalizeWindow(windowTokens)

  if (settings.contextShadow === true) {
    const legacy = legacyThresholds(window, settings.compactRecommendTokens, settings.compactAutoTokens)
    return {
      prepare: legacy.recommendAt,
      light: legacy.lightAt,
      auto: legacy.autoAt,
      pressure: legacy.repeatAt,
      target: Math.max(1, Math.min(Math.floor(window * 16 / 100), 160_000)),
      tail: Math.max(LEGACY_TAIL_MIN, Math.floor(window * LEGACY_TAIL_PCT / 100)),
      hard: legacyHard(window),
    }
  }

  const profile = normalizeContextProfile(settings.contextProfile)
  const spec = PROFILE_SPECS[profile]
  const gap = window >= 4 ? 1 : 0
  const below = (value: number, upper: number): number =>
    Math.max(1, Math.min(value, Math.max(1, upper - gap)))

  let prepare = anchored(window, spec.preparePct)
  let light = anchored(window, spec.lightPct)
  let auto = anchored(window, spec.autoPct)
  let pressure = anchored(window, spec.pressurePct)
  let target = anchored(window, spec.targetPct)
  let tail = anchored(window, spec.tailPct)
  let hard = Math.max(1, window - Math.floor(window * spec.reservePct / 100))

  // Ручной порог полной компакции не игнорируем: валидное значение важнее
  // профиля, ограничиваем только окном модели.
  const autoOverride = positiveOverride(settings.compactAutoTokens)
  if (autoOverride !== undefined) auto = clampWindow(autoOverride, window)

  // Младшие ступени не должны перескочить auto, даже если ручной порог ниже
  // авто-значения (та же семантика, что и у прежних порогов).
  light = below(light, auto)

  const prepareOverride = positiveOverride(settings.compactRecommendTokens)
  if (prepareOverride !== undefined) {
    const wanted = clampWindow(prepareOverride, window)
    // Валидный ручной порог сохраняем, если он помещается перед auto;
    // иначе подчиняем его auto (auto — старшая ступень).
    prepare = wanted < auto ? wanted : below(wanted, auto)
  } else {
    prepare = below(prepare, light)
  }
  // prepare < light < auto: ручной prepare подтягивает light вверх, но не
  // выше auto; авто-значения уже упорядочены и остаются нетронутыми.
  if (light <= prepare) light = below(Math.max(light, prepare + gap), auto)

  // pressure и hard остаются выше auto: ручной auto не должен делать аварию
  // «раньше» полной компакции. При обычных значениях это no-op.
  pressure = Math.min(window, Math.max(pressure, auto + gap))
  hard = Math.min(window, Math.max(hard, pressure + gap))

  target = Math.max(1, Math.min(target, auto))
  tail = Math.max(1, Math.min(tail, Math.max(1, target - gap)))

  return { prepare, light, auto, pressure, target, tail, hard }
}

/** Local reviews, never a mandate to summarize. Collapse a jump across several
 * checkpoints into a single review of the most recent snapshot. */
export function smartCheckpoint(tokens: number, budget: ContextBudget): { reached: number; next: number | null } {
  const { auto, pressure, hard } = budget
  if (tokens < auto) return { reached: 0, next: auto }
  if (pressure <= auto) return { reached: auto, next: null } // legacy shadow
  if (tokens >= hard) return { reached: hard, next: null }
  const span = pressure - auto
  const first = auto + Math.floor(span / 4)
  const second = auto + Math.floor(span * 5 / 8)
  if (tokens < first) return { reached: auto, next: first }
  if (tokens < second) return { reached: first, next: second }
  if (tokens < pressure) return { reached: second, next: pressure }
  // A manual auto just below pressure must not cause a review every token.
  const step = Math.max(1, Math.round(span * 3 / 8), Math.floor(budget.tail / 4))
  const reached = pressure + Math.floor((tokens - pressure) / step) * step
  return { reached, next: Math.min(hard, reached + step) }
}

export interface CleanupDecisionInput {
  /** Текущий объём контекста, токены. */
  tokens: number
  /** Сколько токенов уйдёт из контекста после очистки. */
  saved: number
  /** Длина неизменного префикса до первой правки, токены. */
  firstChange: number
  /** Сколько ещё запросов модель сделает с этим контекстом. */
  expectedCalls: number
  /** Токены прошлого запроса, прочитанные из кэша. */
  cacheRead?: number
  /** Токены прошлого запроса, записанные в кэш. */
  cacheWrite?: number
  /** Цена обычного входа за 1M токенов. */
  inputRate?: number
  /** Цена чтения из кэша за 1M токенов. */
  readRate?: number
  /** Цена записи в кэш за 1M токенов. */
  writeRate?: number
  /** Разовая стоимость резюме в тех же денежных единицах. */
  summaryCost?: number
  /** Стоимость будущего recall из архива/памяти. */
  recallCost?: number
  /** Порог давления из contextBudget. */
  pressure: number
  /** Аварийный порог из contextBudget. */
  hard: number
  /** Минимальная полезная экономия токенов. */
  minSavings: number
}

export interface CleanupDecision {
  apply: boolean
  reason: string
  /** Чистая денежная выгода, если цены известны. */
  benefit?: number
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function validPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Решает, применять ли очистку с учётом кэша и стоимости.
 *
 * Модель оценки:
 *  • если прошлый запрос был закэширован, удалённые токены в будущем стоили
 *    бы readRate (а без кэша — inputRate); экономия умножается на expectedCalls;
 *  • изменённый суффикс после firstChange нужно прогреть заново: премия
 *    (writeRate − ставка сохранённых токенов) на новые токены суффикса;
 *  • summaryCost и recallCost вычитаются один раз.
 *
 * Неизвестные readRate/writeRate трактуются консервативно (чтение из кэша
 * бесплатно, запись дороже входа), неизвестное состояние кэша — как полный
 * тёплый кэш; без inputRate денежную выгоду посчитать нельзя. Давление и
 * аварийный предел важнее экономии кэша, но не отменяют minSavings.
 */
export function decideCleanup(input: CleanupDecisionInput): CleanupDecision {
  const tokens = Math.max(0, finiteNonNeg(input.tokens) ?? 0)
  const savedRaw = Math.max(0, finiteNonNeg(input.saved) ?? 0)
  const saved = Math.min(savedRaw, tokens)
  const minSavings = Math.max(0, finiteNonNeg(input.minSavings) ?? 0)

  if (saved <= 0) return { apply: false, reason: 'no-savings' }
  if (saved < minSavings) return { apply: false, reason: 'below-min-savings' }

  const calls = Math.max(0, finiteNonNeg(input.expectedCalls) ?? 0)
  const firstChange = Math.min(tokens, Math.floor(Math.max(0, finiteNonNeg(input.firstChange) ?? 0)))
  const newTokens = Math.max(0, tokens - saved)
  const retainedPrefix = Math.min(firstChange, newTokens)
  const rewriteTokens = Math.max(0, newTokens - retainedPrefix)

  const pressure = Math.max(0, finiteNonNeg(input.pressure) ?? 0)
  const hard = Math.max(0, finiteNonNeg(input.hard) ?? 0)

  let benefit: number | undefined
  let recurring = 0
  let rewarm = 0
  let oneTimeCosts = 0
  let hadCache = false

  if (validPrice(input.inputRate)) {
    const inputRate = input.inputRate
    // Неизвестная скидка кэша: чтение считаем бесплатным (максимальная
    // потеря выгоды), запись — дорогой (2× входа). Это не даёт очистке
    // выглядеть выгоднее, чем она есть на самом деле.
    const readRate = finiteNonNeg(input.readRate) ?? 0
    const writeRate = finiteNonNeg(input.writeRate) ?? inputRate * 2

    const cacheRead = finiteNonNeg(input.cacheRead)
    const cacheWrite = finiteNonNeg(input.cacheWrite)
    const cacheKnown = cacheRead !== undefined || cacheWrite !== undefined
    const cachedTokens = cacheKnown
      ? Math.min(tokens, (cacheRead ?? 0) + (cacheWrite ?? 0))
      : tokens // неизвестно — консервативно считаем кэш тёплым
    hadCache = cachedTokens > 0

    const recurringRate = hadCache ? Math.min(inputRate, readRate) : inputRate
    recurring = calls * saved * recurringRate / 1_000_000
    if (hadCache) {
      // Из кэша теряется только суффикс после firstChange, который реально
      // был закэширован (cacheRead + cacheWrite прошлого запроса). Чем
      // больше закэшированный суффикс — тем дороже повторный прогрев.
      const invalidatedCache = Math.max(0, cachedTokens - firstChange)
      const warmTokens = Math.min(rewriteTokens, invalidatedCache)
      rewarm = warmTokens * Math.max(0, writeRate - recurringRate) / 1_000_000
    }
    oneTimeCosts = (finiteNonNeg(input.summaryCost) ?? 0) + (finiteNonNeg(input.recallCost) ?? 0)
    benefit = recurring - rewarm - oneTimeCosts
  }

  const withBenefit = (decision: CleanupDecision): CleanupDecision =>
    benefit === undefined ? decision : { ...decision, benefit }

  // Авария и высокое давление важнее экономии кэша. Проверяем после
  // минимальной полезной экономии: очистка без выигрыша не нужна даже в аварии.
  if (hard > 0 && tokens >= hard) return withBenefit({ apply: true, reason: 'hard-limit' })
  if (pressure > 0 && tokens >= pressure) return withBenefit({ apply: true, reason: 'pressure' })

  if (benefit === undefined) return { apply: false, reason: 'pricing-unknown' }
  if (benefit > 0) return { apply: true, reason: 'worthwhile', benefit }

  let reason = 'not-worthwhile'
  if (hadCache && rewarm > recurring - oneTimeCosts) reason = 'cache-rewarm'
  else if (oneTimeCosts > 0 && oneTimeCosts >= recurring - rewarm) reason = 'costs-exceed-benefit'
  return { apply: false, reason, benefit }
}

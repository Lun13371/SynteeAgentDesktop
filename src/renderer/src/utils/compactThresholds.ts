/**
 * Пороги «умного» сжатия контекста — renderer-сторона.
 *
 * Единая точка правды для порогов — `getCompactThresholds` в
 * `core/context/contextManager`. Здесь только ре-экспорт: числа в
 * карточке-напоминании и в фоновом авто-сжатии main обязаны совпадать,
 * поэтому дублировать формулу нельзя.
 *
 * Настройки читаются структурно (Partial<ContextSettings> + новые поля),
 * чтобы рендер не падал, если в сохранённых настройках полей ещё нет.
 */
import { getCompactThresholds as coreGetCompactThresholds } from '../../../core/context/contextManager'
import type { CleanupPreview } from '../../../shared/compactPreview'

export type ContextProfile = 'economy' | 'balanced' | 'maximum'

export const DEFAULT_CONTEXT_PROFILE: ContextProfile = 'balanced'

export const CONTEXT_PROFILE_LABELS: Record<ContextProfile, string> = {
  economy: 'Экономный',
  balanced: 'Сбалансированный',
  maximum: 'Максимальный контекст',
}

export const CONTEXT_PROFILE_HINTS: Record<ContextProfile, string> = {
  economy: 'Раньше готовит и сжимает историю, держит меньший рабочий бюджет — меньше расходов и лишних токенов в запросе.',
  balanced: 'Оптимальный баланс места для текущей задачи и расходов. Сжатие идёт само, без постоянных вопросов. По умолчанию.',
  maximum: 'Дольше сохраняет историю дословно и откладывает сжатие — для больших задач, ценой большего числа токенов.',
}

export function isContextProfile(value: unknown): value is ContextProfile {
  return value === 'economy' || value === 'balanced' || value === 'maximum'
}

export interface CompactPrefsSource {
  smartAutoCompact?: boolean
  compactReminders?: boolean
  showCompactResult?: boolean
  compactRelevance?: boolean
  compactRecommendTokens?: number
  compactAutoTokens?: number
  contextProfile?: ContextProfile | string
  contextShadow?: boolean
}

export interface ResolvedCompactPrefs {
  smartAutoCompact: boolean
  compactReminders: boolean
  showCompactResult: boolean
  compactRelevance: boolean
  /** 0 — порог выводится из окна модели. */
  compactRecommendTokens: number
  /** 0 — порог выводится из окна модели. */
  compactAutoTokens: number
  contextProfile: ContextProfile
  contextShadow: boolean
}

export interface CompactThresholds {
  /** Пора показать ненавязчивое напоминание. */
  recommendAt: number
  /** Повторное напоминание после «Позже». */
  repeatAt: number
  /** Порог лёгкой очистки инструментов (janitor, без AI-резюме). */
  lightAt: number
  /** Порог полной smart-компакции (AI-резюме старой истории). */
  autoAt: number
}

export const DEFAULT_COMPACT_PREFS: ResolvedCompactPrefs = {
  smartAutoCompact: true,
  // Напоминания в чате — только по явному включению. При работающем
  // smartAutoCompact пользователь не должен видеть постоянную карточку.
  compactReminders: false,
  showCompactResult: true,
  compactRelevance: true,
  compactRecommendTokens: 0,
  compactAutoTokens: 0,
  contextProfile: DEFAULT_CONTEXT_PROFILE,
  contextShadow: false,
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function numOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/** Резолвит настройки сжатия из сырого `settings.contextSettings`. */
export function readCompactPrefs(raw: unknown): ResolvedCompactPrefs {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as CompactPrefsSource
  // Старые настройки сохранялись полным объектом с дефолтом
  // compactReminders: true. После появления профиля (contextProfile) это уже
  // не явный opt-in: при работающем auto напоминания не показываем, пока
  // пользователь осознанно не включит их в новой версии.
  const legacyAutoReminders = rec.smartAutoCompact === true
    && rec.compactReminders === true
    && !('contextProfile' in rec)
  return {
    smartAutoCompact: boolOr(rec.smartAutoCompact, DEFAULT_COMPACT_PREFS.smartAutoCompact),
    compactReminders: legacyAutoReminders
      ? false
      : boolOr(rec.compactReminders, DEFAULT_COMPACT_PREFS.compactReminders),
    showCompactResult: boolOr(rec.showCompactResult, DEFAULT_COMPACT_PREFS.showCompactResult),
    compactRelevance: boolOr(rec.compactRelevance, DEFAULT_COMPACT_PREFS.compactRelevance),
    compactRecommendTokens: numOr(rec.compactRecommendTokens, DEFAULT_COMPACT_PREFS.compactRecommendTokens),
    compactAutoTokens: numOr(rec.compactAutoTokens, DEFAULT_COMPACT_PREFS.compactAutoTokens),
    contextProfile: isContextProfile(rec.contextProfile) ? rec.contextProfile : DEFAULT_CONTEXT_PROFILE,
    contextShadow: boolOr(rec.contextShadow, DEFAULT_COMPACT_PREFS.contextShadow),
  }
}

/**
 * Доля окна, после которой контекст считается «раздутым». Оставлено для
 * совместимости (используется только в подписях UI) — сами пороги считает
 * core, чтобы числа не расходились с main.
 *
 * Двухступенчатость: light = min(70% окна, 200k), полная компакция = 75% окна
 * (не ниже прежних min(80% окна, 500k) — на 1M это 750k). Ниже — доля окна
 * для ЛЁГКОЙ ступени.
 */
export function compactAutoFraction(windowTokens: number): number {
  if (windowTokens >= 1_000_000) return 0.2
  if (windowTokens >= 500_000) return 0.4
  if (windowTokens >= 256_000) return 0.7
  return 0.7
}

/**
 * Пороги сжатия — ре-экспорт core-функции того же имени.
 * `compactRecommendTokens` / `compactAutoTokens` = 0 → вывод из окна модели.
 */
export function getCompactThresholds(windowTokens: number, settings: Partial<CompactPrefsSource> | unknown): CompactThresholds {
  // Окно ещё неизвестно (кольцо до первого замера) — порогов нет, иначе UI
  // показал бы «рекомендацию» от дефолтного окна, которого в чате нет.
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) {
    return { recommendAt: 0, repeatAt: 0, lightAt: 0, autoAt: 0 }
  }
  return coreGetCompactThresholds(windowTokens, readCompactPrefs(settings))
}

// ── Что сделает кнопка «Сжать сейчас» ───────────────────────────────────────
// Кнопка не выбирает режим сама: решение принимает main (chat:compactSuggested)
// по своему замеру — там известен вес системного промпта, схем и проекций
// джанитора. Здесь только текст для человека, посчитанный по ТЕМ ЖЕ порогам,
// чтобы подпись не разошлась с тем, что реально произойдёт.

export type SuggestedCompactMode = 'light' | 'smart'

export interface CompactSuggestion {
  mode: SuggestedCompactMode
  /** Подпись на кнопке — что именно произойдёт. */
  label: string
  /** Тултип: цена и что останется в контексте. */
  hint: string
  /** Работы для кнопки прямо сейчас нет (чистить нечего) — подпись это и говорит. */
  idle?: boolean
}

function formatSavedTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(Math.round(n))
}

/**
 * Что сделает кнопка. Пороги — те же, что у main (`getCompactThresholds`), а
 * `preview` (chat:compactPreview) говорит, есть ли вообще что чистить:
 *   • ≥ autoAt                 → «Сжать с резюме» (сначала чистка, потом AI);
 *   • есть кандидаты           → «Очистить инструменты · ≈Nk»;
 *   • чистить нечего (≥ light) → «Инструменты очищены ✓» / «Очистка не требуется».
 * Раньше кнопка судила только по числу токенов и предлагала очистку сразу
 * после того, как автосжатие её уже выполнило.
 */
export function suggestCompact(
  tokens: number,
  thresholds: CompactThresholds,
  preview?: CleanupPreview | null,
): CompactSuggestion {
  if (thresholds.autoAt > 0 && tokens >= thresholds.autoAt) {
    return {
      mode: 'smart',
      label: 'Сжать с резюме',
      hint: 'Сначала бесплатная очистка инструментов, затем старая история уйдёт в резюме — свежий хвост останется дословно',
    }
  }
  const overLight = thresholds.lightAt > 0 && tokens >= thresholds.lightAt
  if (preview && preview.janitorEnabled) {
    if (preview.available) {
      const saved = formatSavedTokens(preview.estimatedSavings)
      return {
        mode: 'light',
        label: saved ? `Очистить инструменты · ≈${saved}` : 'Очистить инструменты',
        hint: `Свернуть повторные и устаревшие результаты инструментов (${preview.actions} шт${saved ? `, ≈${saved} tok` : ''}) — без вызова AI, переписка не сжимается`,
      }
    }
    // Кандидатов нет: выше порога это статус, ниже — та же кнопка без работы.
    const last = preview.lastCleanup
    return {
      mode: 'light',
      idle: true,
      label: overLight ? (last ? 'Инструменты очищены ✓' : 'Очистка не требуется') : 'Очистить инструменты',
      hint: last
        ? `Повторных и устаревших результатов инструментов нет — последняя очистка дала −${formatSavedTokens(last.saved) || '0'} tok. Переписка не сжимается.`
        : 'Повторных и устаревших результатов инструментов нет — чистить нечего. Переписка не сжимается.',
    }
  }
  return {
    mode: 'light',
    label: 'Очистить инструменты',
    hint: 'Свернуть повторные и устаревшие результаты инструментов — без вызова AI, переписка не сжимается',
  }
}

// ── Snooze-состояние напоминания (per chat, переживает перезапуск) ──────────
// 'repeat'    — «Позже»: карточка вернётся на repeatAt.
// 'closed'    — «✕»: молчим до следующего сжатия контекста в этом чате.
// 'compacted' — сжатие только что прошло: карточка перевзводится не сразу, а
//               после заметного ПРИРОСТА контекста. Раньше здесь просто
//               стирался snooze, а recommendAt (150k) ниже «пола» после
//               сжатия (системный промпт + схемы тулов + резюме + свежий
//               хвост ≈ 150-160k) — поэтому карточка возвращалась мгновенно
//               и предлагала сжимать то, что уже сжато.
export interface CompactSnoozeState {
  mode: 'repeat' | 'closed' | 'compacted'
  at: number
  /** Токенов в контексте сразу после сжатия — база для отсчёта прироста. */
  tokens?: number
  /** Версия формата записи (см. SNOOZE_VERSION). */
  v?: number
}

/**
 * Версия записи snooze. `compacted` без версии писались старой логикой,
 * которая перевзводила напоминание на КАЖДОЙ лёгкой авто-очистке (база =
 * контекст сразу после неё) — порог карточки уезжал на +10% окна при каждом
 * проходе, и напоминание не показывалось никогда. Такие записи игнорируем:
 * иначе у пользователя с уже накопленным snooze карточка так и не вернётся.
 */
const SNOOZE_VERSION = 2

const SNOOZE_PREFIX = 'syntee.compactSnooze.'

function snoozeKey(chatId: string): string {
  return SNOOZE_PREFIX + chatId
}

export function loadCompactSnooze(chatId: string | null | undefined): CompactSnoozeState | null {
  if (!chatId) return null
  try {
    const raw = window.localStorage.getItem(snoozeKey(chatId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<CompactSnoozeState>
    if (parsed?.mode !== 'repeat' && parsed?.mode !== 'closed' && parsed?.mode !== 'compacted') return null
    // Устаревший перевзвод после лёгкой очистки — не доверяем базе прироста.
    if (parsed.mode === 'compacted' && parsed.v !== SNOOZE_VERSION) return null
    return {
      mode: parsed.mode,
      at: typeof parsed.at === 'number' ? parsed.at : 0,
      ...(typeof parsed.tokens === 'number' && Number.isFinite(parsed.tokens) ? { tokens: parsed.tokens } : {}),
      ...(typeof parsed.v === 'number' ? { v: parsed.v } : {}),
    }
  } catch {
    return null
  }
}

/** `tokens` — контекст на момент сжатия (для mode='compacted' — база прироста). */
export function saveCompactSnooze(
  chatId: string | null | undefined,
  mode: CompactSnoozeState['mode'],
  tokens?: number,
): void {
  if (!chatId) return
  try {
    const state: CompactSnoozeState = {
      mode,
      at: Date.now(),
      v: SNOOZE_VERSION,
      ...(typeof tokens === 'number' && Number.isFinite(tokens) ? { tokens } : {}),
    }
    window.localStorage.setItem(snoozeKey(chatId), JSON.stringify(state))
  } catch { /* приватный режим / квота — напоминание просто не запомнится */ }
}

/**
 * Прирост контекста, после которого напоминание перевзводится после сжатия.
 *
 * 10% окна, но не меньше 20k: на 1M-окне это +100k к тому, что осталось после
 * сжатия (≈151k → карточка вернётся на ~252k), на 128k — +20k.
 */
export function compactRearmGrowth(windowTokens: number): number {
  const pct = Number.isFinite(windowTokens) && windowTokens > 0 ? Math.round(windowTokens * 0.1) : 0
  return Math.max(20_000, pct)
}

/** Сброс «молчания» — после любого сжатия контекста в этом чате. */
export function clearCompactSnooze(chatId: string | null | undefined): void {
  if (!chatId) return
  try {
    window.localStorage.removeItem(snoozeKey(chatId))
  } catch { /* noop */ }
}

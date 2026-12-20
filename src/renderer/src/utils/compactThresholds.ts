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

export interface CompactPrefsSource {
  smartAutoCompact?: boolean
  compactReminders?: boolean
  showCompactResult?: boolean
  compactRelevance?: boolean
  compactRecommendTokens?: number
  compactAutoTokens?: number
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
}

export interface CompactThresholds {
  /** Пора показать ненавязчивое напоминание. */
  recommendAt: number
  /** Повторное напоминание после «Позже». */
  repeatAt: number
  /** Порог, на котором main сжимает сам (smartAutoCompact). */
  autoAt: number
}

export const DEFAULT_COMPACT_PREFS: ResolvedCompactPrefs = {
  smartAutoCompact: true,
  compactReminders: true,
  showCompactResult: true,
  compactRelevance: true,
  compactRecommendTokens: 0,
  compactAutoTokens: 0,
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
  return {
    smartAutoCompact: boolOr(rec.smartAutoCompact, DEFAULT_COMPACT_PREFS.smartAutoCompact),
    compactReminders: boolOr(rec.compactReminders, DEFAULT_COMPACT_PREFS.compactReminders),
    showCompactResult: boolOr(rec.showCompactResult, DEFAULT_COMPACT_PREFS.showCompactResult),
    compactRelevance: boolOr(rec.compactRelevance, DEFAULT_COMPACT_PREFS.compactRelevance),
    compactRecommendTokens: numOr(rec.compactRecommendTokens, DEFAULT_COMPACT_PREFS.compactRecommendTokens),
    compactAutoTokens: numOr(rec.compactAutoTokens, DEFAULT_COMPACT_PREFS.compactAutoTokens),
  }
}

/**
 * Доля окна, после которой контекст считается «раздутым». Оставлено для
 * совместимости (используется только в подписях UI) — сами пороги считает
 * core, чтобы числа не расходились с main.
 */
export function compactAutoFraction(windowTokens: number): number {
  if (windowTokens >= 1_000_000) return 0.3
  if (windowTokens >= 500_000) return 0.6
  if (windowTokens >= 256_000) return 0.7
  return 0.8
}

/**
 * Пороги сжатия — ре-экспорт core-функции того же имени.
 * `compactRecommendTokens` / `compactAutoTokens` = 0 → вывод из окна модели.
 */
export function getCompactThresholds(windowTokens: number, settings: Partial<CompactPrefsSource> | unknown): CompactThresholds {
  // Окно ещё неизвестно (кольцо до первого замера) — порогов нет, иначе UI
  // показал бы «рекомендацию» от дефолтного окна, которого в чате нет.
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) {
    return { recommendAt: 0, repeatAt: 0, autoAt: 0 }
  }
  return coreGetCompactThresholds(windowTokens, readCompactPrefs(settings))
}

// ── Snooze-состояние напоминания (per chat, переживает перезапуск) ──────────
// 'repeat' — «Позже»: карточка вернётся на repeatAt.
// 'closed' — «✕»: молчим до следующего сжатия контекста в этом чате.
export interface CompactSnoozeState {
  mode: 'repeat' | 'closed'
  at: number
}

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
    if (parsed?.mode !== 'repeat' && parsed?.mode !== 'closed') return null
    return { mode: parsed.mode, at: typeof parsed.at === 'number' ? parsed.at : 0 }
  } catch {
    return null
  }
}

export function saveCompactSnooze(chatId: string | null | undefined, mode: CompactSnoozeState['mode']): void {
  if (!chatId) return
  try {
    window.localStorage.setItem(snoozeKey(chatId), JSON.stringify({ mode, at: Date.now() } satisfies CompactSnoozeState))
  } catch { /* приватный режим / квота — напоминание просто не запомнится */ }
}

/** Сброс «молчания» — после любого сжатия контекста в этом чате. */
export function clearCompactSnooze(chatId: string | null | undefined): void {
  if (!chatId) return
  try {
    window.localStorage.removeItem(snoozeKey(chatId))
  } catch { /* noop */ }
}

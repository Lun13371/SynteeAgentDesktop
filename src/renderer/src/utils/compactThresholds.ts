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
  /** Порог лёгкой очистки инструментов (janitor, без AI-резюме). */
  lightAt: number
  /** Порог полной smart-компакции (AI-резюме старой истории). */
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
 *
 * Двухступенчатость: light = min(70% окна, 200k), полная компакция =
 * min(80% окна, 500k). Ниже — доля окна для ЛЁГКОЙ ступени.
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
}

export function suggestCompact(tokens: number, thresholds: CompactThresholds): CompactSuggestion {
  if (thresholds.autoAt > 0 && tokens >= thresholds.autoAt) {
    return {
      mode: 'smart',
      label: 'Сжать с резюме',
      hint: 'Сначала бесплатная очистка инструментов, затем старая история уйдёт в резюме — свежий хвост останется дословно',
    }
  }
  if (thresholds.lightAt > 0 && tokens >= thresholds.lightAt) {
    return {
      mode: 'light',
      label: 'Очистить инструменты',
      hint: 'Свернуть повторные и устаревшие результаты инструментов — без вызова AI, переписка не сжимается',
    }
  }
  return {
    mode: 'light',
    label: 'Сжать по-умному',
    hint: 'Сначала очистка инструментов; резюме — только если чистки не хватит',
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
    if (parsed?.mode !== 'repeat' && parsed?.mode !== 'closed' && parsed?.mode !== 'compacted') return null
    return {
      mode: parsed.mode,
      at: typeof parsed.at === 'number' ? parsed.at : 0,
      ...(typeof parsed.tokens === 'number' && Number.isFinite(parsed.tokens) ? { tokens: parsed.tokens } : {}),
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

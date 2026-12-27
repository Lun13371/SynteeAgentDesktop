/**
 * Renderer-адаптер к единому расчёту бюджета активного контекста.
 *
 * Формулы профилей (экономный / сбалансированный / максимальный) и
 * расширенного теневого расчёта живут в core/context/contextGovernor.
 * Здесь только валидация ответа и защита UI от нечисловых значений.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- core/contextGovernor чистый (без Node); tsconfig.web не включает src/core.
import { contextBudget as coreContextBudget } from '../../../core/context/contextGovernor'
import type { ContextProfile } from './compactThresholds'

export interface ContextBudgetView {
  prepare: number
  light: number
  auto: number
  pressure: number
  target: number
  tail: number
  hard: number
}

export interface ContextBudgetSettings {
  contextProfile?: ContextProfile | string
  compactRecommendTokens?: number
  compactAutoTokens?: number
  contextShadow?: boolean
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function normalize(raw: Partial<ContextBudgetView> | null | undefined): ContextBudgetView | null {
  if (!raw || typeof raw !== 'object') return null
  const budget: ContextBudgetView = {
    prepare: finite(raw.prepare),
    light: finite(raw.light),
    auto: finite(raw.auto),
    pressure: finite(raw.pressure),
    target: finite(raw.target),
    tail: finite(raw.tail),
    hard: finite(raw.hard),
  }
  // Нулевой target означает, что бюджет для этого окна/настроек ещё не
  // определён — показывать «0 tok» вместо реального значения нельзя.
  return budget.target > 0 ? budget : null
}

/**
 * Активный бюджет для окна модели. Окно 0 / мусор → null: UI не рисует
 * выдуманные числа до первого реального замера контекста.
 */
export function resolveActiveContextBudget(
  windowTokens: number,
  settings: ContextBudgetSettings = {},
): ContextBudgetView | null {
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return null
  try {
    return normalize(coreContextBudget(windowTokens, {
      contextProfile: settings.contextProfile,
      compactRecommendTokens: settings.compactRecommendTokens,
      compactAutoTokens: settings.compactAutoTokens,
      contextShadow: settings.contextShadow,
    }))
  } catch {
    return null
  }
}

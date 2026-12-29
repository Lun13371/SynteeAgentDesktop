/**
 * Context Manager — управление контекстом чата и результатами тулов.
 * Использует js-tiktoken для точного подсчёта токенов (cl100k_base — стандарт OpenAI/Anthropic/Gemini).
 */

// ─── ТОЧНЫЙ ПОДСЧЁТ ТОКЕНОВ — делегируем в usageTracker ──────────────────────
// (encoder кэширован в одном месте, без дублирования)

export {
  estimateTokens, estimateMessagesTokens, estimateMessagesTokensAsync,
  truncateToTokensAsync, TOOL_SCHEMAS_OVERHEAD,
  getHardLimitTokens, getHardLimitTargetTokens, ROLLING_TRIGGER_PCT,
} from '../tokens/usageTracker'
import { estimateMessagesTokensAsync } from '../tokens/usageTracker'
import { getCatalogModel } from '../tokens/modelCatalog'
import {
  carryOverUserConstraints, checkSummaryQuality, clipPreservingEdges, fitSummaryToBudgetAsync,
  summaryBudgetTokens, extractSummaryAnchors,
} from './summaryQuality'
import { contextBudget, normalizeContextProfile, type ContextProfile } from './contextGovernor'

// ─── ПОЛУЧЕНИЕ contextWindow ОТ АКТИВНОЙ МОДЕЛИ ──────────────────────────────
// Единый источник истины — делегируем в ModelContextLimits

import { getContextLimit } from '../tokens/ModelContextLimits'
import { BUILTIN_MODELS } from '../../shared/data/builtinModels'
import { DEFAULT_SETTINGS } from '../../shared/constants'
import { getGatewayModelsCache, GATEWAY_PROVIDER_ID } from '../tokens/gatewayModelsCache'
import type { ModelMeta, ModelAssignment } from '../../shared/types'

export function getModelContextWindow(
  storeData: Record<string, unknown>,
  role: 'main' | 'subagent' = 'main',
  requested?: { modelId: string; providerId?: string },
): number {
  const assignments = storeData.modelAssignments as ModelAssignment[] | undefined
  // Суб-агент может иметь свою модель — если она не назначена, поведение
  // совпадает с AIClient.chatWithTools (fallback на 'main').
  const roleAssignment = role === 'subagent' ? assignments?.find(a => a.role === 'subagent') : undefined
  const mainAssignment = assignments?.find(a => a.role === 'main')
  const assignment = roleAssignment?.modelId ? roleAssignment : mainAssignment
  const legacySubagentModel = role === 'subagent' ? storeData.subagentModel as string | undefined : undefined
  const modelId = requested?.modelId || roleAssignment?.modelId || legacySubagentModel
    || mainAssignment?.modelId || (storeData.mainModel as string | undefined) || DEFAULT_SETTINGS.mainModel
  const providerId = requested ? requested.providerId ?? '' : legacySubagentModel && !roleAssignment?.modelId
    ? roleAssignment?.providerId ?? '' : assignment?.providerId ?? ''

  // 1. Кастомные модели — пользователь мог задать явно
  const customModels = storeData.customModels as ModelMeta[] | undefined
  const custom = customModels?.find(m => m.id === modelId && m.providerId === providerId)
  if (custom?.contextWindow && Number.isFinite(custom.contextWindow) && custom.contextWindow > 0) return custom.contextWindow

  // 2. Модели Syntee-Gateway + каталог models.dev — берём МАКСИМУМ.
  // Gateway отдаёт max_tokens (часто это output-лимит, а не контекстное окно),
  // каталог models.dev знает честный contextWindow, но не знает провайдера
  // 'syntee-gateway' и через vendor-sniff может не найти модель (glm-5.3 нет в
  // каталоге → только gateway). Берём max(gateway, catalog): contextWindow не
  // может быть меньше max_output, так что большее число — корректный контекст.
  if (providerId === GATEWAY_PROVIDER_ID) {
    const gw = getGatewayModelsCache().find(m => m.id === modelId)
    const gwCtx = gw?.contextWindow ?? 0
    const fromCatalog = getCatalogModel(providerId, modelId)
    const catalogCtx = fromCatalog?.contextWindow ?? 0
    const best = Math.max(gwCtx, catalogCtx)
    if (best > 0) return best
  }

  // 3. Каталог models.dev (живые данные) — для не-gateway провайдеров
  const fromCatalog = getCatalogModel(providerId, modelId)
  if (fromCatalog?.contextWindow && fromCatalog.contextWindow > 0) return fromCatalog.contextWindow

  // 4. Builtin модели
  const builtin = BUILTIN_MODELS.find(m => m.id === modelId)
  if (builtin?.contextWindow && builtin.contextWindow > 0) return builtin.contextWindow

  // 5. Единая таблица ModelContextLimits (частичное совпадение)
  const limit = getContextLimit(modelId)
  if (limit > 0) return limit

  return 128_000  // безопасный дефолт — лучше занижать чем завышать
}

// ─── НАСТРОЙКИ КОНТЕКСТА ──────────────────────────────────────────────────────

export interface ContextSettings {
  // Tool truncation
  toolTruncEnabled: boolean
  toolMaxChars: number

  // Rolling window + summary
  rollingEnabled: boolean
  rollingTriggerPct: number
  rollingKeepFirst: number
  rollingKeepLast: number
  contextLimitTokens: number

  // Token counter
  tokenCounterEnabled: boolean
  /** Load large MCP tool catalogues on demand. */
  deferredMcpTools: boolean

  // Diff journal
  diffJournalEnabled: boolean
  diffJournalLines: number

  // File Map
  fileMapEnabled: boolean

  // ── Smart compaction ──────────────────────────────────────────────────────
  /** Автосжатие «умным» режимом (smart) без ручного /compact. */
  smartAutoCompact: boolean
  /** Показывать напоминания о приближении к порогу контекста. */
  compactReminders: boolean
  /** Показывать пользователю результат компакции (что ушло в резюме). */
  showCompactResult: boolean
  /** Relevance-гейт: сжимать только когда есть реальная польза. */
  compactRelevance: boolean
  /** Порог «рекомендуется сжать», токены. 0 = авто (min(50%, 150k)). */
  compactRecommendTokens: number
  /**
   * Порог ПОЛНОЙ авто-компакции (AI-резюме), токены.
   * 0 = авто по профилю контекста: на 1M balanced это 200k, economy ниже,
   * maximum близок к прежним 750k. Лёгкая очистка инструментов (без AI) идёт
   * раньше — на lightAt, и только если она не сняла давление, запускается
   * полное сжатие. Валидное ручное значение (>0) важнее профиля.
   */
  compactAutoTokens: number
  /** Профиль локального бюджета контекста. По умолчанию balanced. */
  contextProfile?: ContextProfile
  /** Вернуть прежнее поведение порогов и хвоста (сравнение/откат). */
  contextShadow?: boolean
  /** Run-local optional builtins hidden from the first request; never persisted. */
  deferredBuiltins?: string[]
}

export const DEFAULT_CONTEXT_SETTINGS: ContextSettings = {
  toolTruncEnabled: true,
  toolMaxChars: 6000,          // было 8000 — достаточно, outline компенсирует
  rollingEnabled: true,
  rollingTriggerPct: 85,       // авто-компакция на 85% контекста
  rollingKeepFirst: 2,
  rollingKeepLast: 20,         // было 12 — больше свежей истории
  contextLimitTokens: 200_000,
  tokenCounterEnabled: true,
  deferredMcpTools: true,
  diffJournalEnabled: true,
  diffJournalLines: 15,        // было 5 — больше деталей о правках в рабочей памяти
  fileMapEnabled: true,
  smartAutoCompact: true,
  compactReminders: true,
  showCompactResult: true,
  compactRelevance: true,
  compactRecommendTokens: 0,   // 0 = авто: prepare профиля (balanced на 1M — 100k)
  compactAutoTokens: 0,        // 0 = авто: auto профиля (balanced на 1M — 200k)
  contextProfile: 'balanced',
  contextShadow: false,
}

export function getContextSettings(input: Record<string, unknown> | Partial<ContextSettings>): ContextSettings {
  const rec = input as Record<string, unknown>
  const saved = ('toolTruncEnabled' in rec || 'rollingEnabled' in rec || 'tokenCounterEnabled' in rec || 'deferredMcpTools' in rec
    || 'contextProfile' in rec || 'contextShadow' in rec)
    ? rec as Partial<ContextSettings>
    : (rec['contextSettings'] ?? {}) as Partial<ContextSettings>
  const merged = { ...DEFAULT_CONTEXT_SETTINGS, ...saved }
  return {
    ...merged,
    contextProfile: normalizeContextProfile(saved.contextProfile ?? DEFAULT_CONTEXT_SETTINGS.contextProfile),
    contextShadow: typeof saved.contextShadow === 'boolean' ? saved.contextShadow : DEFAULT_CONTEXT_SETTINGS.contextShadow,
  }
}

// ─── Пороги сжатия ───────────────────────────────────────────────────────────
// Единый локальный бюджет — contextBudget() из contextGovernor.ts. Профили:
//   economy  — ниже balanced, чтобы реже подходить к пределу;
//   balanced — на 1M: prepare 100k, light 140k, auto 200k, pressure 280k,
//              target 90k (включая системные), tail 50k;
//   maximum  — близко к прежней политике (на 1M auto ~720k).
// На меньших окнах бюджеты пропорционально уменьшаются, на больших — не
// растут выше якорей 1M. Ручные compactRecommendTokens / compactAutoTokens
// (валидные >0) не игнорируются, а ограничиваются окном; 0/мусор → авто.
//
// getCompactThresholds — адаптер под прежний контракт main/renderer:
//   recommendAt = budget.prepare  («пора готовиться», напоминание);
//   repeatAt    = budget.pressure (настойчивое напоминание, высокое давление);
//   lightAt     = budget.light    (лёгкая очистка без вызова AI);
//   autoAt      = budget.auto     (полная smart-компакция, если окупается).
// contextShadow === true возвращает прежние ступени и прежний хвост:
// на 1M это 220k / 280k / 200k / 750k и tail 100k.

export interface CompactThresholds {
  /** Порог, после которого пользователю показывается напоминание. */
  recommendAt: number
  /** Порог повторного/настойчивого напоминания (высокое давление). */
  repeatAt: number
  /** Порог лёгкой очистки инструментов (janitor, без вызова AI). */
  lightAt: number
  /** Порог полной smart-компакции (резюме старой части истории). */
  autoAt: number
}

export function getCompactThresholds(
  windowTokens: number,
  settings: Partial<ContextSettings> = {},
): CompactThresholds {
  const budget = contextBudget(windowTokens, {
    contextProfile: settings.contextProfile,
    compactAutoTokens: settings.compactAutoTokens,
    compactRecommendTokens: settings.compactRecommendTokens,
    contextShadow: settings.contextShadow,
  })
  return {
    recommendAt: budget.prepare,
    repeatAt: budget.pressure,
    lightAt: budget.light,
    autoAt: budget.auto,
  }
}

// ─── 1. TOOL RESULT TRUNCATION ───────────────────────────────────────────────

export function truncateToolResult(output: string, maxChars: number): string {
  if (output.length <= maxChars) return output
  const half = Math.floor(maxChars / 2)
  const head = output.slice(0, half)
  const tail = output.slice(-Math.floor(half * 0.3))
  const removed = output.length - half - Math.floor(half * 0.3)
  return `${head}\n\n...[обрезано ${removed} симв, показано начало и конец]...\n\n${tail}`
}

// ─── 2. ROLLING WINDOW + SUMMARY ─────────────────────────────────────────────

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  /** Visual tool-result sources; hydrated only at the agent request boundary. */
  imagePaths?: string[]
  /** Джанитор заменил content резюме/свёрткой — точного контента здесь больше
   *  нет. Точный текст можно получить через recall или новым чтением. */
  janitorCollapsed?: boolean
  /** Failed, visual or diff results must retain their exact contents. */
  janitorProtected?: boolean
  contextPinned?: boolean
  /** Transient scan flag: allow proven deduplication but not lossy summaries. */
  smartKeepExact?: boolean
  /** Результат усечён ТОЛЬКО в AI-копии истории (per-tool потолок как в ране).
   *  В БД лежит полный оригинал, поэтому персист такой view-усечённый текст
   *  обратно в tool_steps писать нельзя. */
  viewTruncated?: boolean
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
  name?: string
  /** ID исходного Message из БД. Ставится messageToContextMessages.
   *  Нужен compaction-логике для вычисления boundary (границы middle/tail)
   *  без удаления из БД: по tail-messageIds находим createdAt граничного
   *  Message и ставим divider.createdAt = boundary - 1. */
  messageId?: string
  /**
   * Роль исходного Message из БД. Отдельно от `role`, потому что одна запись
   * ChatMessage может быть искусственной: §steer-реплики и todo-маркеры
   * вставляются с ролью 'user' внутрь assistant-сообщения. Без этого признака
   * smart-сжатие принимало такой сегмент за начало нового обмена и резало
   * историю посреди одного хода агента.
   */
  sourceRole?: 'user' | 'assistant' | 'system' | 'tool'
  /**
   * Текст дорисован рендерером истории (например, суффикс `[History: …]` у
   * старых analyze_image или синтетический «нет результата»). В БД такой
   * content писаться НЕ должен — он не является реальным tool-результатом.
   */
  synthesizedContent?: boolean
  /** Anthropic extended thinking blocks (with signatures). Echoed back in
   *  subsequent rounds alongside tool_use — Anthropic API rejects the next
   *  request with 400 if thinking blocks are stripped from the assistant
   *  message that also contained tool_use. */
  thinking_blocks?: Array<{ thinking: string; signature: string }>
  /** OpenAI-compatible reasoning_content (GLM/DeepSeek/Qwen thinking mode).
   *  Some providers (LiteLLM proxy for glm and deepseek-r1) return 400 if the
   *  assistant message that produced reasoning_content is echoed back in the
   *  next round WITHOUT the field — the proxy validates thinking-mode output
   *  is round-tripped. Filled from message.thinking in chatContextHelpers.
   *  Anthropic native path ignores it (convertMessagesToAnthropic drops it). */
  reasoning_content?: string
  /** J2 cache-friendly: маркер стабильной границы истории для Anthropic prompt
   *  caching. Ставится Agent'ом только в момент компакции (эпохи), между
   *  компакциями не двигается → префикс до якоря кэшируется и даёт cache hit. */
  cacheAnchor?: boolean
}

export interface CompressResult {
  messages: ChatMessage[]
  compressed: boolean
  /** Кол-во РЕАЛЬНЫХ сообщений (Message), ушедших в summary — не ChatMessages
   *  (один Message разворачивается в десятки ChatMessages). */
  removedCount: number
  /** Кол-во tool-результатов в tail, ужатых токен-капом (структура целая). */
  trimmedToolResults?: number
  summaryAdded: boolean
  summaryContent?: string
  /** Фактическое кол-во ChatMessage оставленных в head. Нужно вызывающему
   *  коду для вычисления middle-индексов в исходном Message[] (удаление из БД). */
  headCount?: number
  /** Фактическое кол-во ChatMessage оставленных в tail. */
  tailCount?: number
  /** Smart-режим: причина отказа от сжатия (compressed=false), для логов/UI. */
  skipReason?: string
}

// ─── Компактные доказательства чтения файлов для суммаризатора ───────────────
// Раньше read_file/read_files сворачивались в первые 300 символов всего
// результата: терялись все файлы кроме первого, реальные диапазоны строк и
// полезные сигнатуры из середины/конца. Теперь разбираем фактический формат
// fileRead.ts (заголовок + нумерованные строки + хвостовые подсказки) и
// сохраняем путь, диапазон строк, несколько точных сигнатур из разных частей
// и подсказку продолжения. Целые файлы не копируем.
const READ_FILE_EVIDENCE_CHARS = 520
const READ_FILES_EVIDENCE_CHARS = 1000
const READ_FILE_MAX_SIGNATURES = 5
const READ_FILES_MAX_SIGNATURES = 4
const SIGNATURE_LINE_MAX_CHARS = 110

interface ReadEvidencePart {
  file: string
  from: number
  to: number
  total: number
  sigs: string[]
  hint?: string
  error?: string
}

const READ_SIGNATURE_PATTERNS: RegExp[] = [
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?function\s+([\w$]+)/,
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|type|enum|namespace)\s+([\w$]+)/,
  /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([\w$]+)/,
  /^(?:pub\s+)?(?:struct|enum|trait|impl)\s+([\w$]+)/,
  /^func\s+(?:\([^)]*\)\s*)?([\w$]+)/,
  /^(?:async\s+)?def\s+([\w$]+)/,
  /^class\s+([\w$]+)/,
  /^(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*([\w$#]+)\s*\([^;]*\)\s*(?::[^={]+)?\{\s*$/,
  /^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=>]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
]
const NON_SIGNATURE_WORDS = /^(?:if|for|while|switch|catch|return|else|do|try|await|new|typeof|delete|void|throw|super|this|case|break|continue|yield)$/

function compactEvidenceLine(text: string, limit: number): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > limit ? `${one.slice(0, Math.max(0, limit - 1))}…` : one
}

/** Равномерная выборка из списка: несколько элементов из разных частей. */
function pickDistributed<T>(items: T[], max: number): T[] {
  if (max <= 0) return []
  if (items.length <= max) return items
  const out: T[] = []
  for (let i = 0; i < max; i++) {
    const idx = Math.round(i * (items.length - 1) / (max - 1))
    if (!out.includes(items[idx])) out.push(items[idx])
  }
  for (let i = 0; out.length < max && i < items.length; i++) {
    if (!out.includes(items[i])) out.push(items[i])
  }
  return out.slice(0, max)
}

/**
 * Точные сигнатуры из разных частей диапазона (номер строки + текст как в
 * файле, только сжатые пробелы). Если объявлений мало — добираем значимые
 * точные строки, чтобы не потерять содержимое не-кодовых файлов.
 */
function extractReadSignatures(numbered: Array<{ n: number; text: string }>, max: number): string[] {
  if (max <= 0) return []
  const declarations: Array<{ n: number; text: string }> = []
  const seen = new Set<string>()
  for (const line of numbered) {
    const trimmed = line.text.trim()
    if (!trimmed) continue
    let name: string | undefined
    for (const re of READ_SIGNATURE_PATTERNS) {
      const m = re.exec(trimmed)
      if (m) { name = m[1]; break }
    }
    if (!name || NON_SIGNATURE_WORDS.test(name)) continue
    const compact = compactEvidenceLine(trimmed, SIGNATURE_LINE_MAX_CHARS)
    if (seen.has(compact)) continue
    seen.add(compact)
    declarations.push({ n: line.n, text: compact })
  }
  const chosen = pickDistributed(declarations, max)
  if (chosen.length >= max) return chosen.map(s => `${s.n}: ${s.text}`)
  const useful = numbered.filter(line => {
    const t = line.text.trim()
    return t.length >= 8 && !/^[)\]};,]+$/.test(t) && !/^(?:import\b|from\s+['"]|\/\/|\*)/.test(t)
  })
  const selected = [...chosen.map(s => s.n)]
  const supplement: Array<{ n: number; text: string }> = []
  for (const line of pickDistributed(useful, max * 3)) {
    if (chosen.length + supplement.length >= max) break
    if (selected.includes(line.n)) continue
    const compact = compactEvidenceLine(line.text, SIGNATURE_LINE_MAX_CHARS)
    if (chosen.some(s => s.text === compact) || supplement.some(s => s.text === compact)) continue
    supplement.push({ n: line.n, text: compact })
  }
  return [...chosen, ...supplement]
    .sort((a, b) => a.n - b.n)
    .map(s => `${s.n}: ${s.text}`)
}

function parseNumberedLines(lines: string[]): Array<{ n: number; text: string }> {
  const out: Array<{ n: number; text: string }> = []
  for (const line of lines) {
    const m = /^(\d+)\|(.*)$/.exec(line)
    if (m) out.push({ n: Number(m[1]), text: m[2] })
  }
  return out
}

function readContinuationHint(lines: string[]): string | undefined {
  const joined = lines.join('\n')
  const offset = /(?:use offset=|continue from line |offset=)(\d+)/.exec(joined)
  if (offset) return `продолжить: offset=${offset[1]}`
  if (/truncated|показано|shown \d+ of \d+|\.\.\./.test(joined)) return 'есть обрезка, продолжение — read_file offset/limit'
  return undefined
}

/** Разбор реального формата read_file/read_files (см. src/core/tools/fileRead.ts). */
function parseReadEvidence(toolName: string, content: string): ReadEvidencePart[] {
  const lines = content.split(/\r?\n/)
  if (toolName === 'read_file') {
    const header = lines[0] ?? ''
    const ranged = /^\[File: ([^\]|]+?)\s*\|\s*Lines (\d+)-(\d+) of (\d+)(?: \| full mode)?\]/.exec(header)
    const plain = /^\[File: ([^\]|]+?)\s*\|\s*(\d+) lines?\]/.exec(header)
    const legacy = /\[(?:Файл|File): ([^\]|]+)/.exec(content)
    if (ranged || plain) {
      const body = lines.slice(1)
      const numbered = parseNumberedLines(body)
      const file = (ranged?.[1] ?? plain?.[1] ?? '?').trim()
      const from = ranged ? Number(ranged[2]) : (numbered[0]?.n ?? 1)
      const to = ranged ? Number(ranged[3]) : (numbered.at(-1)?.n ?? (plain ? Number(plain[2]) : from))
      const total = ranged ? Number(ranged[4]) : (plain ? Number(plain[2]) : to)
      const hint = readContinuationHint(body.filter(l => !/^\d+\|/.test(l)))
      return [{ file, from, to, total, sigs: extractReadSignatures(numbered, READ_FILE_MAX_SIGNATURES), hint }]
    }
    if (legacy) {
      // Старый формат без диапазона: путь + точные строки из начала и конца.
      const body = lines.slice(1).filter(l => l.trim())
      const numbered = body.map((text, i) => ({ n: i + 1, text }))
      const sample = [...numbered.slice(0, 3), ...numbered.slice(-3)]
      return [{
        file: legacy[1].trim(),
        from: 1,
        to: body.length,
        total: body.length,
        sigs: extractReadSignatures(pickDistributed(sample, 6), Math.min(3, READ_FILE_MAX_SIGNATURES)),
        hint: 'диапазон строк неизвестен — уточни read_file',
      }]
    }
    return []
  }
  if (toolName === 'read_files') {
    const parts: ReadEvidencePart[] = []
    const headerRe = /^=== (.+?) ===\s*$/gm
    const matches = [...content.matchAll(headerRe)]
    if (!matches.length) return []
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]
      const head = m[1].trim()
      const info = /^(.+?)\s*\|\s*(\d+) lines?$/.exec(head)
      const file = (info?.[1] ?? head).trim()
      const declaredTotal = info ? Number(info[2]) : 0
      const start = (m.index ?? 0) + m[0].length
      const end = matches[i + 1]?.index ?? content.length
      const body = content.slice(start, end).split(/\r?\n/).filter((l, idx) => idx > 0 || l.trim() !== '')
      const numbered = parseNumberedLines(body)
      const errorLine = body.map(l => l.trim()).find(l => /^\[(?:File not found|Binary file|Read error)/.test(l))
      if (errorLine) {
        parts.push({ file, from: 0, to: 0, total: 0, sigs: [], error: compactEvidenceLine(errorLine, 80) })
        continue
      }
      const from = numbered[0]?.n ?? 1
      const to = numbered.at(-1)?.n ?? declaredTotal
      const total = declaredTotal || to
      parts.push({
        file,
        from,
        to,
        total,
        sigs: extractReadSignatures(numbered, READ_FILES_MAX_SIGNATURES),
        hint: readContinuationHint(body.filter(l => !/^\d+\|/.test(l))),
      })
    }
    return parts
  }
  return []
}

function formatReadEvidence(toolName: string, parts: ReadEvidencePart[], budget: number): string | null {
  if (!parts.length) return null
  const perPart = Math.max(80, Math.floor((budget - 2 - (parts.length - 1) * 4) / parts.length))
  const rendered = parts.map(part => {
    let out = part.error
      ? `${part.file}: ${part.error}`
      : `${part.file} [строки ${part.from}-${part.to}${part.total && part.total !== part.to ? ` из ${part.total}` : ''}]`
    if (part.error || !part.sigs.length) return (out + (part.error ? '' : '; сигнатуры: —')).slice(0, perPart)
    const sigs = [...part.sigs]
    let tail = `; сигнатуры: ${sigs.join(' | ')}`
    if (part.hint) tail += `; ${part.hint}`
    while (sigs.length > 1 && out.length + tail.length > perPart) {
      sigs.pop()
      tail = `; сигнатуры: ${sigs.join(' | ')}${sigs.length < part.sigs.length ? ' …' : ''}${part.hint ? `; ${part.hint}` : ''}`
    }
    out += tail
    if (out.length > perPart) out = out.slice(0, Math.max(0, perPart - 1)) + '…'
    return out
  })
  const prefix = `[${toolName}] `
  let result = prefix + rendered.join(' || ')
  if (result.length > budget) result = result.slice(0, budget - 1) + '…'
  return result
}

// Умный summarize tool result — компактная но информативная замена.
// В отличие от старой версии (1-строчные заглушки), передаёт суть содержимого:
// ключевые сигнатуры для read_file, добавленные строки для edit_file,
// хвост вывода для run_command (где ошибки) и т.д.
function smartSummarizeToolResult(toolName: string, content: string): string {
  const lines = content.split('\n').length
  const chars = content.length

  // read_file / read_files — путь, реальный диапазон строк, точные сигнатуры
  // из разных частей диапазона и подсказка продолжения. Каждый файл из
  // read_files сохраняется отдельно (раньше оставался только первый).
  if (toolName === 'read_file' || toolName === 'read_files') {
    const parsed = parseReadEvidence(toolName, content)
    const budget = toolName === 'read_files' ? READ_FILES_EVIDENCE_CHARS : READ_FILE_EVIDENCE_CHARS
    const evidence = formatReadEvidence(toolName, parsed, budget)
    if (evidence) return evidence
    // Нераспознанный формат (ошибка чтения, нестандартный вывод) — старый
    // путь с заголовком, но без выдумывания структуры.
    const fileMatch = content.match(/\[(?:Файл|File): ([^\]|]+)/)
    const file = fileMatch?.[1]?.trim() ?? '?'
    const bodyStart = content.indexOf('\n')
    const body = bodyStart >= 0 ? content.slice(bodyStart + 1) : content
    const snippet = body.replace(/\s+/g, ' ').trim().slice(0, budget - file.length - 40)
    return `[${toolName}] ${file} (${lines} строк): ${snippet}${body.length > snippet.length ? '…' : ''}`
  }
  // edit_file — файл + добавленные/изменённые строки из diff
  if (toolName === 'edit_file') {
    const fileMatch = content.match(/([^\s]+\.[a-z]+)/i)
    const file = fileMatch?.[1] ?? '?'
    // Извлекаем добавленные строки (начинаются с +, но не +++ заголовок diff)
    const addedLines = (content.match(/^\+[^+]/gm) ?? []).slice(0, 8).map(l => l.slice(1).trim()).filter(Boolean)
    const removedLines = (content.match(/^-[^-]/gm) ?? []).slice(0, 3).map(l => l.slice(1).trim()).filter(Boolean)
    const changes = addedLines.length ? `+${addedLines.join(' | ')}` : ''
    const removed = removedLines.length ? ` -${removedLines.join(' | ')}` : ''
    return `[edit_file] ${file}: ${changes}${removed}`.slice(0, 400)
  }
  // write_file — файл + первые ~200 символов содержимого
  if (toolName === 'write_file') {
    const fileMatch = content.match(/([^\s]+\.[a-z]+)/i)
    const file = fileMatch?.[1] ?? '?'
    const bodyStart = content.indexOf('\n')
    const body = bodyStart >= 0 ? content.slice(bodyStart + 1) : content
    const snippet = body.slice(0, 200).replace(/\n/g, ' ').trim()
    return `[write_file] ${file} (${chars} симв): ${snippet}${body.length > 200 ? '…' : ''}`
  }
  // run_command / execute_code — exit code + значимые строки ошибок + хвост.
  // Раньше сводка брала только хвост: важно было начало ошибки (TS-код,
  // файл:строка), а не последние 300 символов стека.
  if (toolName === 'run_command' || toolName === 'execute_code') {
    const exitMatch = content.match(/\[exit: (\d+)\]/)
    const exitCode = exitMatch?.[1] ?? '?'
    const errLines = content.split('\n')
      .map(l => l.trim())
      .filter(l => /\b(?:error|failed|exception|not found|не найден|cannot|traceback)\b/i.test(l))
      .slice(0, 5)
      .map(l => l.slice(0, 160))
    const passed = content.match(/(\d+)\s+pass(?:ed)?\b/i)?.[0]
    const failed = content.match(/(\d+)\s+fail(?:ed)?\b/i)?.[0]
    const resultLine = passed || failed
      ? `; итог: ${[passed, failed].filter(Boolean).join(', ')}`
      : ''
    const errPart = errLines.length ? `; ошибки: ${errLines.join(' | ')}` : ''
    const tail = content.slice(-300).replace(/\n/g, ' ').trim()
    return `[${toolName}] exit ${exitCode}${resultLine}${errPart}: …${tail}`
  }
  // search_code — имена файлов с совпадениями (до 10)
  if (toolName === 'search_code') {
    const fileMatches = (content.match(/●\s+(\S+\.\w+)/g) ?? []).slice(0, 10).map(m => m.replace(/●\s+/, ''))
    return `[search_code] ${fileMatches.length} файлов: ${fileMatches.join(', ')}`
  }
  // search_web — первые ~200 символов результатов
  if (toolName === 'search_web') {
    const snippet = content.slice(0, 200).replace(/\n/g, ' ').trim()
    return `[search_web] ${snippet}${content.length > 200 ? '…' : ''}`
  }
  // fetch_page — URL + первые ~200 символов содержимого
  if (toolName === 'fetch_page') {
    const urlMatch = content.match(/Page: (\S+)/)
    const bodyStart = content.indexOf('\n\n')
    const body = bodyStart >= 0 ? content.slice(bodyStart + 2) : ''
    const snippet = body.slice(0, 200).replace(/\n/g, ' ').trim()
    return `[fetch_page] ${urlMatch?.[1] ?? '?'}: ${snippet}${body.length > 200 ? '…' : ''}`
  }
  // search_images — query + количество результатов
  if (toolName === 'search_images') {
    const queryMatch = content.match(/results for "([^"]+)"/)
    const count = (content.match(/^\[\d+\]/gm) ?? []).length
    return `[search_images] ${count} images for "${queryMatch?.[1] ?? '?'}"`
  }
  // find_files / list_directory — список файлов (первые ~300 символов)
  if (toolName === 'find_files' || toolName === 'list_directory') {
    const snippet = content.slice(0, 300).replace(/\n/g, ' ').trim()
    return `[${toolName}] ${snippet}${content.length > 300 ? '…' : ''}`
  }
  // get_file_outline — файл + первые ~200 символов (структура)
  if (toolName === 'get_file_outline') {
    const fileMatch = content.match(/([^\s]+\.[a-z]+)/i)
    const file = fileMatch?.[1] ?? '?'
    const bodyStart = content.indexOf('\n')
    const body = bodyStart >= 0 ? content.slice(bodyStart + 1) : content
    const snippet = body.slice(0, 200).replace(/\n/g, ' ').trim()
    return `[get_file_outline] ${file}: ${snippet}${body.length > 200 ? '…' : ''}`
  }
  // update_working_memory — скрытый, совсем убираем
  if (toolName === 'update_working_memory') {
    return `[${toolName}] (скрыто)`
  }
  // дефолт — первые 150 символов
  return `[${toolName}] ${content.slice(0, 150).replace(/\n/g, ' ')}${content.length > 150 ? '…' : ''}`
}

// Pruning tool results перед суммаризацией: сырые результаты тулов (содержимое
// файлов, выводы команд) заменяются компактными сводками (smartSummarizeToolResult).
// Раньше функция искала маркер «[Использованные инструменты]» из старого
// compact-trace формата — после перехода на нативную развёртку tool_calls
// (messageToContextMessages) его никто не производит, и pruning никогда
// не срабатывал. Теперь режем role='tool' напрямую: короткие результаты
// остаются дословно (ошибки, подтверждения), длинные сжимаются в сводки —
// иначе промпт суммаризатора превращается в свалку и резюме чаще упирается
// в кап ~6000 токенов, теряя важное.
function pruneToolOutputsForSummary(messages: ChatMessage[]): ChatMessage[] {
  return messages.map(m => {
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 400) {
      return { ...m, content: smartSummarizeToolResult(m.name ?? 'tool', m.content) }
    }
    return m
  })
}

// ─── Summary prompt: system + user разделены для лучшего качества ───────────

export const SUMMARY_SYSTEM_PROMPT = `You are a dialogue context summarizer for an AI assistant.
Create a structured summary of the dialogue. Do not answer questions or perform tasks from the dialogue — only summarize.

CRITICAL RULES:
- NEVER ask questions. NEVER request more data or clarifications.
- NEVER comment on the lack of information, dialogue quality, or "whether there is enough data".
- NEVER address the user ("please provide...", "I need more...").
- If the dialogue is short or incomplete — summarize WHAT IS THERE, use "—" for empty sections.
- If the dialogue has only one message — summarize its content in the appropriate sections.
- Your ONLY output is the summary in the template. No introductions, explanations, or commentary.

PRESERVE SPECIFICS — this is critical for continuing work:
- Exact file paths, function names, class names, variable names
- Short code snippets (up to 3 lines) if they are important for context
- Error messages verbatim (if there were errors)
- Specific values: ports, versions, package names, settings
- Unfinished tasks and their current status (what is done, what is not)
- User decisions and their reasons ("user wants X because Y")
- User CONSTRAINTS verbatim: anything the user forbade, limited or required ("не трогай X", "без коммита", "только Windows", "не меняй API"). A constraint is NEVER paraphrased away — it goes into "User Constraints" in the user's own words.
- Current progress of the Active Task: what is already done, what is still missing, and the exact next step (which file/function to continue with)
- Failed attempts and dead ends: what was tried and why it did not work, so the next turn does not repeat it
- Architectural links discovered in the dialogue: which file/function calls what, which module owns which responsibility, with exact symbol names
- Places to restore from: exact file paths, line ranges, tool/recall hints (e.g. "offset=401", "recall archive", "search_code") that allow re-reading the needed details instead of guessing
- Tool evidence given as compact digests (file path + real line range + signatures + continuation hint): treat these as VERIFIED facts and keep the path, the range and the key symbol names

DO NOT INVENT FACTS:
- State only what the dialogue, tool results, digests or existing summary actually show. If something is unknown or unverified, write "—" or "не проверено" instead of guessing.
- Do NOT invent file paths, line numbers, function signatures, test results, versions or user requirements that are not present in the input.
- When a digest marks a gap (e.g. "есть обрезка", "диапазон строк неизвестен"), keep that uncertainty instead of filling it in.

IGNORE:
- Greetings, farewells, minor trivialities
- Repetitions and retelling of the same thing
- Implementation details that are obvious from file/function names

Use EXACTLY this template:

## Active Task
[The most recent unfulfilled user task — verbatim, preserving all details. If no explicit task — "—"]

## Goal
[The overall session goal in 1-2 sentences. If unclear — "—"]

## User Constraints
[Everything the user FORBADE, LIMITED or REQUIRED for this work — in their own words, verbatim: "не менять API", "без коммита", "только PowerShell", "не трогать Sidecar". If none — "—"]

## Completed
[What is already done — specific files, functions, components with details of what exactly. If nothing — "—"]

## Key Decisions
[Architectural decisions, agreements, chosen approaches — with reasons. If none — "—"]

## Relevant Files
[Files that were created or modified — full paths + what was done with them. If none — "—"]

## Remaining Work
[What still needs to be done to complete the Active Task — specific steps. If unclear — "—"]

## In Progress
[If something was started but not completed — at which step it stopped. If nothing started — "—"]

UNDER A TIGHT BUDGET, PRIORITIZE IN THIS ORDER: Active Task → User Constraints → Remaining Work → In Progress → Key Decisions → Relevant Files. Goal / Completed may be compressed hard, one line each.
Be dense, but do not lose important details. Empty sections — "—", do not skip any section.`

export interface SummaryPromptResult {
  systemPrompt: string
  userContent: string
}

export interface SummaryPromptOptions {
  /** Smart-компакция: агент может быть посреди задачи — незавершённое
   *  (todo, ожидание, запущенные команды) обязано переехать в резюме. */
  pendingTasks?: boolean
}

/** Лимиты входа суммаризатора (символы). Пользователь важнее всего. */
const USER_MESSAGE_SUMMARY_CHARS = 8_000
const ASSISTANT_MESSAGE_SUMMARY_CHARS = 2_500
const TOOL_RESULT_SUMMARY_CHARS = 1_500

export function buildSummaryPrompt(
  messages: ChatMessage[],
  prevSummary?: string,
  focus?: string,
  options?: SummaryPromptOptions,
): SummaryPromptResult {
  // Pruning перед суммаризацией — убираем лишние токены из tool results
  const pruned = pruneToolOutputsForSummary(messages)

  // Вход суммаризатора. Раньше всё резалось `content.slice(0, limit)`:
  // сообщение пользователя — 2000 символов, ответ — 1500, args тулов не
  // передавались вовсе. Длинное ТЗ обрывалось на середине, а его конец
  // («не трогай API», «без коммита») — самая ценная часть — не доезжал до
  // модели. Теперь: начало + конец (clipPreservingEdges), лимиты выше, у
  // вызовов инструментов есть аргументы.
  const text = pruned
    .map(m => {
      const role = m.role === 'user' ? 'User' : m.role === 'tool' ? `Tool(${m.name ?? '?'})` : 'Assistant'
      const cap = m.role === 'user' ? USER_MESSAGE_SUMMARY_CHARS
        : m.role === 'tool' ? TOOL_RESULT_SUMMARY_CHARS
        : ASSISTANT_MESSAGE_SUMMARY_CHARS
      const raw = typeof m.content === 'string' ? m.content : ''
      let content = clipPreservingEdges(raw, cap, m.role === 'user' ? 0.55 : 0.6)
      if (m.tool_calls?.length) {
        const tools = m.tool_calls.map(tc => {
          const rawArgs = String(tc.function?.arguments ?? '').replace(/\s+/g, ' ').trim()
          const args = rawArgs.length > 160 ? clipPreservingEdges(rawArgs, 160, 0.6).replace(/\s+/g, ' ').trim() : rawArgs
          return args ? `${tc.function.name}(${args})` : tc.function.name
        }).join(', ')
        content += `\n[Tools called: ${tools}]`
      }
      return `${role}: ${content}`
    })
    .join('\n\n')

  const updateInstruction = prevSummary
    ? `Below is the existing summary. Incorporate the new messages into it.\nKEEP everything important from the existing summary — do not delete facts, files, decisions.\nAdd new information, update statuses (completed/in-progress), fix if something changed.\nIf the new dialogue has no information for a section — keep the old one.\n\n<existing_summary>\n${prevSummary}\n</existing_summary>\n\n`
    : ''

  // Фокус пользователя (/compact [mode] <текст>): резюме строится ВОКРУГ
  // фокуса — по нему максимально подробно (точные значения, пути, код,
  // решения), остальное кратко. Шаблон не отменяется — фокус задаёт
  // приоритет отбора деталей в каждом разделе.
  const trimmedFocus = focus?.trim()
  const focusBlock = trimmedFocus
    ? `USER FOCUS FOR THIS COMPACTION — the user named what this compaction is FOR (their own words):\n${trimmedFocus}\n\nThe focus is the TOP priority for every section of the template:\n- Focus-related facts: preserve in MAXIMUM detail — exact values, file paths, code snippets, decisions with reasons, current status. When in doubt whether a detail belongs to the focus — include it.\n- Everything NOT related to the focus: compress hard, one line each, only critical facts (files touched, decisions, unfinished work).\n- The focus must be richly present in the summary — a thin mention is a failure.\n\n`
    : ''

  // Smart-компакция происходит ПОСРЕДИ работы: агент может быть на середине
  // задачи, с незакрытыми todo и запущенными командами. Резюме обязано
  // сохранить это состояние, иначе после сжатия работа продолжится «с нуля».
  const pendingBlock = options?.pendingTasks
    ? `PENDING WORK IS LIVE — the agent may still be in the middle of the task:\n- Every unfinished task, open todo item, running/awaited command, pending approval or approved-but-unapplied edit MUST be carried over verbatim into "Active Task" / "In Progress" / "Remaining Work".\n- Do NOT mark anything as completed unless the dialogue shows it finished (tool result confirms success).\n- If work is blocked or waiting for the user, say so explicitly.\n- The next assistant turn continues from this summary — it must know exactly what to do next.\n\n`
    : ''

  return {
    systemPrompt: SUMMARY_SYSTEM_PROMPT,
    userContent: `${updateInstruction}${focusBlock}${pendingBlock}---\nDialogue for summarization:\n\n${text}`,
  }
}

// ── Токен-кап на tail ────────────────────────────────────────────────────────
// Tail — целые обмены, и последний агентский ход может весить сотни тысяч
// токенов (сотня tool-результатов). Без капа /compact full «сжимал»
// 307k→216k: весь мега-ход оставался живым, токены фактически не падали.
const TAIL_MAX_TOKENS_PCT = 10      // кап = 10% окна контекста (min 3000)
// Свежие tool-результаты tail'а остаются дословно — это рабочее «сейчас»
// модели, по ним продолжается задача.
const TAIL_VERBATIM_TOOL_RESULTS = 8
// Старые tool-результаты в tail сжимаются до head+хвоста (структура пар
// tool_call→tool_result не ломается, вопрос/ответ не трогаются).
const TAIL_TOOL_CAP_CHARS = 400

// ── SMART COMPACTION ────────────────────────────────────────────────────────
// 'smart' — не «оставить последние N сообщений», а оставить СВЕЖИЙ СВЯЗНЫЙ
// хвост из целых недавних обменов (user → ответ(ы)) и сжать только то, что
// действительно устарело. Особенности:
//   • вызывающий ставит forceCompress=true и сам проверяет порог
//     (getCompactThresholds) — здесь порог не пересчитывается;
//   • relevance-гейт (settings.compactRelevance) отказывается сжимать, когда
//     пользы нет: истории мало, весь контекст — одна свежая большая задача,
//     middle крошечный. Стейл-сигналы (старые tool-выводы, повторные чтения,
//     завершённые ходы) наоборот СНИЖАЮТ планку — это и есть «сжимать то,
//     что устарело»;
//   • tail НЕ мутируется и НЕ тримится: БД перезагружает историю, и любая
//     правка tail разъехалась бы с тем, что лежит в базе. Вес снимается
//     только резюме;
//   • сбой/пустое/неправдоподобное резюме или отсутствие реального выигрыша
//     → compressed=false, БЕЗ fallback-резюме и без коммита. Лучше оставить
//     историю как есть, чем записать мусор в chat_summaries.

/** Порог «резюме осмысленно»: короче — модель вернула заглушку. */
const SMART_SUMMARY_MIN_CHARS = 40
/** Резюме не может быть почти всем middle — это регургитация, не сжатие. */
const SMART_SUMMARY_MAX_MIDDLE_RATIO = 0.9
/** Ниже этого middle «регургитацию» не проверяем: там решает no-real-gain. */
const SMART_IMPLAUSIBLE_MIN_MIDDLE = 1000
/** Реальный выигрыш: после сжатия должно остаться < 90% исходного объёма. */
const SMART_MIN_GAIN_RATIO = 0.9
/**
 * Повторным чтением считается только содержательный tool-результат: короткие
 * `ok` / `[exit: 0]` от разных вызовов совпадают постоянно и раньше поднимали
 * stale-сигнал, снижая планку «есть ли польза вообще».
 */
const SMART_REPEAT_MIN_CHARS = 200

/**
 * Отмена операции сжатия — это НЕ сбой суммаризатора. Проверка по форме
 * ошибки (без импорта main-модулей): contextManager — core, он не должен
 * зависеть от ipc. Отмену пробрасываем наверх, чтобы вызывающий вернул
 * «cancelled», а не «summary-failed + run status error».
 */
function isCompactAbortLike(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  const err = e as { name?: string; code?: string }
  return err.name === 'AbortError' || err.name === 'CompactAbortedError' || err.code === 'COMPACT_ABORTED'
}

export interface SmartCompactAssessment {
  /** Есть ли смысл сжимать сейчас. */
  worthwhile: boolean
  /** Причина решения (для логов/тестов): little-benefit, insufficient-history, … */
  reason: string
  totalTokens: number
  middleTokens: number
  tailTokens: number
  /** Кол-во обменов (user-сообщений) во всей истории. */
  exchanges: number
  /** Тяжёлые tool-выводы в middle — «устаревшее». */
  staleToolOutputs: number
  /** Повторные чтения/вызовы в middle (тот же тул + тот же результат). */
  repeatedReads: number
  /** Завершённые ходы в middle (закрыты, ничего не висит). */
  completedTurns: number
}

/**
 * Граница tail для smart-режима: свежий хвост из ЦЕЛЫХ обменов.
 * Новейший обмен берётся всегда (даже если он один больше бюджета — это
 * рабочее «сейчас» модели), более старые добавляются, пока влезают в бюджет.
 * Граница всегда падает на начало обмена, поэтому tool-раунды
 * и пары question→answer не рвутся.
 *
 * Начало обмена определяется по роли ИСХОДНОГО Message (sourceRole), а не по
 * роли первого ChatMessage: §steer-реплика и todo-маркер вставляются с ролью
 * 'user' внутрь assistant-сообщения, и по `role` граница вставала посреди
 * одного хода агента (tail начинался с «вопроса», которого не было).
 */
async function selectSmartTailStart(segments: ChatMessage[][], budgetTokens: number): Promise<number> {
  const n = segments.length
  if (n === 0) return 0
  const isExchangeStart = (seg: ChatMessage[]): boolean => {
    const source = seg[0]?.sourceRole
    if (source) return source === 'user'
    return seg[0]?.role === 'user'
  }
  // Начала обменов: сегмент 0 и каждый user-сегмент.
  const starts: number[] = []
  for (let i = 0; i < n; i++) {
    if (i === 0 || isExchangeStart(segments[i])) starts.push(i)
  }
  const weights: number[] = []
  for (let k = 0; k < starts.length; k++) {
    const from = starts[k]
    const to = k + 1 < starts.length ? starts[k + 1] : n
    weights.push(await estimateMessagesTokensAsync(segments.slice(from, to).flat()))
  }
  let acc = 0
  let chosen = starts.length - 1
  for (let k = starts.length - 1; k >= 0; k--) {
    const next = acc + weights[k]
    // Новейший обмен — безусловно; старше — только если влезает в бюджет.
    if (k < starts.length - 1 && next > budgetTokens) break
    acc = next
    chosen = k
  }
  return starts[chosen]
}

/**
 * Оценка пользы сжатия для smart-режима (relevance-гейт).
 *
 * Используем проекции, точные повторы и завершённые обмены.
 */
async function assessSmartCompact(
  segments: ChatMessage[][],
  tailStart: number,
  totalTokens: number,
): Promise<SmartCompactAssessment> {
  const isExchangeStart = (seg: ChatMessage[]): boolean => {
    const source = seg[0]?.sourceRole
    if (source) return source === 'user'
    return seg[0]?.role === 'user'
  }
  const middleSegments = segments.slice(0, tailStart)
  const middleMessages = middleSegments.flat()
  const middleTokens = middleMessages.length > 0 ? await estimateMessagesTokensAsync(middleMessages) : 0
  const tailTokens = Math.max(0, totalTokens - middleTokens)
  const exchanges = segments.filter((s, i) => i === 0 || isExchangeStart(s)).length

  // Стейл-сигналы в middle: тяжёлые tool-выводы, повторные чтения, закрытые ходы.
  let staleToolOutputs = 0
  let repeatedReads = 0
  const seen = new Set<string>()
  for (const m of middleMessages) {
    if (m.role !== 'tool') continue
    const content = typeof m.content === 'string' ? m.content : ''
    if (m.janitorProtected || m.imagePaths?.length || m.viewTruncated) continue
    if (m.janitorCollapsed) staleToolOutputs++
    // Повторным чтением считаем только содержательный результат. Короткие
    // `ok` / `[exit: 0]` от разных команд совпадают постоянно — раньше они
    // поднимали stale-сигнал и снижали планку «есть ли польза».
    if (content.length < SMART_REPEAT_MIN_CHARS) continue
    const key = `${m.name ?? 'tool'}|${content}`
    if (seen.has(key)) repeatedReads++
    else seen.add(key)
  }
  // Завершённый ход: группа сегментов обмена закрыта assistant-текстом без
  // tool_calls и без висящего напоминания о плане/задаче.
  let completedTurns = 0
  let group: ChatMessage[] = []
  const flush = (): void => {
    if (group.length === 0) return
    const pending = group.some(m => m.role === 'user'
      && /\[CURRENT TASK PLAN|\[Agent State\]|\[pending|todo/i.test(m.content ?? ''))
    const last = group[group.length - 1]
    if (!pending && last?.role === 'assistant' && !last.tool_calls?.length) completedTurns++
    group = []
  }
  for (let i = 0; i < tailStart; i++) {
    if (i > 0 && isExchangeStart(segments[i])) flush()
    group.push(...segments[i])
  }
  flush()

  // Новейший обмен — «свежая задача»: если он доминирует, сжимать почти нечего.
  let newestStart = 0
  for (let i = 0; i < segments.length; i++) {
    if (i === 0 || isExchangeStart(segments[i])) newestStart = i
  }
  const newestTokens = await estimateMessagesTokensAsync(segments.slice(newestStart).flat())

  const staleSignal = staleToolOutputs + repeatedReads + completedTurns
  // Планка «мало пользы» зависит от СИЛЫ сигнала, а не от его наличия:
  // тяжёлые старые tool-выводы — сжимаем охотно (8%), только закрытые ходы —
  // осторожнее (12%), чистый middle — строго (15%).
  const staleWeight = staleToolOutputs * 2 + repeatedReads + completedTurns
  const benefitPct = staleToolOutputs > 0 ? 0.08 : staleWeight > 0 ? 0.12 : 0.15
  const minBenefit = Math.max(1000, Math.floor(totalTokens * benefitPct))

  let worthwhile: boolean
  let reason: string
  if (middleSegments.length === 0) {
    worthwhile = false
    reason = 'nothing-to-compact'
  } else if (exchanges < 2 || (middleSegments.length < 2 && staleSignal === 0)) {
    // Истории мало: сжимать одинокий фрагмент — только потеря деталей.
    // Но если в нём лежит явно устаревшее (тяжёлые tool-выводы/повторы) — это
    // ровно тот случай, ради которого сжатие и существует.
    worthwhile = false
    reason = 'insufficient-history'
  } else if (newestTokens >= totalTokens * 0.7 && middleTokens < totalTokens * 0.3 && staleToolOutputs === 0) {
    // Одна свежая большая задача и middle без тяжёлого устаревшего: всё живое,
    // сжимать нечего. Если в middle лежат старые тяжёлые tool-выводы — это
    // исключение из правила (раньше проверка стояла раньше и глушила его).
    worthwhile = false
    reason = 'fresh-single-task'
  } else if (middleTokens < minBenefit) {
    worthwhile = false
    reason = 'little-benefit'
  } else {
    worthwhile = true
    reason = staleSignal > 0 ? 'stale-content' : 'worthwhile'
  }

  return {
    worthwhile, reason, totalTokens, middleTokens, tailTokens,
    exchanges, staleToolOutputs, repeatedReads, completedTurns,
  }
}

/**
 * Ужимает старые tool-результаты хвоста до head+хвоста, когда хвост тяжелее
 * своего бюджета. Свежие TAIL_VERBATIM_TOOL_RESULTS остаются дословно.
 * Структура пар tool_call→tool_result и тексты user/assistant не меняются,
 * поэтому провайдерная валидация не ломается; ужатое персистится в
 * tool_steps (persistTailToolTrimWithSnapshot).
 */
async function trimTailToolResults(
  tailMessages: ChatMessage[],
  tailBudgetTokens: number,
): Promise<{ messages: ChatMessage[]; trimmed: number }> {
  if (await estimateMessagesTokensAsync(tailMessages) <= tailBudgetTokens) {
    return { messages: tailMessages, trimmed: 0 }
  }
  const next = tailMessages.slice()
  let trimmed = 0
  let verbatim = 0
  for (let i = next.length - 1; i >= 0; i--) {
    const m = next[i]
    if (m.role !== 'tool' || typeof m.content !== 'string') continue
    verbatim++
    if (verbatim <= TAIL_VERBATIM_TOOL_RESULTS) continue
    // Защищённые результаты (ошибки, diff, визуал, пины) и синтетические
    // пометки не режутся даже в хвосте мега-хода: раньше эта ветка не
    // смотрела на janitorProtected и могла обрезать диагностику правки.
    if (m.janitorProtected || m.imagePaths?.length || m.synthesizedContent) continue
    // Уже свёрнутые проекции с [recall:id] не ужимаем до 400 символов — иначе
    // потеряется ссылка на архив и структура последовательного чтения.
    if (m.janitorCollapsed) continue
    if (m.content.length > TAIL_TOOL_CAP_CHARS) {
      next[i] = { ...m, content: truncateToolResult(m.content, TAIL_TOOL_CAP_CHARS) }
      trimmed++
    }
  }
  return { messages: next, trimmed }
}

/**
 * Суммаризация с проверкой качества (P2) и ОДНОЙ повторной попыткой.
 *
 * Механика: модель пишет резюме → checkSummaryQuality смотрит, на месте ли
 * обязательные секции и не потеряны ли технические якоря предыдущего резюме
 * (пути, идентификаторы, значения). Провал → одна попытка-исправление с
 * точным списком потерянного; повторный провал → отказ от сжатия
 * (`summary-failed` / `summary-empty` / `summary-low-quality`).
 *
 * Отмена пользователя (CompactAbortedError) пробрасывается — это не отказ.
 */
async function generateCheckedSummary(
  summaryFn: (systemPrompt: string, userContent: string) => Promise<string>,
  middleMessages: ChatMessage[],
  prevSummary: string | undefined,
  focus: string | undefined,
  options: SummaryPromptOptions,
): Promise<{ summary?: string; skipReason?: string; attempts?: number }> {
  const { systemPrompt, userContent } = buildSummaryPrompt(middleMessages, prevSummary, focus, options)
  let repairNote = ''
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw: string
    try {
      const content = repairNote ? `${userContent}\n\n${repairNote}` : userContent
      raw = (await summaryFn(systemPrompt, content) ?? '').trim()
    } catch (e) {
      if (isCompactAbortLike(e)) throw e
      return { skipReason: 'summary-failed' }
    }
    if (raw.length < SMART_SUMMARY_MIN_CHARS) {
      if (attempt === 1) {
        repairNote = 'Your previous answer was empty or too short. Output the FULL summary template now.'
        continue
      }
      return { skipReason: 'summary-empty' }
    }
    const report = checkSummaryQuality(raw, prevSummary)
    if (report.ok) return { summary: raw, attempts: attempt }
    if (attempt === 2) return { skipReason: 'summary-low-quality', attempts: attempt }
    const lines = [
      'Your previous attempt FAILED the quality check. Rewrite the FULL summary.',
      report.missingSections.length
        ? `Missing required sections — include them even if empty ("—"): ${report.missingSections.map(s => `## ${s}`).join(', ')}.`
        : '',
      report.missingFacts.length
        ? `These facts from the existing summary were dropped — restore them verbatim: ${report.missingFacts.join('; ')}.`
        : '',
    ].filter(Boolean)
    repairNote = `---\nQUALITY RETRY — ${lines.join('\n')}`
  }
  return { skipReason: 'summary-low-quality', attempts: 2 }
}

interface AutoReviewSettings {
  /** First protected raw message. Automatic reviews never trim the live task. */
  smartReview?: import('./smartReview').SmartReview
}

/** Smart-компакция. Вызывается только при compactMode==='smart'. */
async function applySmartCompaction(
  messages: ChatMessage[],
  settings: AutoReviewSettings & Pick<ContextSettings, 'contextLimitTokens'> & Partial<Pick<ContextSettings,
    'compactRelevance' | 'contextProfile' | 'contextShadow' | 'compactAutoTokens' | 'compactRecommendTokens'
  >>,
  segments: ChatMessage[][],
  summaryFn?: (systemPrompt: string, userContent: string) => Promise<string>,
  prevSummary?: string,
  focus?: string,
): Promise<CompressResult> {
  const skip = (skipReason: string): CompressResult =>
    ({ messages, compressed: false, removedCount: 0, summaryAdded: false, skipReason })

  const limitTokens = settings.contextLimitTokens
  // Бюджет свежего хвоста — из единого бюджета профиля (contextShadow
  // сохраняет прежний 10% окна, min 3000). На 1M balanced это 50k.
  const tailBudget = contextBudget(limitTokens, settings).tail
  let tailStart = await selectSmartTailStart(segments, tailBudget)
  if (settings.smartReview) {
    const firstProtected = messages[settings.smartReview.keepFrom]
    const boundary = segments.findIndex(seg => seg.includes(firstProtected))
    if (boundary <= 0) return skip(settings.smartReview.reason)
    tailStart = Math.min(tailStart, boundary)
  }

  // ── Мега-ход (P2) ────────────────────────────────────────────────────────
  // Весь живой контекст — ОДИН агентский ход (сотня вызовов инструментов).
  // Резюмировать middle нечего (его нет), но и оставлять 500k токенов живыми
  // нельзя: ужимаем старые tool-результаты этого хода до head+хвоста, свежие
  // TAIL_VERBATIM_TOOL_RESULTS остаются дословно. Ужатое персистится в
  // tool_steps (persistTailToolTrimWithSnapshot) — следующий запрос не вернёт
  // полный вес; пары tool_call→tool_result не ломаются.
  if (tailStart <= 0) {
    const tailFlat = segments.flat()
    const trim = await trimTailToolResults(tailFlat, tailBudget)
    const beforeTokens = await estimateMessagesTokensAsync(messages)
    const afterTokens = await estimateMessagesTokensAsync(trim.messages)
    if (trim.trimmed > 0 && beforeTokens > 0 && afterTokens < beforeTokens * SMART_MIN_GAIN_RATIO) {
      return {
        messages: trim.messages,
        compressed: true,
        removedCount: 0,
        trimmedToolResults: trim.trimmed,
        summaryAdded: false,
        headCount: 0,
        tailCount: trim.messages.length,
      }
    }
    return skip('nothing-to-compact')
  }
  if (tailStart >= segments.length) return skip('nothing-to-compact')

  // Relevance-гейт: включён по умолчанию (compactRelevance !== false).
  if (settings.compactRelevance !== false) {
    const assessment = await assessSmartCompact(segments, tailStart, await estimateMessagesTokensAsync(messages))
    if (!assessment.worthwhile) return skip(assessment.reason)
  }

  // Без суммаризатора smart не работает: fallback-резюме здесь запрещён —
  // механическая выжимка в chat_summaries только испортит рабочую память.
  if (!summaryFn) return skip('no-summarizer')

  const tailMessages = segments.slice(tailStart).flat()
  const middleMessages = segments.slice(0, tailStart).flat()
  const middleTokens = await estimateMessagesTokensAsync(middleMessages)
  const totalTokens = await estimateMessagesTokensAsync(messages)

  // Хвост тяжелее бюджета (например, последний обмен — мега-ход, а до него
  // была история): ужимаем старые tool-результаты хвоста, свежие — дословно.
  const tailTrim = settings.smartReview
    ? { messages: tailMessages, trimmed: 0 }
    : await trimTailToolResults(tailMessages, tailBudget)
  const tailOut = tailTrim.messages
  const trimmedToolResults = tailTrim.trimmed

  const generated = await generateCheckedSummary(summaryFn, middleMessages, prevSummary, focus, { pendingTasks: true })
  if (!generated.summary) return skip(generated.skipReason ?? 'summary-failed')
  let summaryContent = generated.summary

  // Регургитация проверяется по СЫРОМУ ответу модели (до укладки в бюджет):
  // укладка сама по себе режет резюме, и после неё проверка потеряла бы смысл.
  // Для крошечного middle проверка не применяется — там вердикт даёт
  // no-real-gain/little-benefit, а не «модель пересказала всё».
  const rawSummaryTokens = await estimateMessagesTokensAsync([{ role: 'assistant', content: summaryContent }])
  if (middleTokens >= SMART_IMPLAUSIBLE_MIN_MIDDLE
    && rawSummaryTokens >= middleTokens * SMART_SUMMARY_MAX_MIDDLE_RATIO) {
    return skip('summary-implausible')
  }

  // Ограничения пользователя переносятся механически (P1): модель не может
  // «забыть» запрет или лимит при пересжатии.
  summaryContent = carryOverUserConstraints(summaryContent, prevSummary)

  // Адаптивный бюджет резюме (P1): фиксированные 6000 токенов на 500k-истории
  // резали хвост шаблона (Relevant Files / Remaining Work / In Progress).
  // Теперь бюджет зависит от объёма middle, а укладка — по секциям.
  const budget = summaryBudgetTokens(middleTokens)
  const fitted = await fitSummaryToBudgetAsync(summaryContent, budget)
  summaryContent = fitted.text
  if (settings.smartReview) {
    // Check what is actually going to disk, not just the pre-budget draft.
    const report = checkSummaryQuality(summaryContent, prevSummary)
    const anchors = extractSummaryAnchors(middleMessages.filter(m => m.role === 'user' && !m.synthesizedContent)
      .map(m => m.content).join('\n')).slice(-12)
    const retained = summaryContent.toLowerCase()
    if (!report.ok || report.missingFacts.length || anchors.some(a => !retained.includes(a.toLowerCase()))
      || report.missingSections.some(section => ['active task', 'remaining work', 'in progress'].includes(section))) {
      return skip('summary-low-quality')
    }
  }
  // Вес резюме — тем же токенизатором, что и middle/tail. Раньше здесь было
  // `length / 4`: для кириллицы и JSON реальный BPE даёт ~2–2.5 символа на
  // токен, т.е. вес резюме занижался вдвое и гейты «неправдоподобно»/«нет
  // выигрыша» пропускали резюме, которое фактически не уменьшало контекст.
  const summaryTokens = await estimateMessagesTokensAsync([{ role: 'assistant', content: summaryContent }])

  // Нет реального выигрыша: tail + резюме не дают заметного уменьшения.
  const afterTokens = (await estimateMessagesTokensAsync(tailOut)) + summaryTokens
  if (totalTokens > 0 && afterTokens >= totalTokens * SMART_MIN_GAIN_RATIO) return skip('no-real-gain')

  // tail отдаётся как есть (кроме ужима старых tool-результатов мега-хода):
  // БД перезагрузит историю, поэтому трим персистится в tool_steps.
  return {
    messages: tailOut,
    compressed: true,
    removedCount: segments.slice(0, tailStart).length,
    trimmedToolResults,
    summaryAdded: true,
    summaryContent,
    headCount: 0,
    tailCount: tailOut.length,
  }
}

export async function applyRollingWindowAsync(
  messages: ChatMessage[],
  settings: AutoReviewSettings & Pick<ContextSettings, 'rollingKeepFirst' | 'rollingKeepLast' | 'rollingTriggerPct' | 'contextLimitTokens'>
    & Partial<Pick<ContextSettings,
      'compactRelevance' | 'contextProfile' | 'contextShadow' | 'compactAutoTokens' | 'compactRecommendTokens'
    >>,
  summaryFn?: (systemPrompt: string, userContent: string) => Promise<string>,
  prevSummary?: string,
  forceCompress?: boolean,
  compactMode?: 'full' | 'last' | 'smart',
  /** Свободный фокус пользователя (/compact <mode> <focus>) — приоритет в резюме. */
  focus?: string,
): Promise<CompressResult> {
  // Exact count, computed in Rust when the sidecar is up: this is the full
  // history, the single most expensive BPE call in the send path.
  const totalTokens = await estimateMessagesTokensAsync(messages)
  const limitTokens = settings.contextLimitTokens
  const triggerTokens = Math.floor(limitTokens * settings.rollingTriggerPct / 100)

  // ── Порог ─
  // Авто-компакция (forceCompress=false): только если токенов >= trigger.
  // Guard «история слишком коротка» делается ниже по сегментам (middle пуст
  // → compressed=false): счёт ChatMessages врёт — один агентский ход
  // разворачивается в десятки ChatMessages (assistant + tool-результаты +
  // §steer/todo). Head не держим в AI-контексте (модель «новый чат +
  // summary»): всё до tail уходит в summary, AI видит только tail +
  // summary (в system prompt). Ручная /compact (forceCompress=true):
  // сразу к выбору tail.
  if (!forceCompress && totalTokens < triggerTokens) {
    return { messages, compressed: false, removedCount: 0, summaryAdded: false }
  }

  // ── Сегментация: один Message → один сегмент ──────────────────────────────
  // Развёрнутые ChatMessages одного Message несут одинаковый messageId
  // (проставляется в chat.ipc.ts / chatSendEngine.ts на flatMap). Tail
  // выбирается по СЕГМЕНТАМ (реальным сообщениям), а не по счёту ChatMessages:
  // сегмент = целое сообщение со всей его развёрткой → tool-раунды не рвутся
  // (assistant с tool_calls не остаётся без своих tool-результатов), и
  // boundary divider'а всегда совпадает с первым tail-Message.
  const segments: ChatMessage[][] = []
  for (const m of messages) {
    const lastSeg = segments[segments.length - 1]
    if (lastSeg && lastSeg[0].messageId && m.messageId && lastSeg[0].messageId === m.messageId) {
      lastSeg.push(m)
    } else {
      segments.push([m])
    }
  }

  // ── Smart: свой путь (свежий связный хвост + relevance-гейт) ───────────────
  // Порог здесь не пересчитывается: вызывающий сам решает «пора» (см.
  // getCompactThresholds) и передаёт forceCompress=true. Smart может ответить
  // compressed=false — это не ошибка, а осознанный отказ (нет пользы/сбоя).
  if (compactMode === 'smart') {
    return applySmartCompaction(messages, settings, segments, summaryFn, prevSummary, focus)
  }

  // ── Индекс первого tail-сегмента ─
  // full (и фокус-текст без режима): tail ПУСТОЙ — вся live-история уходит
  // в summary. Модель начинает с «нового чата»: только резюме в system prompt.
  // last: tail = последний сегмент — последнее сообщение (обычно ответ агента
  // со всем его тул-трафиком). Остальное — в summary. Если это мега-ход,
  // его tool-результаты ужимаются токен-капом (см. ниже).
  const tailStart = compactMode === 'last'
    ? Math.max(segments.length - 1, 0)
    : segments.length

  // tail = целые сегменты после границы; middle = всё до неё. Это даёт
  // модели «чистый старт»: AI видит только summary (в system prompt) +
  // последние tail-сообщения.
  const tailMessages = segments.slice(tailStart).flat()
  const middleMessages = segments.slice(0, tailStart).flat()

  // Токен-кап на tail: 10% окна (min 3000) — см. TAIL_MAX_TOKENS_PCT выше.
  const tailCapTokens = Math.max(3000, Math.floor(limitTokens * TAIL_MAX_TOKENS_PCT / 100))

  // Middle пуст (сжимать, кроме хвоста, нечего). Лёгкий хвост — честный отказ:
  // короткий чат, /compact last на единственном сообщении, повторный /compact
  // без новых сообщений. Тяжёлый хвост — TRIM-ONLY компакция: middle=[],
  // новое summary не пишется (старое chat_summaries остаётся), вес съедает
  // трим tool-результатов ниже (реальный кейс: единственный мега-ход на 195k
  // с 231 tool-вызовом — без этого он был несжимаем).
  if (middleMessages.length === 0 && await estimateMessagesTokensAsync(tailMessages) <= tailCapTokens) {
    return { messages, compressed: false, removedCount: 0, summaryAdded: false }
  }

  // ── Токен-кап на tail: старые tool-результаты ужимаются ────────────────────
  // Та же семантика, что у мега-хода в smart: свежие
  // TAIL_VERBATIM_TOOL_RESULTS остаются дословно, старые — до head+хвоста.
  // Пары tool_call→tool_result и user/assistant целы, поэтому API-валидация и
  // divider-механика не ломаются: divider стоит перед первым tail-Message, а
  // «лишний вес» хода съеден на содержимом результатов.
  const tailTrim = await trimTailToolResults(tailMessages, tailCapTokens)
  const trimmedToolResults = tailTrim.trimmed

  // Summary строится только из middle. В trim-only компакции middle пуст —
  // новое summary не пишется (старое chat_summaries остаётся как было),
  // вес снижает трим.
  let summaryContent: string | undefined
  if (middleMessages.length > 0) {
    // P0: механическая выжимка УБРАНА. Раньше сбой обеих моделей
    // (summary → main) молча коммитил первые 3000 символов обрезков как
    // «успешное сжатие»: из 500k работы оставалось начало разговора, а
    // остальное исчезало без recall. Теперь как в smart: нет годного
    // резюме → сжатия нет, живая история остаётся как была.
    if (!summaryFn) {
      return { messages, compressed: false, removedCount: 0, summaryAdded: false, skipReason: 'no-summarizer' }
    }
    const middleTokens = await estimateMessagesTokensAsync(middleMessages)
    const generated = await generateCheckedSummary(summaryFn, middleMessages, prevSummary, focus, {
      pendingTasks: compactMode === 'last',
    })
    if (!generated.summary) {
      return {
        messages, compressed: false, removedCount: 0, summaryAdded: false,
        skipReason: generated.skipReason ?? 'summary-failed',
      }
    }
    // Ограничения пользователя — механически, затем адаптивный бюджет +
    // укладка по секциям (обязательные разделы первыми).
    const carried = carryOverUserConstraints(generated.summary, prevSummary)
    const budget = summaryBudgetTokens(middleTokens)
    const fitted = await fitSummaryToBudgetAsync(carried, budget)
    summaryContent = fitted.text
  }

  // summaryMsg НЕ добавляется в messages — summary живёт только в system
  // prompt (через setChatSummary → getSystemPrompt). Раньше summaryMsg
  // дублировался: один раз в history, второй — в system prompt. Теперь
  // AI получает summary единственный раз, в system prompt.
  return {
    messages: tailTrim.messages,
    compressed: true,
    // Кол-во РЕАЛЬНЫХ сообщений (Message), ушедших в summary — не ChatMessages:
    // один агентский ход разворачивается в десятки ChatMessages, и divider/
    // toast с ними рисовали «удалено 47 сообщ.» при 3 реальных.
    removedCount: segments.slice(0, tailStart).length,
    trimmedToolResults,
    summaryAdded: middleMessages.length > 0,
    summaryContent,
    headCount: 0,
    tailCount: tailTrim.messages.length,
  }
}

// ─── 3. TOKEN COUNTER ────────────────────────────────────────────────────────
// Единственная реализация подсчёта живёт в usageTracker (`computeContextSnapshot`
// / `buildSnapshotFromEstimate`). Локальный дубль `calcTokenUsage` +
// `calcSystemPromptTokens` удалён: он считал по своей формуле (system=600 по
// умолчанию, свой overhead, свои пороги 85/60) и давал числа, расходящиеся с
// остальными эмиттерами.

// ─── 4. STRUCTURED AGENT STATE ───────────────────────────────────────────────

export interface AgentState {
  task: string
  completedSteps: string[]
  currentStep: string
  keyFindings: Record<string, string>
  pendingActions: string[]
  iterCount: number
}

export function buildAgentStateBlock(state: AgentState): string {
  return [
    `[Agent State]`,
    `Task: ${state.task}`,
    state.completedSteps.length > 0 ? `Done: ${state.completedSteps.join(' | ')}` : '',
    `Current: ${state.currentStep}`,
    Object.keys(state.keyFindings).length > 0
      ? `Findings: ${Object.entries(state.keyFindings).map(([k, v]) => `${k}=${v}`).join('; ')}`
      : '',
    state.pendingActions.length > 0 ? `Next: ${state.pendingActions.join(', ')}` : '',
    `[/Agent State]`,
  ].filter(Boolean).join('\n')
}

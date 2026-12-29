/**
 * Детальная разбивка одного запроса к модели для инспектора контекста.
 *
 * Вход — массив сообщений, который реально уходит в API (включая system[0],
 * развёрнутые tool_calls/tool results, динамический хвост и текущую реплику),
 * плюс точные схемы инструментов этого запроса.
 *
 * Каждый токен входа попадает ровно в ОДНУ категорию:
 *  - схемы инструментов → tools;
 *  - секции промпта (`## Заголовок`) размечаются по заголовкам (навыки, память,
 *    резюме сжатия, проектные файлы, система);
 *  - результаты инструментов → по типу инструмента (run_command → Терминал,
 *    read_file/edit_file → Файлы, execute_code → Code Mode, recall_memory → Память);
 *  - thinking_blocks → Рассуждения (reasoning_content не считается, как и в
 *    usageTracker — провайдеры его в prompt_tokens не включают);
 *  - тексты user/assistant и вызовы tool_calls → Сообщения / тип вызова.
 *
 * Если провайдер вернул точный prompt_tokens, все категории и элементы
 * пропорционально масштабируются так, чтобы их сумма была РОВНО prompt_tokens.
 * Поэтому кольцо и вкладка «Контекст» не расходятся в цифрах.
 */

import { estimateTokens, computeRequestContextSnapshot } from './usageTracker'
import { IMAGE_TOKEN_COST } from '../../shared/imageFormat'
import type {
  ContextCategoryKey, ContextDetailCategory, ContextDetailGroup,
  ContextDetailItem, ContextDetailSnapshot,
} from '../../shared/types/contextDetail'
import { CONTEXT_CATEGORY_LABELS } from '../../shared/types/contextDetail'

export interface DetailMessageLike {
  role: string
  content: string | Array<{ type: string; text?: string; image_url?: unknown }>
  tool_calls?: unknown
  tool_call_id?: string
  name?: string
  reasoning_content?: string
  thinking_blocks?: Array<{ thinking: string; signature: string }>
  janitorCollapsed?: boolean
  messageId?: string
  sourceRole?: string
}

export interface DetailBuildOptions {
  limit: number
  toolSchemas?: unknown[]
  calibrationKey?: string
  /** Известные метаданные сообщений БД (pin/hidden/preview). */
  messageMeta?: Map<string, { isPinned?: boolean; isHidden?: boolean; included?: boolean; timestamp?: number }>
  source?: 'real' | 'estimate'
  scope?: 'request' | 'next_request'
  realPromptTokens?: number
  modelId?: string
  providerId?: string
  cacheReadTokens?: number
  cacheWriteTokens?: number
  lastRequestCostCents?: number | null
  now?: number
}

interface Bucket {
  key: ContextCategoryKey
  label: string
  sublabel?: string
  tokens: number
  messageId?: string
  preview?: string
  lines?: number
  timestamp?: number
  isPinned?: boolean
  isHidden?: boolean
  path?: string
}

const TERMINAL_TOOLS = new Set(['run_command'])
const FILE_TOOLS = new Set(['read_file', 'read_files', 'edit_file', 'write_file'])
const MEMORY_TOOLS = new Set(['recall_memory', 'save_memory', 'update_working_memory'])
const SKILL_TOOLS = new Set(['get_skill', 'list_extensions', 'get_skill'])

function classifyHeading(heading: string): { key: ContextCategoryKey; label: string } | null {
  const h = heading.trim().toLowerCase()
  if (!h) return null
  if (h.startsWith('project instructions (')) {
    const m = heading.match(/Project instructions \(([^)]+)\)/i)
    return { key: 'files', label: m?.[1] ? m[1].split(/[\\/]/).pop() || m[1] : 'Инструкции проекта' }
  }
  if (h.startsWith('project instructions')) return { key: 'files', label: 'Инструкции проекта' }
  if (h.startsWith('project scan')) return { key: 'files', label: 'Скан проекта' }
  if (h.startsWith('project working directory')) return { key: 'files', label: 'Рабочая папка проекта' }
  if (h.startsWith('project map')) {
    return h.includes('first move')
      ? { key: 'system', label: 'Карта проекта (правила)' }
      : { key: 'system', label: 'Индекс карты проекта' }
  }
  if (h.startsWith('project state') || h.startsWith('project structure')) return { key: 'files', label: heading.replace(/^##\s*/, '') }

  if (h.startsWith('active skills') || h.startsWith('possibly relevant active skills') || h.startsWith('relevant skills') || h.startsWith('skills')
    || h.startsWith('active mode:') || h.startsWith('skill:')) {
    return { key: 'skills', label: heading.replace(/^##\s*/, '') }
  }
  if (h.startsWith('where to install')) return { key: 'skills', label: 'Как устанавливать расширения' }
  if (h === 'plugins' || h === 'mcp servers') return { key: 'tools', label: h === 'plugins' ? 'Плагины (справка)' : 'MCP (справка)' }
  if (h.startsWith('relevant extensions')) return { key: 'tools', label: 'Подсказки расширений' }
  if (h.startsWith('code mode') || h === 'tools' || h === 'extensions' || h === 'web research'
    || h === 'parallel chats' || h === 'background agents' || h.startsWith('sub-agents')) {
    return { key: 'system', label: 'Инструкции по инструментам' }
  }

  if (h.startsWith('working memory')) return { key: 'memory', label: 'Рабочая память' }
  if (h === 'memory') return { key: 'memory', label: 'Правила памяти' }
  if (h.startsWith('memory ') || h.startsWith('long-term memory') || h.startsWith('curated memory')) {
    return { key: 'memory', label: 'Долговременная память' }
  }
  if (h.startsWith('memory context') || h.startsWith('память') || h.startsWith('user memories') || h.startsWith('relevant memories')) {
    return { key: 'memory', label: 'Память (записи)' }
  }
  if (h.startsWith('earlier conversation summary') || h.includes('conversation summary')) {
    return { key: 'summary', label: 'Резюме сжатия' }
  }
  if (h.startsWith('current session context') || h.startsWith('session context')) {
    return { key: 'system', label: 'Контекст сессии' }
  }
  if (h.startsWith('active goal')) return { key: 'system', label: 'Цель сессии' }
  if (h.startsWith('active plugins')) return { key: 'tools', label: 'Активные плагины' }
  if (h.startsWith('plugin instructions')) return { key: 'tools', label: 'Инструкции плагинов' }
  if (h.startsWith('plugin-provided context')) return { key: 'tools', label: 'Контекст плагинов' }
  return null
}

function contentText(content: DetailMessageLike['content']): { text: string; images: number } {
  if (typeof content === 'string') return { text: content || '', images: 0 }
  if (!Array.isArray(content)) return { text: '', images: 0 }
  const texts: string[] = []
  let images = 0
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'image_url' || part.type === 'input_image') images++
    else if (typeof part.text === 'string') texts.push(part.text)
  }
  return { text: texts.join('\n'), images }
}

function countLines(text: string): number {
  return text ? text.split('\n').length : 0
}

function toolShortLabel(name: string, argsRaw?: string): { label: string; sub?: string } {
  if (name === 'execute_code' && argsRaw) {
    try {
      const parsed = JSON.parse(argsRaw) as { code?: unknown }
      const first = String(parsed.code ?? '').split('\n').find(l => l.trim())?.trim() ?? ''
      if (first) return { label: 'execute_code', sub: first.slice(0, 90) }
    } catch { /* не JSON */ }
  }
  if (argsRaw && (name === 'run_command' || name === 'search_code' || name === 'grep')) {
    try {
      const parsed = JSON.parse(argsRaw) as Record<string, unknown>
      const value = parsed.command ?? parsed.pattern
      if (typeof value === 'string' && value.trim()) {
        const clean = value.trim().replace(/\s+/g, ' ')
        return { label: name, sub: clean.length > 80 ? clean.slice(0, 80) + '…' : clean }
      }
    } catch { /* ignore */ }
  }
  return { label: name }
}

function kindForTool(name: string): ContextCategoryKey {
  const n = name.toLowerCase()
  if (n.startsWith('compact')) return 'summary'
  if (MEMORY_TOOLS.has(n)) return 'memory'
  if (SKILL_TOOLS.has(n)) return 'skills'
  if (n.startsWith('mcp__')) return 'tools'
  if (TERMINAL_TOOLS.has(n)) return 'terminal'
  if (FILE_TOOLS.has(n)) return 'files'
  return 'codeMode'
}

const MEM_BRACKET_RE = /^\[(?:Память|Решения|Конвенции|Глобальные|Уроки|Активная задача)[^\]]*\]/

function splitSystemChunks(text: string): Array<{ key: ContextCategoryKey; label: string; text: string }> {
  const chunks: Array<{ key: ContextCategoryKey; label: string; text: string }> = []

  // Первый уровень — по `## Заголовок`. Второй — выделяем блоки памяти `[...]`
  // из конца предыдущего чанка (memoryContext вставляется без собственного `##`).
  const rawParts = text.split(/(?=^## )/m).flatMap(part => {
    const pieces: string[] = []
    const re = new RegExp(MEM_BRACKET_RE.source, 'gm')
    const matches = Array.from(part.matchAll(re))
    if (!matches.length) return [part]
    if (matches[0].index && matches[0].index > 0) pieces.push(part.slice(0, matches[0].index))
    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index!
      const end = i + 1 < matches.length ? matches[i + 1].index! : part.length
      pieces.push(part.slice(start, end))
    }
    return pieces
  })

  for (const rawPart of rawParts) {
    const part = rawPart.trim() ? rawPart : ''
    if (!part) continue
    const heading = part.match(/^## ([^\n]+)/)?.[1] ?? ''
    if (heading.startsWith('Environment')) {
      const subparts = part.split(/(?=^## Project)/m)
      subparts.forEach((sub, idx) => {
        if (!sub.trim()) return
        const sh = sub.match(/^## ([^\n]+)/)?.[1] ?? ''
        const cls = sh ? classifyHeading(sh) : null
        chunks.push({
          key: cls?.key ?? 'system',
          label: cls?.label ?? (idx === 0 ? 'Окружение и ОС' : 'Система'),
          text: sub,
        })
      })
      continue
    }
    const bracketMatch = part.match(/^\[([^\]]+)\]/)
    if (!heading && bracketMatch) {
      chunks.push({ key: 'memory', label: bracketMatch[1], text: part })
      continue
    }
    const classified = heading ? classifyHeading(heading) : null
    chunks.push({
      key: classified?.key ?? 'system',
      label: classified?.label ?? (heading ? (heading.length > 38 ? heading.slice(0, 38) + '…' : heading) : 'Базовые инструкции'),
      text: part,
    })
  }
  return chunks
}

function previewOf(text: string, max = 1400): string {
  const clean = text.replace(/\r\n/g, '\n').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, max)}\n… [показано ${max} из ${clean.length} символов]`
}

/** Распределение целевой суммы по весам без rounding drift (сумма ровно target). */
export function allocateScaled(weights: number[], target: number): number[] {
  if (weights.length === 0) return []
  const safe = weights.map(w => Math.max(0, w))
  const sum = safe.reduce((s, v) => s + v, 0)
  if (target <= 0) return weights.map(() => 0)
  if (sum <= 0) {
    const even = Math.floor(target / weights.length)
    const out = weights.map(() => even)
    out[0] += target - even * weights.length
    return out
  }
  // Метод наибольших остатков (largest remainder) — точные пропорции и сумма = target.
  const exact = safe.map(w => (w / sum) * target)
  const result = exact.map(v => Math.floor(v))
  let remainder = target - result.reduce((s, v) => s + v, 0)
  const order = exact
    .map((v, i) => ({ frac: v - Math.floor(v), i }))
    .sort((a, b) => b.frac - a.frac)
  for (let k = 0; remainder > 0 && k < order.length; k++, remainder--) result[order[k].i]++
  return result
}

function fileLabelFromArgs(argsRaw?: string): string | undefined {
  if (!argsRaw) return undefined
  try {
    const parsed = JSON.parse(argsRaw) as Record<string, unknown>
    const p = parsed.path
    if (typeof p === 'string' && p) return p.split(/[\\/]/).pop() || p
    if (Array.isArray(parsed.paths) && parsed.paths.length) {
      return parsed.paths.map(item => String(item).split(/[\\/]/).pop()).join(', ')
    }
  } catch { /* ignore */ }
  return undefined
}

function fullPathFromArgs(argsRaw?: string): string | undefined {
  if (!argsRaw) return undefined
  try {
    const parsed = JSON.parse(argsRaw) as Record<string, unknown>
    if (typeof parsed.path === 'string' && parsed.path) return parsed.path
    if (Array.isArray(parsed.paths) && parsed.paths.length) return parsed.paths.map(String).join(', ')
  } catch { /* ignore */ }
  return undefined
}

function rangeLabel(text: string, argsRaw?: string): string | undefined {
  const m = text.match(/Lines (\d+)-(\d+) of (\d+)/)
  if (m) return `Строки ${m[1]}–${m[2]} из ${m[3]}`
  if (argsRaw) {
    try {
      const p = JSON.parse(argsRaw) as { offset?: number; limit?: number }
      if (p.offset || p.limit) return `Строки ${p.offset ?? 1}–${(p.offset ?? 1) + (p.limit ?? 400)}`
    } catch { /* ignore */ }
  }
  return undefined
}

export function buildContextDetailSnapshot(
  messages: DetailMessageLike[],
  options: DetailBuildOptions,
): ContextDetailSnapshot {
  const now = options.now ?? Date.now()
  const scale = (n: number): number => n
  const buckets: Bucket[] = []

  const pushBucket = (b: Bucket): void => { buckets.push(b) }

  // 1. Схемы инструментов — целой категорией.
  const schemasTokens = options.toolSchemas?.length
    ? estimateTokens(JSON.stringify(options.toolSchemas))
    : 0
  if (schemasTokens > 0) {
    pushBucket({
      key: 'tools', label: 'Схемы инструментов', sublabel: `${options.toolSchemas?.length ?? 0} шт.`,
      tokens: schemasTokens,
      preview: previewOf(JSON.stringify(options.toolSchemas, null, 2), 3000),
    })
  }

  const callArgsById = new Map<string, string>()
  const callNameById = new Map<string, string>()
  const messageBucketIndices = new Map<string, number[]>()

  const addBucket = (b: Bucket, msg: DetailMessageLike): void => {
    const idx = buckets.length
    const meta = msg.messageId ? options.messageMeta?.get(msg.messageId) : undefined
    pushBucket({
      ...b,
      messageId: b.messageId ?? msg.messageId,
      timestamp: b.timestamp ?? meta?.timestamp,
      isPinned: meta?.isPinned,
      isHidden: meta?.isHidden,
    })
    if (msg.messageId) {
      const list = messageBucketIndices.get(msg.messageId) ?? []
      list.push(idx)
      messageBucketIndices.set(msg.messageId, list)
    }
  }

  messages.forEach((msg, index) => {
    const { text: bodyText, images } = contentText(msg.content)
    const imageTokens = images * IMAGE_TOKEN_COST

    // system[0] — собственно системный промпт. Размечаем по секциям.
    if (msg.role === 'system' && (index === 0 || msg.sourceRole === undefined)) {
      if (index === 0) {
        const chunks = splitSystemChunks(bodyText)
        const weights = chunks.map(c => estimateTokens(c.text))
        const alloc = allocateScaled(weights, scale(estimateTokens(bodyText) + 4 + imageTokens))
        chunks.forEach((chunk, i) => {
          addBucket({
            key: chunk.key, label: chunk.label, tokens: alloc[i],
            lines: countLines(chunk.text), preview: previewOf(chunk.text),
          }, msg)
        })
        return
      }
    }

    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls as Array<{ id?: string; function?: { name?: string; arguments?: string } }>) {
        if (tc.id) {
          callArgsById.set(tc.id, tc.function?.arguments ?? '')
          callNameById.set(tc.id, tc.function?.name ?? 'tool')
        }
      }
    }

    if (msg.role === 'tool') {
      const name = msg.name || callNameById.get(msg.tool_call_id ?? '') || 'tool'
      const args = callArgsById.get(msg.tool_call_id ?? '')
      let key = kindForTool(name)
      if (msg.janitorCollapsed && key !== 'summary') key = 'summary'
      const tokens = scale(estimateTokens(bodyText) + 8 + imageTokens)
      const info = toolShortLabel(name, args)
      const fileName = fileLabelFromArgs(args)
      let label = info.label
      let sublabel = info.sub

      if (key === 'terminal') {
        if (info.sub) { label = info.sub.length > 72 ? info.sub.slice(0, 72) + '…' : info.sub; sublabel = name }
        else sublabel = name
      } else if (key === 'files' && fileName) {
        label = fileName
        sublabel = rangeLabel(bodyText, args) ?? fullPathFromArgs(args)?.slice(0, 90)
      } else if (key === 'skills' && args) {
        try {
          const parsed = JSON.parse(args) as { name?: string; query?: string }
          if (parsed.name) sublabel = String(parsed.name)
          else if (parsed.query) sublabel = String(parsed.query).slice(0, 60)
        } catch { /* ignore */ }
      } else if (name === 'execute_code') {
        // В подписи показываем, какой инструмент чаще вызывался внутри, если он виден в JSON.
        const inner = bodyText.match(/"name":\s*"([a-zA-Z_]+)"/)?.[1]
        if (inner) sublabel = `${inner} · ${info.sub ?? ''}`.trim()
      }

      addBucket({
        key,
        label: msg.janitorCollapsed ? `${label} · свёрнуто` : label,
        sublabel: sublabel && sublabel.length > 80 ? sublabel.slice(0, 80) + '…' : sublabel,
        tokens,
        lines: countLines(bodyText),
        preview: previewOf(bodyText),
        path: key === 'files' ? fullPathFromArgs(args) : undefined,
      }, msg)
      return
    }

    // Служебные инъекции в user-роли (динамический хвост промпта, session_context).
    const isDynamicTail = msg.role === 'user' && (bodyText.includes('<session_context>') || bodyText.startsWith('## Current session context'))
    if (isDynamicTail && bodyText) {
      const chunks = splitSystemChunks(bodyText)
      const weights = chunks.map(c => estimateTokens(c.text))
      const alloc = allocateScaled(weights, scale(estimateTokens(bodyText) + 4))
      chunks.forEach((chunk, i) => {
        addBucket({
          key: chunk.key, label: chunk.label, tokens: alloc[i],
          lines: countLines(chunk.text), preview: previewOf(chunk.text),
        }, msg)
      })
    } else {
      if (bodyText || imageTokens) {
        const clean = bodyText.replace(/\s+/g, ' ').trim()
        const label = msg.role === 'user'
          ? (msg.sourceRole === 'assistant' ? 'Служебный контекст' : 'Пользователь')
          : 'Ответ ассистента'
        const sublabel = clean ? (clean.length > 64 ? clean.slice(0, 64) + '…' : clean) : undefined
        addBucket({
          key: msg.sourceRole === 'assistant' && msg.role === 'user' ? 'system' : 'messages',
          label: msg.sourceRole === 'assistant' && msg.role === 'user' ? 'План / стир' : label,
          sublabel,
          tokens: scale(estimateTokens(bodyText) + 4 + imageTokens),
          lines: countLines(bodyText),
          preview: previewOf(bodyText),
        }, msg)
      }

      // tool_calls — вес вызовов функций: к типу инструмента (в Code Mode и т.д.).
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
        for (const tc of msg.tool_calls as Array<{ function?: { name?: string; arguments?: string } }>) {
          const name = tc.function?.name || 'tool'
          const args = tc.function?.arguments || ''
          const key = kindForTool(name)
          const info = toolShortLabel(name, args)
          addBucket({
            key,
            label: `Вызов ${info.label}`,
            sublabel: info.sub,
            tokens: scale(estimateTokens(args) + 16),
            preview: previewOf(args, 1200),
          }, msg)
        }
      }
    }

    if (msg.thinking_blocks?.length) {
      const thinkingText = msg.thinking_blocks.map(b => b.thinking).join('\n')
      addBucket({
        key: 'reasoning', label: 'Рассуждения модели',
        tokens: scale(estimateTokens(thinkingText) + 8), preview: previewOf(thinkingText),
      }, msg)
    }
  })

  // Весовая масштабировка: в оценочном режиме цель считаем каноническим
  // computeRequestContextSnapshot — той же функцией, что считает кольцо контекста.
  const canonicalEstimate = computeRequestContextSnapshot(
    messages as unknown as Parameters<typeof computeRequestContextSnapshot>[0],
    options.limit,
    options.toolSchemas ?? [],
    options.calibrationKey,
  ).estimated
  const targetTotal = options.realPromptTokens && options.realPromptTokens > 0
    ? Math.round(options.realPromptTokens)
    : canonicalEstimate
  const scaled = allocateScaled(buckets.map(b => b.tokens), targetTotal)
  buckets.forEach((b, i) => { b.tokens = scaled[i] })

  // Группы по `b.key` — сумма items группы РОВНО равна tokens группы.
  const groupOrder: ContextCategoryKey[] = ['codeMode', 'terminal', 'messages', 'files', 'summary', 'memory', 'reasoning', 'tools', 'skills', 'system']
  const groups: ContextDetailGroup[] = []
  const categories: ContextDetailCategory[] = []

  for (const key of groupOrder) {
    const own = buckets.filter(b => b.key === key && b.tokens > 0).sort((a, b) => b.tokens - a.tokens)
    if (!own.length) continue
    const tokens = own.reduce((s, b) => s + b.tokens, 0)
    categories.push({ key, tokens })
    // Слишком мелкие хвостовые строки склеиваем в «Ещё N», чтобы список не раздувался,
    // но НЕ теряем сумму токенов.
    const MAX_ITEMS = 40
    let visible = own
    let tail: Bucket[] = []
    if (own.length > MAX_ITEMS) {
      visible = own.slice(0, MAX_ITEMS - 1)
      tail = own.slice(MAX_ITEMS - 1)
    }
    const items: ContextDetailItem[] = visible.map((b, i) => ({
      id: `${key}:${i}:${b.label.slice(0, 24)}`,
      label: b.label,
      sublabel: b.sublabel,
      tokens: b.tokens,
      kind: key,
      messageId: b.messageId,
      isPinned: b.isPinned,
      isHidden: b.isHidden,
      included: b.messageId ? options.messageMeta?.get(b.messageId)?.included : undefined,
      preview: b.preview,
      lines: b.lines,
      path: b.path,
      timestamp: b.timestamp,
    }))
    if (tail.length) {
      items.push({
        id: `${key}:rest`,
        label: `Ещё ${tail.length} элементов`,
        tokens: tail.reduce((s, b) => s + b.tokens, 0),
        kind: key,
      })
    }
    groups.push({ key, tokens, items })
  }
  categories.sort((a, b) => b.tokens - a.tokens)
  groups.sort((a, b) => b.tokens - a.tokens)

  return {
    chatId: '',
    total: targetTotal,
    limit: options.limit,
    source: options.realPromptTokens ? 'real' : (options.source ?? 'estimate'),
    scope: options.scope ?? (options.realPromptTokens ? 'request' : 'next_request'),
    modelId: options.modelId,
    providerId: options.providerId,
    updatedAt: now,
    cacheReadTokens: options.cacheReadTokens,
    cacheWriteTokens: options.cacheWriteTokens,
    lastRequestCostCents: options.lastRequestCostCents ?? null,
    categories,
    groups,
    history: [],
    insights: { compactions: [], repeatedFiles: [] },
    compactCount: 0,
    compactTokensSaved: 0,
  }
}

/**
 * Пересчитывает уже собранный снимок к точному `prompt_tokens` провайдера —
 * без повторного разбора и токенизации текста.
 */
export function rescaleContextDetail(
  snapshot: ContextDetailSnapshot,
  patch: {
    promptTokens: number
    limit?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    lastRequestCostCents?: number | null
    now?: number
  },
): ContextDetailSnapshot {
  const oldTotal = snapshot.total || 1
  const ratio = patch.promptTokens / oldTotal
  const groupWeights = snapshot.groups.map(g => g.tokens)
  const groupTokens = allocateScaled(groupWeights, patch.promptTokens)
  const groups: ContextDetailGroup[] = snapshot.groups.map((group, gi) => {
    const target = groupTokens[gi]
    const alloc = allocateScaled(group.items.map(i => i.tokens), target)
    return {
      key: group.key,
      tokens: target,
      items: group.items.map((item, ii) => ({ ...item, tokens: alloc[ii] })),
    }
  }).filter(g => g.tokens > 0)
  const categories: ContextDetailCategory[] = groups
    .map(g => ({ key: g.key, tokens: g.tokens }))
    .sort((a, b) => b.tokens - a.tokens)
  groups.sort((a, b) => b.tokens - a.tokens)
  void ratio
  return {
    ...snapshot,
    total: patch.promptTokens,
    limit: patch.limit ?? snapshot.limit,
    source: 'real',
    scope: 'request',
    updatedAt: patch.now ?? Date.now(),
    cacheReadTokens: patch.cacheReadTokens ?? snapshot.cacheReadTokens,
    cacheWriteTokens: patch.cacheWriteTokens ?? snapshot.cacheWriteTokens,
    lastRequestCostCents: patch.lastRequestCostCents ?? snapshot.lastRequestCostCents,
    categories,
    groups,
  }
}

export { CONTEXT_CATEGORY_LABELS }

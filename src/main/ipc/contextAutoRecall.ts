/**
 * Автовосстановление прошлых решений в динамический хвост системного промпта.
 *
 * Источники — ТОЛЬКО этот чат:
 *   • assistantState.compactSummaries (резюме прошлых сжатий);
 *   • assistantState.janitorArchive (архив оригиналов tool-результатов);
 *   • при необходимости — старые сообщения ЭТОГО чата до границы последнего
 *     полного сжатия (скрытые пользователем не читаются).
 *
 * Модуль не вызывает модель: только чтение состояния/БД, проверка актуальности
 * и детерминированная сборка маленького блока данных со ссылками на полные
 * источники. Любая ошибка/недоступность источника = пустой блок (fail closed).
 */

import { getDB } from '../../core/db/handle'
import { loadAssistantState } from '../../core/context/assistantState'
import {
  AUTO_RECALL_MAX_CHARS,
  AUTO_RECALL_MAX_HITS,
  AUTO_RECALL_MAX_SNIPPET_CHARS,
  formatAutoRecallBlock,
  isPastDecisionQuery,
  rankAutoRecallCandidates,
  recallQueryTerms,
  type AutoRecallCandidate,
} from '../../core/context/contextRecall'

export interface ContextAutoRecallOptions {
  chatId: string
  query: string
  userDataPath: string
  incognito: boolean
  memoryEnabled: boolean
  /** Переключатели контекста чата (источники «память», «история», «инструменты»). */
  sources: { memory: boolean; history: boolean; tools: boolean }
  /** Текущее резюме чата уже есть в промпте — не дублируем его автовыборкой. */
  excludeSummary?: string
}

interface MessageValidationRow {
  id: string
  role: string
  content: string | null
  createdAt: number | null
  hiddenFromContext: number | null
  slashCommand: string | null
  compactSummary: string | null
  toolSteps: string | null
}

interface ArchiveLookupEntry {
  id: string
  ts: number
  originals: Array<{ content: string; messageId?: string }>
  summary: string
}

interface OldMessageRow {
  id: string
  role: string
  createdAt: number
  content: string
}

function normalizeText(value: unknown): string {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

function parseJson<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try { return JSON.parse(raw) as T } catch { return null }
}

function latestCompactBoundary(chatId: string): number | null {
  const row = getDB().prepare(`
    SELECT MAX(COALESCE(compact_boundary_at, created_at)) AS boundary
    FROM messages
    WHERE chat_id = ? AND role = 'system' AND slash_command IS NOT NULL
      AND CASE WHEN json_valid(slash_command) THEN json_extract(slash_command, '$.name') END = 'compact'
      AND COALESCE(CASE WHEN json_valid(slash_command) THEN json_extract(slash_command, '$.args') END, '') NOT LIKE 'light%'
  `).get(chatId) as { boundary: number | null } | undefined
  return typeof row?.boundary === 'number' && Number.isFinite(row.boundary) ? row.boundary : null
}

function loadValidationRows(chatId: string, ids: Iterable<string>): Map<string, MessageValidationRow> {
  const unique = [...new Set(Array.from(ids).filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(0, 80)
  if (unique.length === 0) return new Map()
  const placeholders = unique.map(() => '?').join(',')
  const rows = getDB().prepare(`
    SELECT id, role, content, created_at AS createdAt, hidden_from_context AS hiddenFromContext,
           slash_command AS slashCommand, compact_summary AS compactSummary, tool_steps AS toolSteps
    FROM messages
    WHERE chat_id = ? AND id IN (${placeholders})
  `).all(chatId, ...unique) as MessageValidationRow[]
  return new Map(rows.map(row => [row.id, row]))
}

function archiveParentId(originals: Array<{ content: string; messageId?: string }>): string {
  const withId = originals.find(o => typeof o.messageId === 'string' && o.messageId)
  return withId?.messageId ?? ''
}

function archiveOriginalBodies(entry: ArchiveLookupEntry): string[] {
  return entry.originals
    .map(o => (typeof o.content === 'string' ? o.content : ''))
    .filter(content => content.trim().length > 0)
}

/**
 * Сверяет оригинал из архива с текущей записью сообщения: tool-результат
 * должен всё ещё присутствовать в tool_steps родителя. Если пользователь
 * удалил/заменил сообщение, не воскрешаем старый текст автоматически.
 */
function rowContainsArchivedResult(row: MessageValidationRow, bodies: string[]): boolean {
  if (bodies.length === 0) return false
  for (const body of bodies) {
    const steps = parseJson<Array<{ type?: string; content?: unknown }>>(row.toolSteps)
    if (Array.isArray(steps)) {
      for (const step of steps) {
        if (typeof step?.content !== 'string') continue
        const stepContent = step.content
        if (stepContent === body || stepContent.includes(body)) return true
        // Персистентный трим мог оставить начало/конец — архивный оригинал
        // всё ещё относится к этому же шагу, если короткий остаток входит в него.
        if (stepContent.length >= 80 && body.includes(stepContent)) return true
      }
    }
    if (typeof row.content === 'string' && row.content.includes(body)) return true
  }
  return false
}

function slashCommandName(row: MessageValidationRow): string {
  const parsed = parseJson<{ name?: unknown }>(row.slashCommand)
  return typeof parsed?.name === 'string' ? parsed.name : ''
}

function summaryIsCurrent(row: MessageValidationRow, summaryText: string, excludeSummary: string): boolean {
  if (Number(row.hiddenFromContext) === 1) return false
  if (row.role !== 'system' || slashCommandName(row) !== 'compact') return false
  // Резюме заменили/переписали (или запись восстановлена из старого состояния):
  // исходное состояние assistantState больше не описывает этот divider.
  // Состояние может хранить усечённую копию длинного резюме — префикс допустим.
  if (typeof row.compactSummary === 'string' && row.compactSummary.trim().length > 0
    && row.compactSummary.trim() !== summaryText.trim()
    && !row.compactSummary.trim().startsWith(summaryText.trim())) return false
  if (excludeSummary && normalizeText(summaryText) === normalizeText(excludeSummary)) return false
  return true
}

/**
 * Архивная запись допустима, если её родитель либо жив и содержит тот же
 * tool-результат (не скрыт/не заменён), либо был удалён именно полным
 * сжатием (есть граница, архив старше границы). Удаление пользователем до
 * сжатия и скрытие из контекста — не восстанавливаем.
 */
function validateArchiveCandidate(
  candidate: AutoRecallCandidate,
  entry: ArchiveLookupEntry,
  row: MessageValidationRow | undefined,
  boundary: number | null,
): AutoRecallCandidate | null {
  const bodies = archiveOriginalBodies(entry)
  const parentId = archiveParentId(entry.originals)
  if (!parentId || bodies.length === 0) return null
  if (!row) {
    if (boundary === null || entry.ts > boundary) return null
    return { ...candidate, note: 'оригинал удалён при сжатии; архивная копия' }
  }
  if (Number(row.hiddenFromContext) === 1) return null
  if (!rowContainsArchivedResult(row, bodies)) return null
  return candidate
}

function buildArchiveLookup(entries: unknown): Map<string, ArchiveLookupEntry> {
  const map = new Map<string, ArchiveLookupEntry>()
  if (!Array.isArray(entries)) return map
  for (const raw of entries as Array<Record<string, unknown>>) {
    if (!raw || typeof raw.id !== 'string') continue
    const originalsRaw = Array.isArray(raw.originalMessages) ? raw.originalMessages : []
    const originals = originalsRaw.map((m: any) => ({
      content: typeof m?.content === 'string' ? m.content : '',
      messageId: typeof m?.messageId === 'string' ? m.messageId : undefined,
    }))
    map.set(raw.id, {
      id: raw.id,
      ts: typeof raw.ts === 'number' ? raw.ts : 0,
      originals,
      summary: typeof raw.summary === 'string' ? raw.summary : '',
    })
  }
  return map
}

/** FTS-запрос по терминам строго этого чата; при ошибке FTS — INSTR-fallback. */
function findOldMessages(chatId: string, boundary: number, terms: string[], limit: number): OldMessageRow[] {
  const db = getDB()
  const ftsTerms = terms
    .filter(t => t.length >= 3)
    .slice(0, 8)
    .map(t => `"${t.replace(/"/g, ' ')}"`)
  if (ftsTerms.length > 0) {
    try {
      return db.prepare(`
        SELECT m.id, m.role, m.created_at AS createdAt, m.content
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.message_id
        WHERE messages_fts MATCH ? AND messages_fts.chat_id = ? AND m.chat_id = ?
          AND m.created_at <= ? AND COALESCE(m.hidden_from_context, 0) = 0
          AND m.role IN ('user', 'assistant')
        ORDER BY bm25(messages_fts)
        LIMIT ?
      `).all(ftsTerms.join(' OR '), chatId, chatId, boundary, limit) as OldMessageRow[]
    } catch { /* FTS недоступен/сложный запрос — ниже точный INSTR-fallback */ }
  }
  const fallbackTerms = terms.slice(0, 8)
  if (fallbackTerms.length === 0) return []
  const where = fallbackTerms.map(() => 'INSTR(LOWER(m.content), ?) > 0').join(' OR ')
  return db.prepare(`
    SELECT m.id, m.role, m.created_at AS createdAt, m.content
    FROM messages m
    WHERE m.chat_id = ? AND m.created_at <= ? AND COALESCE(m.hidden_from_context, 0) = 0
      AND m.role IN ('user', 'assistant') AND (${where})
    ORDER BY m.created_at DESC
    LIMIT ?
  `).all(chatId, boundary, ...fallbackTerms.map(t => t.toLowerCase()), limit) as OldMessageRow[]
}

function collectValidCandidates(
  opts: ContextAutoRecallOptions,
  boundary: number | null,
): AutoRecallCandidate[] {
  const state = loadAssistantState(opts.userDataPath, opts.chatId)
  const summaries = state?.compactSummaries ?? []
  const archive = opts.sources.tools ? (state?.janitorArchive ?? []) : []
  const ranked = rankAutoRecallCandidates(opts.query, { summaries, archive }, 32)
  if (ranked.length === 0 && !boundary) return []

  const archiveMap = buildArchiveLookup(archive)
  const summaryById = new Map(summaries.map(s => [String(s.id), s]))
  const archiveById = new Map(archive.map(e => [String(e.id), e]))
  const idsToLoad: string[] = []
  for (const candidate of ranked) {
    if (candidate.source === 'summary') idsToLoad.push(candidate.id)
    else if (candidate.source === 'archive') {
      const entry = archiveById.get(candidate.id)
      const lookup = entry ? archiveMap.get(candidate.id) : undefined
      const parentId = lookup ? archiveParentId(lookup.originals) : ''
      if (parentId) idsToLoad.push(parentId)
    }
  }
  const rows = loadValidationRows(opts.chatId, idsToLoad)
  const valid: AutoRecallCandidate[] = []
  for (const candidate of ranked) {
    if (valid.length >= 8) break
    if (candidate.source === 'summary') {
      const summary = summaryById.get(candidate.id)
      const row = rows.get(candidate.id)
      if (!summary || !row) continue
      if (!summaryIsCurrent(row, summary.text ?? '', opts.excludeSummary ?? '')) continue
      valid.push(candidate)
      continue
    }
    if (candidate.source === 'archive') {
      const entry = archiveMap.get(candidate.id)
      if (!entry) continue
      const row = rows.get(archiveParentId(entry.originals))
      const checked = validateArchiveCandidate(candidate, entry, row, boundary)
      if (checked) valid.push(checked)
    }
  }

  // Старые сообщения — только как добор, если проверенных кандидатов мало,
  // есть граница сжатия и содержательные термины запроса.
  const terms = recallQueryTerms(opts.query)
  if (valid.length < 3 && boundary !== null && terms.length > 0) {
    const oldRows = findOldMessages(opts.chatId, boundary, terms, 12)
    if (oldRows.length > 0) {
      const rankedOld = rankAutoRecallCandidates(opts.query, { messages: oldRows }, 3)
      for (const candidate of rankedOld) {
        if (candidate.source !== 'message') continue
        if (valid.some(v => v.id === candidate.id && v.source === 'message')) continue
        valid.push(candidate)
      }
    }
  }
  return valid
}

/**
 * Возвращает готовый блок для динамического хвоста или пустую строку.
 * Гейты: не инкогнито, включена память, включены источники «память» и
 * «история», запрос действительно о прошлом решении. Архивы требуют ещё и
 * источник «инструменты». Ошибки не раскрываются модели — только пустой блок.
 */
export function buildContextAutoRecall(opts: ContextAutoRecallOptions): string {
  if (!opts || !opts.chatId || !opts.query) return ''
  if (opts.incognito || !opts.memoryEnabled) return ''
  if (!opts.sources.memory || !opts.sources.history) return ''
  if (!isPastDecisionQuery(opts.query)) return ''
  try {
    const boundary = latestCompactBoundary(opts.chatId)
    const candidates = collectValidCandidates(opts, boundary)
    if (candidates.length === 0) return ''
    return formatAutoRecallBlock(opts.query, candidates, {
      maxChars: AUTO_RECALL_MAX_CHARS,
      maxHits: AUTO_RECALL_MAX_HITS,
      maxSnippetChars: AUTO_RECALL_MAX_SNIPPET_CHARS,
    })
  } catch {
    return ''
  }
}

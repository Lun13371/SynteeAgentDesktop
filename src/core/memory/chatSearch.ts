/**
 * chatSearch — поиск по истории чатов для recall_memory.
 *
 * 4 источника (параллельно с MemoryStore.searchMemory):
 *   - messages (FTS5 trigram + bm25)
 *   - chat_summaries (LIKE, scope filter)
 *   - agent_logs (LIKE, recent 14 дней)
 *   - pinned_messages (FTS5 + pinned boost)
 *
 * Scope-логика: все источники фильтруются по chats.project_id.
 *   - Если projectId задан → только чаты этого проекта
 *   - Если projectId = undefined → только чаты без project_id (IS NULL)
 *
 * Каждая функция возвращает top-K результатов с normalized score 0..1,
 * content truncate до MAX_CONTENT_CHARS. Унифицированный формат SearchSourceResult.
 */

import { getDB } from '../db/handle'

// ─── Типы ────────────────────────────────────────────────────────────────────

export type SearchSourceName = 'memory' | 'messages' | 'summaries' | 'agent_logs' | 'pinned'

export interface SearchSourceResult {
  source: SearchSourceName
  content: string
  score: number // 0..1 (normalized для сравнения между источниками)
  /**
   * Stable PK строки источника: messages/pinned → message_id,
   * summaries → chat_id, agent_logs → id. Ключ hybrid semantic+lexical
   * merge в searchAllSources (search.ts).
   */
  sourceId?: string
  // Метаданные (только для messages/pinned):
  chatId?: string
  chatTitle?: string
  messageId?: string
  role?: string
  date?: number
}

const MAX_CONTENT_CHARS = 600
const DEFAULT_LIMIT = 5

// ─── Хелперы ─────────────────────────────────────────────────────────────────

function truncate(text: string, max = MAX_CONTENT_CHARS): string {
  if (text.length <= max) return text
  return text.slice(0, max) + '…'
}

/**
 * Экранирует спецсимволы FTS5 в запросе.
 * Trigram токенайзер чувствителен к кавычкам и спецсимволам — оборачиваем в кавычки.
 * Если запрос короче 3 символов — возвращаем NULL (trigram не сработает, нужен LIKE fallback).
 *
 * Для длинных запросов (>60 символов) разбиваем на ключевые слова через OR —
 * это улучшает поиск: вместо точного совпадения длинной фразы, ищем совпадения
 * по отдельным словам, что даёт больше релевантных результатов.
 *
 * Экспортируется для search.ts (FTS-канал по memory_fts).
 */
export function sanitizeFtsQuery(query: string): string | null {
  const trimmed = query.trim()
  if (trimmed.length < 3) return null
  // Удаляем двойные кавычки (FTS5 строковый разделитель)
  const cleaned = trimmed.replace(/"/g, ' ').trim()
  if (cleaned.length < 3) return null

  const words = ftsTerms(cleaned)
  if (words.length === 0) return null
  if (words.length === 1) return `"${words[0]}"`
  // OR по словам — для ЛЮБОГО запроса, а не только длиннее 60 символов.
  // Раньше короткий русский вопрос превращался в точную фразу
  // '"почему ломалось сжатие контекста"' и не находил перефразировки;
  // теперь каждое слово ищется отдельным trigram-фразой.
  return words.map(w => `"${w}"`).join(' OR ')
}

/**
 * Слова запроса для FTS5 trigram. Русские слова ≥6 символов усекаются на
 * 2 символа окончания: trigram-фраза требует непрерывного совпадения, и
 * 'память' не находил 'памяти', а 'памя' находит обе словоформы.
 */
function ftsTerms(query: string): string[] {
  const words = query.split(/\s+/).filter(w => w.length >= 3)
  const out: string[] = []
  for (const raw of words) {
    let w = raw
    if (/^[а-яё]+$/i.test(w) && w.length >= 6) w = w.slice(0, w.length - 2)
    if (!out.includes(w)) out.push(w)
    if (out.length >= 8) break
  }
  return out
}

/**
 * Абсолютная оценка bm25 (0..1). Раньше использовалась min-max нормализация
 * внутри top-5: лучшее из найденного всегда получало ~1.0, даже если все
 * совпадения слабые, и слабое сообщение обгоняло сильную запись памяти.
 */
function bm25Quality(bm25Score: number): number {
  const q = Math.max(0, -bm25Score)
  if (q <= 0) return 0.35
  return q / (q + 2)
}

/** Scope filter для JOIN с chats. Возвращает [whereClause, args[]]. */
function scopeFilter(projectId?: string, crossProject?: boolean): { where: string; args: unknown[] } {
  if (crossProject) {
    return { where: `1=1`, args: [] }
  }
  if (projectId) {
    return { where: `c.project_id = ?`, args: [projectId] }
  }
  return { where: `c.project_id IS NULL`, args: [] }
}

// ─── 1. MESSAGES (FTS5) ──────────────────────────────────────────────────────

/**
 * Полнотекстовый поиск по сообщениям через FTS5 trigram.
 * Использует bm25() для ранжирования. Score нормализуется через сигмоиду.
 *
 * Fallback на LIKE если запрос < 3 символов (trigram требует ≥3).
 */
export function searchMessagesFTS(query: string, projectId?: string, limit = DEFAULT_LIMIT, crossProject = false): SearchSourceResult[] {
  const db = getDB()
  const ftsQuery = sanitizeFtsQuery(query)
  const scope = scopeFilter(projectId, crossProject)

  let rows: Array<{
    message_id: string
    chat_id: string
    role: string
    created_at: number
    content: string
    title: string
    bm25_score: number
  }>

  try {
    if (ftsQuery) {
      // FTS5 + bm25 ранжирование. bm25 возвращает отрицательные значения (меньше = релевантнее),
      // инвертируем через -bm25 и нормализуем.
      rows = db.prepare(
        `SELECT mfts.message_id, mfts.chat_id, mfts.role, mfts.created_at,
                mfts.content, c.title,
                bm25(messages_fts) as bm25_score
         FROM messages_fts mfts
         JOIN chats c ON c.id = mfts.chat_id
         WHERE messages_fts MATCH ? AND ${scope.where}
         ORDER BY bm25_score
         LIMIT ?`
      ).all(ftsQuery, ...scope.args, limit) as typeof rows
    } else {
      // Fallback: LIKE для коротких запросов (< 3 символов)
      const likePattern = `%${query.trim().toLowerCase()}%`
      rows = db.prepare(
        `SELECT m.id as message_id, m.chat_id, m.role, m.created_at,
                m.content, c.title,
                0.0 as bm25_score
         FROM messages m
         JOIN chats c ON c.id = m.chat_id
         WHERE LOWER(m.content) LIKE ? AND ${scope.where}
         ORDER BY m.created_at DESC
         LIMIT ?`
      ).all(likePattern, ...scope.args, limit) as typeof rows
    }
  } catch {
    // FTS5 может упасть на сложном запросе — fallback на LIKE
    const likePattern = `%${query.trim().toLowerCase()}%`
    rows = db.prepare(
      `SELECT m.id as message_id, m.chat_id, m.role, m.created_at,
              m.content, c.title,
              0.0 as bm25_score
       FROM messages m
       JOIN chats c ON c.id = m.chat_id
       WHERE LOWER(m.content) LIKE ? AND ${scope.where}
       ORDER BY m.created_at DESC
       LIMIT ?`
    ).all(likePattern, ...scope.args, limit) as typeof rows
  }

  if (rows.length === 0) return []

  return rows.map(r => {
    const normalized = ftsQuery ? bm25Quality(r.bm25_score) : 0.3
    return {
      source: 'messages' as const,
      content: truncate(r.content),
      score: Math.max(0, Math.min(1, normalized)),
      sourceId: r.message_id,
      chatId: r.chat_id,
      chatTitle: r.title,
      messageId: r.message_id,
      role: r.role,
      date: r.created_at,
    }
  })
}

// ─── 2. CHAT_SUMMARIES (FTS5 + LIKE fallback) ───────────────────────────────

/**
 * Поиск по компактным резюме чатов (chat_summaries) через FTS5 trigram.
 * Резюме — сжатые итоги длинных диалогов, часто содержат ключевые решения
 * и архитектурные контексты. bm25() для ранжирования.
 *
 * FTS5 даёт морфологию ('авториз' → 'авторизация') и поиск по подстрокам,
 * что критично для русского. LIKE fallback для запросов < 3 символов.
 * Recency boost: свежие резюме чуть выше (0.15).
 */
export function searchChatSummaries(query: string, projectId?: string, limit = DEFAULT_LIMIT, crossProject = false): SearchSourceResult[] {
  const db = getDB()
  const ftsQuery = sanitizeFtsQuery(query)
  const scope = scopeFilter(projectId, crossProject)

  let rows: Array<{
    content: string
    updated_at: number
    chat_id: string
    title: string
    bm25_score: number
  }>

  try {
    if (ftsQuery) {
      rows = db.prepare(
        `SELECT csfts.content, csfts.chat_id, cs.updated_at, c.title,
                bm25(chat_summaries_fts) as bm25_score
         FROM chat_summaries_fts csfts
         JOIN chats c ON c.id = csfts.chat_id
         JOIN chat_summaries cs ON cs.chat_id = csfts.chat_id
         WHERE chat_summaries_fts MATCH ? AND ${scope.where}
         ORDER BY bm25_score
         LIMIT ?`
      ).all(ftsQuery, ...scope.args, limit) as typeof rows
    } else {
      const likePattern = `%${query.trim().toLowerCase()}%`
      rows = db.prepare(
        `SELECT cs.content, cs.updated_at, cs.chat_id, c.title,
                0.0 as bm25_score
         FROM chat_summaries cs
         JOIN chats c ON c.id = cs.chat_id
         WHERE LOWER(cs.content) LIKE ? AND ${scope.where}
         ORDER BY cs.updated_at DESC
         LIMIT ?`
      ).all(likePattern, ...scope.args, limit) as typeof rows
    }
  } catch {
    // FTS5 может упасть на сложном запросе — fallback на LIKE
    const likePattern = `%${query.trim().toLowerCase()}%`
    rows = db.prepare(
      `SELECT cs.content, cs.updated_at, cs.chat_id, c.title,
              0.0 as bm25_score
       FROM chat_summaries cs
       JOIN chats c ON c.id = cs.chat_id
       WHERE LOWER(cs.content) LIKE ? AND ${scope.where}
       ORDER BY cs.updated_at DESC
       LIMIT ?`
    ).all(likePattern, ...scope.args, limit) as typeof rows
  }

  if (rows.length === 0) return []

  const now = Date.now()
  const RECENT_WINDOW = 30 * 24 * 60 * 60 * 1000 // 30 дней

  return rows.map(r => {
    const normalized = ftsQuery ? bm25Quality(r.bm25_score) : 0.3
    // Recency boost: свежие резюме чуть выше (до +0.15)
    const age = now - r.updated_at
    const recencyBoost = Math.max(0, 1 - age / RECENT_WINDOW) * 0.15
    return {
      source: 'summaries' as const,
      content: truncate(r.content),
      score: Math.max(0, Math.min(1, normalized + recencyBoost)),
      sourceId: r.chat_id,
      chatId: r.chat_id,
      chatTitle: r.title,
      date: r.updated_at,
    }
  })
}

// ─── 3. AGENT_LOGS (LIKE) ────────────────────────────────────────────────────

/**
 * Поиск по логам действий агента (agent_logs).
 * Ищет по tool name, args (JSON), result, error. Помогает найти «что агент делал».
 *
 * Ограничение: последние 14 дней (pruneOldAgentLogs удаляет старые).
 */
export function searchAgentLogs(query: string, projectId?: string, limit = DEFAULT_LIMIT, crossProject = false): SearchSourceResult[] {
  const db = getDB()
  // Раньше искалась одна точная фраза `LIKE '%весь запрос%'` — многословный
  // русский вопрос почти всегда давал 0. Теперь OR по словам запроса, а
  // score считается по числу совпавших слов (а не фиксированный за подстроку
  // 'error' в любом логе).
  const words = query.trim().toLowerCase().split(/\s+/).filter(w => w.length >= 3).slice(0, 6)
  if (words.length === 0) return []
  const patterns = words.map(w => `%${w}%`)
  const scope = scopeFilter(projectId, crossProject)
  const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000
  const cond = patterns.map(() => `(LOWER(COALESCE(al.tool, '')) LIKE ?
            OR LOWER(COALESCE(al.args, '')) LIKE ?
            OR LOWER(COALESCE(al.result, '')) LIKE ?
            OR LOWER(COALESCE(al.error, '')) LIKE ?)`).join(' OR ')

  const rows = db.prepare(
    `SELECT al.id, al.tool, al.args, al.result, al.error, al.created_at,
            al.chat_id, c.title
     FROM agent_logs al
     LEFT JOIN chats c ON c.id = al.chat_id
     WHERE (${cond})
       AND ${scope.where}
       AND al.created_at > ?
     ORDER BY al.created_at DESC
     LIMIT ?`
  ).all(...patterns.flatMap(p => [p, p, p, p]), ...scope.args, cutoff, limit) as Array<{
    id: string
    tool: string | null
    args: string | null
    result: string | null
    error: string | null
    created_at: number
    chat_id: string | null
    title: string | null
  }>

  if (rows.length === 0) return []

  return rows.map(r => {
    const hay = `${r.tool ?? ''} ${r.args ?? ''} ${r.result ?? ''} ${r.error ?? ''}`.toLowerCase()
    const matched = words.filter(w => hay.includes(w)).length
    // Больше совпавших слов → выше score; ошибки чуть приоритетнее.
    const score = Math.min(0.65, 0.15 + matched * 0.12 + (r.error && matched > 0 ? 0.05 : 0))

    // Формируем content: tool + result/error (args могут быть огромными — truncate жёстче)
    const parts: string[] = []
    if (r.tool) parts.push(`[${r.tool}]`)
    if (r.error) parts.push(`ERROR: ${r.error}`)
    else if (r.result) parts.push(r.result)
    const content = parts.join(' ')

    return {
      source: 'agent_logs' as const,
      content: truncate(content),
      score,
      sourceId: r.id,
      chatId: r.chat_id ?? undefined,
      chatTitle: r.title ?? undefined,
      date: r.created_at,
    }
  })
}

// ─── 4. PINNED_MESSAGES (FTS5 + boost) ───────────────────────────────────────

/**
 * Поиск по закреплённым сообщениям (pinned_messages + messages + FTS5).
 * Закреплённые = пользователь отметил как важные. Score boost +0.2.
 */
export function searchPinnedMessages(query: string, projectId?: string, limit = DEFAULT_LIMIT, crossProject = false): SearchSourceResult[] {
  const db = getDB()
  const ftsQuery = sanitizeFtsQuery(query)
  const scope = scopeFilter(projectId, crossProject)

  let rows: Array<{
    message_id: string
    chat_id: string
    role: string
    created_at: number
    content: string
    title: string
    bm25_score: number
  }>

  try {
    if (ftsQuery) {
      rows = db.prepare(
        `SELECT mfts.message_id, mfts.chat_id, mfts.role, mfts.created_at,
                mfts.content, c.title,
                bm25(messages_fts) as bm25_score
         FROM messages_fts mfts
         JOIN pinned_messages pm ON pm.message_id = mfts.message_id
         JOIN chats c ON c.id = mfts.chat_id
         WHERE messages_fts MATCH ? AND ${scope.where}
         ORDER BY bm25_score
         LIMIT ?`
      ).all(ftsQuery, ...scope.args, limit) as typeof rows
    } else {
      const likePattern = `%${query.trim().toLowerCase()}%`
      rows = db.prepare(
        `SELECT m.id as message_id, m.chat_id, m.role, m.created_at,
                m.content, c.title,
                0.0 as bm25_score
         FROM messages m
         JOIN pinned_messages pm ON pm.message_id = m.id
         JOIN chats c ON c.id = m.chat_id
         WHERE LOWER(m.content) LIKE ? AND ${scope.where}
         ORDER BY m.created_at DESC
         LIMIT ?`
      ).all(likePattern, ...scope.args, limit) as typeof rows
    }
  } catch {
    // FTS5 fallback на LIKE
    const likePattern = `%${query.trim().toLowerCase()}%`
    rows = db.prepare(
      `SELECT m.id as message_id, m.chat_id, m.role, m.created_at,
              m.content, c.title,
              0.0 as bm25_score
       FROM messages m
       JOIN pinned_messages pm ON pm.message_id = m.id
       JOIN chats c ON c.id = m.chat_id
       WHERE LOWER(m.content) LIKE ? AND ${scope.where}
       ORDER BY m.created_at DESC
       LIMIT ?`
    ).all(likePattern, ...scope.args, limit) as typeof rows
  }

  if (rows.length === 0) return []

  return rows.map(r => {
    let normalized = ftsQuery ? bm25Quality(r.bm25_score) : 0.3
    // Pinned boost: +0.2 (но не больше 1)
    normalized = Math.min(1, normalized + 0.2)
    return {
      source: 'pinned' as const,
      content: truncate(r.content),
      score: Math.max(0, Math.min(1, normalized)),
      sourceId: r.message_id,
      chatId: r.chat_id,
      chatTitle: r.title,
      messageId: r.message_id,
      role: r.role,
      date: r.created_at,
    }
  })
}

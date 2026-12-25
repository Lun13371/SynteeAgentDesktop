/**
 * Поиск по прошлому контекста чата для `recall_context` (P2).
 *
 * Зачем: после `/compact full` обычные сообщения выпадают из live-истории,
 * и точную формулировку старого требования или причину решения модель
 * восстановить не может. Раньше recall умел отдавать только оригиналы
 * tool-результатов из архива джанитора (`[recall:id]`).
 *
 * Теперь в индексе ещё и резюме прошлых сжатий (assistants-state →
 * compactSummaries): по ним можно искать («почему выбрали порог 220k»),
 * перечислять их и читать целиком.
 *
 * Модуль чистый (core): ни БД, ни IPC, ни файлов — данные приходят снаружи.
 */

import type { JanitorArchiveEntry } from './janitor'
import type { CompactSummaryEntry } from './assistantState'

export interface RecallHit {
  source: 'archive' | 'summary'
  /** archive_id (для source='archive') или id резюме сжатия. */
  id: string
  title: string
  snippet: string
  score: number
}

export interface RecallSearchResult {
  query: string
  hits: RecallHit[]
  scanned: { archive: number; summaries: number }
  /** true — совпадений нет, но индекс не пуст (модели стоит переформулировать). */
  empty: boolean
}

const STOP_WORDS = new Set([
  'и', 'в', 'на', 'по', 'что', 'как', 'где', 'для', 'это', 'the', 'and', 'for', 'with', 'from', 'that',
])

function queryTerms(query: string): string[] {
  const raw = (query ?? '').toLowerCase()
  const words = raw.split(/[^\p{L}\p{N}_./-]+/u).filter(w => w.length >= 3 && !STOP_WORDS.has(w))
  const terms = new Set(words)
  // Целиком (если в запросе есть кавычки/фраза) — тоже полезный терм.
  const phrase = raw.trim().replace(/\s+/g, ' ')
  if (phrase.length >= 4 && !terms.has(phrase)) terms.add(phrase)
  return [...terms].slice(0, 16)
}

function countMatches(text: string, term: string): number {
  if (!text || !term) return 0
  let count = 0
  let from = 0
  for (;;) {
    const idx = text.indexOf(term, from)
    if (idx === -1) break
    count++
    from = idx + term.length
    if (count >= 50) break
  }
  return count
}

function snippetAround(text: string, terms: string[], radius = 180): string {
  const lower = text.toLowerCase()
  let best = -1
  for (const term of terms) {
    const idx = lower.indexOf(term)
    if (idx !== -1 && (best === -1 || idx < best)) best = idx
  }
  if (best === -1) return text.slice(0, radius * 2).replace(/\s+/g, ' ').trim()
  const from = Math.max(0, best - radius)
  const to = Math.min(text.length, best + radius)
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ').trim()}${to < text.length ? '…' : ''}`
}

function scoreText(text: string, terms: string[]): number {
  let score = 0
  for (const term of terms) {
    const n = countMatches(text, term)
    if (n > 0) score += 1 + Math.min(3, Math.log2(n))
  }
  return score
}

/**
 * Ищет по архиву оригиналов tool-результатов и по резюме прошлых сжатий.
 * Скоринг — число найденных терминов запроса с логарифмическим бонусом за
 * повтор; при равенстве — свежие записи первыми.
 */
export function searchContextRecall(
  query: string,
  archive: JanitorArchiveEntry[] | undefined,
  summaries: CompactSummaryEntry[] | undefined,
  limit = 6,
): RecallSearchResult {
  const terms = queryTerms(query)
  const hits: RecallHit[] = []
  const archiveList = archive ?? []
  const summaryList = summaries ?? []
  if (terms.length === 0) {
    return { query, hits, scanned: { archive: archiveList.length, summaries: summaryList.length }, empty: true }
  }

  for (const entry of archiveList) {
    const original = entry.originalMessages?.[0]
    const body = typeof original?.content === 'string' ? original.content : ''
    const haystack = `${body}\n${entry.summary ?? ''}`
    const score = scoreText(haystack.toLowerCase(), terms)
    if (score <= 0) continue
    hits.push({
      source: 'archive',
      id: entry.id,
      title: `tool ${original?.name ?? 'result'} · ${new Date(entry.ts).toLocaleString('ru')}`,
      snippet: snippetAround(body || entry.summary || '', terms),
      score,
    })
  }

  for (const summary of summaryList) {
    const score = scoreText((summary.text ?? '').toLowerCase(), terms)
    if (score <= 0) continue
    hits.push({
      source: 'summary',
      id: summary.id,
      title: `резюме сжатия (${summary.mode}) · ${new Date(summary.ts).toLocaleString('ru')}`,
      snippet: snippetAround(summary.text ?? '', terms),
      score: score * 1.1, // резюме описывает больше, чем один tool-результат
    })
  }

  hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
  const top = hits.slice(0, Math.max(1, limit))
  return {
    query,
    hits: top,
    scanned: { archive: archiveList.length, summaries: summaryList.length },
    empty: top.length === 0,
  }
}

export function formatRecallSearch(result: RecallSearchResult): string {
  const head = `[recall search] query="${result.query}" — просмотрено: архив ${result.scanned.archive}, резюме ${result.scanned.summaries}`
  if (result.hits.length === 0) {
    return `${head}\nСовпадений нет. Переформулируй запрос (одно-два ключевых слова: имя файла, функция, значение, формулировка требования) или продолжай работу без восстановления.`
  }
  const lines = result.hits.map((hit, i) => {
    const how = hit.source === 'archive'
      ? `recall_context({ archive_id: "${hit.id}" })`
      : `recall_context({ mode: "summary", compact_id: "${hit.id}" })`
    return `${i + 1}. [${hit.source}] ${hit.id} — ${hit.title}\n   ${hit.snippet}\n   → ${how}`
  })
  return `${head}\n${lines.join('\n')}`
}

export function formatCompactSummaryList(summaries: CompactSummaryEntry[] | undefined): string {
  const list = summaries ?? []
  if (list.length === 0) {
    return '[recall] Прошлых сжатий с резюме пока нет.'
  }
  const lines = list.slice().reverse().map((s, i) => {
    const preview = (s.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
    return `${i + 1}. ${s.id} · режим ${s.mode} · ${new Date(s.ts).toLocaleString('ru')}\n   ${preview}…`
  })
  return `[recall] Резюме прошлых сжатий (${list.length}), свежие сверху:\n${lines.join('\n')}\nЧтобы прочитать целиком: recall_context({ mode: "summary", compact_id: "<id>" })`
}

export function readCompactSummary(
  summaries: CompactSummaryEntry[] | undefined,
  id: string,
  opts: { offset?: number; limit?: number } = {},
): string | null {
  const entry = (summaries ?? []).find(s => s.id === id)
  if (!entry) return null
  const offset = Math.max(0, Math.floor(opts.offset ?? 0))
  const limit = Math.min(8000, Math.max(200, Math.floor(opts.limit ?? 8000)))
  const text = entry.text ?? ''
  const slice = text.slice(offset, offset + limit)
  const nextOffset = offset + slice.length < text.length ? offset + slice.length : null
  const header = `[recall summary] ${entry.id} · режим ${entry.mode} · ${new Date(entry.ts).toLocaleString('ru')} · ${text.length} симв`
  const footer = nextOffset !== null ? `\n\n[next_offset: ${nextOffset}]` : ''
  return `${header}\n\n${slice}${footer}`
}

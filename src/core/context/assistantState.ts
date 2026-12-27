import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { JanitorArchiveEntry } from './janitor'

/**
 * Персистентное состояние мини-агентов per chat: конституция (закреплённые
 * ограничения юзера) и recall-архив джанитора.
 *
 * Worker (и Agent вместе с ним) живёт один запрос — без этого файла
 * конституция и архив умирают между сообщениями чата, а маркеры [recall:id]
 * в сохранённой истории БД остаются без источника. Инкогнито-чаты и
 * суб-агенты сюда не пишут (см. Agent.persistAssistantState).
 */
export interface AssistantState {
  /** Версия схемы. 2 — конституция содержит только явные правила
   *  (/rule, «запомни правило:»). Файлы без версии писались авто-экстрактором,
   *  и их пункты нельзя применять (см. loadAssistantState). */
  version?: number
  constitution?: string[]
  janitorArchive?: JanitorArchiveEntry[]
  /**
   * Резюме прошлых сжатий чата (P2). Нужны агенту для recall_context:
   * после /compact full старые сообщения уже не в контексте, но точную
   * формулировку требования или причину решения можно найти здесь.
   * Пишет main при коммите сжатия; читает воркер на старте рана.
   */
  compactSummaries?: CompactSummaryEntry[]
}

/** Резюме одного сжатия — запись для recall_context. */
export interface CompactSummaryEntry {
  id: string
  ts: number
  /** Режим сжатия: full | last | smart | focus. */
  mode: string
  /** Резюме целиком (уже ограничено адаптивным бюджетом). */
  text: string
}

/** Текущая версия схемы состояния мини-агентов. */
export const ASSISTANT_STATE_VERSION = 2

/** Хвост архива: достаточно для восстановления недавних компакций, не свалка.
 *  Должен совпадать с MAX_JANITOR_ARCHIVE_ENTRIES (janitor) — иначе записи,
 *  которые джanitor считает живыми, молча отрезались бы при персисте.
 *  Синхронность проверяет тест tool-cleanup-p0-p2. */
const MAX_ARCHIVE_ENTRIES = 200
/** Сколько резюме прошлых сжатий храним для recall (старые не нужны). */
const MAX_COMPACT_SUMMARIES = 12

/**
 * Обрезка архива до лимита записей БЕЗ потери живых ссылок.
 *
 * Раньше здесь был простой `slice(-N)`: он выбрасывал самые старые записи,
 * даже если в истории на них ещё есть `[recall:id]` — ссылка оставалась, а
 * оригинала не было. Теперь записи, на которые ссылается контекст
 * (`keepIds`), сохраняются всегда, а оставшееся место занимают самые свежие.
 * Порядок «старые → новые» сохраняется.
 */
function capArchive(entries: JanitorArchiveEntry[], keepIds?: Iterable<string>): JanitorArchiveEntry[] {
  if (entries.length <= MAX_ARCHIVE_ENTRIES) return entries
  const keep = new Set(keepIds ?? [])
  const referencedIds = new Set(entries.filter(e => keep.has(e.id)).map(e => e.id))
  const room = Math.max(0, MAX_ARCHIVE_ENTRIES - referencedIds.size)
  const rest = room > 0 ? entries.filter(e => !referencedIds.has(e.id)).slice(-room) : []
  const tailIds = new Set(rest.map(e => e.id))
  return entries.filter(e => referencedIds.has(e.id) || tailIds.has(e.id))
}

function stateFile(userDataPath: string, chatId: string): string {
  const safe = chatId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return join(userDataPath, 'assistants-state', `${safe}.json`)
}

export interface LoadedAssistantState extends AssistantState {
  /** Состояние пришло из старой схемы и было вычищено — вызывающий должен
   *  перезаписать файл, иначе миграция повторится на следующем старте. */
  migrated: boolean
}

/**
 * Читает состояние чата. Миграция v1 → v2: пункты конституции, накопленные
 * авто-извлечением (regex по любому тексту + LLM в main), больше НЕ
 * применяются — их нельзя отличить от явных правил, а в контекст они
 * попадали без спроса. Архив джанитора сохраняется (он не про правила).
 */
export function loadAssistantState(userDataPath: string, chatId: string): LoadedAssistantState | null {
  try {
    const p = stateFile(userDataPath, chatId)
    if (!existsSync(p)) return null
    const raw = JSON.parse(readFileSync(p, 'utf8')) as AssistantState
    if (!raw || typeof raw !== 'object') return null
    if (raw.version === ASSISTANT_STATE_VERSION) return { ...raw, migrated: false }
    return {
      version: ASSISTANT_STATE_VERSION,
      constitution: [],
      janitorArchive: raw.janitorArchive ?? [],
      compactSummaries: raw.compactSummaries ?? [],
      migrated: true,
    }
  } catch { /* битый файл — считаем пустым состоянием */ return null }
}

/**
 * Добавляет резюме сжатия в историю чата (dedup по id — повторный коммит
 * того же divider'а не плодит запись). Текст ограничен 24k символов:
 * recall-поиск не должен раздувать файл состояния.
 */
export function mergeCompactSummaries(
  existing: CompactSummaryEntry[] | undefined,
  entry: CompactSummaryEntry,
): CompactSummaryEntry[] {
  const list = (existing ?? []).filter(e => e && e.id !== entry.id)
  list.push({ ...entry, text: String(entry.text ?? '').slice(0, 24_000) })
  return list.slice(-MAX_COMPACT_SUMMARIES)
}

/**
 * Сохраняет состояние чата. Возвращает false, если записать не удалось:
 * вызывающий (лёгкая очистка) обязан отменить операцию, иначе в истории
 * появились бы `[recall:id]` без оригинала.
 *
 * Незаданное поле (`undefined`) НЕ означает «очистить»: берётся значение с
 * диска. Раньше вызов, обновлявший только `janitorArchive`, молча стирал
 * индекс прошлых резюме (`compactSummaries`) — recall_context терял их.
 */
export function saveAssistantState(
  userDataPath: string,
  chatId: string,
  state: AssistantState,
  opts: { keepIds?: Iterable<string> } = {},
): boolean {
  try {
    mkdirSync(join(userDataPath, 'assistants-state'), { recursive: true })
    const previous = existsSync(stateFile(userDataPath, chatId)) ? loadAssistantState(userDataPath, chatId) : null
    const payload = {
      version: ASSISTANT_STATE_VERSION,
      constitution: state.constitution ?? previous?.constitution ?? [],
      janitorArchive: capArchive(state.janitorArchive ?? previous?.janitorArchive ?? [], opts.keepIds),
      compactSummaries: (state.compactSummaries ?? previous?.compactSummaries ?? []).slice(-MAX_COMPACT_SUMMARIES),
    }
    writeFileSync(stateFile(userDataPath, chatId), JSON.stringify(payload))
    return true
  } catch { /* персист не критичен: решает вызывающий */ return false }
}

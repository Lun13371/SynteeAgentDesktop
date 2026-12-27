/**
 * §curated-relevance — чистая логика отбора записей для компактной сводки
 * памяти в системном промпте.
 *
 * Правила:
 *  - при известном запросе записи без совпадений отбрасываются (раньше они
 *    всё равно попадали в промпт, просто ниже по списку);
 *  - закреплённые, ручные и постоянные предпочтения пользователя сохраняются
 *    всегда, даже если запрос о другом;
 *  - короткие продолжения («продолжай», «дальше», «ок») не считаются темой
 *    запроса и не вытаскивают несвязанные записи/задачи;
 *  - русские слова сравниваются по усечённой основе, чтобы «тесты» находили
 *    «тестирование», а «памяти» — «память».
 *
 * Модуль не трогает БД и настройки — тестируется без Electron.
 */

const MANUAL_SOURCES = new Set(['user_explicit', 'user_manual', 'manual'])

/** Служебные слова, которые не должны поднимать запись в сводке. */
const CURATED_GENERIC = new Set([
  'этот', 'эта', 'это', 'эти', 'этого', 'этой', 'этом', 'этим', 'чтобы', 'теперь',
  'нужно', 'можно', 'надо', 'какой', 'какие', 'какая', 'какое', 'почему', 'когда',
  'где', 'куда', 'откуда', 'кто', 'что', 'чем', 'про', 'для', 'над', 'под', 'при',
  'как', 'так', 'там', 'тут', 'вот', 'уже', 'ещё', 'еще', 'тоже', 'также', 'очень',
  'просто', 'давай', 'давайте', 'сделай', 'сделать', 'пожалуйста', 'помнишь',
  'спасибо', 'благодарю', 'привет', 'здравствуй', 'извини', 'прости',
  'проект', 'проекта', 'проекте', 'проекту', 'проекты', 'работу', 'работа', 'работе',
  'дела', 'дело', 'задача', 'задачу', 'задачи', 'продолжай', 'продолжи',
  'продолжить', 'продолжение', 'дальше', 'continue', 'resume', 'carry',
  'about', 'again', 'that', 'this', 'these', 'those', 'with', 'what', 'when',
  'your', 'have', 'from', 'into', 'just', 'please', 'ok', 'okay', 'yes', 'thanks',
  'thank', 'hello', 'hi', 'the', 'and', 'for', 'are', 'can', 'could', 'would',
  'should', 'will', 'does', 'did', 'was', 'were', 'been', 'being', 'you', 'they',
  'them', 'their', 'there', 'here', 'then', 'than', 'also', 'very', 'some', 'any',
  'all', 'not', 'but', 'how', 'why', 'who', 'where', 'which',
])

/** «Продолжить прошлую работу» — тема запроса не меняется. */
const CURATED_CONTINUATION_RE = /(продолж|дальше|с того места|где мы остан|где останов|остановились|не доделал|додела|continue|resume|carry on|where we left)/iu

export function isCuratedContinuationQuery(query: string | undefined): boolean {
  return !!query && CURATED_CONTINUATION_RE.test(query)
}

const CYR_ENDINGS = [
  'иями', 'ями', 'ами', 'иях', 'ях', 'цией', 'циями', 'цию', 'ции', 'ия', 'ии',
  'ов', 'ев', 'ей', 'ой', 'ий', 'ый',
  'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ую', 'юю', 'ем', 'ом', 'им', 'ым',
  'их', 'ых', 'его', 'ого', 'ому', 'ему', 'ешь', 'ишь', 'ете', 'ите',
  'ал', 'ял', 'ил', 'ел', 'ла', 'ло', 'ли', 'ть', 'ся', 'сь',
  'а', 'я', 'о', 'е', 'ы', 'и', 'у', 'ю', 'ь',
]

/** Лёгкое усечение русских окончаний до основы-префикса. */
function stemWord(word: string): string {
  if (!/^[а-я]+$/.test(word)) return word
  for (const ending of CYR_ENDINGS) {
    if (word.length - ending.length >= 4 && word.endsWith(ending)) {
      return word.slice(0, word.length - ending.length)
    }
  }
  return word
}

/**
 * Термины запроса для отбора записей сводки: технические токены + слова
 * естественного языка с усечёнными русскими окончаниями. Возвращает пустой
 * список для пустого/служебного/короткого продолжения запроса — тогда в
 * сводке остаются только защищённые записи.
 */
export function curatedQueryTerms(query: string | undefined, techTokens: string[] = []): string[] {
  const out = new Set<string>()
  for (const token of techTokens) {
    const value = token.toLowerCase().replace(/ё/g, 'е')
    if (value) out.add(value)
  }
  if (!query?.trim()) return [...out]
  const lower = query.toLowerCase().replace(/ё/g, 'е')
  for (const match of lower.matchAll(/[\p{L}\p{N}_-]+/gu)) {
    const raw = match[0]
    if (raw.length < 3 || CURATED_GENERIC.has(raw)) continue
    // Чистое продолжение не является темой: «продолжай» не должен находить
    // случайные записи, где встречается слово «продолжение».
    if (/^(продолж|дальше|останов|додел|continue|resume|carry)/iu.test(raw)) continue
    const stem = stemWord(raw)
    if (stem.length < 3 || CURATED_GENERIC.has(stem)) continue
    out.add(stem)
    if (out.size >= 16) break
  }
  return [...out]
}

function metadataOf(row: Record<string, unknown>): Record<string, unknown> | null {
  const raw = row.metadata
  if (!raw) return null
  if (typeof raw === 'object') return raw as Record<string, unknown>
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

/**
 * Записи, которые нельзя потерять из-за несовпадения с запросом:
 * закреплённые, ручные, постоянные предпочтения пользователя и записи с
 * явной пометкой обязательности/постоянства в metadata.
 */
export function isCuratedProtectedRow(row: Record<string, unknown>): boolean {
  if (row.pinned === 1 || row.pinned === true || row.pinned === '1' || row.pinned === 'true') return true
  if (MANUAL_SOURCES.has(String(row.source ?? '').toLowerCase())) return true
  if (String(row.kind ?? '') === 'user_fact' && String(row.category ?? '') === 'preferences') return true
  const meta = metadataOf(row)
  return !!meta && (meta.required === true || meta.permanent === true || meta.mandatory === true)
}

/** Число совпавших терминов запроса с заголовком/текстом записи. */
export function curatedHits(row: Record<string, unknown>, terms: string[]): number {
  if (!terms.length) return 0
  const hay = `${row.title ?? ''} ${row.content ?? ''}`.toLowerCase().replace(/ё/g, 'е')
  let hits = 0
  for (const term of terms) if (term && hay.includes(term)) hits++
  return hits
}

/**
 * Отбор строк группы для сводки.
 *  - hasQuery=false (запроса нет): SQL-порядок сохраняется как раньше;
 *  - hasQuery=true: остаются только совпадения и защищённые записи;
 *    защищённые идут первыми, чтобы лимит группы их не вытеснил.
 */
export function selectCuratedRows(
  rows: Record<string, unknown>[],
  terms: string[],
  hasQuery: boolean,
): Record<string, unknown>[] {
  if (!hasQuery) return rows
  const scored = rows.map((row, index) => ({
    row,
    index,
    hits: curatedHits(row, terms),
    protected: isCuratedProtectedRow(row),
  }))
  return scored
    .filter(entry => entry.protected || entry.hits > 0)
    .sort((a, b) => Number(b.protected) - Number(a.protected) || b.hits - a.hits || a.index - b.index)
    .map(entry => entry.row)
}

/**
 * Отбор активных задач проекта для сводки. При известном запросе задачи без
 * совпадений не показываются: короткое «продолжай» не должно тащить чужие
 * задачи (актуальную карточку продолжения добавляет chatSystemPrompt), а
 * тематический запрос оставляет только связанные задачи.
 */
export function selectCuratedTasks<T extends { title: string; nextAction?: string | null }>(
  tasks: T[],
  terms: string[],
  hasQuery: boolean,
): T[] {
  if (!hasQuery) return tasks
  if (!terms.length) return []
  return tasks.filter(task => curatedHits(
    { title: task.title, content: task.nextAction ?? '' },
    terms,
  ) > 0)
}

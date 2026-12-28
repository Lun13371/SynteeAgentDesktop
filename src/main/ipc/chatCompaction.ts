import type { BrowserWindow } from 'electron'
import { v4 as uuid } from 'uuid'
import { deleteMessageById } from '../../core/db'
import { getDB } from '../../core/db/handle'
import {
  applyToolProjection, buildToolProjectionOverrides, projectionOverridesEqual,
  toolStepsSourceHash, type StoredToolProjection, type ToolProjectionOverride,
  type ToolProjectionRollbackSnapshot,
} from '../../shared/toolProjection'
import { readToolProjection, saveToolProjection } from './toolProjectionStore'
import { IPC_EVENTS } from '../../shared/constants'
import type { Message } from '../../shared/types'
import type { ChatMessage } from '../../core/context/contextManager'

// ─── Compact: helpers для разделителя сжатия контекста ──────────────────────
// Применяется и при авто-компакции (внутри runChatSend), и при ручном /compact
// (chat:compact IPC handler). Разделитель — это system-сообщение с
// slashCommand.name === 'compact', сохраняется в БД через saveMessage.
// compactSummary — снимок резюме на момент сжатия (не меняется при будущих
// компакциях в отличие от chat_summaries, который перетирается).

export function fmtTokensK(n: number): string {
  // Округляем до десятых k (1200 → "1.2k", 18500 → "18.5k", 600 → "0.6k")
  return (Math.round(n / 100) / 10).toLocaleString('ru') + 'k'
}

export function createCompactDivider(chatId: string, opts: {
  removedCount: number
  tokensBefore: number
  tokensAfter: number
  summaryContent: string
  /** Позиция плашки В ЛЕНТЕ (createdAt). По умолчанию — «сейчас». */
  createdAt?: number
  /**
   * Граница AI-контекста: live-история = сообщения с createdAt > boundaryAt.
   * Не задана → границей служит createdAt (старое поведение, для legacy-пути).
   */
  boundaryAt?: number
  /** Пометка ручного /compact: 'last' | 'full', при фокусе — 'last + фокус'. */
  modeLabel?: string
  /**
   * Значение slashCommand.args у divider'а. Пустая строка — ручной /compact.
   * 'smart' — умное автосжатие: renderer по этому признаку скрывает
   * разделитель, когда пользователь выключил показ результата
   * (showCompactResult), не ломая при этом границу live-истории.
   */
  modeArgs?: string
  compactModel?: { modelId: string; providerId?: string; isFallback?: boolean }
}): Message {
  const tokensSaved = Math.max(0, opts.tokensBefore - opts.tokensAfter)
  const modeSuffix = opts.modeLabel ? ` (${opts.modeLabel})` : ''
  const content = `Контекст сжат${modeSuffix} • удалено ${opts.removedCount} сообщ. • ${fmtTokensK(opts.tokensBefore)}→${fmtTokensK(opts.tokensAfter)} токенов • сэкономлено ~${fmtTokensK(tokensSaved)}`
  return {
    id: uuid(),
    chatId,
    role: 'system',
    content,
    createdAt: opts.createdAt ?? Date.now(),
    isPinned: 0,
    slashCommand: { name: 'compact', args: opts.modeArgs ?? '' },
    compactSummary: opts.summaryContent,
    compactStats: {
      removedCount: opts.removedCount,
      tokensBefore: opts.tokensBefore,
      tokensAfter: opts.tokensAfter,
      tokensSaved,
      ...(opts.compactModel ? { modelId: opts.compactModel.modelId, providerId: opts.compactModel.providerId, isFallback: opts.compactModel.isFallback } : {}),
    },
    ...(opts.boundaryAt != null ? { compactBoundaryAt: opts.boundaryAt } : {}),
  }
}

/**
 * createdAt для плашки в ленте: строго после последнего сообщения чата.
 *
 * Раньше разделитель ставился на границу middle|tail — то есть НАД последними
 * сообщениями (там, где сохранённый хвост), и пользователь его не видел.
 * Теперь плашка всегда последняя в ленте, а отсечка контекста живёт в
 * compactBoundaryAt. MAX(created_at)+1 — чтобы при совпадении миллисекунд
 * (светлая очистка + полное сжатие подряд) порядок остался детерминированным.
 */
export function chatFeedTailAt(chatId: string): number {
  let last = 0
  try {
    const row = getDB().prepare('SELECT MAX(created_at) AS mx FROM messages WHERE chat_id = ?').get(chatId) as { mx: number | null } | undefined
    last = row?.mx ?? 0
  } catch { /* БД ещё не поднята (тесты/превью) — просто «сейчас» */ }
  return Math.max(Date.now(), last + 1)
}

export function emitChatCompacted(win: BrowserWindow | null, payload: {
  chatId: string
  dividerMessageId: string
  removedCount: number
  tokensBefore: number
  tokensAfter: number
  trigger: 'auto' | 'manual' | 'restore'
  /**
   * Вид сжатия. 'light' — очистка инструментов без AI-резюме: в контексте
   * ничего не выпадает, меняются только содержимые tool-результатов.
   * Не задано → полная компакция (как раньше).
   */
  kind?: 'full' | 'light'
}): void {
  win?.webContents.send(IPC_EVENTS.CHAT_COMPACTED, { ...payload, ts: Date.now() })
}

// ─── Лёгкая очистка инструментов: плашка в ленте ─────────────────────────────
// Плашка лёгкой очистки — тот же system-разделитель (role='system',
// slashCommand.name='compact'), чтобы UI рисовал её ровно так же, как
// разделитель сжатия: иконка, текст со статистикой, кнопка «Вернуть контекст».
// НО она НЕ является границей live-истории: args начинается с 'light' — по
// нему getMessagesAfterLatestCompact (и getLiveMessages) отличают её от
// divider'а полной компакции. Иначе плашка «сдвинула» бы границу и весь
// диалог выпал бы из контекста модели.
//
//   'light'      — ручной `/compact light`: плашка видна всегда;
//   'light-auto' — первая ступень автосжатия: скрывается вместе с остальными
//                  результатами автосжатия (showCompactResult=false).
export const LIGHT_DIVIDER_ARGS = 'light'
export const LIGHT_AUTO_DIVIDER_ARGS = 'light-auto'

export function isCompactDividerMessage(message: Message): boolean {
  return message.role === 'system' && message.slashCommand?.name === 'compact'
}

/** Плашка лёгкой очистки инструментов (не граница live-истории). */
export function isLightCleanupDivider(message: Message): boolean {
  return isCompactDividerMessage(message) && (message.slashCommand?.args ?? '').startsWith(LIGHT_DIVIDER_ARGS)
}

/**
 * Граница live-истории: divider полной компакции. Синтетический индикатор
 * «идёт сжатие» (args='pending') и плашка лёгкой очистки ('light'/'light-auto')
 * в неё не входят — они ничего не убирают из контекста.
 */
export function isCompactBoundaryDivider(message: Message): boolean {
  if (!isCompactDividerMessage(message)) return false
  const args = message.slashCommand?.args ?? ''
  return args !== 'pending' && !args.startsWith(LIGHT_DIVIDER_ARGS)
}

/**
 * Разделитель лёгкой очистки: «свёрнуто N результатов инструментов,
 * X→Y токенов». Резюме не пишется (compactSummary отсутствует) → у плашки
 * нет кнопки «Развернуть», но есть статистика и откат.
 */
export function createLightCleanupDivider(chatId: string, opts: {
  collapsedCount: number
  tokensBefore: number
  tokensAfter: number
  /** Кто инициировал: ручной режим виден всегда, авто — по showCompactResult. */
  trigger?: 'auto' | 'manual'
  createdAt?: number
  /** Сколько сообщений просмотрел анализ (P2-21). */
  scannedMessages?: number
  /** Разбивка по видам очистки (P2-22). */
  byKind?: { dedup: number; reread: number; stale: number }
}): Message {
  const tokensSaved = Math.max(0, opts.tokensBefore - opts.tokensAfter)
  const processed = opts.scannedMessages && opts.scannedMessages > 0
    ? ` • обработано ${opts.scannedMessages} сообщ.`
    : ''
  const content = `Результаты инструментов очищены • свёрнуто ${opts.collapsedCount}${processed} • ${fmtTokensK(opts.tokensBefore)}→${fmtTokensK(opts.tokensAfter)} токенов • сэкономлено ~${fmtTokensK(tokensSaved)}`
  return {
    id: uuid(),
    chatId,
    role: 'system',
    content,
    createdAt: opts.createdAt ?? Date.now(),
    isPinned: 0,
    slashCommand: {
      name: 'compact',
      args: opts.trigger === 'auto' ? LIGHT_AUTO_DIVIDER_ARGS : LIGHT_DIVIDER_ARGS,
    },
    compactStats: {
      removedCount: opts.collapsedCount,
      tokensBefore: opts.tokensBefore,
      tokensAfter: opts.tokensAfter,
      tokensSaved,
      ...(opts.scannedMessages !== undefined ? { scannedMessages: opts.scannedMessages } : {}),
      ...(opts.byKind ? { byKind: opts.byKind } : {}),
    },
  }
}

/**
 * Вычисляет Message.id middle-диапазона (что надо удалить из БД) и удаляет их.
 * Логика симметрична applyRollingWindowAsync: первые keepFirst и последние
 * keepLast Message остаются, middle — удаляется физически (через
 * deleteMessageById). При короткой истории адаптирует keepLast/keepFirst
 * так, чтобы middle содержал хотя бы 1 сообщение.
 *
 * Возвращает реально удалённое кол-во (может отличаться от removedCount в
 * CompressResult, т.к. тот считал ChatMessage, а тут — Message).
 */
export function deleteMiddleMessagesFromDB(history: Message[], keepFirst: number, keepLast: number): number {
  let kf = keepFirst
  let kl = keepLast
  if (history.length <= kf + kl + 1) {
    const newKl = Math.max(0, history.length - kf - 1)
    kl = Math.min(kl, newKl)
    if (kf + kl + 1 > history.length) {
      kf = Math.max(0, history.length - kl - 1)
    }
  }
  if (kf + kl >= history.length || kf < 0 || kl < 0) return 0

  const middle = history.slice(kf, history.length - kl)
  let deleted = 0
  for (const msg of middle) {
    try {
      deleteMessageById(msg.id)
      deleted++
    } catch {
      // уже удалён / не существует — ok
    }
  }
  return deleted
}

/**
 * Возвращает «живое» подмножество истории для AI-контекста: сообщения
 * ПОСЛЕ последнего compaction-divider'а. Старые (summarized) сообщения
 * остаются в БД (UI хранит всю историю), но в контекст модели не грузятся
 * — их заменяет summary в system prompt.
 *
 * Модель: «новый чат + summary». После компакции AI видит только:
 *   summary (в system prompt) + tail + новые сообщения.
 *
 * Divider — это system-сообщение с slashCommand.name === 'compact'. Его
 * createdAt = граница между summarized middle и live tail (первый tail
 * минус 1). Сообщения с createdAt > divider.createdAt = tail + новые.
 * Divider-сообщения сами исключаются (они UI-маркеры, не AI-контекст).
 *
 * Если divider'а нет (первая компакция ещё не было) — live = вся история.
 */
// Legacy in-memory filter for caller-owned ephemeral histories (side/incognito).
// Keep its divider boundary semantics while applying context visibility.
// Плашка лёгкой очистки (args='light') в историю не идёт, но и границей НЕ
// является — она ничего не убирает из контекста.
export function getLiveMessages(history: Message[]): Message[] {
  let latestDividerAt = -Infinity
  for (const message of history) {
    if (isCompactBoundaryDivider(message)) {
      // Граница контекста — compactBoundaryAt; у старых разделителей её нет,
      // и границей служит их created_at (позиция в ленте тогда совпадала).
      latestDividerAt = Math.max(latestDividerAt, message.compactBoundaryAt ?? message.createdAt)
    }
  }
  return history.filter(message =>
    !isCompactDividerMessage(message)
    && message.createdAt > latestDividerAt,
  )
}

/**
 * Граница AI-контекста для divider'а /compact (поле compactBoundaryAt).
 *
 * Live-история = сообщения с createdAt > границы, поэтому граница обязана
 * стоять ровно ПЕРЕД сохранённым tail'ом (createdAt первого tail Message − 1).
 * Если взять вместо неё «сейчас», из live-подмножества выпадает tail, который
 * applyRollingWindowAsync только что сохранил, причём в summary он тоже не
 * попадает (middle его исключает) — последние сообщения исчезают из контекста
 * модели молча.
 *
 * ВАЖНО: это НЕ позиция плашки в ленте. Плашку ставит chatFeedTailAt (конец
 * переписки), иначе разделитель висел бы над последними сообщениями, где
 * пользователь его не видит.
 *
 * Tail выбирается по целым Message (сегментам), поэтому граница всегда
 * совпадает с первым tail-Message: округления вверх (и дублирования
 * «часть хода в summary И в live») больше не возникает.
 *
 * Пустой tail (история из одного сообщения) — сохранять нечего, всё ушло
 * в summary, граница уходит в «сейчас».
 */
export function compactDividerCreatedAt(tail: ChatMessage[], liveMessages: Message[]): number {
  const firstTailMsgId = tail.find(m => m.messageId)?.messageId
  const boundaryMsg = firstTailMsgId ? liveMessages.find(m => m.id === firstTailMsgId) : undefined
  return boundaryMsg ? boundaryMsg.createdAt - 1 : Date.now()
}

/**
 * Синтетические id, которыми messageToContextMessages разворачивает шаги без
 * callId (старые сообщения). Повторяем ту же нумерацию, чтобы правка сжатия
 * нашла реальный шаг tool_result, а не молча ничего не сделала.
 */
export function toolResultKeys(steps: Array<{ type: string; callId?: string }>): string[] {
  const keys: string[] = []
  let iterIndex = 0
  let callsInIter = 0
  let resultsInIter = 0
  let pending: string | null = null
  for (const step of steps) {
    if (step.type === 'tool_call') {
      if (resultsInIter > 0) { iterIndex++; callsInIter = 0; resultsInIter = 0 }
      pending = step.callId || `call_${iterIndex + 1}_${callsInIter}`
      callsInIter++
    } else if (step.type === 'tool_result') {
      keys.push(step.callId || pending || `call_${iterIndex + 1}_${resultsInIter}`)
      pending = null
      resultsInIter++
    }
  }
  return keys
}

/**
 * Применяет ужатые содержимые к шагам tool_result одного Message
 * (маппинг callId → content). Мутирует переданный массив; возвращает true,
 * если что-то изменилось. Чистая функция — вынесена для теста.
 *
 * `keys` — синтетические id по порядку tool_result (см. toolResultKeys):
 * нужны для шагов без callId.
 */
export function applyToolTrimToSteps(
  steps: Array<{ type: string; callId?: string; content?: string }>,
  trimByCallId: Map<string, string>,
  resultKeys: string[] = [],
): boolean {
  let changed = false
  let ordinal = 0
  for (const step of steps) {
    if (step.type !== 'tool_result') continue
    const key = step.callId || resultKeys[ordinal] || ''
    ordinal++
    const next = trimByCallId.get(key)
    if (next !== undefined && step.content !== next) {
      step.content = next
      changed = true
    }
  }
  return changed
}

/**
 * Исторический helper синхронизации `iterations` (P2-23). С переходом на
 * отдельную AI-проекцию персист больше не переписывает iterations: UI всегда
 * видит полные оригиналы, а оптимизированную версию получает только модель.
 * Функция оставлена экспортируемой для обратной совместимости тестов.
 */
export function applyToolTrimToIterations(
  iterations: NonNullable<Message['iterations']>,
  trimByCallId: Map<string, string>,
  resultKeys: string[] = [],
): boolean {
  let changed = false
  let ordinal = 0
  for (const iteration of iterations) {
    for (const step of iteration.steps ?? []) {
      if ((step as { type?: string }).type !== 'tool_result') continue
      const callId = (step as { callId?: string }).callId || resultKeys[ordinal] || ''
      ordinal++
      const next = trimByCallId.get(callId)
      const current = (step as { content?: string }).content
      if (next !== undefined && current !== next) {
        ;(step as { content?: string }).content = next
        changed = true
      }
    }
  }
  return changed
}

/** План правки: какие Message и какие callId получат новый контент. */
interface PlannedToolTrim {
  msgId: string
  row: Message
  trimByCallId: Map<string, string>
}

function planToolTrims(tailMessages: ChatMessage[], liveMessages: Message[]): PlannedToolTrim[] {
  // Ужатые содержимые, сгруппированные по родительскому Message:
  // messageId → (callId → ужатый content)
  const edits = new Map<string, Map<string, string>>()
  for (const cm of tailMessages) {
    if (cm.role !== 'tool' || !cm.messageId || !cm.tool_call_id) continue
    if (typeof cm.content !== 'string') continue
    if (cm.synthesizedContent) continue
    // Усечение ТОЛЬКО AI-копии (per-tool потолок) не является сжатием:
    // оригинал в БД полный и должен таким остаться. Свёрнутый джanitor'ом
    // (janitorCollapsed) результат, наоборот, персистится.
    if (cm.viewTruncated && !cm.janitorCollapsed) continue
    let byCall = edits.get(cm.messageId)
    if (!byCall) {
      byCall = new Map()
      edits.set(cm.messageId, byCall)
    }
    byCall.set(cm.tool_call_id, cm.content)
  }
  if (edits.size === 0) return []
  const rowsById = new Map(liveMessages.map(m => [m.id, m]))
  const planned: PlannedToolTrim[] = []
  for (const [msgId, trimByCallId] of edits) {
    const row = rowsById.get(msgId)
    if (!row?.toolSteps?.length) continue
    planned.push({ msgId, row, trimByCallId })
  }
  return planned
}

/** План AI-проекции для одного Message (оригиналы не меняются). */
interface PlannedProjectionUpdate {
  sourceHash: string
  overrides: ToolProjectionOverride[]
}

function planProjectionUpdate(row: Message, trimByCallId: Map<string, string>): PlannedProjectionUpdate | null {
  const original = row.toolSteps
  if (!Array.isArray(original) || original.length === 0) return null
  const keys = toolResultKeys(original)
  const overrides = buildToolProjectionOverrides(original, trimByCallId, keys)
  if (overrides.length === 0) return null
  const sourceHash = toolStepsSourceHash(row.chatId, row.id, original)
  // Проверяем, что проекция действительно безопасно ложится на оригинал
  // (только content существующих tool_result, без подмены структуры).
  const probe: StoredToolProjection = {
    messageId: row.id, chatId: row.chatId, sourceHash, overrides,
    operationId: '', updatedAt: 0,
  }
  if (!applyToolProjection(row, probe)) return null
  return { sourceHash, overrides }
}

function sameAsStoredProjection(existing: StoredToolProjection | null, row: Message, update: PlannedProjectionUpdate): boolean {
  return !!existing
    && existing.chatId === row.chatId
    && existing.sourceHash === update.sourceHash
    && projectionOverridesEqual(existing.overrides, update.overrides)
}

/**
 * Сколько Message реально получит новую AI-проекцию, если применить очистку.
 * Нужно, чтобы не отчитаться об очистке (и не поставить плашку), когда правки
 * не оседают в БД.
 */
export function countPersistedTrims(tailMessages: ChatMessage[], liveMessages: Message[]): number {
  let count = 0
  for (const planned of planToolTrims(tailMessages, liveMessages)) {
    const update = planProjectionUpdate(planned.row, planned.trimByCallId)
    if (!update) continue
    const existing = readToolProjection(planned.msgId)
    if (sameAsStoredProjection(existing, planned.row, update)) continue
    count++
  }
  return count
}

/**
 * Персистентный трим tail'а для AI: пишет ОТДЕЛЬНУЮ AI-проекцию, не меняя
 * messages.tool_steps и messages.iterations. UI/экспорт/recall всегда видят
 * полные оригиналы; AI при пересборке истории (buildContextHistory) получает
 * оптимизированную версию. Проекция хранит только замены content у
 * существующих tool_result и привязана хешем к исходным tool_steps — при
 * правке оригинала она автоматически игнорируется (fallback на оригинал).
 *
 * Снимок `previous` в возвращаемых snapshots позволяет откатить проекцию к
 * состоянию до операции. Вызывать ВНУТРИ транзакции сжатия.
 */
export interface PersistedTailTrim {
  /** Сколько Message получило новую AI-проекцию. */
  count: number
  /** Снимок проекций ДО операции — для отката (chat_compact_history). */
  snapshots: ToolProjectionRollbackSnapshot[]
}

export function persistTailToolTrim(tailMessages: ChatMessage[], liveMessages: Message[]): number {
  return persistTailToolTrimWithSnapshot(tailMessages, liveMessages).count
}

/**
 * То же, что persistTailToolTrim, но возвращает снимки прежних проекций —
 * без них откат сжатия не мог бы вернуть предыдущую AI-версию. Оригиналы
 * сообщений (включая iterations) не мутируются и не копируются в снимок.
 *
 * `synthesizedContent` (суффикс `[History: …]` у старых analyze_image,
 * синтетический «нет результата» у битой итерации) в проекцию НЕ пишется:
 * это текст, дорисованный рендерером истории, а не реальный tool-результат.
 */
export function persistTailToolTrimWithSnapshot(tailMessages: ChatMessage[], liveMessages: Message[]): PersistedTailTrim {
  const operationId = uuid()
  const now = Date.now()
  const snapshots: ToolProjectionRollbackSnapshot[] = []
  for (const planned of planToolTrims(tailMessages, liveMessages)) {
    const { msgId, row, trimByCallId } = planned
    const update = planProjectionUpdate(row, trimByCallId)
    if (!update) continue
    const stored = readToolProjection(msgId)
    const existing = stored && stored.chatId === row.chatId ? stored : null
    if (sameAsStoredProjection(existing, row, update)) continue
    const projection: StoredToolProjection = {
      messageId: row.id,
      chatId: row.chatId,
      sourceHash: update.sourceHash,
      overrides: update.overrides,
      operationId,
      updatedAt: now,
    }
    saveToolProjection(projection)
    snapshots.push({
      kind: 'tool-projection',
      id: msgId,
      chatId: row.chatId,
      appliedOperationId: operationId,
      sourceHash: update.sourceHash,
      previous: existing,
    })
  }
  return { count: snapshots.length, snapshots }
}

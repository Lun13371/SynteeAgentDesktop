/**
 * Лёгкая компакция — «очистка инструментов» без вызова суммаризатора.
 *
 * Это ПЕРВАЯ ступень автосжатия: на пороге `lightAt` контекст чистится
 * дёшево и без потери диалога, а полная smart-компакция (AI-резюме старой
 * истории) запускается только если после очистки контекст всё ещё выше
 * `autoAt`.
 *
 * Что делает (всё — существующий Janitor в глубоком режиме):
 *   • dedup_tool_call     — точный повтор вызова с тем же результатом;
 *   • collapse_reread     — перечитывание тех же строк файла (диапазон перекрыт
 *                           более свежим чтением);
 *   • summarize_stale     — устаревший тяжёлый tool-результат → структурное
 *                           резюме + запись в архиве (`[recall:id]`, оригинал
 *                           восстановим).
 *
 * Чего НЕ делает: не трогает пользовательские сообщения и ответы ассистента,
 * не пишет AI-резюме, не двигает границу live-истории (divider), не удаляет
 * сообщения из БД — только переписывает содержимое tool-результатов.
 *
 * Модуль чистый (core): ни БД, ни IPC, ни файлов. Персист и события —
 * ответственность вызывающего (chatCompactLight.ts): он пишет ужатые
 * tool-результаты в `tool_steps`, сохраняет архив в assistants-state и
 * записывает снимок для отката.
 */

import type { AssistantsSettings, JanitorActionKind } from '../../shared/assistants'
import type { ChatMessage } from './contextManager'
import { Janitor, collectRecallRefs, type JanitorArchiveEntry } from './janitor'
import type { CleanupKindBreakdown } from '../../shared/compactPreview'

export interface LightCleanupAction {
  /** Message.id (реальное сообщение БД), которому принадлежит tool-результат. */
  messageId?: string
  /** tool_call_id свёрнутого результата. */
  callId?: string
  kind: JanitorActionKind
  tokensSaved: number
  description: string
}

export interface LightCleanupResult {
  /** true — были реально применённые замены (есть что персистить). */
  compressed: boolean
  /** Причина отказа (compressed=false) — для логов/подсказки в UI. */
  skipReason?: string
  /** История с применёнными заменами (для персиста и пост-оценки). */
  messages: ChatMessage[]
  actions: LightCleanupAction[]
  /** Архив после очистки: старые записи + новые (для персиста в state). */
  archive: JanitorArchiveEntry[]
  /** Калиброванная оценка экономии (токены). */
  totalTokensSaved: number
  /** Сколько сообщений просмотрел анализ. */
  scannedMessages: number
  /** Разбивка действий по видам очистки. */
  byKind: CleanupKindBreakdown
}

/** Разбивка действий джанитора по видам очистки (для UI и статистики). */
export function cleanupKindBreakdown(actions: ReadonlyArray<{ kind: JanitorActionKind }>): CleanupKindBreakdown {
  const byKind: CleanupKindBreakdown = { dedup: 0, reread: 0, stale: 0 }
  for (const action of actions) {
    if (action.kind === 'dedup_tool_call') byKind.dedup++
    else if (action.kind === 'collapse_reread') byKind.reread++
    else if (action.kind === 'summarize_stale') byKind.stale++
  }
  return byKind
}

/** Предпросмотр очистки: что и сколько свернулось бы прямо сейчас. */
export interface LightCleanupPreview {
  /** Есть что применять (и экономия выше минимального порога). */
  available: boolean
  actionCount: number
  totalTokensSaved: number
  scannedMessages: number
  byKind: CleanupKindBreakdown
  /** Индекс первого изменяемого сообщения (для оценки сохранности кэша). */
  firstChangeIndex?: number
  /** janitor-disabled / nothing-to-clean / little-benefit / no-messages. */
  skipReason?: string
}

/**
 * Прогоняет Janitor в глубоком режиме по готовой истории (обычно —
 * `measured.rawHistory`: live-подмножество без проекций и без суммаризации).
 *
 * История НЕ мутируется: Janitor.apply возвращает новый массив.
 */
export function runLightToolCleanup(
  messages: ChatMessage[],
  settings: AssistantsSettings,
  opts: {
    calibrationKey?: string
    /** Существующий recall-архив чата (assistants-state) — чтобы не терять
     *  уже свёрнутые ранее результаты и переиспользовать их записи. */
    archive?: JanitorArchiveEntry[]
    /** Минимальная экономия, при которой очистка считается состоявшейся. */
    minSavingsTokens?: number
  } = {},
): LightCleanupResult {
  const archive = opts.archive ?? []
  const empty = (skipReason: string): LightCleanupResult => ({
    compressed: false,
    skipReason,
    messages,
    actions: [],
    archive,
    totalTokensSaved: 0,
    scannedMessages: messages.length,
    byKind: { dedup: 0, reread: 0, stale: 0 },
  })

  if (!messages.length) return empty('nothing-to-clean')
  // Лёгкая компакция — это именно джанитор. Выключенный джанитор не «чинит»
  // себя отдельной копией логики: отказываем честно, автосжатие тогда идёт
  // сразу к полной smart-компакции.
  if (!settings.enabled || !settings.janitorEnabled) return empty('janitor-disabled')

  const janitor = new Janitor(settings)
  if (archive.length) janitor.hydrateArchive(archive, { keepIds: collectRecallRefs(messages) })

  const report = janitor.scan(messages, 0, 'deep', undefined, opts.calibrationKey)
  if (report.actions.length === 0) return empty('nothing-to-clean')

  const minSavings = Math.max(0, opts.minSavingsTokens ?? settings.janitorMinSavingsTokens ?? 0)
  if (report.totalTokensSaved < minSavings) return empty('little-benefit')

  const optimized = janitor.apply(messages, report)

  const actions: LightCleanupAction[] = []
  for (const action of report.actions) {
    const idx = action.messageIndices[0]
    const before = messages[idx]
    const after = optimized[idx]
    // apply пропускает запись, если сообщение изменилось/пропало (устаревший
    // индекс, protected, второй проход). Такие действия не считаем.
    if (!before || !after || after === before) continue
    actions.push({
      messageId: before.messageId,
      callId: before.tool_call_id,
      kind: action.kind,
      tokensSaved: action.tokensSaved,
      description: action.description,
    })
  }
  if (actions.length === 0) return empty('nothing-to-clean')

  return {
    compressed: true,
    messages: optimized,
    actions,
    archive: janitor.getArchiveEntries(),
    totalTokensSaved: actions.reduce((sum, a) => sum + a.tokensSaved, 0),
    scannedMessages: report.scannedMessages,
    byKind: cleanupKindBreakdown(actions),
  }
}

/**
 * Минимальная экономия для ФОНОВОЙ (авто) очистки инструментов.
 *
 * Чем больше контекст, тем крупнее должен быть выигрыш: персист переписывает
 * старую часть истории, а значит инвалидирует префиксный кэш провайдера.
 * Освободить 800 токенов из 350k — не «экономия», а лишняя работа.
 * Ручная очистка сюда не попадает (там решает пользователь).
 */
export function adaptiveMinSavingsTokens(currentTokens: number, configured = 0): number {
  const t = Number.isFinite(currentTokens) ? currentTokens : 0
  const floor = t < 100_000 ? 1_000
    : t < 200_000 ? 2_000
      : t < 400_000 ? 4_000
        : t < 600_000 ? 6_000
          : 8_000
  return Math.max(Math.max(0, Math.round(configured)), floor)
}

/**
 * Предпросмотр очистки без применения: тот же скан, та же история, тот же
 * архив — но ничего не пишется. Нужен кнопке кольца контекста («Очистить
 * инструменты · ≈32k» / «Инструменты очищены ✓»), чтобы она не предлагала
 * работу, которой нет.
 */
export function previewLightToolCleanup(
  messages: ChatMessage[],
  settings: AssistantsSettings,
  opts: {
    calibrationKey?: string
    archive?: JanitorArchiveEntry[]
    minSavingsTokens?: number
  } = {},
): LightCleanupPreview {
  const empty = (skipReason: string): LightCleanupPreview => ({
    available: false,
    actionCount: 0,
    totalTokensSaved: 0,
    scannedMessages: messages.length,
    byKind: { dedup: 0, reread: 0, stale: 0 },
    skipReason,
  })
  if (!messages.length) return empty('nothing-to-clean')
  if (!settings.enabled || !settings.janitorEnabled) return empty('janitor-disabled')
  const janitor = new Janitor(settings)
  if (opts.archive?.length) janitor.hydrateArchive(opts.archive, { keepIds: collectRecallRefs(messages) })
  const report = janitor.scan(messages, 0, 'deep', undefined, opts.calibrationKey)
  if (report.actions.length === 0) return empty('nothing-to-clean')
  const minSavings = Math.max(0, opts.minSavingsTokens ?? settings.janitorMinSavingsTokens ?? 0)
  if (report.totalTokensSaved < minSavings) return empty('little-benefit')
  return {
    available: true,
    actionCount: report.actions.length,
    totalTokensSaved: report.totalTokensSaved,
    scannedMessages: report.scannedMessages,
    byKind: cleanupKindBreakdown(report.actions),
    firstChangeIndex: report.actions.reduce((min, action) => Math.min(min, ...action.messageIndices), messages.length),
  }
}

/**
 * Слияние архивов assistants-state и только что отработавшего джнитора:
 * старые записи сохраняются, новые добавляются, дубли по id — одна запись.
 * Возвращает массив в порядке «старые → новые» (saveAssistantState хранит
 * хвост, поэтому свежие записи не должны оказаться в начале).
 */
export function mergeJanitorArchive(
  existing: JanitorArchiveEntry[] | undefined,
  fresh: JanitorArchiveEntry[],
): JanitorArchiveEntry[] {
  const merged = new Map<string, JanitorArchiveEntry>()
  for (const entry of existing ?? []) if (entry?.id) merged.set(entry.id, entry)
  for (const entry of fresh ?? []) if (entry?.id) merged.set(entry.id, entry)
  return [...merged.values()]
}

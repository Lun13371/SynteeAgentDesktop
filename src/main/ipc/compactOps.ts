/**
 * Единый реестр идущих операций сжатия контекста.
 *
 * Инварианты:
 *   1. На чат — максимум ОДНА операция (слот `compactRuns`). Любая точка входа
 *      (ручной /compact, карточка-напоминание, кольцо контекста, фоновое
 *      автосжатие) обязана сначала проверить слот, а не запускать второй IPC.
 *      Раньше повторный клик из кольца проходил проверку «сжатия нет» в
 *      renderer, main отвечал отказом, а renderer в своём finally стирал
 *      состояние ПЕРВОЙ операции — она продолжала работать, но отменить её
 *      было уже нечем.
 *   2. Владелец состояния — main. Он эмитит `chat:compact-state` на входе,
 *      на каждой смене фазы и на выходе. Renderer только отражает.
 *   3. Отмена — только через `AbortController` слота. `cancel` идемпотентен и
 *      не удаляет слот (это делает `finally` операции), иначе abort потерял бы
 *      ссылку на controller до проверки `signal.aborted`.
 */

import type { BrowserWindow } from 'electron'
import { IPC_EVENTS } from '../../shared/constants'
import type {
  CompactPhase, CompactStatePayload, CompactTrigger,
} from '../../shared/compactState'

export interface CompactOperation {
  chatId: string
  /** Уникальный id запуска: renderer отличает свой запуск от чужого. */
  runId: string
  trigger: CompactTrigger
  phase: CompactPhase
  startedAt: number
  /** Контекст на момент старта (реальный замер, а не сырая эвристика). */
  tokensBefore: number
  controller: AbortController
  /** Резолвится в `finally` операции — «слот освободился». */
  done: Promise<void>
  resolveDone: () => void
}

/**
 * Слоты сжатия по chatId. Значение — операция, а не голый AbortController:
 * помимо отмены всем потребителям нужны trigger/phase (автосжатие нельзя
 * отменять из UI ручного /compact, а «отменить» во время коммита бессмысленно).
 */
export const compactRuns = new Map<string, CompactOperation>()

/** Код ошибки «операция отменена пользователем» — отличается от сбоя модели. */
export const COMPACT_ABORT_CODE = 'COMPACT_ABORTED'

/** Ошибка отмены: НЕ ошибка сжатия, а штатное прерывание по требованию юзера. */
export class CompactAbortedError extends Error {
  readonly code = COMPACT_ABORT_CODE
  constructor(message = 'Сжатие отменено') {
    super(message)
    this.name = 'CompactAbortedError'
  }
}

/**
 * Похоже ли исключение на отмену. Дубликат проверки есть в contextManager
 * (он не может импортировать main-модули) — обе стороны должны трактовать
 * отмену одинаково: прерывание, а не «модель не ответила».
 */
export function isCompactAbortError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  const err = e as { name?: string; code?: string }
  return err.code === COMPACT_ABORT_CODE
    || err.name === 'AbortError'
    || err.name === 'CompactAbortedError'
}

export function createCompactOperation(
  chatId: string,
  trigger: CompactTrigger,
  tokensBefore: number,
): CompactOperation {
  let resolveDone: () => void = () => {}
  const done = new Promise<void>(resolve => { resolveDone = resolve })
  return {
    chatId,
    runId: `${chatId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`,
    trigger,
    phase: 'analyzing',
    startedAt: Date.now(),
    tokensBefore,
    controller: new AbortController(),
    done,
    resolveDone,
  }
}

/**
 * Захват слота чата — ЕДИНСТВЕННЫЙ способ начать операцию.
 *
 * Проверка и установка выполняются в одном синхронном блоке: две точки входа
 * (кольцо контекста + карточка, или ручной /compact + фоновое автосжатие)
 * не могут обе получить слот. Раньше между `compactRuns.get` и первым await
 * (сборка системного промпта) успевал проскочить второй запуск, перезаписывал
 * слот и оставлял первую операцию без отмены.
 */
export function acquireCompactSlot(
  chatId: string,
  trigger: CompactTrigger,
  tokensBefore = 0,
): { ok: true; op: CompactOperation } | { ok: false; existing: CompactOperation } {
  const existing = compactRuns.get(chatId)
  if (existing) return { ok: false, existing }
  const op = createCompactOperation(chatId, trigger, tokensBefore)
  compactRuns.set(chatId, op)
  return { ok: true, op }
}

/** Освобождение слота — только владельцем операции (в её finally). */
export function releaseCompactSlot(chatId: string, runId: string): void {
  const current = compactRuns.get(chatId)
  if (!current || current.runId !== runId) return
  compactRuns.delete(chatId)
  current.resolveDone()
}

export function emitCompactState(win: BrowserWindow | null, payload: CompactStatePayload): void {
  if (!win || win.isDestroyed()) return
  win.webContents.send(IPC_EVENTS.CHAT_COMPACT_STATE, { ...payload, ts: Date.now() })
}

export function emitOperationState(win: BrowserWindow | null, op: CompactOperation, active = true): void {
  emitCompactState(win, {
    chatId: op.chatId,
    active,
    runId: op.runId,
    trigger: op.trigger,
    phase: op.phase,
    tokensBefore: op.tokensBefore,
    startedAt: op.startedAt,
  })
}

/**
 * Переводит операцию на следующий этап. Идемпотентно: повторный вызов с той же
 * фазой не эмитит событие (иначе каждый токен стрима дёргал бы IPC).
 */
export function setCompactPhase(win: BrowserWindow | null, op: CompactOperation, phase: CompactPhase): void {
  if (op.phase === phase) return
  op.phase = phase
  emitOperationState(win, op, true)
}

/**
 * Абортит операцию, если она ЕЩЁ НЕ в фазе сохранения. Возвращает true, если
 * отмена реально запрошена. `saving` — синхронная транзакция summary+divider:
 * прерывать её поздно и опасно (частичный коммит), поэтому отказ.
 */
export function abortCompactOperation(op: CompactOperation): boolean {
  if (op.controller.signal.aborted) return true
  if (op.phase === 'saving') return false
  op.controller.abort(new CompactAbortedError())
  return true
}

/**
 * Ждёт результат работы, но НЕ ждёт его после отмены.
 *
 * Сетевой стрим модели и подсчёт токенов не умеют останавливаться мгновенно:
 * abort() для них — лишь просьба. Раньше отмена ждала, пока `streamChat()`
 * вернётся сам (до таймаута провайдера), и всё это время слот чата оставался
 * занятым: индикатор крутился, «Отменить» ничего не меняла, повторный запуск
 * получал «сжатие уже идёт».
 *
 * Поэтому ожидание сводится мгновенно: по сигналу промис отклоняется
 * CompactAbortedError, а покинутая работа доживает в фоне. Её результат уже
 * никому не нужен, но и её отказ не должен всплыть как unhandledRejection.
 * Коммитить покинутый результат нельзя — это гарантируют guard'ы
 * `signal.aborted` перед транзакцией в runChatCompact.
 */
export function raceCompactAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined)
    return Promise.reject(new CompactAbortedError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      work.catch(() => undefined)
      reject(new CompactAbortedError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

/**
 * Небольшой RPC поверх worker_threads: запрос → ответ по reqId.
 *
 * Общий для GigaAM, Whisper и Silero VAD. Воркер спавнится лениво, ошибки
 * воркера отклоняют все ожидающие запросы, `terminate()` выгружает модель
 * из памяти (сессии ONNX живут внутри воркера).
 */
import { Worker } from 'worker_threads'

interface Pending {
  resolve: (msg: Record<string, unknown>) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

type Listener = (msg: Record<string, unknown>) => void

export class WorkerRpc {
  private worker: Worker | null = null
  private seq = 0
  private readonly pending = new Map<string, Pending>()
  private readonly listeners = new Map<string, Set<Listener>>()
  private terminated = false

  constructor(
    private readonly workerPath: string,
    private readonly workerData?: Record<string, unknown>,
  ) {}

  get alive(): boolean {
    return this.worker !== null && !this.terminated
  }

  private spawn(): Worker {
    if (this.worker) return this.worker
    this.terminated = false
    const worker = new Worker(this.workerPath, { workerData: this.workerData, env: process.env })
    worker.on('message', (msg: Record<string, unknown>) => this.handleMessage(msg))
    worker.on('error', (err) => this.failAll(err instanceof Error ? err : new Error(String(err))))
    worker.on('exit', () => {
      this.worker = null
      this.failAll(new Error('Воркер распознавания остановлен'))
    })
    this.worker = worker
    return worker
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const type = String(msg.type ?? '')
    const reqId = msg.reqId as string | undefined
    if (reqId) {
      const p = this.pending.get(reqId)
      if (p) {
        this.pending.delete(reqId)
        clearTimeout(p.timer)
        if (type === 'error') p.reject(new Error(String(msg.message ?? 'Ошибка воркера')))
        else p.resolve(msg)
      }
    }
    for (const cb of this.listeners.get(type) ?? []) {
      try { cb(msg) } catch { /* слушатель не должен ломать RPC */ }
    }
    if (type === 'error' && !reqId) {
      this.failAll(new Error(String(msg.message ?? 'Ошибка воркера')))
    }
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  /** Подписка на сообщения воркера определённого типа (`progress`, `status`, …). */
  on(type: string, cb: Listener): () => void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(cb)
    return () => { set?.delete(cb) }
  }

  /** Отправляет запрос и ждёт ответ с тем же reqId. */
  request<T extends Record<string, unknown> = Record<string, unknown>>(
    payload: Record<string, unknown>,
    opts: { timeoutMs?: number; timeoutMessage?: string } = {},
  ): Promise<T> {
    if (this.terminated) return Promise.reject(new Error('Воркер остановлен'))
    const worker = this.spawn()
    const reqId = `r${++this.seq}`
    const timeoutMs = opts.timeoutMs ?? 180_000
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new Error(opts.timeoutMessage ?? 'Превышено время ожидания распознавания'))
      }, timeoutMs)
      this.pending.set(reqId, {
        resolve: msg => resolve(msg as T),
        reject,
        timer,
      })
      try {
        worker.postMessage({ ...payload, reqId })
      } catch (e) {
        this.pending.delete(reqId)
        clearTimeout(timer)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  /** Терминирует воркер (модель выгружается из RAM). */
  async terminate(): Promise<void> {
    const worker = this.worker
    this.worker = null
    this.terminated = true
    this.failAll(new Error('Воркер остановлен'))
    if (!worker) return
    try { await worker.terminate() } catch { /* уже мёртв */ }
  }
}

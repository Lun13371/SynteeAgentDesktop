/**
 * Локальный провайдер GigaAM-v4 CTC (основной движок).
 *
 * Клиент к gigaam-worker: ленивый спавн, инициализация модели при первом
 * запросе, последовательная обработка (воркер держит одну модель в памяти).
 */
import { join } from 'path'
import { WorkerRpc } from '../workerClient'

export interface GigaAmProviderOptions {
  /** Каталог с main-бандлом (там лежит gigaam-worker.js). */
  workerDir: string
  /** Каталог установленной модели (model.int8.onnx, preprocessor.onnx, tokens.txt). */
  modelDir: string
  /** Колбэк прогресса загрузки модели в память. */
  onLoadProgress?: (percent: number, message: string) => void
}

export class GigaAmProvider {
  private readonly rpc: WorkerRpc
  private initPromise: Promise<void> | null = null

  constructor(private readonly opts: GigaAmProviderOptions) {
    this.rpc = new WorkerRpc(join(opts.workerDir, 'gigaam-worker.js'))
    this.rpc.on('progress', msg => {
      if (msg.stage === 'load' && typeof msg.progress === 'number') {
        this.opts.onLoadProgress?.(msg.progress, String(msg.message ?? ''))
      }
    })
  }

  /** Загружает модель в память (идемпотентно). */
  async warmup(): Promise<void> {
    if (this.initPromise) return this.initPromise
    this.initPromise = this.rpc
      .request({ type: 'init', modelDir: this.opts.modelDir }, { timeoutMs: 300_000, timeoutMessage: 'GigaAM не загрузилась за 5 минут' })
      .then(() => undefined)
      .catch(e => {
        this.initPromise = null
        throw e
      })
    return this.initPromise
  }

  async transcribe(pcm: Float32Array): Promise<string> {
    await this.warmup()
    const res = await this.rpc.request<{ text?: string }>({
      type: 'transcribe',
      audio: pcm,
      modelDir: this.opts.modelDir,
    })
    return String(res.text ?? '')
  }

  async dispose(): Promise<void> {
    this.initPromise = null
    await this.rpc.terminate()
  }
}

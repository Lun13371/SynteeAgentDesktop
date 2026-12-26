/**
 * Клиент Silero VAD: кадр 512 сэмплов → вероятность речи.
 *
 * Воркер держит ONNX-сессию и состояние (контекст + state); main-процесс
 * вызывает process() последовательно для кадров подряд.
 */
import { join } from 'path'
import { WorkerRpc } from './workerClient'

export class VadClient {
  private readonly rpc: WorkerRpc
  private ready: Promise<void> | null = null

  constructor(
    workerDir: string,
    private readonly modelPath: string,
  ) {
    this.rpc = new WorkerRpc(join(workerDir, 'vad-worker.js'))
  }

  private async ensure(): Promise<void> {
    if (this.ready) return this.ready
    this.ready = this.rpc
      .request({ type: 'init', modelPath: this.modelPath }, { timeoutMs: 120_000, timeoutMessage: 'Silero VAD не загрузился' })
      .then(() => undefined)
      .catch(e => {
        this.ready = null
        throw e
      })
    return this.ready
  }

  /** Вероятность речи для кадра 512 сэмплов (16 кГц). */
  async process(frame: Float32Array): Promise<number> {
    await this.ensure()
    const res = await this.rpc.request<{ prob?: number }>({ type: 'frame', samples: frame }, { timeoutMs: 30_000 })
    return Number(res.prob ?? 0)
  }

  /** Сброс состояния между сессиями. */
  async reset(): Promise<void> {
    if (!this.rpc.alive) return
    try { await this.rpc.request({ type: 'reset' }, { timeoutMs: 10_000 }) } catch { /* ignore */ }
  }

  async dispose(): Promise<void> {
    this.ready = null
    await this.rpc.terminate()
  }
}

/**
 * Локальный провайдер Whisper (запасной движок, transformers.js).
 *
 * Клиент к whisper-worker с тем же RPC-контрактом, что и GigaAM: движок
 * (VoiceEngine) выбирает провайдера по модели и не знает деталей воркеров.
 */
import { join } from 'path'
import type { VoiceLanguage } from '../../../shared/voice'
import { WorkerRpc } from '../workerClient'

export type WhisperSize = 'tiny' | 'base'

export interface WhisperProviderOptions {
  workerDir: string
  modelSize: WhisperSize
  onProgress?: (percent: number, message: string) => void
  onStatus?: (status: string, cached: boolean) => void
}

export class WhisperProvider {
  private readonly rpc: WorkerRpc
  private initPromise: Promise<void> | null = null

  constructor(private readonly opts: WhisperProviderOptions) {
    this.rpc = new WorkerRpc(join(opts.workerDir, 'whisper-worker.js'), { modelSize: opts.modelSize })
    this.rpc.on('progress', msg => {
      if (typeof msg.progress === 'number') this.opts.onProgress?.(msg.progress, String(msg.message ?? ''))
    })
    this.rpc.on('status', msg => {
      this.opts.onStatus?.(String(msg.status ?? ''), Boolean(msg.cached))
    })
  }

  /** Загружает модель в память (при необходимости скачивает). */
  async ensureLoaded(): Promise<void> {
    if (this.initPromise) return this.initPromise
    this.initPromise = this.rpc
      .request({ type: 'init', modelSize: this.opts.modelSize }, { timeoutMs: 600_000, timeoutMessage: 'Whisper не загрузился за 10 минут' })
      .then(() => undefined)
      .catch(e => {
        this.initPromise = null
        throw e
      })
    return this.initPromise
  }

  /** Явное скачивание модели (без инференса). */
  async download(): Promise<void> {
    await this.rpc.request(
      { type: 'download', modelSize: this.opts.modelSize },
      { timeoutMs: 600_000, timeoutMessage: 'Загрузка Whisper заняла больше 10 минут' },
    )
  }

  async transcribe(pcm: Float32Array, language: VoiceLanguage): Promise<{ text: string; durationSec: number }> {
    await this.ensureLoaded()
    const res = await this.rpc.request<{ text?: string; durationSec?: number }>({
      type: 'transcribe',
      audio: pcm,
      modelSize: this.opts.modelSize,
      language,
    })
    return {
      text: String(res.text ?? ''),
      durationSec: Number(res.durationSec ?? pcm.length / 16000),
    }
  }

  async dispose(): Promise<void> {
    this.initPromise = null
    await this.rpc.terminate()
  }
}

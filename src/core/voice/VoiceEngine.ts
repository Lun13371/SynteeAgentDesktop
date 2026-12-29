/**
 * VoiceEngine — единое ядро голосового ввода Syntee.
 *
 * Точка входа для всех потребителей: инпут-бар чата, голосовое окно,
 * плагины (speech.stt), настройки. Скрывает от них:
 *   - выбор провайдера (локальный GigaAM/Whisper, Groq, свой API);
 *   - установку/скачивание/удаление моделей и прогресс;
 *   - разбиение длинного аудио на куски под лимиты модели;
 *   - выгрузку моделей из памяти по простою;
 *   - живые сессии (VoiceStreamSession) с VAD и предварительным текстом.
 *
 * Renderer общается с движком только через IPC (voice.ipc.ts) и не знает,
 * какая модель установлена и куда уходит аудио.
 */
import type {
  TranscribeResult,
  VoiceModelId,
  VoiceModelInfo,
  VoiceProgressEvent,
  VoiceStreamEvent,
} from '../../shared/voice'
import { peakAbs, pcmDurationSec } from './audio'
import { ALL_MODEL_IDS, VOICE_MODELS, VAD_MODEL_ID, type VoiceModelSpec } from './modelCatalog'
import {
  downloadModelFiles,
  isModelInstalled,
  modelDir,
  removeModelFiles,
  type VoiceModelPaths,
} from './modelManager'
import { resolveVoiceSettings, type ResolvedVoiceSettings } from './settings'
import { GigaAmProvider } from './providers/gigaamProvider'
import { WhisperProvider, type WhisperSize } from './providers/whisperProvider'
import { transcribeViaApi } from './providers/apiProvider'
import { guardHallucination, normalizeTranscript } from '../../shared/voiceText'
import { VadClient } from './vadClient'
import { VoiceStreamSession } from './VoiceStreamSession'

export interface VoiceEngineDeps {
  /** Чтение настроек (electron-store). */
  readSettings: () => Record<string, unknown>
  paths: VoiceModelPaths
  /** Каталог main-бандла, где лежат *-worker.js. */
  workerDir: string
  onProgress?: (e: VoiceProgressEvent) => void
}

interface LocalRuntime {
  modelId: VoiceModelId
  warmup: () => Promise<void>
  transcribe: (pcm: Float32Array, language: ResolvedVoiceSettings['language']) => Promise<string>
  dispose: () => Promise<void>
  idleTimer: NodeJS.Timeout | null
}

/** Сколько модель живёт в памяти без обращений. */
const IDLE_UNLOAD_MS = 10 * 60 * 1000
/** Лимит одного фрагмента для локальных моделей (GigaAM принимает до 30 с). */
const MAX_CHUNK_SEC = 24

/**
 * Режет длинное аудио на куски ≤ maxSec по самым тихим участкам (паузам).
 * Нужно, когда VAD выключен или запись пришла одним файлом (плагины).
 */
export function splitLongAudio(pcm: Float32Array, maxSec = MAX_CHUNK_SEC): Float32Array[] {
  const maxSamples = maxSec * 16000
  if (pcm.length <= maxSamples) return [pcm]
  const out: Float32Array[] = []
  let offset = 0
  while (offset < pcm.length) {
    const remaining = pcm.length - offset
    if (remaining <= maxSamples) {
      out.push(pcm.subarray(offset))
      break
    }
    // Ищем самый тихий участок 50 мс в последних 4 секундах окна.
    const searchFrom = offset + maxSamples - 4 * 16000
    const searchTo = offset + maxSamples
    const win = 800
    let bestPos = searchTo
    let bestEnergy = Infinity
    for (let pos = searchFrom; pos + win <= searchTo; pos += win) {
      let energy = 0
      for (let i = pos; i < pos + win; i += 8) energy += pcm[i] * pcm[i]
      if (energy < bestEnergy) {
        bestEnergy = energy
        bestPos = pos
      }
    }
    out.push(pcm.subarray(offset, bestPos))
    offset = bestPos
  }
  return out.filter(c => c.length > 0)
}

function validateAudio(pcm: Float32Array): void {
  if (!pcm || typeof pcm.length !== 'number' || pcm.length < 1600) {
    throw new Error('Запись слишком короткая — говорите дольше (минимум 0.1 с)')
  }
  if (peakAbs(pcm) < 0.005) {
    throw new Error('В записи тишина — проверьте микрофон и уровень громкости')
  }
}

export class VoiceEngine {
  private readonly runtimes = new Map<VoiceModelId, LocalRuntime>()
  private vad: VadClient | null = null
  private readonly downloading = new Map<VoiceModelId, Promise<void>>()

  constructor(private readonly deps: VoiceEngineDeps) {}

  private progress(e: VoiceProgressEvent): void {
    try { this.deps.onProgress?.(e) } catch { /* прогресс не должен ломать движок */ }
  }

  resolveSettings(): ResolvedVoiceSettings {
    return resolveVoiceSettings(this.deps.readSettings())
  }

  // ── Модели ────────────────────────────────────────────────────────────

  async listModels(): Promise<VoiceModelInfo[]> {
    const out: VoiceModelInfo[] = []
    for (const id of ALL_MODEL_IDS) {
      const spec = VOICE_MODELS[id]
      const installed = await isModelInstalled(spec, this.deps.paths)
      out.push({
        id,
        label: spec.label,
        description: spec.description,
        kind: spec.kind,
        languages: spec.languages,
        sizeLabel: spec.sizeLabel,
        sizeBytes: (spec.files ?? []).reduce((a, f) => a + f.size, 0),
        installed,
      })
    }
    return out
  }

  /** Устанавливает модель (скачивает + проверяет sha256). */
  async downloadModel(id: VoiceModelId): Promise<void> {
    const spec = VOICE_MODELS[id]
    if (!spec) throw new Error(`Неизвестная модель: ${id}`)
    const inflight = this.downloading.get(id)
    if (inflight) return inflight
    const job = (async () => {
      if (await isModelInstalled(spec, this.deps.paths)) {
        this.progress({ stage: 'done', modelId: id, progress: 100, message: `${spec.label} уже установлена` })
        return
      }
      if (spec.kind === 'whisper') {
        await this.downloadWhisper(spec)
        return
      }
      const onProgress = (percent: number, message: string): void => {
        this.progress({
          stage: percent >= 99 ? 'verify' : 'download',
          modelId: id,
          progress: percent,
          message,
        })
      }
      await downloadModelFiles(spec, this.deps.paths, onProgress)
      this.progress({ stage: 'done', modelId: id, progress: 100, message: `${spec.label} готова` })
    })()
    this.downloading.set(id, job)
    job.finally(() => this.downloading.delete(id)).catch(() => { /* ошибку отдаём вызывающему */ })
    return job
  }

  private async downloadWhisper(spec: VoiceModelSpec): Promise<void> {
    const size = (spec.id === 'whisper-base' ? 'base' : 'tiny') as WhisperSize
    const provider = new WhisperProvider({
      workerDir: this.deps.workerDir,
      modelSize: size,
      onProgress: (percent, message) =>
        this.progress({ stage: 'download', modelId: spec.id, progress: percent, message }),
    })
    try {
      await provider.download()
      this.progress({ stage: 'done', modelId: spec.id, progress: 100, message: `${spec.label} готова` })
    } finally {
      // Скачали — воркер больше не нужен, модель подгрузится из кэша при первом использовании.
      await provider.dispose()
    }
  }

  async removeModel(id: VoiceModelId): Promise<void> {
    const spec = VOICE_MODELS[id]
    if (!spec) throw new Error(`Неизвестная модель: ${id}`)
    const runtime = this.runtimes.get(id)
    if (runtime) {
      this.runtimes.delete(id)
      await runtime.dispose()
    }
    if (id === VAD_MODEL_ID && this.vad) {
      await this.vad.dispose()
      this.vad = null
    }
    await removeModelFiles(spec, this.deps.paths)
    this.progress({ stage: 'remove', modelId: id, message: `${spec.label} удалена` })
  }

  // ── Локальные провайдеры ──────────────────────────────────────────────

  private async getLocalRuntime(modelId: VoiceModelId): Promise<LocalRuntime> {
    const existing = this.runtimes.get(modelId)
    if (existing) return existing
    const spec = VOICE_MODELS[modelId]
    if (!spec) throw new Error(`Модель ${modelId} не поддерживается`)
    if (!(await isModelInstalled(spec, this.deps.paths))) {
      const message = `Модель ${spec.label} не установлена — скачиваю (${spec.sizeLabel})`
      console.log('[voice-engine]', message)
      this.progress({ stage: 'download', modelId, progress: 0, message })
      await this.downloadModel(modelId)
    }

    let runtime: LocalRuntime
    if (spec.kind === 'gigaam-ctc') {
      const dir = modelDir(this.deps.paths, modelId)
      const provider = new GigaAmProvider({
        workerDir: this.deps.workerDir,
        modelDir: dir,
        onLoadProgress: (percent, message) =>
          this.progress({ stage: 'load', modelId, progress: percent, message }),
      })
      runtime = {
        modelId,
        warmup: () => provider.warmup(),
        transcribe: pcm => provider.transcribe(pcm),
        dispose: () => provider.dispose(),
        idleTimer: null,
      }
    } else if (spec.kind === 'whisper') {
      const size = (modelId === 'whisper-base' ? 'base' : 'tiny') as WhisperSize
      const provider = new WhisperProvider({
        workerDir: this.deps.workerDir,
        modelSize: size,
        onProgress: (percent, message) =>
          this.progress({ stage: 'load', modelId, progress: percent, message }),
      })
      runtime = {
        modelId,
        warmup: () => provider.ensureLoaded(),
        transcribe: async (pcm, language) => {
          const { text, durationSec } = await provider.transcribe(pcm, language)
          const guarded = guardHallucination(text, durationSec)
          if (guarded.truncated) {
            console.warn('[voice-engine] Whisper выдал подозрительно длинный текст — обрезаю')
          }
          return guarded.text
        },
        dispose: () => provider.dispose(),
        idleTimer: null,
      }
    } else {
      throw new Error(`Модель ${modelId} не является движком распознавания`)
    }
    this.runtimes.set(modelId, runtime)
    this.touchIdle(runtime)
    return runtime
  }

  /** Перезапускает таймер выгрузки модели из памяти. */
  private touchIdle(runtime: LocalRuntime): void {
    if (runtime.idleTimer) clearTimeout(runtime.idleTimer)
    runtime.idleTimer = setTimeout(() => {
      if (this.runtimes.get(runtime.modelId) !== runtime) return
      console.log('[voice-engine] %s: простой 10 мин — выгружаю модель из памяти', runtime.modelId)
      this.runtimes.delete(runtime.modelId)
      void runtime.dispose().catch(() => { /* воркер мог уже упасть */ })
    }, IDLE_UNLOAD_MS)
  }

  /** VAD-клиент; при отсутствии модели ставит её (2 МБ) по требованию. */
  private async ensureVad(): Promise<VadClient> {
    if (this.vad) return this.vad
    const spec = VOICE_MODELS[VAD_MODEL_ID]
    if (!(await isModelInstalled(spec, this.deps.paths))) {
      await this.downloadModel(VAD_MODEL_ID)
    }
    const modelPath = `${modelDir(this.deps.paths, VAD_MODEL_ID)}/silero_vad.onnx`
    this.vad = new VadClient(this.deps.workerDir, modelPath)
    return this.vad
  }

  // ── Транскрипция ──────────────────────────────────────────────────────

  /**
   * Распознаёт один фрагмент аудио (16 кГц mono).
   * @param opts.silent не слать события прогресса (внутренние вызовы сессий)
   */
  async transcribe(pcm: Float32Array, opts: { silent?: boolean } = {}): Promise<TranscribeResult> {
    const settings = this.resolveSettings()
    validateAudio(pcm)
    const t0 = Date.now()
    const modelName = settings.provider === 'local' ? settings.modelId : (settings.api?.model ?? '')

    if (settings.provider !== 'local') {
      if (!settings.api) {
        throw new Error(
          settings.provider === 'groq'
            ? 'Не указан Groq API key в настройках голоса'
            : 'Не указан адрес OpenAI-совместимого STT-сервера в настройках голоса',
        )
      }
      if (!opts.silent) this.progress({ stage: 'transcribe', message: 'Распознавание…' })
      const raw = await transcribeViaApi(pcm, settings.api)
      const text = normalizeTranscript(raw, settings.textMode)
      if (!opts.silent) this.progress({ stage: 'done', progress: 100 })
      return { text, provider: settings.provider, model: modelName, ms: Date.now() - t0 }
    }

    const runtime = await this.getLocalRuntime(settings.modelId)
    if (!opts.silent) this.progress({ stage: 'transcribe', message: 'Распознавание…' })
    const chunks = splitLongAudio(pcm)
    const parts: string[] = []
    for (const chunk of chunks) {
      parts.push(await runtime.transcribe(chunk, settings.language))
    }
    this.touchIdle(runtime)
    const text = normalizeTranscript(parts.join(' '), settings.textMode)
    console.log(
      '[voice-engine] %s: %.1f c аудио → %d симв. за %d мс',
      settings.modelId,
      pcmDurationSec(pcm),
      text.length,
      Date.now() - t0,
    )
    if (!opts.silent) this.progress({ stage: 'done', progress: 100 })
    return { text, provider: 'local', model: settings.modelId, ms: Date.now() - t0 }
  }

  /**
   * Создаёт живую сессию распознавания. Renderer шлёт в неё PCM-чанки, а
   * события (partial/final/speech/level) приходят через `emit`.
   */
  async createStream(emit: (e: VoiceStreamEvent) => void): Promise<VoiceStreamSession> {
    const settings = this.resolveSettings()
    try {
      // До открытия микрофона ставим и прогреваем ТОЛЬКО выбранную модель.
      // Пока она не готова, живая сессия и её partial-запросы не запускаются.
      if (settings.provider === 'local') {
        const runtime = await this.getLocalRuntime(settings.modelId)
        await runtime.warmup()
        this.touchIdle(runtime)
      }

      let vad: VadClient | null = null
      if (settings.vadEnabled) {
        try {
          vad = await this.ensureVad()
          await vad.reset()
        } catch (e) {
          // VAD не обязателен: без него сессия распознает запись одним куском.
          console.warn('[voice-engine] VAD недоступен:', e instanceof Error ? e.message : String(e))
          vad = null
        }
      }
      return new VoiceStreamSession({
        vad,
        emit,
        live: settings.live,
        allowPartial: settings.provider === 'local' && settings.live,
        textMode: settings.textMode,
        // Окно предпросмотра и минимальный кусок речи подобраны так, чтобы
        // живой текст появлялся через ~1 c и воркер не отвлекался надолго:
        // длинная речь фиксируется блоками, а не пересчитывается целиком.
        partialIntervalMs: 700,
        minPartialMs: 600,
        maxPartialSec: 6,
        transcribe: async (pcm) => (await this.transcribe(pcm, { silent: true })).text,
      })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      this.progress({ stage: 'error', modelId: settings.provider === 'local' ? settings.modelId : undefined, message })
      throw e
    }
  }



  /** Выгружает все воркеры (выход из приложения). */
  async dispose(): Promise<void> {
    for (const [, rt] of this.runtimes) {
      if (rt.idleTimer) clearTimeout(rt.idleTimer)
      await rt.dispose().catch(() => { /* ignore */ })
    }
    this.runtimes.clear()
    if (this.vad) {
      await this.vad.dispose().catch(() => { /* ignore */ })
      this.vad = null
    }
  }
}

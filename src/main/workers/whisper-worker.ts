/**
 * Whisper worker — локальный Whisper через @huggingface/transformers.
 *
 * Запасной локальный движок (основной — GigaAM v4, см. gigaam-worker.ts).
 * Модель Xenova/whisper-* скачивается при первом использовании и кэшируется
 * в userData/transformers-cache.
 *
 * Что исправлено относительно первой версии:
 *  - проверка кэша под раскладку transformers.js v4 (`<cacheDir>/<org>/<repo>/…`),
 *    старая искала HF-формат `models--org--repo/snapshots/<hash>` и всегда
 *    отвечала «не скачана»;
 *  - инициализация сериализована: параллельные вызовы transcribe/init больше
 *    не создают два pipeline и не грузят модель дважды;
 *  - убран несуществующий в v4 параметр `quantized`.
 */
import { parentPort, workerData } from 'worker_threads'
import { existsSync, readdirSync } from 'fs'
import { join } from 'path'

let _pipeline: { (audio: Float32Array, opts: Record<string, unknown>): Promise<{ text?: string }>; dispose?: () => void; model?: { dispose?: () => void } } | null = null
let _loadedModel = ''
let _loadPromise: Promise<void> | null = null
let _modelStatus: 'idle' | 'downloading' | 'ready' | 'error' = 'idle'

const defaultModelSize = ((workerData as Record<string, unknown>).modelSize as string) || 'tiny'

const MODEL_BY_SIZE: Record<string, string> = {
  tiny: 'Xenova/whisper-tiny',
  base: 'Xenova/whisper-base',
}

function cacheDir(): string {
  return process.env.TRANSFORMERS_CACHE || './.cache'
}

/** Кэш transformers.js v4: <cacheDir>/<org>/<repo>/{config.json,onnx/*.onnx}. */
function isModelCached(modelId: string): boolean {
  try {
    const dir = join(cacheDir(), ...modelId.split('/'))
    if (!existsSync(join(dir, 'config.json'))) return false
    const onnxDir = join(dir, 'onnx')
    if (!existsSync(onnxDir)) return false
    const files = readdirSync(onnxDir)
    return (
      files.some(f => f.startsWith('encoder')) &&
      files.some(f => f.startsWith('decoder'))
    )
  } catch {
    return false
  }
}

async function releasePipeline(): Promise<void> {
  const p = _pipeline
  _pipeline = null
  _loadedModel = ''
  if (!p) return
  try {
    if (typeof p.dispose === 'function') p.dispose()
    else if (p.model?.dispose) p.model.dispose()
  } catch { /* ignore */ }
}

async function ensurePipeline(modelSize: string): Promise<void> {
  const modelId = MODEL_BY_SIZE[modelSize] || MODEL_BY_SIZE.tiny
  // Уже загружена нужная модель.
  if (_pipeline && _loadedModel === modelId) return
  // Идёт загрузка — ждём её, а не стартуем параллельную.
  if (_loadPromise) {
    await _loadPromise
    if (_pipeline && _loadedModel === modelId) return
  }
  // Модель уже скачана, но в памяти другая — просто переключаемся.
  if (_loadedModel && _loadedModel !== modelId) await releasePipeline()

  post({ type: 'status', status: 'downloading', modelSize, modelId, cached: isModelCached(modelId) })
  _loadPromise = (async () => {
    try {
      _modelStatus = 'downloading'
      post({ type: 'progress', stage: 'load', progress: 0, message: `Загрузка ${modelId}…` })
      // require вместо await import: нативный import() не работает в V8-байткоде
      // (паттерн из core/context/embeddings.ts).
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { pipeline, env } = require('@huggingface/transformers')
      // v4 не читает TRANSFORMERS_CACHE из process.env — задаём cacheDir явно
      // (в production дефолт лежит внутри app.asar.unpacked и только для чтения).
      env.cacheDir = cacheDir()
      try {
        env.backends.onnx.wasm.numThreads = 1
      } catch { /* onnx может быть не сконфигурирован */ }
      _pipeline = await pipeline('automatic-speech-recognition', modelId, {
        cache_dir: cacheDir(),
        progress_callback: (info: { status?: string; progress?: number }) => {
          if (info.status === 'progress' && typeof info.progress === 'number') {
            post({ type: 'progress', stage: 'load', progress: Math.min(100, Math.round(info.progress)), message: `Загрузка ${modelId}… ${Math.round(info.progress)}%` })
          } else if (info.status === 'done') {
            post({ type: 'progress', stage: 'load', progress: 100, message: 'Модель загружена' })
          }
        },
      })
      _loadedModel = modelId
      _modelStatus = 'ready'
      post({ type: 'status', status: 'ready', modelSize, modelId, cached: isModelCached(modelId) })
    } catch (e) {
      _pipeline = null
      _loadedModel = ''
      _modelStatus = 'error'
      post({ type: 'status', status: 'error', modelSize, modelId, cached: isModelCached(modelId) })
      throw e
    } finally {
      _loadPromise = null
    }
  })()
  try {
    await _loadPromise
  } catch (e) {
    // Ошибку отдаём вызывающему (он добавит reqId), здесь только логируем.
    console.error('[whisper-worker] ошибка загрузки модели:', e instanceof Error ? e.message : String(e))
    throw e
  }
}

function post(msg: Record<string, unknown>): void {
  parentPort?.postMessage(msg)
}

const LANG_MAP: Record<string, string> = { ru: 'russian', en: 'english' }

parentPort?.on('message', async (msg: Record<string, unknown>) => {
  const type = msg.type as string
  const modelSize = (msg.modelSize as string) || defaultModelSize
  const modelId = MODEL_BY_SIZE[modelSize] || MODEL_BY_SIZE.tiny

  if (type === 'status') {
    post({
      type: 'status',
      status: _pipeline ? 'ready' : _modelStatus,
      modelSize,
      modelId,
      cached: isModelCached(modelId),
    })
    return
  }

  if (type === 'download' || type === 'init') {
    const reqId = msg.reqId as string | undefined
    try {
      await ensurePipeline(modelSize)
      post({ type: 'ready', reqId })
    } catch (e) {
      post({ type: 'error', reqId, message: `Не удалось загрузить модель Whisper: ${e instanceof Error ? e.message : String(e)}` })
    }
    return
  }

  if (type === 'transcribe') {
    const reqId = msg.reqId as string | undefined
    try {
      const audio = msg.audio as Float32Array
      if (!audio || typeof audio.length !== 'number') throw new Error('Некорректный буфер аудио')
      await ensurePipeline(modelSize)
      if (!_pipeline) throw new Error('pipeline не инициализирован')
      const durSec = audio.length / 16000
      // Опции против галлюцинаций Whisper на тишине/шуме (актуально для tiny/base):
      //  - return_timestamps: true — без них tiny зацикливается на паузах;
      //  - no_speech_threshold — на тишине возвращает пустоту;
      //  - compression_ratio_threshold — отсекает повторы;
      //  - condition_on_prev_tokens: false — меньше зацикливаний.
      const lang = String(msg.language || 'ru')
      const opts: Record<string, unknown> = {
        sampling_rate: 16000,
        return_timestamps: true,
        chunk_length_s: 30,
        compression_ratio_threshold: 2.4,
        no_speech_threshold: 0.6,
        condition_on_prev_tokens: false,
      }
      if (lang !== 'auto') opts.language = LANG_MAP[lang] || 'russian'
      const output = await _pipeline(audio, opts)
      const raw: string = ((output as { text?: string } | undefined)?.text ?? '') as string
      post({ type: 'result', reqId, text: raw, durationSec: durSec })
    } catch (e) {
      post({ type: 'error', reqId, message: `Ошибка распознавания Whisper: ${e instanceof Error ? e.message : String(e)}` })
    }
    return
  }

  if (type === 'dispose') {
    await releasePipeline()
    _modelStatus = 'idle'
    post({ type: 'disposed' })
  }
})

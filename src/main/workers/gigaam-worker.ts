/**
 * GigaAM-v4 CTC E2E worker (локальное распознавание речи).
 *
 * Модель: ai-babai/gigaam-v4-onnx/ctc-e2e INT8 (Sber GigaAM v4, MIT) через
 * onnxruntime-node. Два графа:
 *   preprocessor.onnx — waveform (16 кГц mono float32) → log-mel [1, 64, T]
 *   model.int8.onnx   — log-mel → CTC log-probs [1, T', V]
 * Декодирование — жадный CTC: argmax по кадрам, схлопывание повторов, пропуск
 * blank-токена (`<blk>`), «▁» → пробел. Выход e2e-головы уже с пунктуацией и
 * заглавными буквами.
 *
 * Один воркер держит одну модель в памяти. Вход — до 30 с аудио (лимит модели);
 * длинные записи режет движок (VoiceEngine) на сегменты.
 */
import { parentPort } from 'worker_threads'
import { readFileSync } from 'fs'
import { join } from 'path'
import * as ort from 'onnxruntime-node'

type Session = ort.InferenceSession

let preprocessor: Session | null = null
let asr: Session | null = null
let tokens = new Map<number, string>()
let blankId = 145
let loadedDir = ''
let initPromise: Promise<void> | null = null

function post(msg: Record<string, unknown>): void {
  parentPort?.postMessage(msg)
}

function parseTokens(path: string): void {
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  const map = new Map<number, string>()
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    const idx = line.lastIndexOf(' ')
    if (idx < 0) continue
    map.set(Number(line.slice(idx + 1)), line.slice(0, idx))
  }
  tokens = map
  const blank = [...map.entries()].find(([, t]) => t === '<blk>')
  blankId = blank ? blank[0] : Math.max(...map.keys())
}

async function load(modelDir: string): Promise<void> {
  if (preprocessor && asr && loadedDir === modelDir) return
  if (initPromise) return initPromise
  initPromise = (async () => {
    try {
      loadedDir = modelDir
      post({ type: 'progress', stage: 'load', progress: 10, message: 'Инициализация GigaAM…' })
      parseTokens(join(modelDir, 'tokens.txt'))
      const opts: ort.InferenceSession.SessionOptions = {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
      }
      ;[preprocessor, asr] = await Promise.all([
        ort.InferenceSession.create(join(modelDir, 'preprocessor.onnx'), opts),
        ort.InferenceSession.create(join(modelDir, 'model.int8.onnx'), opts),
      ])
      post({ type: 'progress', stage: 'load', progress: 100, message: 'GigaAM готова' })
    } catch (e) {
      preprocessor = null
      asr = null
      loadedDir = ''
      throw e
    } finally {
      initPromise = null
    }
  })()
  return initPromise
}

/** Жадное CTC-декодирование лог-вероятностей. */
function decode(logProbs: ort.Tensor, encodedLength: number, vocabSize: number): string {
  const data = logProbs.data as Float32Array
  const frames = Math.min(encodedLength, Math.floor(data.length / vocabSize))
  let text = ''
  let prev = -1
  for (let t = 0; t < frames; t++) {
    const base = t * vocabSize
    let best = 0
    let bestVal = -Infinity
    for (let v = 0; v < vocabSize; v++) {
      const val = data[base + v]
      if (val > bestVal) {
        bestVal = val
        best = v
      }
    }
    if (best !== prev && best !== blankId) text += tokens.get(best) ?? ''
    prev = best
  }
  return text.replace(/\u2581/g, ' ').replace(/\s+/g, ' ').trim()
}

async function transcribe(audio: Float32Array): Promise<string> {
  if (!preprocessor || !asr) throw new Error('Модель GigaAM не загружена')
  if (audio.length === 0) return ''
  const waveforms = new ort.Tensor('float32', audio, [1, audio.length])
  const waveformLengths = new ort.Tensor('int64', BigInt64Array.from([BigInt(audio.length)]), [1])
  const feats = await preprocessor.run({ waveforms, waveform_lengths: waveformLengths })
  const features = feats.features
  const featureLengths = feats.feature_lengths
  const out = await asr.run({ features, feature_lengths: featureLengths })
  const logProbs = out.log_probs as ort.Tensor
  const encLen = Number((out.encoded_lengths as ort.Tensor).data[0])
  const vocabSize = logProbs.dims[2] ?? tokens.size
  return decode(logProbs, encLen, vocabSize)
}

/** Освобождает сессии (воркер после этого обычно терминируется). */
async function dispose(): Promise<void> {
  const p = preprocessor
  const a = asr
  preprocessor = null
  asr = null
  loadedDir = ''
  try { await a?.release?.() } catch { /* ignore */ }
  try { await p?.release?.() } catch { /* ignore */ }
}

parentPort?.on('message', async (msg: Record<string, unknown>) => {
  const type = msg.type as string
  if (type === 'init') {
    try {
      await load(msg.modelDir as string)
      post({ type: 'ready', reqId: msg.reqId })
    } catch (e) {
      post({ type: 'error', reqId: msg.reqId, message: `Не удалось загрузить GigaAM: ${e instanceof Error ? e.message : String(e)}` })
    }
    return
  }
  if (type === 'transcribe') {
    const reqId = msg.reqId as string
    try {
      const audio = msg.audio as Float32Array
      if (!audio || typeof audio.length !== 'number') throw new Error('Некорректный буфер аудио')
      if (audio.length > 30 * 16000) throw new Error('Фрагмент длиннее 30 с — движок должен резать аудио заранее')
      if (!preprocessor || !asr) await load((msg.modelDir as string) || loadedDir)
      const t0 = Date.now()
      const text = await transcribe(audio)
      console.log('[gigaam-worker] %d samples (%.1fs) → %d chars in %dms', audio.length, audio.length / 16000, text.length, Date.now() - t0)
      post({ type: 'result', reqId, text })
    } catch (e) {
      post({ type: 'error', reqId, message: `Ошибка распознавания GigaAM: ${e instanceof Error ? e.message : String(e)}` })
    }
    return
  }
  if (type === 'dispose') {
    await dispose()
    post({ type: 'disposed', reqId: msg.reqId })
  }
})

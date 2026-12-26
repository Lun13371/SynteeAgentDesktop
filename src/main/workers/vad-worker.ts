/**
 * Silero VAD worker — вероятность речи по кадрам 32 мс (16 кГц).
 *
 * Модель silero_vad.onnx (v6.3, MIT) работает по контракту v5+: на вход
 * подаётся 576 сэмплов = 64 сэмпла контекста + 512 новых, состояние
 * [2, 1, 128] переносится между кадрами, `sr` = 16000. Пробовали кормить
 * ровно 512 — модель выдаёт ~0.03 на речи; с контекстом разделение
 * «тишина/речь» корректное (проверено на записи 11 с).
 *
 * Вся логика сегментации (порог, паузы, pre-roll) живёт в main-процессе
 * (src/core/voice/vad.ts) — воркер отдаёт только вероятности.
 */
import { parentPort } from 'worker_threads'
import * as ort from 'onnxruntime-node'

const FRAME = 512
const CONTEXT = 64

let session: ort.InferenceSession | null = null
let state: ort.Tensor | null = null
let context = new Float32Array(CONTEXT)
let loading: Promise<void> | null = null

function post(msg: Record<string, unknown>): void {
  parentPort?.postMessage(msg)
}

async function ensure(modelPath: string): Promise<void> {
  if (session) return
  if (loading) return loading
  loading = (async () => {
    try {
      session = await ort.InferenceSession.create(modelPath, {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
      })
      state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128])
      context = new Float32Array(CONTEXT)
    } finally {
      loading = null
    }
  })()
  return loading
}

function resetState(): void {
  state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128])
  context = new Float32Array(CONTEXT)
}

async function probability(frame: Float32Array): Promise<number> {
  if (!session || !state) throw new Error('VAD-модель не загружена')
  if (frame.length !== FRAME) throw new Error(`VAD ожидает кадр из ${FRAME} сэмплов, получено ${frame.length}`)
  const input = new Float32Array(FRAME + CONTEXT)
  input.set(context, 0)
  input.set(frame, CONTEXT)
  const out = await session.run({
    input: new ort.Tensor('float32', input, [1, FRAME + CONTEXT]),
    state,
    sr: new ort.Tensor('int64', BigInt64Array.from([16000n]), []),
  })
  const nextState = out.stateN as ort.Tensor
  state = nextState
  // Контекст для следующего кадра — последние 64 сэмпла поданного окна.
  context = input.slice(FRAME, FRAME + CONTEXT)
  return Number((out.output as ort.Tensor).data[0])
}

parentPort?.on('message', async (msg: Record<string, unknown>) => {
  const type = msg.type as string
  if (type === 'init') {
    try {
      await ensure(msg.modelPath as string)
      post({ type: 'ready', reqId: msg.reqId })
    } catch (e) {
      post({ type: 'error', reqId: msg.reqId, message: `Не удалось загрузить Silero VAD: ${e instanceof Error ? e.message : String(e)}` })
    }
    return
  }
  if (type === 'frame') {
    const reqId = msg.reqId as string
    try {
      const prob = await probability(msg.samples as Float32Array)
      post({ type: 'prob', reqId, prob })
    } catch (e) {
      post({ type: 'error', reqId, message: e instanceof Error ? e.message : String(e) })
    }
    return
  }
  if (type === 'reset') {
    resetState()
    post({ type: 'resetDone', reqId: msg.reqId })
  }
})

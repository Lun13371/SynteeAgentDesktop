/**
 * Менеджер моделей голосового ввода: проверка установки, скачивание, удаление.
 *
 * Раскладка на диске:
 *   <modelsRoot>/<modelId>/<file>            — локальные ONNX-модели (GigaAM, VAD)
 *   <transformersCache>/<org>/<repo>/…       — Whisper через transformers.js v4
 *
 * Про transformers v4: FileCache кладёт файлы по ключу `<repo>/<file>`
 * (например `Xenova/whisper-tiny/onnx/encoder_model.onnx`), а НЕ в HF-формат
 * `models--Xenova--whisper-tiny/snapshots/<hash>/`. Старая проверка кэша
 * искала HF-раскладку и всегда отвечала «не скачана» — здесь она исправлена.
 */
import { createHash } from 'crypto'
import { createReadStream } from 'fs'
import { mkdir, open, readdir, rm, rename, stat, unlink } from 'fs/promises'
import { dirname, join } from 'path'
import type { VoiceModelId } from '../../shared/voice'
import { ALL_MODEL_IDS, VOICE_MODELS, type VoiceModelSpec } from './modelCatalog'

export interface VoiceModelPaths {
  /** userData/models/voice */
  modelsRoot: string
  /** userData/transformers-cache */
  transformersCache: string
}

export type ModelProgressFn = (percent: number, message: string) => void

export function modelDir(paths: VoiceModelPaths, id: VoiceModelId): string {
  return join(paths.modelsRoot, id)
}

function whisperDir(paths: VoiceModelPaths, hfRepo: string): string {
  return join(paths.transformersCache, ...hfRepo.split('/'))
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const st = await stat(path)
    return st.isFile()
  } catch {
    return false
  }
}

async function entries(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).map(e => e.name)
  } catch {
    return []
  }
}

/** Установлена ли модель (файлы на месте и нужных размеров). */
export async function isModelInstalled(spec: VoiceModelSpec, paths: VoiceModelPaths): Promise<boolean> {
  if (spec.kind === 'whisper') {
    const repo = spec.hfRepo
    if (!repo) return false
    const dir = whisperDir(paths, repo)
    if (!(await fileExists(join(dir, 'config.json')))) return false
    const onnxFiles = (await entries(join(dir, 'onnx'))).filter(f => f.endsWith('.onnx') || f.endsWith('.onnx_data'))
    if (onnxFiles.length === 0) return false
    // Нужны и encoder, и decoder: одного файла мало для pipeline.
    return onnxFiles.some(f => f.startsWith('encoder')) && onnxFiles.some(f => f.startsWith('decoder'))
  }
  const files = spec.files ?? []
  if (files.length === 0) return false
  const dir = modelDir(paths, spec.id)
  for (const f of files) {
    const p = join(dir, f.name)
    try {
      const st = await stat(p)
      if (!st.isFile()) return false
      if (f.size > 0 && st.size !== f.size) return false
    } catch {
      return false
    }
  }
  return true
}

/** Установлена ли модель VAD (нужна для сегментации и живого режима). */
export async function isVadInstalled(paths: VoiceModelPaths): Promise<boolean> {
  return isModelInstalled(VOICE_MODELS['silero-vad'], paths)
}

export async function listModelStatus(
  paths: VoiceModelPaths,
): Promise<{ id: VoiceModelId; installed: boolean }[]> {
  const out: { id: VoiceModelId; installed: boolean }[] = []
  for (const id of ALL_MODEL_IDS) {
    out.push({ id, installed: await isModelInstalled(VOICE_MODELS[id], paths) })
  }
  return out
}

async function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', d => hash.update(d))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function downloadFile(url: string, dest: string, onBytes: (n: number) => void): Promise<void> {
  const resp = await fetch(url, { redirect: 'follow' })
  if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status} при загрузке ${url}`)
  const total = Number(resp.headers.get('content-length') || 0)
  await mkdir(dirname(dest), { recursive: true })
  const partPath = `${dest}.part`
  const reader = resp.body.getReader()
  let received = 0
  try {
    // Пишем через FileHandle, чтобы не держать 242 МБ в памяти.
    const fh = await open(partPath, 'w')
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value && value.length > 0) {
          await fh.write(value)
          received += value.length
          onBytes(received)
        }
      }
    } finally {
      await fh.close()
    }
    if (total > 0 && received !== total) {
      throw new Error(`Загрузка прервана: получено ${received} из ${total} байт`)
    }
    await rename(partPath, dest)
  } catch (e) {
    try { await unlink(partPath) } catch { /* уже удалён */ }
    throw e
  }
}

/**
 * Скачивает модель (файлы ONNX). Whisper — не сюда: его файлы тянет
 * transformers.js (см. VoiceEngine.downloadModel).
 */
export async function downloadModelFiles(
  spec: VoiceModelSpec,
  paths: VoiceModelPaths,
  onProgress?: ModelProgressFn,
): Promise<void> {
  const files = spec.files ?? []
  if (files.length === 0) throw new Error(`Модель ${spec.id} не поддерживает прямое скачивание`)
  const dir = modelDir(paths, spec.id)
  await mkdir(dir, { recursive: true })
  const totalBytes = files.reduce((a, f) => a + f.size, 0) || 1
  const doneBytes = { value: 0 }
  const report = (): void => {
    onProgress?.(Math.min(100, Math.round((doneBytes.value / totalBytes) * 100)), `Загрузка ${spec.label}…`)
  }

  for (const file of files) {
    const dest = join(dir, file.name)
    // Уже скачан и совпадает по размеру — не тянем заново.
    const existing = await stat(dest).catch(() => null)
    if (existing?.isFile() && (file.size <= 0 || existing.size === file.size)) {
      doneBytes.value += file.size
      report()
      continue
    }
    let lastReport = 0
    await downloadFile(file.url, dest, received => {
      const now = Date.now()
      if (now - lastReport > 150) {
        lastReport = now
        onProgress?.(
          Math.min(99, Math.round(((doneBytes.value + received) / totalBytes) * 100)),
          `Загрузка ${spec.label}…`,
        )
      }
    })
    doneBytes.value += file.size || (await stat(dest)).size
    onProgress?.(Math.min(99, Math.round((doneBytes.value / totalBytes) * 100)), `Загрузка ${spec.label}…`)
  }

  // Проверка целостности по sha256 (если он задан в каталоге).
  onProgress?.(99, `Проверка ${spec.label}…`)
  for (const file of files) {
    if (!file.sha256) continue
    const actual = await sha256File(join(dir, file.name))
    if (actual !== file.sha256) {
      await rm(dir, { recursive: true, force: true })
      throw new Error(`Файл ${file.name} повреждён (sha256 не совпал). Модель удалена, попробуйте скачать снова.`)
    }
  }
  onProgress?.(100, `Модель ${spec.label} готова`)
}

/** Удаляет файлы модели с диска. */
export async function removeModelFiles(spec: VoiceModelSpec, paths: VoiceModelPaths): Promise<void> {
  if (spec.kind === 'whisper') {
    if (spec.hfRepo) await rm(whisperDir(paths, spec.hfRepo), { recursive: true, force: true })
    return
  }
  await rm(modelDir(paths, spec.id), { recursive: true, force: true })
}

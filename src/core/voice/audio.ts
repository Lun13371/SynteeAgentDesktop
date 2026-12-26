/**
 * Аудио-утилиты движка (без Electron и DOM): конвертация PCM, WAV, замеры.
 *
 * Внутренний формат всего движка — mono Float32Array с частотой 16 кГц
 * (его ждут GigaAM, Whisper и Silero VAD). API-провайдеры получают WAV,
 * собранный здесь же.
 */
import { VOICE_SAMPLE_RATE } from '../../shared/voice'
import { resampleLinear, rms } from '../../shared/voiceAudio'

export { resampleLinear, rms }

/** Склеивает куски PCM в один буфер. */
export function concatPcm(chunks: Float32Array[]): Float32Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Float32Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

export function peakAbs(pcm: Float32Array): number {
  let m = 0
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i])
    if (a > m) m = a
  }
  return m
}

/**
 * Собирает WAV (PCM16, mono) из Float32 PCM. Частота по умолчанию 16 кГц —
 * именно её просят STT-эндпоинты, а Groq сам даунсэмплит при необходимости.
 */
export function encodeWav(pcm: Float32Array, sampleRate: number = VOICE_SAMPLE_RATE): Uint8Array {
  const dataBytes = pcm.length * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const writeStr = (offset: number, s: string): void => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true) // размер fmt-чанка
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byteRate
  view.setUint16(32, 2, true) // blockAlign
  view.setUint16(34, 16, true) // bitsPerSample
  writeStr(36, 'data')
  view.setUint32(40, dataBytes, true)
  let offset = 44
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }
  return new Uint8Array(buffer)
}

/** Длительность PCM в секундах. */
export function pcmDurationSec(pcm: Float32Array, sampleRate: number = VOICE_SAMPLE_RATE): number {
  return pcm.length / sampleRate
}

/**
 * Растущий буфер PCM: куски складываются без перекопирования всего аудио,
 * а выборки берутся по абсолютным номерам сэмплов. Нужен живой сессии:
 * VAD читает кадры с текущей позиции, финализация — произвольный сегмент.
 */
export class SampleBuffer {
  private pieces: Float32Array[] = []
  private offsets: number[] = []
  private total = 0

  get length(): number {
    return this.total
  }

  push(chunk: Float32Array): void {
    if (chunk.length === 0) return
    this.pieces.push(chunk)
    this.offsets.push(this.total)
    this.total += chunk.length
  }

  /** Копия диапазона [start, end) в отсчётах буфера. */
  slice(start: number, end: number): Float32Array {
    const from = Math.max(0, Math.min(start, this.total))
    const to = Math.max(from, Math.min(end, this.total))
    const out = new Float32Array(to - from)
    if (out.length === 0) return out
    // Бинарный поиск куска, в который попадает `from`.
    let lo = 0
    let hi = this.offsets.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.offsets[mid] <= from) lo = mid
      else hi = mid - 1
    }
    let written = 0
    for (let i = lo; i < this.pieces.length && written < out.length; i++) {
      const piece = this.pieces[i]
      const pieceStart = this.offsets[i]
      const pieceEnd = pieceStart + piece.length
      if (pieceEnd <= from) continue
      const copyFrom = Math.max(0, from - pieceStart)
      const copyTo = Math.min(piece.length, to - pieceStart)
      if (copyTo <= copyFrom) continue
      out.set(piece.subarray(copyFrom, copyTo), written)
      written += copyTo - copyFrom
    }
    return out
  }
}


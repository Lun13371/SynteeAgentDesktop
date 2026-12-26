/**
 * Мелкие аудио-функции, нужные и main-движку, и renderer-захвату.
 * (Держим отдельно от voice.ts, чтобы контракт настроек/событий оставался
 * только типами и константами.)
 */

/** Линейный ресемплинг — достаточно для речи, без зависимостей. */
export function resampleLinear(pcm: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || pcm.length === 0) return pcm
  const ratio = toRate / fromRate
  const outLen = Math.max(1, Math.floor(pcm.length * ratio))
  const out = new Float32Array(outLen)
  for (let i = 0; i < outLen; i++) {
    const pos = i / ratio
    const i0 = Math.floor(pos)
    const i1 = Math.min(i0 + 1, pcm.length - 1)
    const frac = pos - i0
    out[i] = pcm[i0] * (1 - frac) + pcm[i1] * frac
  }
  return out
}

/** Среднеквадратичная амплитуда (0…1). */
export function rms(pcm: Float32Array): number {
  if (pcm.length === 0) return 0
  let sum = 0
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i]
  return Math.sqrt(sum / pcm.length)
}

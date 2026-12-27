/**
 * Захват микрофона в PCM 16 кГц mono для голосового движка.
 *
 * Раньше запись шла через MediaRecorder (webm/opus), а потом декодировалась
 * обратно в PCM: лишний кодек, задержка и потери качества. Теперь звук
 * берётся напрямую из WebAudio: getUserMedia → AudioContext(16 кГц) →
 * ScriptProcessorNode (128 мс чанки) → Float32Array.
 *
 * Почему ScriptProcessor, а не AudioWorklet: worklet-модуль грузится скриптом,
 * а CSP приложения разрешает только 'self' (без blob:), поэтому модуль
 * пришлось бы кладывать отдельным файлом. ScriptProcessor в Electron работает
 * и полностью покрывает задачу — речь не требует меньшей задержки чанка.
 */
import { resampleLinear, rms } from '@shared/voiceAudio'

export interface PcmCaptureOptions {
  /** Чанк PCM 16 кГц mono + уровень (0…1) для индикатора. */
  onChunk: (pcm: Float32Array, level: number) => void
  /** Размер чанка в сэмплах 16 кГц (по умолчанию 2048 ≈ 128 мс). */
  chunkSamples?: number
}

export interface PcmCapture {
  /** Частота, с которой реально работает AudioContext (может быть не 16 кГц). */
  readonly sourceRate: number
  stop(): Promise<void>
}

export async function startPcmCapture(opts: PcmCaptureOptions): Promise<PcmCapture> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Браузер не поддерживает доступ к микрофону')
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  })

  const AC: typeof AudioContext =
    window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  let ctx: AudioContext
  try {
    ctx = new AC({ sampleRate: 16000 })
  } catch {
    ctx = new AC()
  }
  if (ctx.state === 'suspended') {
    try { await ctx.resume() } catch { /* Chrome разрешит после первого жеста */ }
  }

  const sourceRate = ctx.sampleRate
  const chunkTarget = opts.chunkSamples ?? 2048
  const source = ctx.createMediaStreamSource(stream)
  // 2048 кадров — ~128 мс при 16 кГц; при другой частоте просто чаще колбэк.
  const processor = ctx.createScriptProcessor(2048, 1, 1)
  const silence = ctx.createGain()
  silence.gain.value = 0 // чтобы микрофон не уходил в колонки

  let carry = new Float32Array(0)
  let stopped = false

  processor.onaudioprocess = (ev) => {
    if (stopped) return
    const input = ev.inputBuffer.getChannelData(0)
    // inputBuffer валиден только внутри колбэка — копируем.
    const pcm = resampleLinear(new Float32Array(input), sourceRate, 16000)
    if (pcm.length === 0) return
    const merged = new Float32Array(carry.length + pcm.length)
    merged.set(carry, 0)
    merged.set(pcm, carry.length)
    let offset = 0
    while (merged.length - offset >= chunkTarget) {
      const chunk = merged.slice(offset, offset + chunkTarget)
      offset += chunkTarget
      opts.onChunk(chunk, Math.min(1, rms(chunk) * 4))
    }
    carry = merged.slice(offset)
  }

  source.connect(processor)
  processor.connect(silence)
  silence.connect(ctx.destination)

  return {
    sourceRate,
    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      try { processor.disconnect() } catch { /* ignore */ }
      try { source.disconnect() } catch { /* ignore */ }
      try { silence.disconnect() } catch { /* ignore */ }
      // Хвост, который не набрал полный чанк, тоже отдаём — иначе теряется
      // последний слог короткой диктовки.
      if (carry.length > 0) {
        opts.onChunk(carry, Math.min(1, rms(carry) * 4))
        carry = new Float32Array(0)
      }
      stream.getTracks().forEach(t => t.stop())
      try { await ctx.close() } catch { /* ignore */ }
    },
  }
}

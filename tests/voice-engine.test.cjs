/* global require, __dirname, console */
/* eslint-disable @typescript-eslint/no-require-imports -- Тесты грузят TS-исходники через typescript.transpileModule, как остальные тесты проекта. */
/**
 * Юнит-тесты голосового движка (src/core/voice).
 *
 * Проверяется чистая логика без Electron/ONNX:
 *  - детектор речи (VoiceActivitySegmenter) — сегменты по вероятностям VAD;
 *  - живая сессия (VoiceStreamSession) — partial/final, склейка итога;
 *  - постобработка текста, миграция настроек, разбор URL STT-сервера;
 *  - разбиение длинного аудио, буфер сэмплов, проверка установки моделей.
 *
 * Реальные модели (GigaAM/Silero) здесь не запускаются — они проверяются
 * отдельным e2e-харнессом (см. отчёт).
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ts = require('typescript')

const ROOT = path.join(__dirname, '..')

// ── Мини-загрузчик TS-модулей (CommonJS через typescript) ──────────────────
const moduleCache = new Map()
function loadTs(relPath) {
  const abs = path.resolve(ROOT, relPath)
  const cached = moduleCache.get(abs)
  if (cached) return cached.exports
  const mod = { exports: {} }
  moduleCache.set(abs, mod)
  const source = fs.readFileSync(abs, 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText
  const localRequire = (name) => {
    if (!name.startsWith('.')) return require(name)
    const base = path.resolve(path.dirname(abs), name)
    for (const candidate of [base + '.ts', path.join(base, 'index.ts'), base]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return loadTs(candidate)
    }
    throw new Error(`Не найден модуль ${name} (из ${relPath})`)
  }
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', code)
  fn(mod.exports, localRequire, mod, abs, path.dirname(abs))
  return mod.exports
}

const voiceShared = loadTs('src/shared/voice.ts')
const textMod = loadTs('src/shared/voiceText.ts')
const audioMod = loadTs('src/core/voice/audio.ts')
const vadMod = loadTs('src/core/voice/vad.ts')
const streamMod = loadTs('src/core/voice/VoiceStreamSession.ts')
const partialMod = loadTs('src/shared/voicePartial.ts')
const settingsMod = loadTs('src/core/voice/settings.ts')
const apiMod = loadTs('src/core/voice/providers/apiProvider.ts')
const catalogMod = loadTs('src/core/voice/modelCatalog.ts')
const managerMod = loadTs('src/core/voice/modelManager.ts')
const engineMod = loadTs('src/core/voice/VoiceEngine.ts')

const { VAD_FRAME_SAMPLES } = voiceShared

// ── Текст ───────────────────────────────────────────────────────────────────
test('normalizeTranscript: пробелы, пунктуация, служебные токены', () => {
  const { normalizeTranscript } = textMod
  assert.equal(normalizeTranscript('  Привет ,,   мир  '), 'Привет, мир')
  assert.equal(normalizeTranscript('<|ru|>Привет <blk>мир'), 'Привет мир')
  assert.equal(normalizeTranscript('<|ru|>Привет   мир', 'verbatim'), 'Привет мир')
  assert.equal(normalizeTranscript('Привет , мир .'), 'Привет, мир.')
  assert.equal(normalizeTranscript(''), '')
  assert.equal(normalizeTranscript('Текст [музыка] далее'), 'Текст далее')
  // Шумовые пометки убираем, обычные скобки с текстом — нет.
  assert.equal(normalizeTranscript('Привет (смех) мир'), 'Привет мир')
  assert.equal(normalizeTranscript('(Music) Привет'), 'Привет')
  assert.equal(normalizeTranscript('Смотри (см. выше)'), 'Смотри (см. выше)')
})

test('collapseRepeats: зацикливание Whisper схлопывается', () => {
  const { normalizeTranscript } = textMod
  const repeated = 'да ' + 'да '.repeat(9)
  assert.equal(normalizeTranscript(repeated), 'да')
  // Два-три повтора — естественная речь, не трогаем.
  assert.equal(normalizeTranscript('да да да'), 'да да да')
})

test('guardHallucination: режет текст длиннее 50 симв./с', () => {
  const { guardHallucination } = textMod
  const long = 'а'.repeat(500)
  const r = guardHallucination(long, 5)
  assert.equal(r.truncated, true)
  assert.ok(r.text.length <= 250)
  assert.equal(guardHallucination('коротко', 5).truncated, false)
})

test('insertIntoDraft и joinSegments', () => {
  const { insertIntoDraft, joinSegments } = textMod
  assert.equal(insertIntoDraft('', 'привет'), 'привет')
  assert.equal(insertIntoDraft('Привет', 'мир'), 'Привет мир')
  assert.equal(insertIntoDraft('Привет ', 'мир'), 'Привет мир')
  assert.equal(insertIntoDraft('Строка\n', 'мир'), 'Строка\nмир')
  assert.equal(insertIntoDraft('Привет', '   '), 'Привет')
  assert.equal(joinSegments(['Первое ,', 'второе', '  ']), 'Первое, второе')
})

// ── Буфер сэмплов ───────────────────────────────────────────────────────────
test('SampleBuffer:slice по произвольным диапазонам', () => {
  const { SampleBuffer } = audioMod
  const buf = new SampleBuffer()
  buf.push(Float32Array.from([1, 2, 3]))
  buf.push(Float32Array.from([4, 5]))
  buf.push(Float32Array.from([6, 7, 8, 9]))
  assert.equal(buf.length, 9)
  assert.deepEqual([...buf.slice(0, 9)], [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual([...buf.slice(2, 6)], [3, 4, 5, 6])
  assert.deepEqual([...buf.slice(4, 5)], [5])
  assert.deepEqual([...buf.slice(5, 9)], [6, 7, 8, 9])
  assert.deepEqual([...buf.slice(7, 100)], [8, 9]) // за пределами — обрезается
  assert.deepEqual([...buf.slice(20, 30)], [])
  assert.deepEqual([...buf.slice(5, 5)], [])
})

// ── VAD-сегментер ───────────────────────────────────────────────────────────
test('VoiceActivitySegmenter: тишина не даёт сегментов', () => {
  const { VoiceActivitySegmenter } = vadMod
  const seg = new VoiceActivitySegmenter()
  const events = seg.push(new Array(100).fill(0.01), 0)
  assert.deepEqual(events, [])
  assert.equal(seg.isSpeaking, false)
  assert.deepEqual(seg.flush(100 * VAD_FRAME_SAMPLES), [])
})

test('VoiceActivitySegmenter: фраза + пауза → один сегмент с pre-roll', () => {
  const { VoiceActivitySegmenter } = vadMod
  const seg = new VoiceActivitySegmenter({ minSilenceMs: 450, preRollMs: 250 })
  const frameMs = 32
  const speechFrames = 30 // 960 мс речи
  const silenceFrames = 20 // 640 мс тишины (> 450 мс)
  const probs = [...new Array(speechFrames).fill(0.9), ...new Array(silenceFrames).fill(0.05)]
  const events = seg.push(probs, 0)
  const start = events.find(e => e.type === 'speech-start')
  const end = events.find(e => e.type === 'speech-end')
  assert.ok(start, 'должен быть speech-start')
  assert.ok(end, 'должен быть speech-end')
  assert.equal(end.segment.start, 0) // pre-roll обрезан началом записи
  assert.equal(end.segment.end, speechFrames * VAD_FRAME_SAMPLES)
  assert.ok(frameMs * speechFrames >= 900)
  assert.equal(seg.isSpeaking, false)
})

test('VoiceActivitySegmenter: pre-roll не уходит в отрицательные отсчёты', () => {
  const { VoiceActivitySegmenter } = vadMod
  const seg = new VoiceActivitySegmenter({ preRollMs: 250 })
  const firstFrameSample = 20 * VAD_FRAME_SAMPLES // речь началась на 20-м кадре
  const probs = [...new Array(20).fill(0.01), ...new Array(10).fill(0.9)]
  const events = seg.push(probs, 0)
  const start = events.find(e => e.type === 'speech-start')
  assert.ok(start)
  assert.equal(start.sample, firstFrameSample - 4000) // 250 мс = 4000 сэмплов
})

test('VoiceActivitySegmenter: короткий шум (< minSpeechMs) не становится сегментом', () => {
  const { VoiceActivitySegmenter } = vadMod
  const seg = new VoiceActivitySegmenter({ minSpeechMs: 160, minSilenceMs: 200 })
  // 2 кадра речи = 64 мс, затем тишина
  const probs = [...new Array(2).fill(0.9), ...new Array(20).fill(0.01)]
  const events = seg.push(probs, 0)
  assert.ok(events.some(e => e.type === 'speech-start'))
  assert.equal(events.some(e => e.type === 'speech-end'), false)
})

test('VoiceActivitySegmenter: длинная речь режется по maxSegmentMs', () => {
  const { VoiceActivitySegmenter } = vadMod
  const seg = new VoiceActivitySegmenter({ maxSegmentMs: 5000, minSilenceMs: 1000 })
  const frames = Math.ceil(12000 / 32) // 12 с непрерывной речи
  const events = seg.push(new Array(frames).fill(0.95), 0)
  const cuts = events.filter(e => e.type === 'segment-max')
  assert.equal(cuts.length, 2)
  assert.ok(cuts[0].segment.end - cuts[0].segment.start >= 5000 * 16)
  assert.equal(seg.isSpeaking, true)
})

test('VoiceActivitySegmenter: flush закрывает незакрытую речь', () => {
  const { VoiceActivitySegmenter } = vadMod
  const seg = new VoiceActivitySegmenter()
  seg.push(new Array(20).fill(0.9), 0)
  const out = seg.flush(20 * VAD_FRAME_SAMPLES)
  assert.equal(out.length, 1)
  assert.equal(out[0].type, 'speech-end')
  assert.equal(out[0].segment.end, 20 * VAD_FRAME_SAMPLES)
  assert.equal(seg.isSpeaking, false)
})

// ── Живая сессия ────────────────────────────────────────────────────────────
function makeAudio(seconds, amplitude = 0.1) {
  const out = new Float32Array(Math.round(seconds * 16000))
  out.fill(amplitude)
  return out
}

test('VoiceStreamSession: partial и final, итог только из final', async () => {
  const { VoiceStreamSession } = streamMod
  // Сценарий речи по кадрам: [тишина 0.5с] [речь 1.3с] [тишина 0.7с] [речь 0.8с] [тишина 0.6с]
  const frameProbs = []
  const pushFrames = (n, p) => { for (let i = 0; i < n; i++) frameProbs.push(p) }
  pushFrames(16, 0.02)
  pushFrames(40, 0.93)
  pushFrames(22, 0.02)
  pushFrames(26, 0.91)
  pushFrames(20, 0.02)

  let frameIndex = 0
  const fakeVad = {
    async process(frame) {
      assert.equal(frame.length, VAD_FRAME_SAMPLES)
      const p = frameProbs[frameIndex] ?? 0.02
      frameIndex++
      return p
    },
  }

  const events = []
  const calls = []
  const session = new VoiceStreamSession({
    vad: fakeVad,
    emit: e => events.push(e),
    live: true,
    allowPartial: true,
    partialIntervalMs: 0, // в тесте хотим partial на каждом проходе
    transcribe: async (pcm, kind) => {
      calls.push({ kind, samples: pcm.length })
      return kind === 'partial' ? 'ПРЕВЬЮ' : `сегмент-${calls.filter(c => c.kind === 'final').length}`
    },
  })

  const audio = makeAudio(6)
  const chunk = 2048
  for (let i = 0; i < audio.length; i += chunk) {
    session.push(audio.subarray(i, Math.min(i + chunk, audio.length)))
    await new Promise(r => setTimeout(r, 0))
  }
  await new Promise(r => setTimeout(r, 30))
  const text = await session.stop()

  const finals = events.filter(e => e.type === 'final').map(e => e.text)
  const partials = events.filter(e => e.type === 'partial' && e.text).map(e => e.text)
  assert.deepEqual(finals, ['сегмент-1', 'сегмент-2'])
  assert.ok(partials.length >= 1, 'должен быть хотя бы один partial')
  assert.ok(partials.every(p => p === 'ПРЕВЬЮ'))
  assert.equal(text, 'сегмент-1 сегмент-2')
  assert.ok(!text.includes('ПРЕВЬЮ'), 'предпросмотр не попадает в итог')
  assert.ok(events.some(e => e.type === 'speech' && e.active === true))
  assert.ok(events.some(e => e.type === 'speech' && e.active === false))
  assert.ok(events.some(e => e.type === 'level'))
  assert.ok(calls.every(c => c.kind === 'partial' || c.kind === 'final'))
})

test('VoiceStreamSession без VAD: копит аудио и распознаёт одним куском', async () => {
  const { VoiceStreamSession } = streamMod
  const events = []
  const calls = []
  const session = new VoiceStreamSession({
    vad: null,
    emit: e => events.push(e),
    live: true,
    allowPartial: true,
    transcribe: async (pcm, kind) => {
      calls.push({ kind, samples: pcm.length })
      return 'целиком'
    },
  })
  const audio = makeAudio(2)
  for (let i = 0; i < audio.length; i += 2048) session.push(audio.subarray(i, Math.min(i + 2048, audio.length)))
  const text = await session.stop()
  assert.equal(text, 'целиком')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'final')
  assert.equal(calls[0].samples, audio.length)
  assert.equal(events.filter(e => e.type === 'final').length, 1)
})

test('VoiceStreamSession: cancel не отдаёт текст и не шлёт final', async () => {
  const { VoiceStreamSession } = streamMod
  const events = []
  const session = new VoiceStreamSession({
    vad: null,
    emit: e => events.push(e),
    live: false,
    allowPartial: false,
    transcribe: async () => 'не должно попасть',
  })
  const audio = makeAudio(1)
  session.push(audio)
  session.cancel()
  const text = await session.stop()
  assert.equal(text, '')
  assert.equal(events.some(e => e.type === 'final'), false)
})

test('VoiceStreamSession: ошибка распознавания отдаётся событием error, сессия живёт', async () => {
  const { VoiceStreamSession } = streamMod
  const events = []
  let n = 0
  const session = new VoiceStreamSession({
    vad: null,
    emit: e => events.push(e),
    live: false,
    allowPartial: false,
    transcribe: async () => {
      n++
      throw new Error('сервер недоступен')
    },
  })
  session.push(makeAudio(1))
  await session.stop()
  assert.equal(n, 1)
  assert.ok(events.some(e => e.type === 'error' && e.message === 'сервер недоступен'))
})

// ── Инкрементальный предпросмотр длинной речи ───────────────────────────────
// Раньше каждый partial пересчитывал до 12 с сегмента целиком: начало фразы
// выпадало, а тяжёлый инференс тормозил финалы. Теперь длинный сегмент
// режется на зафиксированные куски, и текст только растёт.
test('VoiceStreamSession: длинная речь инкрементальна — начало не пересчитывается и не теряется', async () => {
  const { VoiceStreamSession } = streamMod
  const events = []
  const partialCalls = []
  let wordSeq = 0
  const fakeVad = { async process() { return 0.95 } } // непрерывная речь
  const session = new VoiceStreamSession({
    vad: fakeVad,
    emit: e => events.push(e),
    live: true,
    allowPartial: true,
    partialIntervalMs: 0,
    maxPartialSec: 2, // окно хвоста 2 с
    minPartialMs: 300,
    transcribe: async (pcm, kind) => {
      if (kind === 'partial') partialCalls.push(pcm.length)
      // Реалистичный мок: текст пропорционален длине поданного фрагмента
      // (уникальные слова — чтобы не сработала чистка повторов).
      const words = Math.max(1, Math.round(pcm.length / 16000))
      return Array.from({ length: words }, (_, i) => `w${wordSeq++}${i}`).join(' ')
    },
  })

  // 14 секунд непрерывной речи: сегмент длиннее окна хвоста.
  const audio = makeAudio(14)
  for (let i = 0; i < audio.length; i += 2048) {
    session.push(audio.subarray(i, Math.min(i + 2048, audio.length)))
    await new Promise(r => setTimeout(r, 0))
  }
  await new Promise(r => setTimeout(r, 60))

  const shown = events.filter(e => e.type === 'partial' && e.text).map(e => e.text)
  assert.ok(shown.length >= 2, 'должно быть несколько предпросмотров')
  // Текст предпросмотра только растёт: зафиксированные куски не пересчитываются,
  // поэтому длина (в словах) не уменьшается от обновления к обновлению.
  let prevWords = 0
  for (const text of shown) {
    const words = text.split(/\s+/).filter(Boolean).length
    assert.ok(
      words >= prevWords,
      `предпросмотр не должен укорачиваться: "${shown.join(' → ')}"`,
    )
    prevWords = words
  }
  // Инкрементальность по объёму: один вызов предпросмотра никогда не получает
  // сегмент целиком — только зафиксированный блок (≤ половины окна) или хвост
  // (≤ полного окна). Раньше на длинной речи сюда уходило до 12 с аудио.
  const maxCall = Math.max(...partialCalls)
  assert.ok(
    maxCall <= (2 + 1 + 0.1) * 16000,
    `один вызов предпросмотра не должен считать весь сегмент: максимум ${(maxCall / 16000).toFixed(1)} с`,
  )
  await session.stop()
})

test('VoiceStreamSession: закрытый сегмент не перетирается устаревшим partial', async () => {
  const { VoiceStreamSession } = streamMod
  const events = []
  const frameProbs = []
  const pushFrames = (n, p) => { for (let i = 0; i < n; i++) frameProbs.push(p) }
  pushFrames(20, 0.02)
  pushFrames(40, 0.95) // речь
  pushFrames(25, 0.02) // пауза → speech-end
  pushFrames(40, 0.95) // новая фраза
  pushFrames(20, 0.02)
  let frameIndex = 0
  const fakeVad = { async process() { return frameProbs[frameIndex++] ?? 0.02 } }

  let releaseSlow
  const slowPartial = new Promise(resolve => { releaseSlow = resolve })
  const session = new VoiceStreamSession({
    vad: fakeVad,
    emit: e => events.push(e),
    live: true,
    allowPartial: true,
    partialIntervalMs: 0,
    minPartialMs: 300,
    transcribe: async (pcm, kind) => {
      if (kind === 'partial') { await slowPartial; return 'устаревший кусок' }
      return 'финал'
    },
  })

  const audio = makeAudio(5)
  for (let i = 0; i < audio.length; i += 2048) {
    session.push(audio.subarray(i, Math.min(i + 2048, audio.length)))
    await new Promise(r => setTimeout(r, 0))
  }
  releaseSlow() // медленный partial вернулся уже после закрытия сегмента
  await new Promise(r => setTimeout(r, 40))

  const partialTexts = events.filter(e => e.type === 'partial' && e.text).map(e => e.text)
  assert.ok(
    !partialTexts.includes('устаревший кусок'),
    'результат partial, вернувшийся после закрытия сегмента, не должен попадать в UI',
  )
  await session.stop()
})

// ── Стабилизация предпросмотра ──────────────────────────────────────────────
// Правила PartialStabilizer: рост фразы и уточнение хвоста видны сразу,
// «откат» назад игнорируется, радикально другая строка принимается только
// после подтверждения повтором — иначе в поле мелькала каша.
test('PartialStabilizer: рост и уточнение хвоста принимаются сразу', () => {
  const { PartialStabilizer } = partialMod
  const s = new PartialStabilizer()
  assert.equal(s.push('я хочу'), 'я хочу')
  assert.equal(s.push('я хочу сделать'), 'я хочу сделать')
  assert.equal(s.push('я хочу сделать голосовой ввод'), 'я хочу сделать голосовой ввод')
  // Тот же звук, распознанный иначе в середине: меняется только один хвостовой
  // сегмент, фраза целиком не переписывается скачком назад.
  assert.equal(s.push('я хочу сделать голосовой ввод.'), 'я хочу сделать голосовой ввод.')
})

test('PartialStabilizer: откат назад и пустая строка не стирают текст', () => {
  const { PartialStabilizer } = partialMod
  const s = new PartialStabilizer()
  s.push('я хочу сделать голосовой ввод')
  assert.equal(s.push('я хочу'), 'я хочу сделать голосовой ввод')
  assert.equal(s.push(''), 'я хочу сделать голосовой ввод')
  assert.equal(s.push('   '), 'я хочу сделать голосовой ввод')
})

test('PartialStabilizer: радикально другая строка ждёт подтверждения', () => {
  const { PartialStabilizer } = partialMod
  const s = new PartialStabilizer()
  s.push('я хочу сделать голосовой ввод')
  const other = 'совсем другой текст без совпадений'
  assert.equal(s.push(other), 'я хочу сделать голосовой ввод')
  assert.equal(s.push(other), other)
  s.reset()
  assert.equal(s.text, '')
})


// ── Настройки ───────────────────────────────────────────────────────────────
// ── Прогресс → индикаторы (регрессия «висящего бейджа») ───────────────────
test('describeVoiceProgress: 100 % любой стадии выключает индикатор загрузки', () => {
  const { describeVoiceProgress } = voiceShared

  // Именно этот случай давал вечный бейдж «GigaAM готова»: живая сессия
  // распознаёт молча, события done не будет — гаснуть должно по 100 %.
  assert.deepEqual(describeVoiceProgress({ stage: 'load', progress: 100 }), { modelLoading: false, clearAfterMs: 600 })
  assert.deepEqual(describeVoiceProgress({ stage: 'download', progress: 100 }), { modelLoading: false, clearAfterMs: 600 })
  assert.deepEqual(describeVoiceProgress({ stage: 'verify', progress: 100 }), { modelLoading: false, clearAfterMs: 600 })

  // А в процессе загрузки индикатор включён.
  assert.deepEqual(describeVoiceProgress({ stage: 'load', progress: 10 }), { modelLoading: true, clearAfterMs: null })
  assert.equal(describeVoiceProgress({ stage: 'download', progress: 42 }).modelLoading, true)

  // Финальные стадии всегда выключают индикатор.
  assert.equal(describeVoiceProgress({ stage: 'transcribe' }).modelLoading, false)
  assert.equal(describeVoiceProgress({ stage: 'done' }).modelLoading, false)
  assert.equal(describeVoiceProgress({ stage: 'error' }).modelLoading, false)

  // Неизвестная стадия не трогает индикатор (но сообщение всё равно погаснет).
  assert.equal(describeVoiceProgress({ stage: 'weird' }).modelLoading, null)
})

test('resolveVoiceSettings: дефолты и миграция легаси-ключей', () => {
  const { resolveVoiceSettings } = settingsMod

  const def = resolveVoiceSettings({})
  assert.equal(def.provider, 'local')
  assert.equal(def.modelId, 'gigaam-v4-ctc-int8')
  assert.equal(def.language, 'ru')
  assert.equal(def.live, true)
  assert.equal(def.vadEnabled, true)
  assert.equal(def.autoStopMs, 0)
  assert.equal(def.textMode, 'clean')
  assert.equal(def.api, null)

  // Старый конфиг: sttProvider=local + sttModelSize=tiny → whisper-tiny.
  const legacy = resolveVoiceSettings({ sttProvider: 'local', sttModelSize: 'tiny' })
  assert.equal(legacy.modelId, 'whisper-tiny')
  const legacyBase = resolveVoiceSettings({ sttProvider: 'local', sttModelSize: 'base' })
  assert.equal(legacyBase.modelId, 'whisper-base')

  // Новый ключ важнее легаси.
  const modern = resolveVoiceSettings({ sttLocalModel: 'gigaam-v4-ctc-int8', sttModelSize: 'tiny' })
  assert.equal(modern.modelId, 'gigaam-v4-ctc-int8')

  // sttModel (роль ИИ) не должен влиять на голосовой ввод.
  const roleModel = resolveVoiceSettings({ sttModel: 'gemini-3-flash' })
  assert.equal(roleModel.modelId, 'gigaam-v4-ctc-int8')
})

test('resolveVoiceSettings: провайдеры groq и api', () => {
  const { resolveVoiceSettings } = settingsMod

  const groq = resolveVoiceSettings({ sttProvider: 'groq', groqApiKey: 'gsk_test', sttLanguage: 'en' })
  assert.equal(groq.provider, 'groq')
  assert.equal(groq.api.endpoint, 'https://api.groq.com/openai/v1/audio/transcriptions')
  assert.equal(groq.api.model, 'whisper-large-v3')
  assert.equal(groq.api.language, 'en')

  const groqCustomModel = resolveVoiceSettings({ sttProvider: 'groq', groqApiKey: 'k', sttApiModel: 'whisper-large-v3-turbo' })
  assert.equal(groqCustomModel.api.model, 'whisper-large-v3-turbo')

  const custom = resolveVoiceSettings({
    sttProvider: 'api',
    sttApiBaseUrl: 'https://stt.example.com/v1',
    sttApiKey: 'sk-x',
    sttApiModel: 'gigaam-v3',
  })
  assert.equal(custom.provider, 'api')
  assert.equal(custom.api.endpoint, 'https://stt.example.com/v1/audio/transcriptions')
  assert.equal(custom.api.model, 'gigaam-v3')
  assert.equal(custom.api.language, 'ru')

  // 'auto' язык не отправляется как language.
  const auto = resolveVoiceSettings({ sttProvider: 'groq', sttLanguage: 'auto' })
  assert.equal(auto.language, 'auto')
  assert.equal(auto.api.language, undefined)

  // Неизвестный провайдер → local.
  assert.equal(resolveVoiceSettings({ sttProvider: 'weird' }).provider, 'local')
})

test('resolveApiEndpoint: формы базового URL', () => {
  const { resolveApiEndpoint } = apiMod
  assert.equal(resolveApiEndpoint(' https://x.com/v1/ '), 'https://x.com/v1/audio/transcriptions')
  assert.equal(resolveApiEndpoint('https://x.com/openai/v1'), 'https://x.com/openai/v1/audio/transcriptions')
  assert.equal(resolveApiEndpoint('https://x.com'), 'https://x.com/v1/audio/transcriptions')
  assert.equal(
    resolveApiEndpoint('https://x.com/v1/audio/transcriptions'),
    'https://x.com/v1/audio/transcriptions',
  )
  assert.equal(resolveApiEndpoint('   '), '')
})

test('resolveVoiceSettings: стоп-пауза и режим текста', () => {
  const { resolveVoiceSettings } = settingsMod
  const s = resolveVoiceSettings({ sttAutoStopMs: 1500, sttTextMode: 'verbatim', sttLive: false, sttVad: false })
  assert.equal(s.autoStopMs, 1500)
  assert.equal(s.textMode, 'verbatim')
  assert.equal(s.live, false)
  assert.equal(s.vadEnabled, false)
  assert.equal(resolveVoiceSettings({ sttAutoStopMs: -5 }).autoStopMs, 0)
})

// ── Длинное аудио ───────────────────────────────────────────────────────────
test('splitLongAudio: короткое не трогает, длинное режет ≤ 24 с', () => {
  const { splitLongAudio } = engineMod
  const short = makeAudio(5)
  const shortChunks = splitLongAudio(short)
  assert.equal(shortChunks.length, 1)
  assert.equal(shortChunks[0], short)

  const long = makeAudio(60)
  const chunks = splitLongAudio(long)
  assert.ok(chunks.length >= 3)
  let total = 0
  for (const c of chunks) {
    assert.ok(c.length <= 24 * 16000, `кусок ${c.length} сэмплов длиннее 24 с`)
    total += c.length
  }
  assert.equal(total, long.length)
})

test('splitLongAudio: режет по тихому участку', () => {
  const { splitLongAudio } = engineMod
  const audio = makeAudio(30, 0.2)
  // Вырезаем «паузу» на 20-й секунде.
  for (let i = 20 * 16000; i < 20 * 16000 + 1600; i++) audio[i] = 0
  const chunks = splitLongAudio(audio)
  assert.equal(chunks.length, 2)
  assert.ok(Math.abs(chunks[0].length - 20 * 16000) < 800, `разрез на ${chunks[0].length / 16000}с`)
})

test('VoiceEngine.createStream: скачивает и прогревает до старта только выбранную модель', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-models-'))
  try {
    const events = []
    const downloaded = []
    const warmed = []
      const gigaProto = loadTs('src/core/voice/providers/gigaamProvider.ts').GigaAmProvider.prototype
      const whisperProto = loadTs('src/core/voice/providers/whisperProvider.ts').WhisperProvider.prototype
      const orig = {
        gigaWarmup: gigaProto.warmup,
        gigaDispose: gigaProto.dispose,
        wWarmup: whisperProto.ensureLoaded,
        wDispose: whisperProto.dispose,
      }
      const engine = new engineMod.VoiceEngine({
        readSettings: () => ({ sttProvider: 'local', sttLocalModel: 'whisper-tiny', sttVad: false }),
        paths: { modelsRoot: path.join(tmp, 'models'), transformersCache: path.join(tmp, 'cache') },
        workerDir: tmp,
        onProgress: (e) => events.push(e),
      })
      try {
        // На диске нет ни одной модели.
        engine.downloadModel = async (id) => { downloaded.push(id) }
        gigaProto.warmup = async function () { warmed.push('gigaam-v4-ctc-int8') }
        whisperProto.ensureLoaded = async function () { warmed.push(this.opts.modelSize === 'base' ? 'whisper-base' : 'whisper-tiny') }
        gigaProto.dispose = async () => {}
        whisperProto.dispose = async () => {}

        const session = await engine.createStream(() => {})
        assert.ok(session)
        assert.deepEqual(downloaded, ['whisper-tiny'])
        assert.deepEqual(warmed, ['whisper-tiny'])
        assert.ok(events.some(e => e.stage === 'download' && e.modelId === 'whisper-tiny'))
        await engine.dispose()

        // Без явно выбранной модели (дефолт) скачивается только GigaAM.
        engine.deps = {
          ...engine.deps,
          readSettings: () => ({ sttProvider: 'local', sttVad: false }),
        }
        downloaded.length = 0
        warmed.length = 0
        const session2 = await engine.createStream(() => {})
        assert.ok(session2)
        assert.deepEqual(downloaded, ['gigaam-v4-ctc-int8'])
        assert.deepEqual(warmed, ['gigaam-v4-ctc-int8'])
        await engine.dispose()
      } finally {
        await engine.dispose()
        gigaProto.warmup = orig.gigaWarmup
        gigaProto.dispose = orig.gigaDispose
        whisperProto.ensureLoaded = orig.wWarmup
        whisperProto.dispose = orig.wDispose
      }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ── Каталог и менеджер моделей ──────────────────────────────────────────────
test('каталог моделей: закреплённые ревизии и sha256', () => {
  const { VOICE_MODELS, SELECTABLE_MODEL_IDS, VAD_MODEL_ID } = catalogMod
  assert.deepEqual(SELECTABLE_MODEL_IDS, ['gigaam-v4-ctc-int8', 'whisper-tiny', 'whisper-base'])
  assert.equal(VAD_MODEL_ID, 'silero-vad')
  for (const id of SELECTABLE_MODEL_IDS) {
    const spec = VOICE_MODELS[id]
    assert.ok(spec.label && spec.sizeLabel)
  }
  const giga = VOICE_MODELS['gigaam-v4-ctc-int8']
  assert.equal(giga.files.length, 3)
  for (const f of giga.files) {
    assert.ok(f.url.includes('/resolve/'), 'URL должен быть с закреплённой ревизией')
    assert.match(f.sha256, /^[0-9a-f]{64}$/)
    assert.ok(f.size > 0)
  }
  const vad = VOICE_MODELS['silero-vad']
  assert.match(vad.files[0].url, /silero-vad\/v\d+(\.\d+)+\//, 'VAD-модель должна быть закреплена тегом')
})

test('modelManager: установка определяется по файлам', async () => {
  const { isModelInstalled, modelDir } = managerMod
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-voice-'))
  const paths = { modelsRoot: path.join(tmp, 'models'), transformersCache: path.join(tmp, 'hf') }

  const fakeSpec = {
    id: 'gigaam-v4-ctc-int8',
    kind: 'gigaam-ctc',
    files: [
      { name: 'model.onnx', url: '', size: 4, sha256: 'x' },
      { name: 'tokens.txt', url: '', size: 2, sha256: 'y' },
    ],
  }
  assert.equal(await isModelInstalled(fakeSpec, paths), false)
  fs.mkdirSync(modelDir(paths, 'gigaam-v4-ctc-int8'), { recursive: true })
  fs.writeFileSync(path.join(modelDir(paths, 'gigaam-v4-ctc-int8'), 'model.onnx'), '1234')
  assert.equal(await isModelInstalled(fakeSpec, paths), false, 'нужны все файлы')
  fs.writeFileSync(path.join(modelDir(paths, 'gigaam-v4-ctc-int8'), 'tokens.txt'), '12')
  assert.equal(await isModelInstalled(fakeSpec, paths), true)
  // Неверный размер → модель считается неустановленной (частичная загрузка).
  fs.writeFileSync(path.join(modelDir(paths, 'gigaam-v4-ctc-int8'), 'model.onnx'), '12')
  assert.equal(await isModelInstalled(fakeSpec, paths), false)

  // Whisper: раскладка transformers.js v4 (<cache>/<org>/<repo>/onnx/...).
  const whisperSpec = { id: 'whisper-tiny', kind: 'whisper', hfRepo: 'Xenova/whisper-tiny' }
  const wdir = path.join(paths.transformersCache, 'Xenova', 'whisper-tiny')
  const oldLayout = path.join(paths.transformersCache, 'models--Xenova--whisper-tiny', 'snapshots', 'abc')
  fs.mkdirSync(oldLayout, { recursive: true })
  fs.writeFileSync(path.join(oldLayout, 'config.json'), '{}')
  assert.equal(await isModelInstalled(whisperSpec, paths), false, 'старая HF-раскладка не считается установкой')
  fs.mkdirSync(path.join(wdir, 'onnx'), { recursive: true })
  fs.writeFileSync(path.join(wdir, 'config.json'), '{}')
  fs.writeFileSync(path.join(wdir, 'onnx', 'encoder_model.onnx'), 'x')
  assert.equal(await isModelInstalled(whisperSpec, paths), false, 'нужен и decoder')
  fs.writeFileSync(path.join(wdir, 'onnx', 'decoder_model_merged.onnx'), 'y')
  assert.equal(await isModelInstalled(whisperSpec, paths), true)

  fs.rmSync(tmp, { recursive: true, force: true })
})

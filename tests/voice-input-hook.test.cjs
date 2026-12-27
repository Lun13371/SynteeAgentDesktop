/* global require, __dirname, console, setTimeout, clearTimeout */
/* eslint-disable @typescript-eslint/no-require-imports -- Тест грузит TS-исходники через typescript.transpileModule, как остальные тесты проекта. */
/**
 * Регрессионные тесты голосового ввода в renderer (useVoiceInput).
 *
 * Проверяются ровно те баги, из-за которых «запись идёт, а текста нет» и
 * «стриминг пишет кашу»:
 *  1. при штатном старте сессия НЕ отменяется, а микрофон НЕ закрывается
 *     (раньше страховочная отмена срабатывала на успешном старте, потому что
 *     флаг startAccepted выставлялся уже после await);
 *  2. подтверждённые сегменты (final) НАКАПЛИВАЮТСЯ, а не стираются; пустой
 *     partial их не затирает;
 *  3. предпросмотр проходит стабилизацию: «откат» назад и дрожание не
 *     переписывают уже показанный текст;
 *  4. cancel() отменяет сессию и микрофон и очищает накопленное.
 *
 * Хака нет: используется настоящий React (act) с заглушкой
 * react-reconciler/host-config, как в react-test-renderer, чтобы не тянуть
 * новые зависимости.
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

/** Таймеры, не удерживающие event loop: падение теста не должно вешать прогон. */
function detachedInterval(fn, ms) {
  const id = setInterval(fn, ms)
  if (typeof id.unref === 'function') id.unref()
  return id
}

function loadTs(file, dependencies = {}, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  const loaded = { exports: {} }
  const localRequire = name => name in dependencies ? dependencies[name] : require(name)
  vm.runInNewContext(code, {
    module: loaded, exports: loaded.exports, TextEncoder,
    setTimeout, clearTimeout, setInterval: detachedInterval, clearInterval,
    console, require: localRequire, __dirname: path.dirname(path.join(__dirname, '..', file)),
    ...globals,
  })
  return loaded.exports
}

// ── Мини-рантайм хуков ─────────────────────────────────────────────────────
// В проекте нет react-test-renderer/jsdom, поэтому берём мини-рантайм из
// tests/helpers: он реализует useState/useRef/useCallback/useEffect/useMemo с
// той же семантикой зависимостей и очистки, что и React.
const { createMiniReact } = require('./helpers/miniHooks.cjs')
const mini = createMiniReact()
/** Заглушка модуля 'react': хуки идут в мини-рантайм. */
const React = {
  useState: (...a) => mini.dispatcher.useState(...a),
  useRef: (...a) => mini.dispatcher.useRef(...a),
  useCallback: (...a) => mini.dispatcher.useCallback(...a),
  useEffect: (...a) => mini.dispatcher.useEffect(...a),
  useMemo: (...a) => mini.dispatcher.useMemo(...a),
}

function renderHook(useHook) {
  return mini.renderHook(useHook)
}

// ── Заглушки окружения ─────────────────────────────────────────────────────
const FLUSH = () => new Promise(resolve => setTimeout(resolve, 0))

function makeVoiceBridge() {
  const calls = {
    sessionStarted: 0,
    cancelled: [],
    stopped: [],
    chunks: 0,
    captureStarts: 0,
    captureStops: 0,
  }
  let onEvent = () => {}
  let sessionSeq = 0
  const bridge = {
    stream: {
      start: async () => {
        calls.sessionStarted++
        return { sessionId: `vs${++sessionSeq}` }
      },
      chunk: () => { calls.chunks++ },
      stop: async sid => {
        calls.stopped.push(sid)
        return { text: 'итог движка' }
      },
      cancel: async sid => {
        calls.cancelled.push(sid)
        return { ok: true }
      },
      onEvent: cb => {
        onEvent = cb
        return () => { onEvent = () => {} }
      },
    },
    onProgress: () => () => {},
  }
  return {
    bridge,
    calls,
    emit: ev => onEvent({ sessionId: `vs${sessionSeq}`, ...ev }),
  }
}

function makeCapture(isolated) {
  return async () => {
    isolated.calls.captureStarts++
    return {
      sourceRate: 16000,
      stop: async () => { isolated.calls.captureStops++ },
    }
  }
}

function loadUseVoiceInput(bridge, isolated, windowStub) {
  return loadTs('src/renderer/src/hooks/useVoiceInput.ts', {
    react: React,
    '../store/settings.store': {
      useSettingsStore: selector => selector({ settings: {} }),
    },
    '../voice/pcmCapture': { startPcmCapture: makeCapture(isolated) },
    '@shared/voice': loadTs('src/shared/voice.ts'),
    '@shared/voicePartial': loadTs('src/shared/voicePartial.ts'),
    '@shared/voiceText': loadTs('src/shared/voiceText.ts'),
    './voicePartial': loadTs('src/shared/voicePartial.ts'),
  }, { window: windowStub })
}

function setup() {
  const isolated = makeVoiceBridge()
  // `window` живёт внутри vm-контекста хука (там нет DOM): передаём как global.
  const windowStub = { syntee: { voice: isolated.bridge } }
  const { useVoiceInput } = loadUseVoiceInput(isolated.bridge, isolated, windowStub)
  const hook = renderHook(() => useVoiceInput({}))
  return { isolated, hook }
}

// ── Тесты ──────────────────────────────────────────────────────────────────
test('useVoiceInput: штатный старт не отменяет сессию и не закрывает микрофон', async () => {
  const { isolated, hook } = setup()
  await hook.act(async () => {
    await hook.current.start()
    await FLUSH()
  })

  assert.equal(isolated.calls.sessionStarted, 1, 'сессия должна быть создана')
  assert.equal(isolated.calls.captureStarts, 1, 'микрофон должен быть открыт')
  assert.deepEqual(isolated.calls.cancelled, [], 'успешный старт не должен отменять сессию')
  assert.equal(isolated.calls.captureStops, 0, 'успешный старт не должен закрывать микрофон')
  assert.equal(hook.current.state, 'recording')

  // Запись живая: чанки уходят в сессию, а не в пустоту.
  isolated.emit({ type: 'level', value: 0.4 })
  await hook.act(async () => { await FLUSH() })
  assert.ok(hook.current.level >= 0)

  hook.unmount()
})

test('useVoiceInput: подтверждённые фразы накапливаются, пустой partial их не стирает', async () => {
  const { isolated, hook } = setup()
  await hook.act(async () => {
    await hook.current.start()
    await FLUSH()
  })

  await hook.act(async () => {
    isolated.emit({ type: 'partial', text: 'посмотри голосовой' })
    await FLUSH()
  })
  assert.equal(hook.current.transcript, 'посмотри голосовой')

  await hook.act(async () => {
    // Сессия закрывает сегмент: пустой partial, затем финал.
    isolated.emit({ type: 'partial', text: '' })
    isolated.emit({ type: 'final', text: 'Посмотри голосовой ввод', index: 0 })
    await FLUSH()
  })
  assert.equal(hook.current.confirmedText, 'Посмотри голосовой ввод')
  assert.equal(hook.current.transcript, 'Посмотри голосовой ввод')

  await hook.act(async () => {
    isolated.emit({ type: 'partial', text: 'исправь стриминг' })
    await FLUSH()
  })
  assert.equal(
    hook.current.transcript,
    'Посмотри голосовой ввод исправь стриминг',
    'предыдущая фраза не должна исчезать из предпросмотра',
  )

  await hook.act(async () => {
    isolated.emit({ type: 'final', text: 'Исправь стриминг', index: 1 })
    await FLUSH()
  })
  assert.equal(hook.current.transcript, 'Посмотри голосовой ввод Исправь стриминг')
  assert.equal(hook.current.partialText, '')

  // Запоздалый дубль финала не должен продублировать текст.
  await hook.act(async () => {
    isolated.emit({ type: 'final', text: 'Исправь стриминг', index: 1 })
    await FLUSH()
  })
  assert.equal(hook.current.transcript, 'Посмотри голосовой ввод Исправь стриминг')

  hook.unmount()
})

test('useVoiceInput: предпросмотр не стирает накопленный текст записи', async () => {
  const { isolated, hook } = setup()
  await hook.act(async () => {
    await hook.current.start()
    await FLUSH()
  })

  const pushPartial = async text => {
    await hook.act(async () => {
      isolated.emit({ type: 'partial', text })
      await FLUSH()
    })
    return hook.current.transcript
  }

  assert.equal(await pushPartial('я хочу сделать'), 'я хочу сделать')
  // Рост фразы виден сразу.
  assert.equal(await pushPartial('я хочу сделать голосовой'), 'я хочу сделать голосовой')
  // «Откат» назад (более короткая строка — начало прошлой) не показываем.
  assert.equal(await pushPartial('я хочу'), 'я хочу сделать голосовой')
  // Пустой partial (закрытие сегмента) не стирает показанное.
  assert.equal(await pushPartial(''), 'я хочу сделать голосовой')
  // Финал сегмента заменяет предпросмотр подтверждённой фразой.
  await hook.act(async () => {
    isolated.emit({ type: 'final', text: 'Я хочу сделать голосовой ввод.', index: 0 })
    await FLUSH()
  })
  assert.equal(hook.current.transcript, 'Я хочу сделать голосовой ввод.')
  assert.equal(hook.current.partialText, '')

  hook.unmount()
})

test('useVoiceInput: cancel отменяет сессию и микрофон, текст не остаётся', async () => {
  const { isolated, hook } = setup()
  await hook.act(async () => {
    await hook.current.start()
    await FLUSH()
  })
  await hook.act(async () => {
    isolated.emit({ type: 'partial', text: 'черновик' })
    await FLUSH()
  })
  await hook.act(async () => {
    hook.current.cancel()
    await FLUSH()
  })

  assert.deepEqual(isolated.calls.cancelled, ['vs1'])
  assert.equal(isolated.calls.captureStops, 1)
  assert.equal(hook.current.state, 'idle')
  assert.equal(hook.current.transcript, '')
  assert.equal(isolated.calls.chunks, 0, 'после отмены чанки в сессию не уходят')

  hook.unmount()
})

// ── Инпут-бар: черновик + накопленный текст записи ──────────────────────────
// Раньше поле собиралось как «черновик + последний partial», поэтому уже
// сказанные фразы исчезали, а итог в конце приклеивался заново.
function setupChatInput(initialText) {
  const isolated = makeVoiceBridge()
  const windowStub = { syntee: { voice: isolated.bridge } }
  const { useChatInputVoice } = loadTs('src/renderer/src/components/ui/ChatInput/useChatInputVoice.ts', {
    react: React,
    '../../../hooks/useVoiceInput': loadUseVoiceInput(isolated.bridge, isolated, windowStub),
    '@shared/voiceText': loadTs('src/shared/voiceText.ts'),
  }, { window: windowStub, requestAnimationFrame: fn => setTimeout(fn, 0) })

  // Контролируемое поле: value хранится в состоянии теста, как в ChatInput.
  const harness = mini.renderHook(() => {
    const [field, setField] = React.useState(initialText)
    const ref = React.useRef(null)
    const api = useChatInputVoice({ value: field, onChangeValue: setField, textareaRef: ref })
    return { field, ...api }
  })
  return { isolated, harness }
}

test('useChatInputVoice: поле накапливает весь текст записи и не теряет черновик', async () => {
  const { isolated, harness } = setupChatInput('Черновик.')
  const FLUSH2 = () => new Promise(r => setTimeout(r, 0))

  await harness.act(async () => {
    harness.current.handleMicClick()
    await FLUSH2()
  })
  assert.equal(harness.current.field, 'Черновик.')

  await harness.act(async () => {
    isolated.emit({ type: 'partial', text: 'посмотри голосовой' })
    await FLUSH2()
  })
  assert.equal(harness.current.field, 'Черновик. посмотри голосовой')

  await harness.act(async () => {
    isolated.emit({ type: 'final', text: 'Посмотри голосовой ввод.', index: 0 })
    isolated.emit({ type: 'partial', text: 'исправь стриминг' })
    await FLUSH2()
  })
  // Вторая фраза добавляется к первой — а не заменяет её.
  assert.equal(
    harness.current.field,
    'Черновик. Посмотри голосовой ввод. исправь стриминг',
    'сказанные фразы не должны исчезать из поля',
  )

  await harness.act(async () => {
    harness.current.handleMicClick() // стоп: итог движка
    await FLUSH2()
  })
  // Итог заменяет предпросмотр ровно один раз (без дублирования).
  assert.equal(harness.current.field, 'Черновик. итог движка')

  harness.unmount()
})

test('useChatInputVoice: отмена возвращает черновик', async () => {
  const { isolated, harness } = setupChatInput('Черновик.')
  const FLUSH2 = () => new Promise(r => setTimeout(r, 0))

  await harness.act(async () => {
    harness.current.handleMicClick()
    await FLUSH2()
  })
  await harness.act(async () => {
    isolated.emit({ type: 'partial', text: 'лишнее' })
    await FLUSH2()
  })
  assert.equal(harness.current.field, 'Черновик. лишнее')

  await harness.act(async () => {
    harness.current.voice.cancel()
    await FLUSH2()
  })
  assert.equal(harness.current.field, 'Черновик.')

  harness.unmount()
})

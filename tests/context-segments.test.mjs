import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const loadCache = new Map()

function loadModule(rel) {
  const norm = path.normalize(rel).replace(/\\/g, '/')
  if (loadCache.has(norm)) return loadCache.get(norm)
  const source = fs.readFileSync(path.join(root, norm), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  const requireShim = (spec) => {
    if (spec === 'fs' || spec === 'node:fs') return fs
    if (spec === 'path' || spec === 'node:path') return path
    const resolved = path.join(path.dirname(norm), spec).replace(/\\/g, '/')
    if (resolved.endsWith('tokens/usageTracker')) return {
      estimateTokens: text => Math.ceil((text ?? '').length / 4),
      estimateTokensCalibrated: text => Math.ceil((text ?? '').length / 4),
    }
    if (resolved.endsWith('context/contextManager')) return {}
    return loadModule(resolved.endsWith('.ts') ? resolved : resolved + '.ts')
  }
  vm.runInNewContext(js, { module, exports: module.exports, require: requireShim })
  loadCache.set(norm, module.exports)
  return module.exports
}

const janitorMod = loadModule('src/core/context/janitor.ts')
const { Janitor, JANITOR_MARKER, MAX_JANITOR_ARCHIVE_ENTRIES } = {
  ...janitorMod,
  JANITOR_MARKER: loadModule('src/shared/assistants.ts').JANITOR_MARKER,
}
const { prepareSegments, archiveTool } = loadModule('src/core/context/contextSegments.ts')

const SETTINGS = {
  enabled: true,
  janitorEnabled: true,
  janitorScanInterval: 8,
  janitorTailSteps: 1,
  janitorMinSavingsTokens: 0,
}

function makeJanitor(overrides = {}) {
  return new Janitor({ ...SETTINGS, ...overrides })
}

function readContent(tag) {
  return `[File: /tmp/${tag}.ts | Lines 1-200 of 200]\n` + Array.from({ length: 200 }, (_, i) => `${i + 1}|const value${tag} = ${i} // long filler line for segment compression`).join('\n')
}

function turn(i, name, content, opts = {}) {
  const callId = opts.callId ?? `call${i}`
  const tool = {
    role: 'tool',
    tool_call_id: callId,
    name,
    content,
    ...(opts.protected ? { janitorProtected: true } : {}),
    ...(opts.imagePaths ? { imagePaths: opts.imagePaths } : {}),
    ...(opts.janitorCollapsed ? { janitorCollapsed: true } : {}),
  }
  const assistant = {
    role: 'assistant',
    content: opts.assistantContent ?? '',
    tool_calls: [{
      id: callId,
      type: 'function',
      function: { name, arguments: JSON.stringify(opts.args ?? { path: `/tmp/${name}${i}.ts` }) },
    }],
    ...(opts.reasoning ? { reasoning_content: opts.reasoning } : {}),
  }
  return [assistant, tool]
}

function idsIn(text) {
  return [...text.matchAll(/\[recall:([^\]\s]+)\]/g)].map(match => match[1])
}

test('prepareSegments is pure before commit and archives only old completed tool results', () => {
  const janitor = makeJanitor()
  const messages = [
    { role: 'system', content: 'SYSTEM RULES' },
    { role: 'user', content: 'Один длинный ход с множеством tool-раундов' },
    ...turn(1, 'read_file', readContent('one'), { reasoning: 'reasoning must survive' }),
    ...turn(2, 'run_command', '[exit: 0]\n' + 'ok output line\n'.repeat(120), { args: { command: 'npm test' } }),
    ...turn(3, 'read_file', readContent('three')),
    ...turn(4, 'read_file', readContent('fresh')),
  ]
  const snapshot = JSON.stringify(messages)
  const expectedFirst = 3 // system(0), user(1), assistant(2), first old tool result(3)

  const prepared = prepareSegments(messages, 200, janitor)
  assert.ok(prepared.saved > 0, 'должна быть измеримая экономия токенов')
  assert.equal(prepared.firstIndex, expectedFirst)
  assert.notEqual(prepared.messages, messages)
  assert.equal(prepared.messages.length, messages.length, 'tool-пары не удаляются и не разрываются')
  assert.equal(prepared.messages[0], messages[0])
  assert.equal(prepared.messages[1], messages[1])
  assert.equal(prepared.messages[2], messages[2], 'reasoning-assistant не изменяется')
  assert.equal(prepared.messages[2].reasoning_content, 'reasoning must survive')
  assert.equal(prepared.messages[4], messages[4])
  assert.equal(prepared.messages[9].content, messages[9].content, 'свежий хвост не трогается')

  const changed = [3, 5, 7].filter(index => prepared.messages[index].content !== messages[index].content)
  assert.equal(changed.length, 3, 'старые tool-результаты свернуты')
  for (const index of changed) {
    const message = prepared.messages[index]
    assert.equal(message.role, 'tool')
    assert.equal(message.tool_call_id, messages[index].tool_call_id)
    assert.equal(message.janitorCollapsed, true)
    assert.ok(message.content.includes(JANITOR_MARKER))
    assert.ok(idsIn(message.content).length === 1)
  }

  assert.equal(JSON.stringify(messages), snapshot, 'исходный массив и объекты не мутированы')
  assert.equal(janitor.getArchiveSize(), 0, 'архив не мутирован до commit()')
  assert.equal(janitor.getArchiveChars(), 0)

  const committedIds = changed.flatMap(index => idsIn(prepared.messages[index].content))
  prepared.commit()
  assert.equal(janitor.getArchiveSize(), committedIds.length)
  for (const index of changed) {
    const [id] = idsIn(prepared.messages[index].content)
    const recalled = janitor.recall(id)
    assert.ok(recalled, `recall ${id} должен существовать после commit`)
    assert.equal(recalled[0].content, messages[index].content)
    assert.equal(recalled[0].tool_call_id, messages[index].tool_call_id)
  }
  prepared.commit()
  assert.equal(janitor.getArchiveSize(), committedIds.length, 'повторный commit идемпотентен')
  assert.equal(JSON.stringify(messages), snapshot, 'commit тоже не трогает исходник')
})

test('projected archive is restored after worker restart even inside the protected tail', () => {
  const janitor = makeJanitor()
  const [assistant, tool] = turn(1, 'read_file', readContent('tail'))
  const history = [{ role: 'user', content: 'inspect tail' }, assistant, { ...tool }]
  const summary = archiveTool(janitor, tool, 'File read: relevant lines remain available via recall. Use offset for details.')
  assert.ok(summary)
  assert.equal(janitor.getArchiveEntries().every(entry => entry.projected === true), true)
  const fresh = makeJanitor()
  fresh.hydrateArchive(janitor.getArchiveEntries())
  assert.equal(fresh.restoreSummaries(history), 1)
  assert.equal(history[2].content, summary)
  const id = idsIn(summary)[0]
  assert.equal(fresh.recall(id)[0].content, tool.content)
})

test('prepareSegments is no-op when target is already met or no benefit exists', () => {
  const messages = [
    { role: 'user', content: 'request' },
    ...turn(1, 'read_file', readContent('one')),
    ...turn(2, 'read_file', readContent('fresh')),
  ]
  const janitor = makeJanitor()
  const highTarget = prepareSegments(messages, 1_000_000, janitor)
  assert.equal(highTarget.messages, messages)
  assert.equal(highTarget.saved, 0)
  assert.equal(highTarget.firstIndex, messages.length)
  highTarget.commit()
  assert.equal(janitor.getArchiveSize(), 0)

  const shortMessages = [
    { role: 'user', content: 'request' },
    ...turn(1, 'read_file', 'ok'),
    ...turn(2, 'read_file', 'fresh'),
  ]
  const short = prepareSegments(shortMessages, 0, janitor)
  assert.equal(short.messages, shortMessages)
  assert.equal(short.saved, 0)
  assert.equal(janitor.getArchiveSize(), 0)
})

test('prepareSegments protects user/system/reasoning, protected errors, visual, diff, plan and fresh tail', () => {
  const janitor = makeJanitor()
  const messages = [
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'USER' },
    ...turn(1, 'read_file', readContent('protected-flag'), { protected: true }),
    ...turn(2, 'edit_file', 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new\n' + 'x'.repeat(5000)),
    ...turn(3, 'update_todo', 'plan: ' + 'step\n'.repeat(1000)),
    ...turn(4, 'analyze_image', readContent('visual'), { imagePaths: ['C:/tmp/shot.png'] }),
    ...turn(5, 'run_command', '[exit: 1]\n' + 'failed stack\n'.repeat(200)),
    ...turn(6, 'read_file', readContent('fresh')),
  ]
  const snapshot = JSON.stringify(messages)
  const prepared = prepareSegments(messages, 0, janitor)
  assert.equal(prepared.messages, messages, 'все кандидаты защищены — no-op')
  assert.equal(prepared.saved, 0)
  assert.equal(janitor.getArchiveSize(), 0)
  assert.equal(JSON.stringify(messages), snapshot)
})

test('prepareSegments never recompresses ready segments and skips incomplete tool batches', () => {
  const janitor = makeJanitor()
  const readyContent = `${JANITOR_MARKER} [read] already compressed [recall:seg-old-1]`
  const readyMessages = [
    { role: 'user', content: 'request' },
    ...turn(1, 'read_file', readyContent, { janitorCollapsed: true }),
    ...turn(2, 'read_file', readContent('fresh')),
  ]
  const ready = prepareSegments(readyMessages, 0, janitor)
  assert.equal(ready.messages, readyMessages)
  assert.equal(ready.saved, 0)
  assert.equal(janitor.getArchiveSize(), 0)

  const incomplete = [
    { role: 'user', content: 'request' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'pair-a', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        { id: 'pair-b', type: 'function', function: { name: 'read_file', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'pair-a', name: 'read_file', content: readContent('only-a') },
    ...turn(3, 'read_file', 'fresh'),
  ]
  const incompleteResult = prepareSegments(incomplete, 0, janitor)
  assert.equal(incompleteResult.messages, incomplete, 'незавершённая пачка не сворачивается')
  assert.equal(incompleteResult.saved, 0)
  assert.equal(janitor.getArchiveSize(), 0)
})

test('prepareSegments is stable and restoreSummaries restores only exact original bindings', () => {
  const messages = [
    { role: 'user', content: 'request' },
    ...turn(1, 'read_file', readContent('stable-one')),
    ...turn(2, 'read_file', readContent('stable-two')),
    ...turn(3, 'read_file', readContent('fresh')),
  ]
  const firstJanitor = makeJanitor()
  const first = prepareSegments(messages, 0, firstJanitor)
  const second = prepareSegments(messages, 0, firstJanitor)
  assert.ok(first.saved > 0)
  for (let i = 0; i < first.messages.length; i++) {
    assert.equal(second.messages[i].content, first.messages[i].content, 'подготовка стабильна между вызовами')
  }
  assert.equal(firstJanitor.getArchiveSize(), 0)
  first.commit()
  second.commit()
  assert.equal(firstJanitor.getArchiveSize(), 2, 'дубли записей не создаются')

  const entries = firstJanitor.getArchiveEntries()
  const restarted = makeJanitor()
  restarted.hydrateArchive(entries)
  const raw = messages.slice()
  const restored = restarted.restoreSummaries(raw)
  assert.equal(restored, 2)
  assert.equal(raw[2].content, first.messages[2].content)
  assert.equal(raw[2].janitorCollapsed, true)

  const tamperedJanitor = makeJanitor()
  tamperedJanitor.hydrateArchive(entries)
  const tampered = messages.map((message, index) =>
    index === 2 ? { ...message, content: 'DIFFERENT CONTENT SAME CALL ID' } : message)
  const restoredTampered = tamperedJanitor.restoreSummaries(tampered)
  assert.equal(restoredTampered, 1, 'запись не восстанавливается на чужой контент')
  assert.equal(tampered[2].content, 'DIFFERENT CONTENT SAME CALL ID')
  assert.equal(tampered[4].content, first.messages[4].content)
})

test('archiveTool archives one original safely and returns an indexed summary', () => {
  const janitor = makeJanitor()
  const original = {
    role: 'tool',
    tool_call_id: 'archive-tool-1',
    name: 'read_file',
    content: readContent('archive-tool'),
  }
  const before = original.content
  const wrapped = archiveTool(janitor, original, '[read] короткий вывод: /tmp/archive-tool.ts')
  assert.ok(wrapped)
  assert.ok(wrapped.includes(JANITOR_MARKER))
  assert.ok(wrapped.includes('[read] короткий вывод'))
  const [id] = idsIn(wrapped)
  assert.ok(id)
  assert.equal(original.content, before)
  assert.equal(janitor.getArchiveSize(), 1)
  assert.equal(janitor.recall(id)[0].content, before)

  const restarted = makeJanitor()
  restarted.hydrateArchive(janitor.getArchiveEntries())
  const raw = [
    { role: 'user', content: 'request' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'archive-tool-1',
        type: 'function',
        function: { name: 'read_file', arguments: '{}' },
      }],
    },
    { ...original },
    ...turn(2, 'read_file', 'fresh'),
  ]
  const restored = restarted.restoreSummaries(raw)
  assert.equal(restored, 1)
  assert.equal(raw[2].content, wrapped)
  assert.equal(raw[2].janitorCollapsed, true)

  const tamperedJanitor = makeJanitor()
  tamperedJanitor.hydrateArchive(janitor.getArchiveEntries())
  const tampered = raw.map(message => ({ ...message }))
  tampered[2].content = 'another result with same call id'
  assert.equal(tamperedJanitor.restoreSummaries(tampered), 0)
  assert.equal(tampered[2].content, 'another result with same call id')
})

test('archiveTool refuses unsafe originals, summaries and respects archive limits', () => {
  const janitor = makeJanitor()
  const huge = readContent('unsafe')

  assert.equal(archiveTool(janitor, { role: 'user', content: huge }, 'short'), undefined)
  assert.equal(archiveTool(janitor, { role: 'tool', name: 'read_file', content: huge }, 'short'), undefined)

  const protectedOriginal = { role: 'tool', tool_call_id: 'protected-1', name: 'read_file', content: huge, janitorProtected: true }
  assert.equal(archiveTool(janitor, protectedOriginal, 'short'), undefined)
  assert.equal(archiveTool(janitor, { role: 'tool', tool_call_id: 'error-1', name: 'run_command', content: '[exit: 1]\nboom' }, 'short'), undefined)
  assert.equal(archiveTool(janitor, { role: 'tool', tool_call_id: 'diff-1', name: 'edit_file', content: huge }, 'short'), undefined)
  assert.equal(archiveTool(janitor, { role: 'tool', tool_call_id: 'visual-1', name: 'analyze_image', content: huge, imagePaths: ['a.png'] }, 'short'), undefined)
  assert.equal(archiveTool(janitor, { role: 'tool', tool_call_id: 'plan-1', name: 'update_todo', content: huge }, 'short'), undefined)

  const ready = { role: 'tool', tool_call_id: 'ready-1', name: 'read_file', content: `${JANITOR_MARKER} old [recall:seg-x]` }
  assert.equal(archiveTool(janitor, ready, 'short'), undefined)

  const valid = { role: 'tool', tool_call_id: 'valid-1', name: 'read_file', content: huge }
  assert.equal(archiveTool(janitor, valid, huge), undefined, 'нет выгоды — undefined')
  assert.equal(janitor.getArchiveSize(), 0)

  const filled = makeJanitor()
  filled.hydrateArchive(Array.from({ length: MAX_JANITOR_ARCHIVE_ENTRIES }, (_, i) => ({
    id: `jan-${i + 1}-1`,
    summary: `old ${i}`,
    ts: 1,
    originalMessages: [{ role: 'tool', tool_call_id: `old-${i}`, name: 'read_file', content: `old original ${i}` }],
  })))
  assert.equal(filled.getArchiveSize(), MAX_JANITOR_ARCHIVE_ENTRIES)
  const atCapacity = archiveTool(filled, valid, '[read] short')
  assert.equal(atCapacity, undefined, 'лимит записей не превышается')
  assert.equal(filled.getArchiveSize(), MAX_JANITOR_ARCHIVE_ENTRIES)
})

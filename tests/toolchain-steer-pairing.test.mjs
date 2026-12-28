/**
 * §steer — карточка инжекта между tool_call и tool_result не должна разрывать
 * пару: вызов сверху не остаётся «пустышкой» со спиннером, результат снизу не
 * рисуется второй (синтетической) карточкой. Проверяем настоящую
 * buildSectionItems из ToolChain.tsx (esbuild + заглушки UI-импортов).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const esbuild = require('esbuild')

const reactStub = {
  useState: (v) => [v, () => {}],
  useEffect: () => {},
  useRef: (v) => ({ current: v }),
  memo: (c) => c,
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
}
const noopComponent = () => null
const emptyModule = new Proxy({ __esModule: true, default: noopComponent }, {
  get: (target, prop) => (prop in target ? target[prop] : noopComponent),
})

const stubs = {
  react: reactStub,
  'framer-motion': { motion: new Proxy({}, { get: () => noopComponent }), AnimatePresence: noopComponent },
  './ToolChain.css': {},
  '../../../utils/synthesizeDiff': { synthesizeDiffFromArgs: () => '', countDiffLines: () => 0, asArgsObject: (v) => v ?? {} },
  '../../../utils/chatRemarkPlugins': { CHAT_REMARK_MATH: [], CHAT_REMARK_STREAM: [] },
  'rehype-katex': noopComponent,
  '@shared/mathNormalize': { containsMathMarkers: () => false },
  '../../../../../shared/subagent-roles': { getSubagentRole: () => undefined },
  '../MessageBubble/remeasure': { useChatRemeasure: () => {} },
  '../../../hooks/chatRunRuntime': { removePendingSteer: () => {} },
  '../../../hooks/useSmartScroll': { useSmartScroll: () => {} },
  '../../../../../shared/attachmentMarkdown': { stripAttachTokens: (s) => s },
  '../../../utils/clipboard': { copyToClipboard: () => {} },
}

const source = fs.readFileSync(path.join(root, 'src/renderer/src/components/ui/ToolChain/ToolChain.tsx'), 'utf8')
const js = esbuild.transformSync(source, { loader: 'tsx', format: 'cjs' }).code
const mod = { exports: {} }
const req = (id) => {
  if (id === './describeTool') {
    return {
      describeActivity: (toolName) => ({ kind: toolName }),
      summarizeGroup: () => ({}),
      resultHint: () => '',
      firstErrorLine: () => '',
      isExplorationKind: () => false,
      plural: (n) => String(n),
    }
  }
  if (id.endsWith('.css')) return {}
  if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id]
  return emptyModule
}
// shared/finalAnswer — чистый TS-модуль, транспилируем его же
{
  const tsSource = fs.readFileSync(path.join(root, 'src/shared/finalAnswer.ts'), 'utf8')
  const tsJs = esbuild.transformSync(tsSource, { loader: 'ts', format: 'cjs' }).code
  const tsMod = { exports: {} }
  new Function('module', 'exports', 'require', tsJs)(tsMod, tsMod.exports, req)
  stubs['../../../../../shared/finalAnswer'] = tsMod.exports
}
new Function('module', 'exports', 'require', js)(mod, mod.exports, req)

const { buildSectionItems, hasUnfinishedCalls } = mod.exports

const call = (id, callId, toolName = 'run_command') => ({
  id, type: 'tool_call', toolName, toolArgs: { command: id }, content: id, callId, timestamp: 1,
})
const result = (id, callId, content, toolName = 'run_command') => ({
  id, type: 'tool_result', toolName, content, success: true, callId, timestamp: 2,
})
const steer = (id) => ({
  id, type: 'steer', content: 'Докер запустил тебе если что', timestamp: 3, steerId: id, steerApplied: true,
})

test('steer между вызовами и результатами не рвёт пары call↔result и остаётся на своём месте', () => {
  const steps = [
    call('c1', 'A'),
    call('c2', 'B'),
    steer('s1'),
    result('r2', 'B', 'вывод B'),
    result('r1', 'A', 'вывод A'),
  ]
  const items = buildSectionItems(steps)
  const iters = items.filter(i => i.kind === 'iter').map(i => i.iter)
  const steers = items.filter(i => i.kind === 'steer')

  assert.equal(steers.length, 1, 'карточка инжекта ровно одна')
  assert.equal(steers[0].step.id, 's1')
  assert.equal(iters.length, 2, 'две итерации, без синтетических дублей')
  assert.deepEqual(iters.map(i => [i.call.callId, i.result?.content]), [['A', 'вывод A'], ['B', 'вывод B']])
  // Карточки тулов стоят по якорю вызова (выше инжекта), инжект — последним в этой последовательности.
  assert.deepEqual(items.map(i => (i.kind === 'iter' ? i.iter.id : i.step.id)), ['c1', 'c2', 's1'])
  assert.equal(hasUnfinishedCalls(steps), false, 'после прихода результатов незавершённых тулов нет')
})

test('инжект между tool_call и tool_result одного тула не плодит пустышку и orphan', () => {
  const items = buildSectionItems([
    call('c1', 'A', 'read_file'),
    steer('s1'),
    result('r1', 'A', 'содержимое файла', 'read_file'),
  ])
  assert.deepEqual(items.map(i => i.kind), ['iter', 'steer'])
  const iter = items[0].iter
  assert.equal(iter.call.id, 'c1')
  assert.equal(iter.result?.content, 'содержимое файла')
})

test('hint и janitor тоже не разрывают пару tool_call/tool_result', () => {
  const items = buildSectionItems([
    call('c1', 'A', 'search_code'),
    { id: 'h1', type: 'hint', content: 'подсказка', timestamp: 2 },
    { id: 'j1', type: 'janitor', content: 'сжатие', timestamp: 2 },
    result('r1', 'A', 'найдено 3 совпадения', 'search_code'),
  ])
  assert.deepEqual(items.map(i => i.kind), ['iter', 'assistant', 'assistant'])
  assert.equal(items[0].iter.result?.content, 'найдено 3 совпадения')
})

test('настоящий orphan-результат без вызова по-прежнему виден отдельной карточкой', () => {
  const items = buildSectionItems([
    call('c1', 'A'),
    steer('s1'),
    result('r1', 'A', 'ок A'),
    result('r-err', undefined, '_limit: лимит итераций'),
  ])
  const iters = items.filter(i => i.kind === 'iter').map(i => i.iter)
  assert.equal(iters.length, 2)
  assert.equal(iters[0].result?.content, 'ок A')
  assert.equal(iters[1].result?.content, '_limit: лимит итераций')
  assert.deepEqual(items.map(i => (i.kind === 'iter' ? i.iter.id : i.step.id)), ['c1', 's1', 'r-err-synth'])
})

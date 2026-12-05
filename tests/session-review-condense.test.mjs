/**
 * «Сессия» → просмотр правки: в панель должны попадать только изменённые
 * блоки, а не файл целиком. Проверяем сжатие версий до hunks.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import ts from 'typescript'

const require = createRequire(import.meta.url)

const stubs = {
  '../AppIcon/AppIcon': { default: () => null },
  '../CodePreview/CodePreview': { getLanguage: () => 'typescript' },
  '../SafeDiffEditor/SafeDiffEditor': { default: () => null },
  '@monaco-editor/react': {},
}

function loadComponent() {
  const source = readFileSync(new URL(
    '../src/renderer/src/components/ui/SessionChangesPanel/SessionReviewDiff.tsx',
    import.meta.url,
  ), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  const exports = {}
  new Function('exports', 'require', js)(exports, spec => stubs[spec] ?? require(spec))
  return exports
}

const { condenseToChanges } = loadComponent()

const file = (count, edit) => {
  const lines = Array.from({ length: count }, (_, i) => `line ${i + 1}`)
  edit(lines)
  return lines.join('\n')
}

test('оставляет только правки с контекстом, а не весь файл', () => {
  const original = file(120, lines => { lines[59] = 'old value' })
  const modified = file(120, lines => { lines[59] = 'new value' })
  const result = condenseToChanges(original, modified)

  assert.ok(result, 'изменения должны сжиматься')
  assert.equal(result.hunks, 1)
  // 3 строки контекста сверху/снизу + удалённая и добавленная строки.
  assert.match(result.original, /line 57\nline 58\nline 59\nold value\nline 61\nline 62\nline 63/)
  assert.match(result.modified, /line 57\nline 58\nline 59\nnew value\nline 61\nline 62\nline 63/)
  // Пропущенные куски помечены и не содержат самого файла.
  assert.match(result.original, /^\/\/ \.\.\. строки 1–56$/m)
  assert.match(result.original, /^\/\/ \.\.\. строки 64–120$/m)
  assert.doesNotMatch(result.original, /line 30/)
  assert.doesNotMatch(result.modified, /line 100/)
  // Сжатый текст в разы меньше исходного файла.
  assert.ok(result.original.split('\n').length < 15)
})

test('несколько правок — отдельные блоки с верными номерами строк', () => {
  const original = file(200, lines => {
    lines[9] = 'first old'
    lines[149] = 'second old'
  })
  const modified = file(200, lines => {
    lines[9] = 'first new'
    lines[149] = 'second new'
  })
  const result = condenseToChanges(original, modified)

  assert.equal(result.hunks, 2)
  assert.match(result.modified, /first new/)
  assert.match(result.modified, /second new/)
  // Между блоками — метка пропуска, а не 130 строк файла.
  assert.match(result.modified, /\/\/ \.\.\. строки 14–146/)
  assert.ok(result.modified.split('\n').length < 25)
})

test('добавление и удаление файла целиком', () => {
  const added = condenseToChanges('', 'a\nb\nc')
  assert.ok(added)
  assert.equal(added.modified, 'a\nb\nc')
  assert.doesNotMatch(added.original, /a\nb\nc/)

  const removed = condenseToChanges('a\nb\nc', '')
  assert.ok(removed)
  assert.equal(removed.original, 'a\nb\nc')
  assert.doesNotMatch(removed.modified, /a\nb\nc/)
})

test('нет изменений или файл слишком большой — без сжатия', () => {
  assert.equal(condenseToChanges('same\ntext', 'same\ntext'), null)
  const huge = 'x'.repeat(100_000)
  assert.equal(condenseToChanges(huge, `${huge}y`), null)
})

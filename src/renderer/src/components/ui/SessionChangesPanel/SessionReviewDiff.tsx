import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { structuredPatch } from 'diff'
import type { DiffOnMount } from '@monaco-editor/react'
import type { ParsedFileDiff } from '../../../utils/diffParser'
import AppIcon from '../AppIcon/AppIcon'
import { getLanguage } from '../CodePreview/CodePreview'
import SafeDiffEditor from '../SafeDiffEditor/SafeDiffEditor'

interface Props {
  diff: ParsedFileDiff
  light: boolean
  canSplit: boolean
  split: boolean
  onToggleSplit: () => void
}

/** Строк контекста вокруг каждой правки — как в git diff. */
const CONTEXT_LINES = 3
/** Очень большие файлы не сжимаем в рендерере — панель откроется медленно. */
const MAX_CONDENSE_CHARS = 150_000

export interface CondensedDiff {
  original: string
  modified: string
  /** Сколько блоков правок осталось после сжатия. */
  hunks: number
}

/**
 * Сжимает версии файла до самих правок: оставляет hunks с CONTEXT_LINES
 * строками контекста, а пропущенные куски заменяет метками с реальными
 * номерами строк. Monaco получает компактный текст, поэтому в панели видно
 * изменение, а не файл целиком.
 *
 * null — сжимать нечего (версии совпадают) или файл слишком большой.
 */
export function condenseToChanges(original: string, modified: string): CondensedDiff | null {
  if (original === modified) return null
  if (original.length + modified.length > MAX_CONDENSE_CHARS) return null
  const { hunks } = structuredPatch('', '', original, modified, '', '', { context: CONTEXT_LINES })
  if (!hunks.length) return null

  const before: string[] = []
  const after: string[] = []
  // Реальные номера строк на границах пропущенных кусков.
  let originalLine = 1
  let modifiedLine = 1

  hunks.forEach((hunk, index) => {
    if (index === 0 && hunk.oldStart > 1) {
      before.push(`// ... строки 1–${hunk.oldStart - 1}`)
      after.push(`// ... строки 1–${hunk.newStart - 1}`)
    } else if (index > 0) {
      before.push(`// ... строки ${originalLine}–${hunk.oldStart - 1}`)
      after.push(`// ... строки ${modifiedLine}–${hunk.newStart - 1}`)
    }

    for (const line of hunk.lines) {
      // "\ No newline at end of file" — служебная строка патча, не контент.
      if (line.startsWith('\\')) continue
      const text = line.slice(1)
      if (line.startsWith('-')) before.push(text)
      else if (line.startsWith('+')) after.push(text)
      else {
        before.push(text)
        after.push(text)
      }
    }

    originalLine = hunk.oldStart + hunk.oldLines
    modifiedLine = hunk.newStart + hunk.newLines
  })

  const originalLines = original.split('\n').length
  const modifiedLines = modified.split('\n').length
  if (originalLine <= originalLines) before.push(`// ... строки ${originalLine}–${originalLines}`)
  if (modifiedLine <= modifiedLines) after.push(`// ... строки ${modifiedLine}–${modifiedLines}`)

  return { original: before.join('\n'), modified: after.join('\n'), hunks: hunks.length }
}

export default function SessionReviewDiff({ diff, light, canSplit, split, onToggleSplit }: Props) {
  const editorRef = useRef<Parameters<DiffOnMount>[0] | null>(null)
  const subscriptionRef = useRef<{ dispose: () => void } | null>(null)
  const [changeCount, setChangeCount] = useState(0)
  const sideBySide = canSplit && split

  const condensed = useMemo(
    () => condenseToChanges(diff.original, diff.modified),
    [diff.original, diff.modified],
  )

  useEffect(() => () => {
    subscriptionRef.current?.dispose()
    editorRef.current = null
  }, [])

  const onMount = useCallback<DiffOnMount>(editor => {
    editorRef.current = editor
    const update = () => setChangeCount(editor.getLineChanges()?.length ?? 0)
    subscriptionRef.current?.dispose()
    subscriptionRef.current = editor.onDidUpdateDiff(update)
    update()
  }, [])

  return (
    <>
      <div className="session-review__diff-tools">
        <div className="session-review__diff-jump" role="group" aria-label="Переход между правками">
          <button type="button" className="session-review__icon-button" title="Предыдущая правка" aria-label="Предыдущая правка" disabled={!changeCount} onClick={() => editorRef.current?.goToDiff('previous')}>
            <AppIcon name="arrowUp" size="xs" />
          </button>
          <button type="button" className="session-review__icon-button" title="Следующая правка" aria-label="Следующая правка" disabled={!changeCount} onClick={() => editorRef.current?.goToDiff('next')}>
            <AppIcon name="arrowDown" size="xs" />
          </button>
          <span>Блоки правок{changeCount > 0 && <span className="session-review__block-count">{changeCount}</span>}</span>
        </div>
        {canSplit && (
          <button type="button" className="session-review__text-button" title="Сравнить исходную и изменённую версии рядом" aria-pressed={sideBySide} onClick={onToggleSplit}>
            <AppIcon name="columns" size="xs" /> До / После
          </button>
        )}
      </div>
      {sideBySide && <div className="session-review__diff-labels" aria-hidden="true"><span>До</span><span>После</span></div>}
      <div className="session-review__editor">
        <SafeDiffEditor
          original={condensed?.original ?? diff.original}
          modified={condensed?.modified ?? diff.modified}
          language={getLanguage(diff.filePath)}
          theme={light ? 'light' : 'vs-dark'}
          onMount={onMount}
          options={{
            readOnly: true,
            originalEditable: false,
            fontSize: 13,
            fontFamily: 'var(--font-mono)',
            automaticLayout: true,
            renderSideBySide: sideBySide,
            enableSplitViewResizing: false,
            useInlineViewWhenSpaceIsLimited: false,
            renderIndicators: true,
            experimental: { useTrueInlineView: true },
            // Контент уже сжат до правок; схлопывание остаётся страховкой для
            // случая, когда пришлось показать файл целиком (слишком большой).
            hideUnchangedRegions: {
              enabled: !condensed,
              contextLineCount: CONTEXT_LINES,
              minimumLineCount: CONTEXT_LINES,
              revealLineCount: 10,
            },
            scrollBeyondLastLine: false,
            wordWrap: 'on',
            diffWordWrap: 'on',
            lineNumbersMinChars: 3,
            glyphMargin: false,
            folding: false,
            minimap: { enabled: false },
            padding: { top: 10, bottom: 10 },
          }}
        />
      </div>
    </>
  )
}

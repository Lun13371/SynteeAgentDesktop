import { useCallback, useEffect, useRef, useState } from 'react'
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

export default function SessionReviewDiff({ diff, light, canSplit, split, onToggleSplit }: Props) {
  const editorRef = useRef<Parameters<DiffOnMount>[0] | null>(null)
  const subscriptionRef = useRef<{ dispose: () => void } | null>(null)
  const [changeCount, setChangeCount] = useState(0)
  const sideBySide = canSplit && split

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
          original={diff.original}
          modified={diff.modified}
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
            hideUnchangedRegions: { enabled: true, contextLineCount: 3 },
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

/* eslint-disable react-hooks/set-state-in-effect */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import AppIcon from '../AppIcon/AppIcon'
import FileIcon from '../FileIcon/FileIcon'
import { basename, dirname, type ParsedFileDiff } from '../../../utils/diffParser'
import type { CheckpointMeta, LastTurnChanges, RewindResult } from '../../../../../shared/types'
import { useChatStore } from '../../../store/chat.store'
import { useUIStore } from '../../../store/ui.store'
import { ChangeCounts, ReviewActions, ReviewEmpty } from './SessionReviewControls'
import SessionReviewDiff from './SessionReviewDiff'
import { fileCountLabel, fileStateLabel, getHistoryTurns, getReviewTurns, indexByPath, loadReviewDiffs, reviewPathKey, selectFocusTurn, type ReviewTurn } from './sessionReviewData'
import './SessionChangesPanel.css'

interface SessionChangesPanelProps {
  chatId?: string | null
  visible?: boolean
}

type View = 'latest' | 'history'
type Selection = { turnId: string; key: string }
type PendingUndo =
  | { kind: 'file'; turn: ReviewTurn; path: string }
  | { kind: 'files' | 'chat'; turn: ReviewTurn }
type DiffState = { turnId: string; diffs: ParsedFileDiff[]; loading?: boolean; error?: string }

const twoPaneWidth = 740
const splitDiffWidth = 870
const clock = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' })
const dateTime = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const fullDate = new Intl.DateTimeFormat('ru', { dateStyle: 'full', timeStyle: 'short' })
const lightThemes = new Set(['light', 'paper', 'latte', 'sepia', 'dawn', 'mist', 'mint', 'sakura', 'sunsetPaper', 'porcelain', 'citrus'])
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const turnTitle = (cp: CheckpointMeta) => cp.name || cp.userPromptPreview || 'Запрос без текста'
const formatDate = (ms: number) => new Date(ms).toDateString() === new Date().toDateString() ? clock.format(ms) : dateTime.format(ms)

function TurnMeta({ turn }: { turn: ReviewTurn }) {
  const { checkpoint, paths, stats } = turn
  return (
    <div className="session-review__meta">
      <time dateTime={new Date(checkpoint.createdAt).toISOString()} title={fullDate.format(checkpoint.createdAt)}>{formatDate(checkpoint.createdAt)}</time>
      <span>{paths.length ? fileCountLabel(paths.length) : 'Без правок'}</span>
      {stats && <ChangeCounts added={stats.totalAdded} deleted={stats.totalDeleted} />}
    </div>
  )
}

function UndoDialog({ action, onClose, onConfirm }: { action: PendingUndo; onClose: () => void; onConfirm: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const id = useId()
  const title = action.kind === 'file' ? 'Отменить изменения файла?' : action.kind === 'files' ? 'Откатить файлы запроса?' : 'Откатить чат до этой точки?'
  const detail = action.kind === 'file'
    ? 'Файл будет восстановлен к состоянию до этого запроса. Более поздние правки этого файла могут быть потеряны. Сообщения не изменятся.'
    : action.kind === 'files'
      ? 'Файлы запроса будут восстановлены к состоянию до него. Более поздние правки в этих файлах могут быть потеряны. Сообщения не изменятся.'
      : 'Этот запрос и его ответ останутся. Более поздние сообщения и правки будут убраны, контекст вернётся к этой точке.'

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    cancel.current?.focus()
    return () => element?.close()
  }, [])

  return (
    <dialog ref={dialog} className="session-review__dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-detail`} onCancel={event => { event.preventDefault(); onClose() }}>
      <span className="session-review__dialog-icon"><AppIcon name="alertTriangle" size="md" /></span>
      <h3 id={`${id}-title`}>{title}</h3>
      <p className="session-review__dialog-target" title={action.kind === 'file' ? action.path : undefined}>
        {action.kind === 'file' ? basename(action.path) : turnTitle(action.turn.checkpoint)}
      </p>
      <p id={`${id}-detail`}>{detail}</p>
      <div className="session-review__dialog-buttons">
        <button ref={cancel} type="button" className="session-review__text-button" onClick={onClose}>Отмена</button>
        <button type="button" className="session-review__text-button session-review__danger-button" onClick={onConfirm}>
          {action.kind === 'chat' ? 'Откатить чат' : action.kind === 'files' ? 'Откатить файлы' : 'Восстановить файл'}
        </button>
      </div>
    </dialog>
  )
}

export default function SessionChangesPanel({ chatId, visible = true }: SessionChangesPanelProps) {
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const diffHeading = useRef<HTMLSpanElement>(null)
  const focusDiff = useRef(false)
  const focusList = useRef<{ key?: string } | null>(null)
  const refreshId = useRef(0)
  const [layout, setLayout] = useState<'narrow' | 'wide' | 'split'>('narrow')
  const [split, setSplit] = useState(false)
  const [view, setView] = useState<View>('latest')
  const [historyTurnId, setHistoryTurnId] = useState<string | null>(null)
  const [fileSelection, setFileSelection] = useState<Selection | null>(null)
  const [onlyChanges, setOnlyChanges] = useState(false)
  const [search, setSearch] = useState('')
  const [checkpoints, setCheckpoints] = useState<CheckpointMeta[]>([])
  const [turnStats, setTurnStats] = useState<Record<string, LastTurnChanges>>({})
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [diffState, setDiffState] = useState<DiffState | null>(null)
  const [diffRetry, setDiffRetry] = useState(0)
  const [undoStatus, setUndoStatus] = useState<{ turnId: string; paths: Set<string> } | null>(null)
  const [filesRevision, setFilesRevision] = useState(0)
  const [redoId, setRedoId] = useState<string | null>(null)
  const [pendingUndo, setPendingUndo] = useState<PendingUndo | null>(null)
  const [working, setWorking] = useState(false)

  const sessionFocus = useUIStore(s => s.sessionFocus?.chatId === chatId ? s.sessionFocus : null)
  const theme = useUIStore(s => s.theme)
  const lastTurn = useChatStore(s => chatId ? s.lastTurnChangesByChat[chatId] : undefined)
  const running = useChatStore(s => {
    if (!chatId) return false
    const status = s.runStatusByChat[chatId]?.status
    return status === 'running' || status === 'compacting' || !!s.liveByChat[chatId]?.isAgentRunning
  })

  const turns = useMemo(() => getReviewTurns(checkpoints, turnStats, lastTurn), [checkpoints, turnStats, lastTurn])
  const latest = turns.find(turn => turn.paths.length > 0)
  const history = useMemo(() => getHistoryTurns(turns, onlyChanges, search), [turns, onlyChanges, search])
  const turn = view === 'latest' ? latest : turns.find(item => item.checkpoint.id === historyTurnId)
  const checkpoint = turn?.checkpoint
  const turnId = checkpoint?.id
  const hasFiles = !!turn?.paths.length
  const selectedKey = fileSelection && fileSelection.turnId === turnId ? fileSelection.key : null
  const fileIndex = turn && selectedKey ? turn.paths.findIndex(path => reviewPathKey(path) === selectedKey) : -1
  const filePath = fileIndex >= 0 ? turn?.paths[fileIndex] : undefined
  const fileKey = filePath ? reviewPathKey(filePath) : undefined
  const wide = layout !== 'narrow'
  const diffResult = diffState?.turnId === turnId ? diffState : null
  const diffsByPath = useMemo(() => indexByPath(diffResult?.diffs ?? [], diff => diff.filePath), [diffResult])
  const fileDiff = fileKey ? diffsByPath.get(fileKey) : undefined
  const fileStats = fileKey ? turn?.statsByPath.get(fileKey) ?? fileDiff : undefined
  const fileRestored = (key: string) => undoStatus?.turnId === turnId && !!undoStatus?.paths.has(key)
  const mutationBlocked = working || running

  useEffect(() => {
    if (!visible || !root.current) return
    const el = root.current
    const measure = (width: number) => {
      if (width > 0) setLayout(width >= splitDiffWidth ? 'split' : width >= twoPaneWidth ? 'wide' : 'narrow')
    }
    measure(el.clientWidth)
    const observer = new ResizeObserver(entries => measure(entries[0].contentRect.width))
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible])

  const refresh = useCallback(async () => {
    if (!chatId) return
    const id = ++refreshId.current
    const chat = window.syntee.chat
    setLoading(true)
    setLoadError(null)
    try {
      const data = await chat.getSessionTimeline(chatId) as CheckpointMeta[]
      if (id !== refreshId.current) return
      setCheckpoints(data)
      const [stats, rewind] = await Promise.all([
        chat.getSessionTurnChanges(chatId).catch(() => null),
        chat.getLastRewind(chatId).catch(() => null),
      ])
      if (id !== refreshId.current) return
      setTurnStats(stats ?? {})
      const canRedo = rewind && await chat.canRedo(chatId, rewind.rewindMessageId).catch(() => false)
      if (id === refreshId.current) setRedoId(canRedo ? rewind.rewindMessageId : null)
    } catch (error) {
      if (id === refreshId.current) setLoadError(errorText(error))
    } finally {
      if (id === refreshId.current) setLoading(false)
    }
  }, [chatId])

  useEffect(() => {
    if (!chatId || !visible) return
    const counter = refreshId
    void refresh()
    const forChat = (data: unknown) => (data as { chatId: string }).chatId === chatId
    const stopCreated = window.syntee.on('chat:checkpoint:created', data => { if (forChat(data)) void refresh() })
    const stopRewound = window.syntee.on('chat:rewound', data => {
      if (!forChat(data)) return
      setHistoryTurnId(null)
      setFileSelection(null)
      setDiffState(null)
      setPendingUndo(null)
      setRedoId(null)
      setFilesRevision(rev => rev + 1)
      void refresh()
    })
    const stopRestored = window.syntee.on('chat:files:restored', data => {
      if (!forChat(data)) return
      // Recheck the undo ledger; keep the already displayed historical diff.
      setFilesRevision(rev => rev + 1)
    })
    return () => { ++counter.current; stopCreated(); stopRewound(); stopRestored() }
  }, [chatId, visible, refresh])

  useEffect(() => {
    if (!visible) setPendingUndo(null)
  }, [visible])

  useEffect(() => {
    if (!visible || !sessionFocus || loading || loadError) return
    if (!sessionFocus.userMessageId && running && sessionFocus.filePath) return
    const requested = selectFocusTurn(turns, sessionFocus.userMessageId)
    if (sessionFocus.userMessageId && !requested) return // the checkpoint event may arrive after the click
    const path = sessionFocus.filePath && requested?.paths.find(p => reviewPathKey(p) === reviewPathKey(sessionFocus.filePath!))
    useUIStore.getState().setSessionFocus(null)
    setPendingUndo(null)
    setView(!requested || requested === latest ? 'latest' : 'history')
    setHistoryTurnId(requested && requested !== latest ? requested.checkpoint.id : null)
    setFileSelection(path && requested ? { turnId: requested.checkpoint.id, key: reviewPathKey(path) } : null)
  }, [visible, sessionFocus, turns, latest, loading, loadError, running])

  useEffect(() => {
    if (!chatId || !visible || !checkpoint || !hasFiles) return
    let active = true
    void window.syntee.chat.getConsumedPerFileUndoPaths(chatId, checkpoint.userMessageId).then(paths => {
      if (active) setUndoStatus({ turnId: checkpoint.id, paths: new Set(paths.map(reviewPathKey)) })
    }).catch(() => { /* Ledger availability does not block review. */ })
    return () => { active = false }
  }, [chatId, visible, checkpoint, hasFiles, filesRevision])

  const needsDiff = !!filePath
  const hasDiff = diffResult != null && !diffResult.loading && !diffResult.error
  useEffect(() => {
    if (!chatId || !visible || !checkpoint || !needsDiff || hasDiff) return
    let active = true
    setDiffState({ turnId: checkpoint.id, diffs: [], loading: true })
    void loadReviewDiffs(chatId, checkpoint).then(diffs => {
      if (active) setDiffState({ turnId: checkpoint.id, diffs })
    }).catch(error => {
      if (active) setDiffState({ turnId: checkpoint.id, diffs: [], error: errorText(error) })
    })
    return () => { active = false }
  }, [chatId, visible, checkpoint, needsDiff, hasDiff, diffRetry])

  useEffect(() => {
    if (!visible) return
    if (filePath && focusDiff.current) {
      focusDiff.current = false
      diffHeading.current?.focus({ preventScroll: true })
    } else if (!filePath && focusList.current) {
      const { key } = focusList.current
      focusList.current = null
      const item = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('[data-review-key]') ?? [])
        .find(button => button.dataset.reviewKey === key)
      if (item) item.focus()
      else list.current?.focus()
    }
  }, [filePath, turnId, visible])

  const clearFocusRequest = () => {
    if (sessionFocus) useUIStore.getState().setSessionFocus(null)
  }

  const changeView = (next: View) => {
    clearFocusRequest()
    setView(next)
    setHistoryTurnId(null)
    setFileSelection(null)
    setPendingUndo(null)
  }

  const selectFile = (path: string, moveFocus = false) => {
    if (!turnId) return
    clearFocusRequest()
    focusDiff.current = moveFocus && !wide
    setFileSelection({ turnId, key: reviewPathKey(path) })
  }

  const showFiles = () => {
    focusList.current = { key: fileKey }
    setFileSelection(null)
  }

  const showHistory = () => {
    focusList.current = { key: turnId }
    changeView('history')
  }

  const executeUndo = async (target: PendingUndo) => {
    if (!chatId || mutationBlocked) return
    const chat = window.syntee.chat
    const userId = target.turn.checkpoint.userMessageId
    setPendingUndo(null)
    setWorking(true)
    setActionError(null)
    try {
      if (target.kind === 'chat') {
        const result = await chat.rewindTo(chatId, userId) as RewindResult
        if (result.error) throw new Error(result.error)
      } else {
        const result = target.kind === 'file'
          ? await chat.undoCheckpointFile(chatId, userId, target.path)
          : await chat.undoCheckpointFiles(chatId, userId)
        if (result.error) throw new Error(result.error)
        if ('failed' in result && result.failed?.length) {
          setActionError(`Не удалось восстановить часть файлов:\n${result.failed.join('\n')}`)
        }
        setFilesRevision(rev => rev + 1)
      }
    } catch (error) {
      setActionError(errorText(error))
    } finally {
      setWorking(false)
    }
  }

  const redo = async () => {
    if (!chatId || !redoId || mutationBlocked) return
    setWorking(true)
    setActionError(null)
    try {
      const result = await window.syntee.chat.redo(chatId, redoId) as { error?: string }
      if (result.error) throw new Error(result.error)
    } catch (error) {
      setActionError(errorText(error))
    } finally {
      setWorking(false)
    }
  }

  if (!chatId) return <div className="session-review"><ReviewEmpty icon="history" title="Нет активного чата">Откройте чат, чтобы просмотреть его изменения.</ReviewEmpty></div>

  return (
    <div ref={root} className={`session-review${wide && turn && hasFiles ? ' session-review--wide' : ''}${filePath ? ' session-review--file' : ''}`}>
      <header className="session-review__top">
        <div className="session-review__switch" role="group" aria-label="Раздел сессии">
          <button type="button" aria-pressed={view === 'latest'} onClick={() => changeView('latest')}><AppIcon name="filePen" size="xs" /> Последние правки</button>
          <button type="button" aria-pressed={view === 'history'} onClick={() => changeView('history')}><AppIcon name="history" size="xs" /> История</button>
        </div>
        <button type="button" className="session-review__icon-button" title="Обновить историю" aria-label="Обновить историю" disabled={loading} onClick={() => void refresh()}>
          <AppIcon name="refreshCw" size="sm" animation={loading ? 'spin' : 'none'} />
        </button>
      </header>

      {redoId && (
        <div className="session-review__notice">
          <span><AppIcon name="rewind" size="xs" /> Чат откачен</span>
          <button type="button" className="session-review__text-button" disabled={mutationBlocked} onClick={() => void redo()}>Отменить откат</button>
        </div>
      )}
      {actionError && (
        <div className="session-review__notice session-review__notice--error">
          <span role="alert">{actionError}</span>
          <button type="button" className="session-review__icon-button" aria-label="Закрыть ошибку" onClick={() => setActionError(null)}><AppIcon name="x" size="xs" /></button>
        </div>
      )}
      {loadError && turns.length > 0 && <div role="alert" className="session-review__notice session-review__notice--error">Не удалось обновить историю: {loadError}</div>}
      {working && <div className="session-review__progress" role="status"><AppIcon name="loader" size="xs" animation="spin" /> Восстановление…</div>}

      <div className="session-review__body">
        <section className="session-review__browser" aria-label={turn ? 'Файлы запроса' : 'Запросы сессии'}>
          {!turn && view === 'history' && (turns.length > 0 || search || onlyChanges) && (
            <div className="session-review__filters">
              <div className="session-review__search">
                <AppIcon name="search" size="sm" tone="muted" />
                <input type="search" aria-label="Поиск по запросам и файлам" placeholder="Поиск по запросам и файлам…" value={search} onChange={event => setSearch(event.target.value)} />
                {search && <button type="button" className="session-review__icon-button" aria-label="Очистить поиск" onClick={() => setSearch('')}><AppIcon name="x" size="xs" /></button>}
              </div>
              <label className="session-review__filter"><input type="checkbox" checked={onlyChanges} onChange={event => setOnlyChanges(event.target.checked)} /> Только с правками</label>
            </div>
          )}

          {turn && (
            <div className="session-review__summary">
              {view === 'history' && (
                <button type="button" className="session-review__back" onClick={showHistory}><AppIcon name="chevronLeft" size="xs" /> К истории</button>
              )}
              <div className="session-review__summary-main">
                <div className="session-review__summary-text">
                  <h2 title={turnTitle(turn.checkpoint)}>{turnTitle(turn.checkpoint)}</h2>
                  <TurnMeta turn={turn} />
                </div>
                <ReviewActions key={`turn:${turnId}`} label="Действия запроса" actions={[
                  ...(turn.paths.length ? [{ label: 'Откатить файлы запроса', icon: 'undo' as const, disabled: mutationBlocked || turn.paths.every(path => fileRestored(reviewPathKey(path))), run: () => setPendingUndo({ kind: 'files', turn }) }] : []),
                  { label: 'Откатить чат до этой точки', icon: 'rewind', disabled: mutationBlocked, run: () => setPendingUndo({ kind: 'chat', turn }) },
                ]} />
              </div>
            </div>
          )}
          <div ref={list} className="session-review__list" tabIndex={-1} key={turnId ?? view}>
            {turn ? turn.paths.length > 0 ? (
              <ul aria-label="Изменённые файлы">
                {turn.paths.map(path => {
                  const key = reviewPathKey(path)
                  const stats = turn.statsByPath.get(key)
                  const counts = stats ?? diffsByPath.get(key)
                  const state = fileRestored(key) ? 'Восстановлен' : fileStateLabel(stats)
                  const name = basename(path)
                  const dir = dirname(path)
                  return (
                    <li key={key}>
                      <button type="button" className="session-review__row session-review__file-row" data-review-key={key} aria-current={key === fileKey ? 'true' : undefined} title={path} onClick={() => selectFile(path, true)}>
                        <FileIcon name={name} size={17} />
                        <span className="session-review__row-content">
                          <span className="session-review__file-name">{name}</span>
                          {(dir || state) && <span className="session-review__file-meta">{state && <span>{state}</span>}{dir && <span className="session-review__path" dir="auto">{dir}</span>}</span>}
                        </span>
                        {counts && <ChangeCounts added={counts.added} deleted={counts.deleted} />}
                        <AppIcon name="chevronRight" size="xs" tone="muted" />
                      </button>
                    </li>
                  )
                })}
              </ul>
            ) : <ReviewEmpty icon="fileText" title="В этом запросе нет правок файлов" />
              : loading && !turns.length ? <div role="status" className="session-review__empty"><AppIcon name="loader" size="md" animation="spin" /> Загрузка истории…</div>
              : loadError && !turns.length ? <ReviewEmpty icon="alertCircle" title="Не удалось загрузить историю">{loadError}<button type="button" className="session-review__text-button" onClick={() => void refresh()}>Повторить</button></ReviewEmpty>
              : view === 'latest' ? <ReviewEmpty icon="filePen" title="Пока нет изменений файлов">Здесь появятся файлы последнего запроса с правками.</ReviewEmpty>
              : history.length > 0 ? (
                <ul aria-label="История запросов">
                  {history.map(item => (
                    <li key={item.checkpoint.id}>
                      <button type="button" className="session-review__row session-review__turn-row" data-review-key={item.checkpoint.id} title={turnTitle(item.checkpoint)} onClick={() => {
                        clearFocusRequest()
                        setHistoryTurnId(item.checkpoint.id)
                        setFileSelection(null)
                        focusList.current = {}
                      }}>
                        <AppIcon name={item.checkpoint.name ? 'pin' : item.paths.length ? 'filePen' : 'messageSquare'} size="sm" tone="muted" />
                        <div className="session-review__row-content"><div className="session-review__turn-name">{turnTitle(item.checkpoint)}</div><TurnMeta turn={item} /></div>
                        <AppIcon name="chevronRight" size="xs" tone="muted" />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : <ReviewEmpty icon={search.trim() ? 'search' : 'history'} title={search.trim() ? 'Ничего не найдено' : onlyChanges ? 'Нет запросов с правками' : 'Пока нет запросов'}>
                {search.trim() ? 'Попробуйте другой запрос или имя файла.' : onlyChanges ? 'Снимите фильтр, чтобы показать всю историю.' : 'Отправьте сообщение, чтобы начать историю сессии.'}
              </ReviewEmpty>}
          </div>
        </section>

        {wide && hasFiles && !filePath && (
          <section className="session-review__preview" aria-label="Просмотр изменений"><ReviewEmpty icon="code" title="Выберите файл">Изменения выбранного файла появятся здесь.</ReviewEmpty></section>
        )}
        {filePath && turn && (
          <section className="session-review__preview" aria-label="Просмотр изменений">
            <div className="session-review__file-header">
              <div className="session-review__file-nav">
                {!wide && <button type="button" className="session-review__back" onClick={showFiles}><AppIcon name="chevronLeft" size="xs" /> Файлы</button>}
                <div className="session-review__pager" role="group" aria-label="Переход между файлами">
                  <button type="button" className="session-review__icon-button" aria-label="Предыдущий файл" title="Предыдущий файл" disabled={fileIndex <= 0} onClick={() => selectFile(turn.paths[fileIndex - 1])}><AppIcon name="chevronLeft" size="xs" /></button>
                  <span aria-live="polite">{fileIndex + 1} из {turn.paths.length}</span>
                  <button type="button" className="session-review__icon-button" aria-label="Следующий файл" title="Следующий файл" disabled={fileIndex >= turn.paths.length - 1} onClick={() => selectFile(turn.paths[fileIndex + 1])}><AppIcon name="chevronRight" size="xs" /></button>
                </div>
              </div>
              <div className="session-review__file-heading">
                <FileIcon name={basename(filePath)} size={18} />
                <div className="session-review__row-content" title={filePath}>
                  <span ref={diffHeading} className="session-review__file-name" tabIndex={-1}>{basename(filePath)}</span>
                  <span className="session-review__file-meta">{fileKey && fileRestored(fileKey) ? <span>Восстановлен</span> : fileKey && fileStateLabel(turn.statsByPath.get(fileKey))}<span className="session-review__path" dir="auto">{dirname(filePath)}</span></span>
                </div>
                {fileStats && <ChangeCounts added={fileStats.added} deleted={fileStats.deleted} />}
                <ReviewActions key={`file:${turnId}:${fileKey}`} label="Действия файла" actions={[
                  { label: 'Отменить изменения файла', icon: 'undo', disabled: mutationBlocked || !!(fileKey && fileRestored(fileKey)), run: () => setPendingUndo({ kind: 'file', turn, path: filePath }) },
                ]} />
              </div>
            </div>
            {diffResult?.error ? (
              <ReviewEmpty icon="alertCircle" title="Не удалось загрузить изменения">{diffResult.error}<button type="button" className="session-review__text-button" onClick={() => setDiffRetry(count => count + 1)}>Повторить</button></ReviewEmpty>
            ) : !diffResult || diffResult.loading ? (
              <div className="session-review__empty" role="status"><AppIcon name="loader" size="md" animation="spin" /> Загрузка изменений…</div>
            ) : fileDiff && (fileDiff.original || fileDiff.modified || fileDiff.added || fileDiff.deleted) ? (
              <SessionReviewDiff key={`${turnId}:${fileKey}`} diff={fileDiff} light={lightThemes.has(theme)} canSplit={layout === 'split'} split={split} onToggleSplit={() => setSplit(value => !value)} />
            ) : <ReviewEmpty icon="fileText" title="Нет текстовых изменений для просмотра">Для этого файла не сохранилось текстовое сравнение или содержимое не изменилось.</ReviewEmpty>}
          </section>
        )}
      </div>
      {visible && pendingUndo && <UndoDialog action={pendingUndo} onClose={() => setPendingUndo(null)} onConfirm={() => { void executeUndo(pendingUndo) }} />}
    </div>
  )
}

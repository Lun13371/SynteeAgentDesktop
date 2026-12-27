import { useCallback, useEffect, useState } from 'react'
import AppIcon from '../../components/ui/AppIcon/AppIcon'

interface ProjectOption {
  id: string
  name: string
  workdir: string
}

interface ProjectTask {
  id: string
  title: string
  status: string
  goal?: string | null
  completed: string[]
  remaining: string[]
  decisions?: string[]
  modifiedFiles: string[]
  verification?: Record<string, string>
  nextAction?: string | null
  updatedAt: number
}

interface Diagnosis {
  query: string
  durationMs: number
  results: Array<{ source: string; score: number; title: string | null; id: string | null; snippet: string }>
  bySource: Record<string, number>
  curatedSummary: string
  curatedChars: number
  activeTasks: ProjectTask[]
  notes: string[]
}

interface CleanupReport {
  dryRun: boolean
  totalItems: number
  duplicateGroups: Array<{ keepId: string; keepTitle: string; deleteIds: string[]; preview: string }>
  staleCandidates: number
  archivedOldCandidates: number
  deletedDuplicates: number
  deletedStale: number
  deletedArchived: number
}

interface Props {
  selectedProjectId: string
  onSelectProject: (id: string) => void
  projects: ProjectOption[]
}

const TASK_STATUS_LABEL: Record<string, string> = {
  active: 'в работе',
  paused: 'на паузе',
  blocked: 'заблокирована',
  done: 'завершена',
  cancelled: 'отменена',
}

function apiMemory(): any {
  return (window as any).syntee?.memory
}
function apiTasks(): any {
  return (window as any).syntee?.tasks
}

export default function MemoryInsightsTab({ selectedProjectId, onSelectProject, projects }: Props) {
  const [tasks, setTasks] = useState<ProjectTask[]>([])
  const [includeDone, setIncludeDone] = useState(false)
  const [query, setQuery] = useState('')
  const [diagnosis, setDiagnosis] = useState<Diagnosis | null>(null)
  const [diagBusy, setDiagBusy] = useState(false)
  const [cleanup, setCleanup] = useState<CleanupReport | null>(null)
  const [cleanupBusy, setCleanupBusy] = useState(false)

  const loadTasks = useCallback(async () => {
    if (!selectedProjectId) { setTasks([]); return }
    try {
      const list = await apiTasks()?.list(selectedProjectId, { includeDone }) ?? []
      setTasks(list)
    } catch { setTasks([]) }
  }, [selectedProjectId, includeDone])

  // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка задач проекта при смене проекта/фильтра
  useEffect(() => { void loadTasks() }, [loadTasks])

  const runDiagnose = useCallback(async () => {
    setDiagBusy(true)
    try {
      const result = await apiMemory()?.diagnose({ query, projectId: selectedProjectId || undefined })
      setDiagnosis(result ?? null)
    } catch { setDiagnosis(null) } finally { setDiagBusy(false) }
  }, [query, selectedProjectId])

  const runCleanup = useCallback(async (dryRun: boolean) => {
    if (!dryRun) {
      const confirmed = window.confirm('Удалить найденные дубликаты и устаревшие записи? Действие необратимо. Сначала посмотрите предпросмотр.')
      if (!confirmed) return
    }
    setCleanupBusy(true)
    try {
      const report = await apiMemory()?.cleanup({ dryRun, projectId: selectedProjectId || undefined })
      setCleanup(report ?? null)
      if (!dryRun) { await loadTasks() }
    } catch { /* ok */ } finally { setCleanupBusy(false) }
  }, [selectedProjectId, loadTasks])

  const setStatus = useCallback(async (id: string, status: string) => {
    try { await apiTasks()?.setStatus(id, status); await loadTasks() } catch { /* ok */ }
  }, [loadTasks])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18, padding: '4px 2px 24px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, opacity: 0.7 }}>Проект:</span>
        <select
          value={selectedProjectId}
          onChange={e => onSelectProject(e.target.value)}
          style={{ padding: '6px 10px', borderRadius: 8, background: 'rgba(127,127,127,0.12)', border: '1px solid rgba(127,127,127,0.3)', color: 'inherit' }}
        >
          <option value="">Все / без проекта</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>

      {/* ── Незавершённые задачи проекта ── */}
      <section>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
          <h3 style={{ margin: 0, fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
            <AppIcon name="listChecks" size="sm" /> Незавершённые задачи проекта
          </h3>
          <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6, opacity: 0.8 }}>
            <input type="checkbox" checked={includeDone} onChange={e => setIncludeDone(e.target.checked)} />
            показывать завершённые
          </label>
        </div>
        {!selectedProjectId && <div style={{ fontSize: 13, opacity: 0.7 }}>Выберите проект, чтобы увидеть его задачи.</div>}
        {selectedProjectId && tasks.length === 0 && (
          <div style={{ fontSize: 13, opacity: 0.7 }}>Нет задач. Они появляются автоматически, когда агент ведёт план работы (update_todo) в чатах проекта.</div>
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {tasks.map(task => (
            <div key={task.id} style={{ border: '1px solid rgba(127,127,127,0.25)', borderRadius: 10, padding: 12, background: 'rgba(127,127,127,0.06)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 14 }}>{task.title}</strong>
                <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999, background: 'rgba(127,127,127,0.18)' }}>
                  {TASK_STATUS_LABEL[task.status] ?? task.status}
                </span>
                <span style={{ fontSize: 11, opacity: 0.6 }}>обновлено {new Date(task.updatedAt).toLocaleString('ru')}</span>
                <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                  {task.status === 'active' && (
                    <button type="button" onClick={() => setStatus(task.id, 'paused')} style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, cursor: 'pointer' }}>Пауза</button>
                  )}
                  {(task.status === 'paused' || task.status === 'blocked') && (
                    <button type="button" onClick={() => setStatus(task.id, 'active')} style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, cursor: 'pointer' }}>Продолжить</button>
                  )}
                  {task.status !== 'done' && task.status !== 'cancelled' && (
                    <>
                      <button type="button" onClick={() => setStatus(task.id, 'done')} style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, cursor: 'pointer' }}>Завершить</button>
                      <button type="button" onClick={() => setStatus(task.id, 'cancelled')} style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, cursor: 'pointer' }}>Отменить</button>
                    </>
                  )}
                </span>
              </div>
              {task.remaining.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 13 }}>
                  <span style={{ opacity: 0.7 }}>Осталось: </span>{task.remaining.slice(0, 6).join('; ')}
                </div>
              )}
              {task.nextAction && <div style={{ marginTop: 4, fontSize: 12, opacity: 0.85 }}>Следующий шаг: {task.nextAction}</div>}
              {task.modifiedFiles.length > 0 && (
                <div style={{ marginTop: 4, fontSize: 12, opacity: 0.7 }}>Файлы: {task.modifiedFiles.slice(0, 6).join(', ')}</div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* ── Диагностика recall ── */}
      <section>
        <h3 style={{ margin: '0 0 8px', fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
          <AppIcon name="activity" size="sm" /> Диагностика поиска памяти
        </h3>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void runDiagnose() }}
            placeholder="Например: почему ломалось сжатие контекста"
            style={{ flex: 1, padding: '8px 10px', borderRadius: 8, background: 'rgba(127,127,127,0.12)', border: '1px solid rgba(127,127,127,0.3)', color: 'inherit' }}
          />
          <button type="button" onClick={() => void runDiagnose()} disabled={diagBusy} style={{ padding: '8px 14px', borderRadius: 8, cursor: 'pointer' }}>
            {diagBusy ? 'Ищу…' : 'Проверить'}
          </button>
        </div>
        {diagnosis && (
          <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12, opacity: 0.75 }}>
              Найдено {diagnosis.results.length} за {diagnosis.durationMs} мс
              {Object.keys(diagnosis.bySource).length > 0 && ` · ${Object.entries(diagnosis.bySource).map(([s, c]) => `${s}: ${c}`).join(', ')}`}
              {' · '}сводка в промпт: {diagnosis.curatedChars} симв.
            </div>
            {diagnosis.notes.map((n, i) => <div key={i} style={{ fontSize: 12, opacity: 0.85 }}>⚠ {n}</div>)}
            {diagnosis.results.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {diagnosis.results.slice(0, 10).map((r, i) => (
                  <div key={`${r.id ?? i}-${i}`} style={{ border: '1px solid rgba(127,127,127,0.2)', borderRadius: 8, padding: 8, fontSize: 12 }}>
                    <div style={{ display: 'flex', gap: 8, opacity: 0.75 }}>
                      <span>#{i + 1}</span><span>{r.source}</span><span>score {r.score}</span>{r.title && <strong>{r.title}</strong>}
                    </div>
                    <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{r.snippet}</div>
                  </div>
                ))}
              </div>
            )}
            {diagnosis.curatedSummary && (
              <details style={{ fontSize: 12 }}>
                <summary style={{ cursor: 'pointer' }}>Что уйдёт в системный промпт ({diagnosis.curatedChars} симв.)</summary>
                <pre style={{ whiteSpace: 'pre-wrap', fontSize: 11, opacity: 0.85 }}>{diagnosis.curatedSummary}</pre>
              </details>
            )}
          </div>
        )}
      </section>

      {/* ── Очистка памяти ── */}
      <section>
        <h3 style={{ margin: '0 0 8px', fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
          <AppIcon name="shield" size="sm" /> Очистка памяти
        </h3>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" onClick={() => void runCleanup(true)} disabled={cleanupBusy} style={{ padding: '8px 14px', borderRadius: 8, cursor: 'pointer' }}>
            Предпросмотр
          </button>
          <button type="button" onClick={() => void runCleanup(false)} disabled={cleanupBusy || !cleanup?.dryRun} style={{ padding: '8px 14px', borderRadius: 8, cursor: 'pointer' }}>
            Применить
          </button>
        </div>
        {cleanup && (
          <div style={{ marginTop: 10, fontSize: 13 }}>
            <div>{cleanup.dryRun ? 'Предпросмотр' : 'Выполнено'}: всего записей {cleanup.totalItems}.</div>
            <div>Точных дубликатов: {cleanup.duplicateGroups.reduce((n, g) => n + g.deleteIds.length, 0)}; устаревших (по forget-policy): {cleanup.staleCandidates}; старых архивных: {cleanup.archivedOldCandidates}.</div>
            {cleanup.duplicateGroups.length > 0 && (
              <div style={{ marginTop: 6 }}>
                {cleanup.duplicateGroups.slice(0, 5).map(g => (
                  <div key={g.keepId} style={{ fontSize: 12, opacity: 0.8 }}>• «{g.preview}…» — удалить {g.deleteIds.length} копий</div>
                ))}
              </div>
            )}
            {!cleanup.dryRun && (
              <div style={{ marginTop: 4 }}>Удалено: дубликатов {cleanup.deletedDuplicates}, устаревших {cleanup.deletedStale}, архивных {cleanup.deletedArchived}.</div>
            )}
          </div>
        )}
      </section>
    </div>
  )
}

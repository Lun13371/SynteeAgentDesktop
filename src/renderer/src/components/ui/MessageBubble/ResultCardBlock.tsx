// ── ResultCardBlock: карточка результата из ```result fence ───────────────
//
// ```result
// {
//   "title": "Изменения готовы",
//   "tone": "success",
//   "stats": [{ "label": "Изменено файлов", "value": 12 }, { "label": "Строк", "value": "+486 / −125" }],
//   "checks": [{ "name": "Сборка", "status": "ok" }, { "name": "TypeScript", "status": "warn", "detail": "3 замечания" }],
//   "note": "Сборка прошла, есть замечания линтера.",
//   "actions": [{ "label": "Открыть Git", "panel": "git" }, { "label": "package.json", "path": "package.json" }]
// }
// ```
//
// Действия: path → openFilePath (панель/Проводник), url → браузер,
// panel/tab → открыть вкладку правой панели. Карточка — витрина; реальные
// результаты проверок должны приходить из tool-результатов, а не из текста.

import { memo, useMemo } from 'react'
import { jsonrepair } from 'jsonrepair'
import { openFilePath } from '../../../utils/openFilePath'
import { useUIStore, type RightPanelTab } from '../../../store/ui.store'
import { useRightPanelTabsStore } from '../../../store/rightPanelTabs.store'
import './MarkdownExtras.css'

export interface ResultStat { label: string; value: string | number; hint?: string }
export interface ResultCheck { name: string; status?: string; detail?: string }
export interface ResultAction { label: string; path?: string; url?: string; panel?: string; tab?: string }

export interface ResultSpec {
  title?: string
  subtitle?: string
  tone?: string
  stats?: ResultStat[]
  checks?: ResultCheck[]
  note?: string
  actions?: ResultAction[]
}

export function parseResultSpec(code: string): ResultSpec | null {
  try {
    const obj = JSON.parse(jsonrepair(code.trim()))
    if (typeof obj !== 'object' || obj === null) return null
    const o = obj as Record<string, unknown>
    const spec: ResultSpec = {
      title: typeof o.title === 'string' ? o.title : undefined,
      subtitle: typeof o.subtitle === 'string' ? o.subtitle : undefined,
      tone: typeof o.tone === 'string' ? o.tone : undefined,
      note: typeof o.note === 'string' ? o.note : undefined,
    }
    if (Array.isArray(o.stats)) {
      spec.stats = o.stats
        .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
        .map(s => ({ label: String(s.label ?? ''), value: (typeof s.value === 'number' || typeof s.value === 'string') ? s.value : '', hint: typeof s.hint === 'string' ? s.hint : undefined }))
        .filter(s => s.label)
    }
    if (Array.isArray(o.checks)) {
      spec.checks = o.checks
        .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
        .map(s => ({ name: String(s.name ?? ''), status: typeof s.status === 'string' ? s.status.toLowerCase() : undefined, detail: typeof s.detail === 'string' ? s.detail : undefined }))
        .filter(s => s.name)
    }
    if (Array.isArray(o.actions)) {
      spec.actions = o.actions
        .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
        .map(s => ({
          label: String(s.label ?? ''),
          path: typeof s.path === 'string' ? s.path : undefined,
          url: typeof s.url === 'string' ? s.url : undefined,
          panel: typeof s.panel === 'string' ? s.panel : typeof s.tab === 'string' ? s.tab : typeof s.action === 'string' && s.action.startsWith('panel:') ? s.action.slice(6) : undefined,
        }))
        .filter(s => s.label && (s.path || s.url || s.panel))
    }
    return spec
  } catch {
    return null
  }
}

export function runResultAction(a: ResultAction, workdir?: string): void {
  if (a.url) {
    window.open(a.url, '_blank', 'noopener,noreferrer')
    return
  }
  if (a.path) {
    void openFilePath(a.path, workdir)
    return
  }
  const tab = a.panel as RightPanelTab | undefined
  if (tab) {
    useRightPanelTabsStore.getState().openPanel(tab)
    const ui = useUIStore.getState()
    ui.setAgentPanelTab(tab)
    ui.setAgentPanelOpen(true)
    void window.syntee.settings.set('agentPanelTab', tab)
    void window.syntee.settings.set('agentPanelOpen', true)
  }
}

const TONE_ICON: Record<string, string> = { success: '✓', warning: '!', error: '✕', info: 'i' }

const CHECK_ICON: Record<string, string> = { ok: '✓', warn: '!', fail: '✕', skip: '○' }

function checkTone(status?: string): string {
  switch (status) {
    case 'ok': case 'success': case 'pass': case 'passed': return 'ok'
    case 'warn': case 'warning': return 'warn'
    case 'fail': case 'error': case 'failed': return 'fail'
    default: return 'skip'
  }
}

const ResultCardBlock = memo(function ResultCardBlock({ code, workdir }: { code: string; workdir?: string }) {
  const spec = useMemo(() => parseResultSpec(code), [code])

  if (!spec) {
    return (
      <div className="md-result md-result--error">
        <div className="md-result-head">
          <span className="md-result-tone md-result-tone--error">!</span>
          <span className="md-result-title">Карточка результата: некорректный JSON</span>
        </div>
        <pre className="md-result-raw">{code.slice(0, 400)}</pre>
      </div>
    )
  }

  const tone = spec.tone && TONE_ICON[spec.tone] ? spec.tone : 'info'
  const hasBody = (spec.stats?.length ?? 0) > 0 || (spec.checks?.length ?? 0) > 0 || spec.note || (spec.actions?.length ?? 0) > 0

  return (
    <div className={`md-result md-result--${tone}`}>
      <div className="md-result-head">
        <span className={`md-result-tone md-result-tone--${tone}`}>{TONE_ICON[tone]}</span>
        <div className="md-result-head-text">
          <div className="md-result-title">{spec.title || 'Результат'}</div>
          {spec.subtitle && <div className="md-result-subtitle">{spec.subtitle}</div>}
        </div>
      </div>

      {spec.stats && spec.stats.length > 0 && (
        <div className="md-result-stats">
          {spec.stats.map((s, i) => (
            <div key={`${s.label}-${i}`} className="md-result-stat" title={s.hint}>
              <div className="md-result-stat-value">{String(s.value)}</div>
              <div className="md-result-stat-label">{s.label}</div>
            </div>
          ))}
        </div>
      )}

      {spec.checks && spec.checks.length > 0 && (
        <div className="md-result-checks">
          {spec.checks.map((c, i) => {
            const st = checkTone(c.status)
            return (
              <div key={`${c.name}-${i}`} className={`md-result-check md-result-check--${st}`}>
                <span className="md-result-check-icon">{CHECK_ICON[st]}</span>
                <span className="md-result-check-name">{c.name}</span>
                {c.detail && <span className="md-result-check-detail">{c.detail}</span>}
              </div>
            )
          })}
        </div>
      )}

      {spec.note && <div className="md-result-note">{spec.note}</div>}

      {spec.actions && spec.actions.length > 0 && (
        <div className="md-result-actions">
          {spec.actions.map((a, i) => (
            <button key={`${a.label}-${i}`} type="button" className="md-result-action" onClick={() => runResultAction(a, workdir)}>
              {a.label}
            </button>
          ))}
        </div>
      )}

      {!hasBody && null}
    </div>
  )
})

export default ResultCardBlock

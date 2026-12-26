// ── MessageSources: общий список источников сообщения ─────────────────────
//
// remarkSourcesList (utils/remarkEnhancements.ts) собирает все внешние ссылки
// markdown-блока и добавляет в конец узел md-sources с JSON в data-атрибуте.
// Здесь он рендерится карточкой: номер, фавиконка, заголовок/домен, клик —
// открыть в браузере.

import { memo, useMemo } from 'react'
import { faviconUrl } from '../../../utils/favicon'
import './MarkdownExtras.css'

interface SourceItem { url: string; title: string; host: string }

function parseSources(raw: string): SourceItem[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && typeof s.url === 'string')
      .map(s => ({ url: String(s.url), title: typeof s.title === 'string' ? s.title : '', host: typeof s.host === 'string' ? s.host : '' }))
      .filter(s => /^https?:\/\//i.test(s.url))
  } catch {
    return []
  }
}

const MessageSources = memo(function MessageSources({ raw }: { raw: string }) {
  const items = useMemo(() => parseSources(raw), [raw])
  if (items.length === 0) return null
  return (
    <div className="md-sources">
      <div className="md-sources-head">
        <span className="md-sources-head-icon" aria-hidden>🔗</span>
        <span>Источники · {items.length}</span>
      </div>
      <ol className="md-sources-list">
        {items.map((s, i) => (
          <li key={`${s.url}-${i}`} className="md-sources-item">
            <button
              type="button"
              className="md-sources-link"
              title={s.url}
              onClick={() => window.open(s.url, '_blank', 'noopener,noreferrer')}
            >
              <span className="md-sources-index">{i + 1}</span>
              <img
                className="md-sources-favicon"
                src={faviconUrl(s.host)}
                alt=""
                width={16}
                height={16}
                loading="lazy"
                onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden' }}
              />
              <span className="md-sources-text">
                <span className="md-sources-title">{s.title || s.host}</span>
                <span className="md-sources-host">{s.host}</span>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  )
})

export default MessageSources

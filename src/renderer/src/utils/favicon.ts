// ── Фавиконки для ссылок/источников ───────────────────────────────────────
// CSP рендерера разрешает img-src https: — favicon-сервис грузится лениво и
// молча скрывается при ошибке (см. onError в MessageSources / md-link).

export function faviconUrl(host: string, size = 64): string {
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=${size}`
}

/** Домен ссылки без www: «https://react.dev/docs/x» → «react.dev». */
export function hostOf(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./i, '')
  } catch {
    return ''
  }
}

/** Короткий путь ссылки для текста-замены: «/docs/hooks» (без хвоста > 24). */
export function shortPathOf(href: string): string {
  try {
    const u = new URL(href)
    let p = decodeURIComponent(u.pathname + u.search)
    if (p === '/' || !p) return ''
    if (p.length > 26) p = p.slice(0, 24) + '…'
    return p
  } catch {
    return ''
  }
}

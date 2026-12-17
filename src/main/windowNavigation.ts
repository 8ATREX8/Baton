import type { WebContents } from 'electron'

/** Production file URLs all have an opaque origin: compare the actual entry document, not just origin. */
export function allowsMainNavigation(url: string, entry: string): boolean {
  try {
    const target = new URL(url)
    const app = new URL(entry)
    if (target.username || target.password || target.protocol !== app.protocol) return false
    if (app.protocol === 'http:' || app.protocol === 'https:') return target.origin === app.origin
    if (app.protocol !== 'file:') return false
    target.hash = app.hash = ''
    return target.href === app.href
  } catch { return false }
}

// Chromium hosts the PDF viewer in internal frames. Leave those and in-memory blobs to Chromium
// and the page CSP; a frame must not navigate directly to an unrelated file or network destination.
function allowsFrameNavigation(url: string, entry: string): boolean {
  try {
    const protocol = new URL(url).protocol
    return protocol === 'blob:' || protocol === 'chrome-extension:' || url === 'about:blank' || allowsMainNavigation(url, entry)
  } catch { return false }
}

export function protectWindowNavigation(contents: Pick<WebContents, 'on' | 'setWindowOpenHandler'>, entry: string) {
  contents.setWindowOpenHandler(() => ({action:'deny'}))
  contents.on('will-navigate', event => {
    if (!allowsMainNavigation(event.url, entry)) event.preventDefault()
  })
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && !allowsFrameNavigation(event.url, entry)) event.preventDefault()
  })
  // A redirect cannot leave the configured origin or open an unrelated file either.
  contents.on('will-redirect', event => {
    const allowed = event.isMainFrame ? allowsMainNavigation(event.url, entry) : allowsFrameNavigation(event.url, entry)
    if (!allowed) event.preventDefault()
  })
}

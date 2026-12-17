/** Web sources shared by the discussion composer and the snapshot IPC contract. */
import type { AttachmentInput } from './attachments'

export const MAX_SNAPSHOT_URLS = 3
export type SnapshotFailure = 'invalid-url' | 'unsafe-address' | 'auth-or-blocked' | 'script-rendered' | 'empty'
  | 'unsupported' | 'http-error' | 'timeout' | 'network' | 'redirect-limit' | 'attachment-limit'
export type SnapshotResult =
  | { url: string; ok: true; attachment: AttachmentInput }
  | { url: string; ok: false; reason: SnapshotFailure; message: string }

export function discussionUrls(text: string): string[] {
  let fence = ''
  const prose = text.split(/\r?\n/).map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = ''
      return ''
    }
    if (marker) { fence = marker[1]; return '' }
    return line
  }).join('\n').replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ')
  const urls = new Set<string>()
  for (const match of prose.matchAll(/(?<![a-z\d_/:\\])https?:\/\/[^\s<>"'`\\，。；！？、【】《》“”‘’（）]+/gi)) {
    let raw = match[0].replace(/[.,;!?:]+$/, '')
    // Keep balanced parentheses in links such as wiki/Function_(math).
    for (const [open, close] of [['(', ')'], ['[', ']']]) {
      const excess = raw.split(close).length - raw.split(open).length
      if (excess > 0) raw = raw.replace(new RegExp('\\' + close + '{1,' + excess + '}$'), '')
    }
    try { urls.add(new URL(raw).href) } catch { /* incomplete URL while typing */ }
  }
  return [...urls]
}

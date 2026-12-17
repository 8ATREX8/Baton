import { msg } from './locale'
export type DispatchTransportMode = 'baseline' | 'compact' | 'prefix-cache' | 'compact+prefix-cache' | 'pseudo-4b' | 'pseudo-4b-self'

export const COMPACT_DONE_MARKER = 'BATON_DONE'
export const COMPACT_BLOCKED_MARKER = 'BATON_BLOCKED'

export function resolveDispatchTransportMode(env: NodeJS.ProcessEnv = process.env): DispatchTransportMode {
  const mode = env.BATON_DISPATCH_TRANSPORT
  return mode === 'compact' || mode === 'prefix-cache' || mode === 'compact+prefix-cache' ||
    mode === 'pseudo-4b' || mode === 'pseudo-4b-self' ? mode : 'baseline'
}

export function isCompactTransport(mode: DispatchTransportMode): boolean {
  return mode === 'compact' || mode === 'compact+prefix-cache'
}

export function isPrefixCacheTransport(mode: DispatchTransportMode): boolean {
  return mode === 'prefix-cache' || mode === 'compact+prefix-cache'
}

export function isPseudo4bTransport(mode: DispatchTransportMode): boolean {
  return mode === 'pseudo-4b' || isPseudo4bSelfTransport(mode)
}

export function isPseudo4bSelfTransport(mode: DispatchTransportMode): boolean {
  return mode === 'pseudo-4b-self'
}

const altarStatuses = ['OK', 'PARTIAL', 'FAIL', 'BLOCKED'] as const
export type AltarStatus = typeof altarStatuses[number]

export const ALTAR_MICRO_TAG_REGEX = /^T[0-9]+ s:(OK|PARTIAL|FAIL|BLOCKED) f:[^\s]+ v:[^\s]+ e:[^\s]+ a:[^\s]+$/

export function renderAltarMicroTag({taskTag, status, f, v, e, a}: {
  taskTag: string; status: AltarStatus; f?: string; v?: string; e?: string; a?: string
}): string {
  const field = (value?: string) => value?.trim().replace(/\s+/g, '_') || '-'
  const tag = [taskTag, 's:' + status, 'f:' + field(f), 'v:' + field(v), 'e:' + field(e), 'a:' + field(a)].join(' ')
  if (!ALTAR_MICRO_TAG_REGEX.test(tag)) throw new Error(msg('Altar 微标签格式无效'))
  return tag
}

export function parseAltarWorkReceipt(text: string): {s: AltarStatus; r?: string; a?: string} | undefined {
  const trimmed = text.trim()
  if (trimmed === COMPACT_DONE_MARKER) return {s:'OK'}
  const [first] = trimmed.split(/\r?\n/, 1)
  if (first.trim() === COMPACT_BLOCKED_MARKER) {
    const reason = trimmed.slice(first.length).trim().slice(0,200)
    return reason ? {s:'BLOCKED', r:reason} : {s:'BLOCKED'}
  }
  if (!trimmed || /[\r\n]/.test(trimmed)) return
  try {
    const value = JSON.parse(trimmed)
    if (value && typeof value === 'object' && altarStatuses.includes(value.s) &&
        (value.r === undefined || typeof value.r === 'string')) {
      const assumptions = typeof value.a==='string' ? value.a.replace(/[\x00-\x1f\x7f]+/g,' ').trim().slice(0,120) : ''
      return {s:value.s, ...(assumptions && {a:assumptions}), ...(value.r?.trim() && {r:value.r.trim().slice(0,200)})}
    }
  } catch { /* Free text is handled by host verification. */ }
}

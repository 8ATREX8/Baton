import { isClaudeLoginError } from '../../../shared/claudeAuth'

export type FailureKind = 'protocol' | 'rate-limit' | 'quota' | 'launch' | 'auth' | 'transport' | 'output' | 'permission' | 'cancelled' | 'deadline'
export interface ModelFailure { kind: FailureKind; message: string; status?: number; retryAfter?: string; requiresCliLogin?: true; readPaths?: string[] }

/** Keep the human diagnostic alongside its category as it crosses an adapter boundary. */
export class ModelError extends Error {
  constructor(readonly kind: FailureKind, message: string, readonly status?: number, readonly retryAfter?: string) { super(message) }
}

export type FailureEvent = ReturnType<typeof errorEvent>
export function errorEvent(errorKind: FailureKind, message: string, details?: Pick<ModelFailure, 'status' | 'retryAfter' | 'requiresCliLogin' | 'readPaths'>) {
  return { kind: 'error' as const, message, errorKind, ...details }
}

/** A provider's status and machine code take priority over incidental words in a diagnostic. */
export function providerError(message: string, code?: unknown, status?: unknown) {
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
    const kind = httpKind(status, code, message)
    return errorEvent(kind, message, { status, ...(kind === 'auth' && isClaudeLoginError(message) && { requiresCliLogin: true }) })
  }
  switch (typeof code === 'string' ? code.toLowerCase() : code) {
    case 'invalid_request_error': case 'invalid_argument': return errorEvent('protocol', message)
    case 'insufficient_quota': case 'billing_hard_limit_reached': case 'insufficient_credits': return errorEvent('quota', message)
    case 'rate_limit_error': case 'rate_limit_exceeded': case 'resource_exhausted': return errorEvent(limitKind(code, message), message)
    case 'authentication_failed': case 'authentication_error': return errorEvent('auth', message, { requiresCliLogin: true })
    case 'invalid_api_key': return errorEvent('auth', message)
    case 'permission_error': return errorEvent('permission', message)
    default: return { kind: 'error' as const, message }
  }
}

function limitKind(providerCode: unknown, message: string): 'quota' | 'rate-limit' {
  if (typeof providerCode === 'string' && /^(insufficient_quota|billing_hard_limit_reached|insufficient_credits)$/i.test(providerCode)) return 'quota'
  if (/insufficient[_ ](?:quota|credits?|balance)|credit balance is too low|out of credits|exceeded your current quota|额度(?:已)?(?:耗尽|用尽|不足)/i.test(message)) return 'quota'
  if (providerCode === 'rate_limit_error' || providerCode === 'rate_limit_exceeded' ||
      /rate[ _-]?limit|(?:requests?|tokens?) per (?:minute|second)|too many requests/i.test(message)) return 'rate-limit'
  if (/^usage limit(?:[,.:\s]|$)|hit your (?:[\d-]+hours?|weekly|monthly|daily) limit/i.test(message)) return 'quota'
  return 'rate-limit'
}

function httpKind(status: number, code: unknown, message: string): FailureKind {
  const providerCode = typeof code === 'string' ? code : ''
  if (status === 401 || (status === 403 && /^(authentication_error|invalid_api_key)$/.test(providerCode))) return 'auth'
  if (status === 429) return limitKind(code, message)
  if (status === 402 || ((status === 400 || status === 403) && limitKind(code, message) === 'quota')) return 'quota'
  if (status === 403) return 'permission'
  if (status === 408 || status >= 500) return 'transport'
  return 'protocol'
}

export function httpError(status: number, message: string, providerCode?: unknown, retryAfter?: string) {
  return new ModelError(httpKind(status, providerCode, message), 'HTTP ' + status + ' · ' + message, status, retryAfter)
}

/** Native CLIs can return only prose. Use it at the boundary when no typed cause is available. */
export function classifyFailure(cause: unknown): ModelFailure {
  const message = cause instanceof Error ? cause.message : String(cause)
  if (cause instanceof ModelError) return { kind: cause.kind, message, ...(cause.status !== undefined && { status: cause.status }), ...(cause.retryAfter !== undefined && { retryAfter: cause.retryAfter }) }
  if (cause instanceof Error && cause.name === 'AbortError') return { kind: 'cancelled', message }
  const status = /(?:\bHTTP(?:\/\d(?:\.\d)?)?\s+|\bstatus(?:\s+code)?[\s:=]+|^)([45]\d\d)\b/i.exec(message)
  if (status) {
    const code = Number(status[1])
    // Text-only CLIs sometimes quote the HTTP header in their diagnostic.
    const retryAfter = /\bretry-after:\s*(\d+)\b/i.exec(message)?.[1]
    return { kind: httpKind(code, undefined, message), message, status: code, ...(retryAfter && {retryAfter}), ...(code === 401 && isClaudeLoginError(message) && { requiresCliLogin: true as const }) }
  }
  if (isClaudeLoginError(message)) return { kind: 'auth', message, requiresCliLogin: true }
  if (/invalid (?:x-)?api[-_ ]key|authentication required|unauthenticated|invalid_api_key|not signed in/i.test(message)) return { kind: 'auth', message }
  if (/permission denied|denied permission|permission_error/i.test(message)) return { kind: 'permission', message }
  if (/invalid[_ ](?:request|argument|parameter)|unknown (?:field|parameter|option)|unsupported (?:parameter|option)/i.test(message)) return { kind: 'protocol', message }
  if (limitKind(undefined, message) === 'quota') return { kind: 'quota', message }
  if (/rate[ _-]?limit|resource_exhausted|too many requests/i.test(message)) return { kind: 'rate-limit', message }
  if (/quota[ _-]?(?:exceeded|exhausted)|(?:exceeded|exhausted).*quota|limit reached|额度(?:已)?(?:耗尽|用尽|不足|超限)|hit your (?:[\w-]+ )?limit/i.test(message)) return { kind: 'quota', message }
  return { kind: 'transport', message }
}

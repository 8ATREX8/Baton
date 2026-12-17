import type { AgentEvent, QuotaWindow } from '../../../shared/types'
import { isRecord } from './protocol'

/** A normalized provider reading uses a fraction and Unix milliseconds. */
export function quotaWindow(name: unknown, used: unknown, reset: unknown, duration?: unknown): QuotaWindow | undefined {
  if (typeof name !== 'string' || !name.trim() || typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 1) return
  const window: QuotaWindow = { name: name.trim(), utilization: used }
  if (typeof reset === 'number' && Number.isSafeInteger(reset) && reset > 0 && reset <= 8.64e15) window.resetsAt = reset
  if (typeof duration === 'number' && Number.isSafeInteger(duration) && duration > 0) window.windowDurationMins = duration
  return window
}

export function detail(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? ''
}

const pathTools = new Set(['Read', 'Write', 'Edit', 'read_file', 'write_file', 'edit_file', 'view_file', 'list_files', 'list_dir'])

/** Tools name their target differently: Antigravity sends AbsolutePath, Path or TargetFile, sometimes as a JSON string. */
export function toolPath(input: unknown): string | undefined {
  let value = input
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try { value = JSON.parse(value) } catch { return }
  }
  if (!isRecord(value)) return
  const path = value.path ?? value.file_path ?? value.file ?? value.Path ?? value.AbsolutePath ?? value.TargetFile ?? value.DirectoryPath
  return typeof path === 'string' ? path : undefined
}

export function toolCall(name: string, input: unknown): AgentEvent {
  if (pathTools.has(name) && (isRecord(input) || typeof input === 'string')) {
    const path = toolPath(input)
    if (path !== undefined || isRecord(input)) return { kind: 'tool', name, detail: path ?? '' }
  }
  return { kind: 'tool', name, detail: detail(input) }
}

export function toolResult(value: unknown, ok: boolean): AgentEvent {
  return { kind: 'tool_result', detail: detail(value).slice(0, 2000), ok }
}

interface Tokens {
  input_tokens?: unknown
  output_tokens?: unknown
  cached_input_tokens?: unknown
  cache_read_tokens?: unknown
  cache_write_tokens?: unknown
  cache_write_1h_tokens?: unknown
  cache_read_input_tokens?: unknown
  cache_creation_input_tokens?: unknown
  cache_creation?: {ephemeral_1h_input_tokens?:unknown}
}

export function usage(tokens?: Tokens, costUsd?: unknown): AgentEvent[] {
  if (!tokens && costUsd === undefined) return []
  const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  const read = amount(tokens?.cache_read_input_tokens ?? tokens?.cached_input_tokens ?? tokens?.cache_read_tokens)
  const write = amount(tokens?.cache_creation_input_tokens ?? tokens?.cache_write_tokens)
  const long = amount(tokens?.cache_creation?.ephemeral_1h_input_tokens ?? tokens?.cache_write_1h_tokens)
  const input = amount(tokens?.input_tokens)
  // Anthropic separates ordinary input and cache. Codex/OpenAI include cached reads in total input.
  const extra = tokens?.cache_read_input_tokens !== undefined || tokens?.cache_creation_input_tokens !== undefined ? (read ?? 0) + (write ?? 0) : 0
  return [{kind:'usage', inputTokens:input === undefined ? undefined : input+extra, outputTokens:amount(tokens?.output_tokens), costUsd:amount(costUsd),
    ...(read !== undefined && {cacheReadTokens:read}), ...(write !== undefined && {cacheWriteTokens:write}), ...(long !== undefined && {cacheWrite1hTokens:long})}]
}

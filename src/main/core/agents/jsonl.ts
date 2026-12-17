import type { AgentEvent, QuotaWindow } from '../../../shared/types'
import { providerError } from './failure'
import { isRecord } from './protocol'
import { quotaWindow, toolCall, toolResult, usage } from './events'

export function jsonlEvents(row: Record<string, unknown>, agent: string, onAnswer?: (value: unknown) => void): AgentEvent[] {
  switch (row.type) {
    case 'result': onAnswer?.(row.value); return []
    case 'text': return typeof row.text === 'string' ? [{ kind: 'text', text: row.text }] : []
    case 'error': return [providerError(String(row.message ?? 'CLI 执行失败'), row.code, row.status)]
    case 'tool': return typeof row.name === 'string' ? [toolCall(row.name, row.arguments ?? row.parameters ?? row.input ?? row.detail)] : []
    case 'tool_result': return typeof row.ok === 'boolean' ? [toolResult(row.detail, row.ok)] : []
    case 'usage': return usage({input_tokens:row.inputTokens, output_tokens:row.outputTokens, cached_input_tokens:row.cacheReadTokens,
      cache_write_tokens:row.cacheWriteTokens, cache_write_1h_tokens:row.cacheWrite1hTokens},row.costUsd)
    case 'quota': {
      // Only a literal paid-mode flag is authoritative. Generic status, text or usage percentages are not.
      if (!Array.isArray(row.windows) && row.overage !== true) return []
      const windows = new Map<string, QuotaWindow>()
      for (const item of Array.isArray(row.windows) ? row.windows : []) {
        if (!isRecord(item)) continue
        const window = quotaWindow(item.name, item.utilization, item.resetsAt, item.windowDurationMins)
        if (window) windows.set(window.name, window)
      }
      return [{ kind: 'limit', agent, windows: [...windows.values()], ...(row.overage === true && {overage:true}) }]
    }
    default: return []
  }
}

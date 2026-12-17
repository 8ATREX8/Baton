import type { AgentEvent, ChatWebSearchMode } from '../../../shared/types'
import { claudeLoginRequired, isClaudeLoginError } from '../../../shared/claudeAuth'
import { providerError } from './failure'
import { isRecord } from './protocol'
import { detail, quotaWindow, toolCall, toolResult, usage } from './events'
import type { AgentRunOptions, CliSessionResume } from './driver'

const validCost = (v: unknown): v is number => typeof v==='number' && Number.isFinite(v) && v>=0

export const claudeSessionResume: CliSessionResume = {
  version:'2.1.329 (Claude Code)',
  args:(id,_cwd,model,effort,readOnly,approvalArgs,webSearch) => [
    ...(approvalArgs ?? claudeArgs(model, undefined, effort, readOnly, false, webSearch)), '--resume', id, '--system-prompt-snapshot', 'off'
  ],
  sessionId:row => row.type==='system' && row.subtype==='init' && row.claude_code_version==='2.1.329' ? row.session_id : undefined,
  missingStderrEcho:(id,line) => line==='No conversation found with session ID: '+id,
  accounting:{
    hasBaseline:baseline => validCost(baseline?.costUsd),
    receipt:(row,current,baseline) => {
      // result.usage is per turn; total_cost_usd includes earlier turns restored from the transcript.
      const cost=current.costUsd
      const total=validCost(cost) ? {costUsd:cost} : undefined
      if (!baseline) return {current,total}
      const calls=row.model_usage_since_last_result
      const amounts=isRecord(calls) ? Object.values(calls).map(v => isRecord(v) ? v.costUSD : undefined) : undefined
      const costUsd=amounts?.length && amounts.every(validCost) ? amounts.reduce((sum,v)=>sum+v,0) :
        validCost(cost) && validCost(baseline.costUsd) && cost>=baseline.costUsd ? cost-baseline.costUsd : undefined
      return {current:{...current,costUsd,...(costUsd===undefined && {incompleteCost:true})},total:costUsd===undefined ? undefined : total}
    }
  },
  missing:(id,row) => {
    const message='No conversation found with session ID: '+id
    return typeof row!=='string' && row.type==='result' && row.subtype==='error_during_execution' && row.is_error===true &&
      row.duration_api_ms===0 && row.num_turns===0 && row.total_cost_usd===0 &&
      Array.isArray(row.errors) && row.errors.length===1 && row.errors[0]===message
  }
}

export function claudeArgs(model?: string, schemaJson?: string, effort?: string, readOnlyChat = false,
  _inspectionSearch = false, webSearch?: ChatWebSearchMode, disableTools = false): string[] {
  const webTools = schemaJson === undefined && webSearch === 'live' ? ',WebSearch,WebFetch' : ''
  const args = ['-p', '--output-format', 'stream-json', '--verbose', ...(model ? ['--model', model] : [])]
  if (effort) args.push('--effort', effort)
  if (schemaJson !== undefined || readOnlyChat) {
    return [...args, '--permission-mode', 'plan', '--tools', disableTools ? '' : 'Read,Glob,Grep' + webTools, '--strict-mcp-config',
      ...(disableTools ? ['--safe-mode'] : []),
      ...(schemaJson === undefined ? [] : ['--json-schema', schemaJson])]
  }
  return [...args, '--permission-mode', 'acceptEdits', '--tools', 'Read,Edit,Write,Glob,Grep' + webTools, '--strict-mcp-config']
}

interface Block {
  type: string
  text?: string
  name?: string
  input?: unknown
  content?: unknown
  is_error?: boolean
}

interface ClaudeRecord {
  parent_tool_use_id?: unknown
  event?: {type?:string; delta?: { type?:string; text?:string; thinking?:string }}
  type?: string
  subtype?: string
  message?: { content?: Block[] }
  usage?: Parameters<typeof usage>[0]
  total_cost_usd?: number
  is_error?: boolean
  result?: string
  structured_output?: unknown
  errors?: string[]
  error?: unknown
  rate_limit_info?: {
    status: string
    resetsAt?: number
    isUsingOverage?: boolean
    overageInUse?: boolean
    unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }>
  }
}

export function parseClaude(row: ClaudeRecord, onAnswer?: (value: unknown) => void, preview?: AgentRunOptions['preview']): AgentEvent[] {
  if (row.type === 'stream_event') {
    const delta = row.event?.delta
    if (row.event?.type === 'message_start') preview?.({type:'replace',text:''})
    if (delta?.type === 'text_delta' && delta.text) preview?.({type:'append',text:delta.text})
    if (delta?.type === 'thinking_delta' && delta.thinking) preview?.({type:'thinking',text:delta.thinking})
    return []
  }
  const limit = row.rate_limit_info
  const overage = limit?.isUsingOverage === true || limit?.overageInUse === true
  const status = limit?.status === 'allowed' || limit?.status === 'rejected' ? limit.status : undefined
  if (row.type === 'rate_limit_event' && limit && (status || overage)) {
    const milliseconds = (seconds?: number) => typeof seconds === 'number' ? seconds * 1000 : undefined
    const windows = Object.entries(limit.unifiedWindows ?? {}).flatMap(([name, window]) =>
      quotaWindow(name, window?.utilization, milliseconds(window?.resetsAt)) ?? [])
    return [{ kind: 'limit', agent: 'claude', status, resetsAt: milliseconds(limit.resetsAt), overage, windows }]
  }
  if (row.type === 'result') {
    onAnswer?.(row.structured_output)
    const events = usage(row.usage, row.total_cost_usd)
    const authError = row.error && isClaudeLoginError(detail(row.error))
    if (row.is_error || row.subtype?.startsWith('error') || authError) {
      events.push({ kind: 'error', message: authError ? claudeLoginRequired : row.errors?.join('\n') || row.result || 'Claude 执行失败' })
    }
    return events
  }
  const events: AgentEvent[] = []
  if (row.type === 'assistant' || row.type === 'user') {
    for (const block of row.message?.content ?? []) {
      if (row.type === 'assistant' && block.type === 'text' && typeof block.text === 'string') {
        events.push({ kind: 'text', text: block.text })
      } else if (block.type === 'tool_use' && block.name) {
        events.push(toolCall(block.name, block.input))
      } else if (block.type === 'tool_result') {
        events.push(toolResult(block.content, !block.is_error))
      }
    }
  }
  if (row.error || row.type === 'error') {
    const e = row.error
    events.push(isRecord(e) ? providerError(typeof e.message === 'string' ? e.message : detail(e), e.type ?? e.code, e.status) :
      { kind: 'error', message: detail(e ?? row.message) })
  }
  return events
}

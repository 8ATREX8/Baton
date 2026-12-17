import type { AgentEvent, ChatWebSearchMode, Usage } from '../../../shared/types'
import { isRecord, parseAnswerText } from './protocol'
import { ModelError, providerError } from './failure'
import type { AgentRunOptions, CliSessionResume } from './driver'
import { toolCall, toolResult, usage } from './events'
import { isCodexEffort } from '../../../shared/modelReasoning'

function codexModelArgs(model?: string, explicitEffort?: string) {
  const selected = model || 'gpt-6-luna@low'
  const [id, legacyEffort, extra] = selected.split('@')
  const effort = explicitEffort ?? legacyEffort
  if (!id || extra !== undefined || (effort !== undefined && !isCodexEffort(effort))) {
    throw new ModelError('protocol', 'Codex 模型的推理强度无效：' + selected)
  }
  const args = ['-m', id]
  if (effort) args.push('-c', 'model_reasoning_effort="' + effort + '"')
  return args
}

const writePolicy = ['--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.writable_roots=[]',
  '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true']

function searchArgs(mode?: ChatWebSearchMode, writable = false) {
  if (mode !== 'cached' && mode !== 'live') return []
  return ['-c', 'web_search="' + mode + '"', ...(writable ? ['-c', 'sandbox_workspace_write.network_access=false'] : [])]
}

// Some bundled models advertise Code Mode and collaboration even with the corresponding
// feature switches off. Scope tool metadata to the exact wire model in the disposable schema dir.
export function codexProposalCatalog(slug:string) {
  return {models:[{
    slug,display_name:slug,description:'',supported_reasoning_levels:[],shell_type:'disabled',
    visibility:'list',supported_in_api:true,priority:0,base_instructions:'Return JSON only. Do not use tools.',
    supports_reasoning_summaries:false,support_verbosity:false,truncation_policy:{mode:'tokens',limit:10000},
    experimental_supported_tools:[],tool_mode:'direct',multi_agent_version:'none'
  }]}
}

export function codexArgs(model?: string, schemaPath?: string, explicitEffort?: string, readOnlyChat = false,
  liveWebSearch = false, webSearch?: ChatWebSearchMode, disableTools = false): string[] {
  const args = ['exec', '--json', ...codexModelArgs(model, explicitEffort)]
  if (schemaPath !== undefined || readOnlyChat) return [...args, '--sandbox', 'read-only',
    ...(disableTools ? [
      '--ignore-rules', '--ephemeral', '-c', 'web_search="disabled"', '-c', 'notify=[]',
      ...['shell_tool','unified_exec','apps','plugins','hooks','multi_agent','image_generation','view_image',
        'goals','code_mode','multi_agent_v2','sleep_tool','tool_suggest','default_mode_request_user_input','send_message_to_user_async']
        .flatMap(feature => ['--disable',feature])
    ] : schemaPath === undefined ? searchArgs(webSearch) : liveWebSearch ? searchArgs('live') : []), '--skip-git-repo-check',
    ...(schemaPath === undefined ? [] : ['--output-schema', schemaPath]), '-']
  return [...args, ...writePolicy, ...searchArgs(webSearch, true), '--skip-git-repo-check', '-']
}

const codexCounters = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
const tokenCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const completeTotals = (value?: Usage) => codexCounters.every(key => tokenCount(value?.[key]))

export const codexSessionResume: CliSessionResume = {
  version:'codex-cli 0.170.0',
  // exec owns the sandbox and cwd flags; resume owns JSONL, model selection and the explicit thread ID.
  args:(id,cwd,model,effort,readOnly,_approvalArgs,webSearch) => ['exec', ...(readOnly ? ['--sandbox','read-only'] : writePolicy),
    ...searchArgs(webSearch, !readOnly), '-C', cwd, 'resume', '--json', ...codexModelArgs(model,effort), '--skip-git-repo-check', id, '-'],
  sessionId:row => row.type === 'thread.started' ? row.thread_id : undefined,
  missing:(id,row) => row === 'Error: thread/resume: thread/resume failed: no rollout found for thread id ' + id + ' (code -32600)',
  accounting: {
    hasBaseline: completeTotals,
    receipt(row, measured, previous) {
      // exec resume emits all token counters since thread creation, including intervening tool responses.
      const written = isRecord(row.usage) ? row.usage.cache_write_input_tokens : undefined
      const total: Usage = {inputTokens: measured.inputTokens, outputTokens: measured.outputTokens,
        cacheReadTokens: measured.cacheReadTokens, cacheWriteTokens: tokenCount(written) ? written : undefined}
      if (!previous) return {
        current: total.cacheWriteTokens ? {...measured, cacheWriteTokens: total.cacheWriteTokens} : measured,
        total: completeTotals(total) ? total : undefined
      }
      const current: Usage = {}
      for (const key of codexCounters) {
        const from = previous[key], to = total[key]
        if (tokenCount(from) && tokenCount(to) && to >= from) current[key] = to - from
        else {
          current[key] = undefined
          current.incompleteCost = true
        }
      }
      return {current, total: current.incompleteCost ? undefined : total}
    }
  }
}

interface CodexRecord {
  type?: string
  item?: {
    id?: string
    phase?: string
    type: string
    text?: string
    message?: string
    command?: string
    aggregated_output?: string
    changes?: unknown
    tool?: string
    arguments?: unknown
    result?: unknown
    error?: unknown
    status?: string
    exit_code?: number
    query?: string
  }
  usage?: Parameters<typeof usage>[0]
  message?: string
  error?: { message?: string; code?: string; status?: number }
}

export function parseCodex(row: CodexRecord, onAnswer?: (value: unknown) => void,
  preview?: AgentRunOptions['preview'], reasoning?: Map<string,string>): AgentEvent[] {
  if (row.type === 'turn.completed') return usage(row.usage)
  if (row.type === 'turn.failed' || row.type === 'error') {
    return [providerError(row.error?.message || row.message || 'Codex 执行失败', row.error?.code, row.error?.status)]
  }
  const item = row.item
  if (preview && item && typeof item.text === 'string' && ['item.started','item.updated','item.completed'].includes(row.type ?? '')) {
    if (item.type === 'reasoning') {
      const key = item.id ?? ''
      const previous = reasoning?.get(key) ?? ''
      const text = item.text.startsWith(previous) ? item.text.slice(previous.length) : '\n' + item.text
      if (text) preview({type:'thinking',text:previous ? text : '\n' + text})
      if (row.type === 'item.completed') reasoning?.delete(key)
      else reasoning?.set(key,item.text)
    } else if (item.type === 'agent_message') preview({type:'replace',text:item.text})
  }
  if (!item || (row.type !== 'item.started' && row.type !== 'item.completed')) return []
  const completed = row.type === 'item.completed'
  if (item.type === 'agent_message' && completed) {
    if (onAnswer) onAnswer(parseAnswerText(item.text ?? ''))
    return typeof item.text === 'string' ? [{ kind: 'text', text: item.text }] : []
  }
  if (item.type === 'error') return [{ kind: 'error', message: item.message || 'Codex 执行失败' }]
  switch (item.type) {
    case 'command_execution':
    case 'file_change':
    case 'mcp_tool_call':
    case 'web_search':
      if (!completed) {
        return [toolCall(item.tool || item.type, item.command ?? item.changes ?? item.arguments ?? item.query)]
      }
      return [toolResult(item.aggregated_output ?? item.error ?? item.result ?? item.changes ?? item.query,
        !item.error && item.status !== 'failed' && (item.exit_code == null || item.exit_code === 0))]
    default:
      return []
  }
}

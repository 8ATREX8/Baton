import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent, Usage } from '../../../shared/types'
import type { AgentRunOptions, CliSessionResume } from './driver'
import { toolCall, toolPath, toolResult, usage } from './events'
import { invalidAnswer, isRecord, schemaValue } from './protocol'
import { errorEvent, ModelError } from './failure'

interface Settings {
  modelProvider?: string
  userSettings?: { enableAdc?: boolean }
  permissions?: { allow?: string[], ask?: string[], deny?: string[] }
  toolPermission?: string
}

function settings(folder: string, file: string): Settings {
  const path = join(homedir(), '.gemini', folder, file)
  try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error('无法读取 Antigravity 登录与权限设置：' + path)
  }
}

export function checkAntigravityLogin() {
  if (settings('antigravity-cli', 'settings.json').modelProvider || settings('config', 'config.json').userSettings?.enableAdc) {
    throw new ModelError('auth', '此连接使用 Antigravity 本机 Google 登录。请先在 agy 切换到个人 Google 账号，并关闭 API Key 或 ADC 配置。')
  }
}

export function antigravitySessionSettings(readOnly: boolean, disableTools = false) {
  const current = settings('antigravity-cli', 'settings.json')
  const scoped = { modelProvider:'', allowNonWorkspaceAccess:false,
    ...(current.toolPermission === 'always-proceed' ? { toolPermission:'request-review' } : {}) }
  const rules = current.permissions ?? {}
  if (disableTools) return {...scoped,permissions:{allow:[],deny:[...rules.deny ?? [],'*',
    'read_file(*)','write_file(*)','command(*)','mcp(*)','execute_url(*)','search_web(*)','read_url_content(*)']}}
  if (readOnly) {
    // Plan mode alone is an instruction. Explicit denies also apply to existing allow rules.
    return { ...scoped, permissions: { ...rules, deny: [...rules.deny ?? [], 'write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)'] } }
  }
  // Headless stream-json write turns run in --sandbox --mode accept-edits with no interactive prompt channel.
  // Allow sandboxed commands while preserving user-configured deny/ask rules, which agy evaluates ahead of allow.
  const allow = rules.allow ?? []
  return { ...scoped, permissions: { ...rules, allow: allow.includes('command(*)') ? allow : [...allow, 'command(*)'] } }
}

/** agy declares structured results as Gemini function parameters, whose enum accepts only strings. */
export function antigravitySchemaJson(schema: object): string {
  return JSON.stringify(schema, (_key, field) => {
    if (field?.type !== 'integer' || !Array.isArray(field.enum) || !field.enum.length || !field.enum.every(Number.isSafeInteger)) return field
    const { enum: values, ...rest } = field
    const first = Math.min(...values), last = Math.max(...values)
    if (new Set(values).size !== last - first + 1) return field
    return { ...rest, minimum:Math.max(first, rest.minimum ?? first), maximum:Math.min(last, rest.maximum ?? last) }
  })
}

export function antigravityArgs(model?: string, schema?: string, effort?: string, readOnlyChat = false) {
  if (model?.startsWith('gemini-api://')) throw new ModelError('protocol', '此连接只接受通过本机 Google 登录提供的 Antigravity 模型。')
  return ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
    '--sandbox', '--mode', schema || readOnlyChat ? 'plan' : 'accept-edits', ...(schema ? ['--json-schema', schema] : []),
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])]
}

export function antigravityInput(prompt: string) {
  return JSON.stringify({event:'user', message:{content:prompt}}) + '\n'
}

const antigravityCounters = ['inputTokens', 'outputTokens', 'cacheReadTokens'] as const
const tokenCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const completeTotals = (value?: Usage) => antigravityCounters.every(key => tokenCount(value?.[key]))

export const antigravitySessionResume: CliSessionResume = {
  version: '1.5.20',
  args: (id, _cwd, model, effort, readOnly) => [...antigravityArgs(model, undefined, effort, readOnly), '--conversation', id],
  sessionId: row => row.event === 'init' ? row.conversation_id : undefined,
  resultSessionId: row => row.event === 'result' && isRecord(row.result) ? row.result.conversation_id : undefined,
  missingStderrEcho: (id, line) => line === `error: conversation "${id}" not found`,
  missing: (id, row) => {
    if (typeof row === 'string' || row.event !== 'result' || !isRecord(row.result)) return false
    const res = row.result
    const message = `conversation "${id}" not found`
    const tokens = isRecord(res.usage) ? res.usage : undefined
    const zeroUsage = !tokens || Object.values(tokens).every(v => v === undefined || v === 0)
    return res.status === 'ERROR' && res.num_turns === 0 && res.error === message && zeroUsage
  },
  accounting: {
    hasBaseline: completeTotals,
    receipt(_row, measured, previous) {
      // agy --conversation emits cumulative conversation token counters in result.usage.
      const total: Usage = {
        inputTokens: measured.inputTokens,
        outputTokens: measured.outputTokens,
        cacheReadTokens: measured.cacheReadTokens
      }
      if (!previous) return { current: measured, total: completeTotals(total) ? total : undefined }
      const current: Usage = {}
      for (const key of antigravityCounters) {
        const from = previous[key], to = total[key]
        if (tokenCount(from) && tokenCount(to) && to >= from) current[key] = to - from
        else {
          current[key] = undefined
          current.incompleteCost = true
        }
      }
      return { current, total: current.incompleteCost ? undefined : total }
    }
  }
}

interface AgyRecord {
  event?: string
  conversation_id?: string
  step_update?: {
    step_index: number, state: string, step_type: string, tool_name?: string, conversation_id?: string, text_delta?: string, subagent_info?: unknown
    tool_info?: { name?: string, parameters?: unknown, output?: string, error?: {message?: string} }
  }
  result?: { conversation_id?: string, status?: string, response?: string, error?: string, denied_actions?: {action?: string}[], structured_output?: unknown, usage?: Parameters<typeof usage>[0] }
}

function actionLabel(action?: string): string {
  if (action === 'command' || action === 'run_command') return '命令'
  if (action === 'read_file') return '文件读取'
  if (action === 'write_file') return '文件写入'
  return '工具'
}

export function antigravityParser(schema?: object, captureReadRequests = false, preview?: AgentRunOptions['preview']) {
  const tools = new Set<number>()
  const reads = new Map<number,string>()
  const failedReads = new Set<number>()
  let conversation: string | undefined, lastDenied: string | undefined, lastStep = -1, complete = false
  let responseParts: string[] = []
  let toolPreamble = ''
  return (row: AgyRecord, onAnswer?: (value: unknown) => void): AgentEvent[] => {
    const events: AgentEvent[] = []
    const step = row.step_update
    const tool = step?.tool_info
    if ((row.event === 'init' && conversation && row.conversation_id !== conversation) ||
        step?.subagent_info || (conversation && step?.conversation_id && step.conversation_id !== conversation) ||
        (conversation && row.result?.conversation_id && row.result.conversation_id !== conversation)) return events
    const denied = step?.step_type === 'tool' && (step.state === 'ERROR' || step.state === 'DONE') &&
      /^permission check failed\b[^\r\n]*\buser denied permission\b/i.test(tool?.error?.message ?? '')
    if (row.event === 'init') {
      tools.clear()
      reads.clear()
      failedReads.clear()
      conversation = row.conversation_id
      lastDenied = undefined
      lastStep = -1
      complete = false
      responseParts = []
      toolPreamble = ''
    }
    // A parent checkpoint can follow the final response. A later tool or unfinished step invalidates the prior text.
    if (row.event === 'step_update' && step && conversation && step.conversation_id === conversation && !step.subagent_info &&
        Number.isSafeInteger(step.step_index) && step.step_index >= lastStep && step.step_type !== 'checkpoint') {
      lastDenied = denied ? actionLabel(step.tool_name ?? tool?.name) : undefined
      const assistant = !schema && step.step_type === 'agent_response' && (step.state === 'ACTIVE' || step.state === 'DONE')
      if (step.step_type === 'tool' && responseParts.length) toolPreamble = responseParts.join('').trim()
      if (step.step_index !== lastStep && responseParts.length) preview?.({type:'replace',text:''})
      if (step.step_type === 'thinking' && step.text_delta) preview?.({type:'thinking',text:step.text_delta})
      if (step.step_index !== lastStep || !assistant) { responseParts = []; complete = false }
      lastStep = step.step_index
      if (assistant && !complete) {
        if (typeof step.text_delta === 'string') {
          responseParts.push(step.text_delta)
          preview?.({type:'append',text:step.text_delta})
        }
        complete = step.state === 'DONE'
      }
    }
    if (row.event === 'step_update' && step?.step_type === 'tool') {
      if (captureReadRequests && !step.subagent_info && (!conversation || !step.conversation_id || step.conversation_id === conversation) &&
          Number.isSafeInteger(step.step_index) && ((step.tool_name ?? tool?.name) === 'read_file' ||
            (!step.tool_name && !tool?.name && reads.has(step.step_index)))) {
        const path = toolPath(tool?.parameters)
        if (path) reads.set(step.step_index,path)
        if (step.state === 'ERROR' || tool?.error) failedReads.add(step.step_index)
        else if (step.state === 'DONE') failedReads.delete(step.step_index)
      }
      if (!tools.has(step.step_index)) {
        tools.add(step.step_index)
        events.push(toolCall(step.tool_name || tool?.name || 'Antigravity', step.state === 'ERROR' ? '' : tool?.parameters))
      }
      if (step.state === 'DONE' || step.state === 'ERROR') {
        const message = denied ? '工具请求未获授权' : step.state === 'ERROR' ? '工具执行失败' : tool?.error?.message ?? tool?.output
        events.push(toolResult(message, step.state === 'DONE' && !tool?.error))
      }
    }
    if (row.event !== 'result') return events
    const result = row.result
    events.push(...usage(result?.usage))
    if (result?.status !== 'SUCCESS') {
      events.push({kind:'error', message:result?.error || 'Antigravity CLI 未成功完成本轮请求'})
      return events
    }
    if (schema && result.structured_output !== undefined) {
      if (!schemaValue(result.structured_output,schema)) events.push(errorEvent('output', invalidAnswer))
      else onAnswer?.(result.structured_output)
      return events
    }
    if (!schema) {
      const terminal = result.response?.trim()
      const text = (terminal !== toolPreamble && terminal) || (complete && result.conversation_id === conversation ? responseParts.join('').trim() : '')
      if (text) { events.push({kind:'text', text}); return events }
    }
    const actions = new Set<string>()
    if ((!conversation || !result.conversation_id || conversation === result.conversation_id) && Array.isArray(result.denied_actions)) {
      for (const item of result.denied_actions) {
        if (typeof item?.action === 'string' && item.action.trim()) actions.add(actionLabel(item.action))
      }
    }
    if (!actions.size && lastDenied && result.conversation_id === conversation) actions.add(lastDenied)
    if (captureReadRequests && actions.has('文件读取') && (!conversation || !result.conversation_id || result.conversation_id === conversation)) {
      const paths = [...new Set([...failedReads].flatMap(index => reads.get(index) ?? []))]
      if (paths.length) {
        events.push(errorEvent('permission','讨论模型请求读取项目快照。',{readPaths:paths}))
        return events
      }
    }
    const message = actions.size ? `本轮的${[...actions].join('、')}请求未获授权，Antigravity 未返回完整答复。` :
      schema ? invalidAnswer : 'Antigravity CLI 已结束，但没有返回完整的助手正文'
    events.push(errorEvent(actions.size ? 'permission' : 'output', message))
    return events
  }
}

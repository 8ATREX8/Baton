import type { ConnectionProtocol, InspectTool, ModelConnection } from '../../../shared/types'
import { isClaudeLoginError } from '../../../shared/claudeAuth'
import { hasCodexSearchProviderOverride, protocolCapabilities } from '../../../shared/protocolCapabilities'
import { claudeArgs, claudeSessionResume, parseClaude } from './claude'
import { claudeApprovalSession, claudeAskArgs, claudeUserMessage, supportsClaudeApproval } from './claudeApproval'
import { codexArgs, codexSessionResume, parseCodex } from './codex'
import { checkGeminiLogin, geminiArgs, geminiParser } from './gemini'
import { antigravityArgs, antigravityInput, antigravityParser, antigravitySchemaJson, antigravitySessionResume, antigravitySessionSettings } from './antigravity'
import { readClaudeQuota } from './claudeQuota'
import { readCodexQuota } from './codexQuota'
import { readAntigravityQuota } from './antigravityQuota'
import { apiModels, apiRun } from './httpApi'
import { cliModels } from './cliDiscovery'
import { classifyFailure } from './failure'
import { isRecord, strictResponseSchemaJson } from './protocol'
import { jsonlEvents } from './jsonl'
import type { AgentDriver, CliDriver, StderrDiagnostic } from './driver'

const coreError = 'registered Core launch requires an installed app'
function limitDiagnostic(line: string) {
  const reason = classifyFailure(line)
  return reason.kind === 'quota' || reason.kind === 'rate-limit' ? reason : undefined
}
function rawStderr(line: string): StderrDiagnostic {
  return { event:{kind:'raw', line}, limit:limitDiagnostic(line) }
}
function quietStderr(line: string): StderrDiagnostic {
  return line.trim() && !/^\s*at /.test(line) ? {diagnostic:line.trim().slice(0,400), limit:limitDiagnostic(line)} : {}
}

const claude: CliDriver = {
  protocol:'claude-cli', native:'claude', capabilities:protocolCapabilities['claude-cli'],
  readQuota:readClaudeQuota, discover:c => cliModels(c, 'claude'), buildArgs:claudeArgs, sessionResume:claudeSessionResume,
  approvals:{supports:supportsClaudeApproval, args:claudeAskArgs, session:claudeApprovalSession, encode:claudeUserMessage},
  createParser:({readOnlyChat, preview}) => (row, answer) => ({
    events:row.parent_tool_use_id ? [] : parseClaude(row, answer, preview),
    completed:!row.parent_tool_use_id && row.type === 'result',
    finalText:!row.parent_tool_use_id && (readOnlyChat || preview) && row.type === 'result' && typeof row.result === 'string' && row.result.trim() ? row.result : undefined
  }),
  classifyStderr:line => ({...rawStderr(line), login:isClaudeLoginError(line)})
}

const codex: CliDriver = {
  protocol:'codex-cli', native:'codex', capabilities:protocolCapabilities['codex-cli'],
  serializeSchema:strictResponseSchemaJson,
  readQuota:readCodexQuota, discover:c => cliModels(c, 'codex'), buildArgs:codexArgs, sessionResume:codexSessionResume,
  windowsWritePrompt:'Baton 的 Windows 后台执行环境没有交互桌面。验证界面时运行项目的 DOM 单测，' +
    'Vitest 无法启动进程时可用 --pool=threads。实际画面使用已连接的浏览器工具验证；没有可用工具时，' +
    '在结果中标明待实机核对的项目。请勿从命令行启动 Edge、Chrome 或 Electron 探测界面，包括 headless 模式。\n\n',
  runnerFailureMessage:'Codex 的 Windows 沙箱执行器启动失败。请在「设置 → 模型连接」核对 Codex CLI 程序，并按连接教程验证本机沙箱。',
  createParser:({readOnlyChat,preview}) => {
    const reasoning = new Map<string,string>()
    let thread: string | undefined
    return (row, answer) => {
      // Never let a subagent settle, bill or provide the structured response of its parent.
      if (row.parent_thread_id || (thread && row.thread_id && row.thread_id !== thread)) return {events:[]}
      if (row.type === 'thread.started' && typeof row.thread_id === 'string') thread ??= row.thread_id
      const commentary = isRecord(row.item) && row.item.phase === 'commentary'
      let events = parseCodex(row, commentary ? undefined : answer, preview, reasoning)
      let runnerFailed: boolean | undefined
      if (isRecord(row.item)) {
        if (commentary) events = events.filter(e => e.kind !== 'text')
        const result = events[0]
        if (result?.kind === 'tool_result' && (row.item.type === 'command_execution' || row.item.type === 'file_change')) {
          if (result.ok) runnerFailed = false
          else if (result.detail.includes(coreError)) runnerFailed = true
        }
      }
      return {events, startsTurn:row.type === 'turn.started', completed:row.type === 'turn.completed', runnerFailed}
    }
  },
  classifyStderr:line => ({...rawStderr(line), runnerError:line.includes(coreError)})
}

const gemini: CliDriver = {
  protocol:'gemini-cli', native:'gemini', capabilities:protocolCapabilities['gemini-cli'],
  discover:c => cliModels(c,'gemini'), buildArgs:geminiArgs, checkEnvironment:checkGeminiLogin,
  encodeInput:(prompt, schema) => schema ? prompt + '\n\n最终只返回满足以下 JSON Schema 的 JSON：\n' + schema : prompt,
  createParser:({schema,preview}) => {
    const parse = geminiParser(schema)
    return (row, answer) => {
      if (row.type === 'message' && row.role === 'assistant' && typeof row.content === 'string')
        preview?.({type:row.delta ? 'append' : 'replace', text:row.content})
      return {events:parse(row, answer), completed:row.type === 'result'}
    }
  },
  requiresResult:true, suppressRaw:true,
  classifyStderr:line => line.trim() === 'Loaded cached credentials.'
    ? {event:{kind:'phase', text:'Gemini CLI 已使用本机缓存的 Google 登录'}} : quietStderr(line)
}

const antigravity: CliDriver = {
  protocol:'antigravity-cli', native:'antigravity', capabilities:protocolCapabilities['antigravity-cli'],
  readQuota:readAntigravityQuota, discover:c => cliModels(c,'antigravity'), buildArgs:antigravityArgs, sessionResume:antigravitySessionResume,
  serializeSchema:antigravitySchemaJson, sessionSettings:antigravitySessionSettings, encodeInput:antigravityInput,
  createParser:({schema, discussionReads, preview}) => {
    const parse = antigravityParser(schema, discussionReads, preview)
    return (row, answer) => {
      const events = parse(row, answer)
      return {events, completed:row.event === 'result' && (events.length > 0 || !!schema)}
    }
  },
  classifyStderr:quietStderr, requiresResult:true, suppressRaw:true, bufferFinalText:true, ignoreBrokenPipe:true,
  exitError:'Antigravity CLI 异常退出'
}

const jsonl: CliDriver = {
  protocol:'jsonl-cli', capabilities:protocolCapabilities['jsonl-cli'], buildArgs:() => [],
  discover:c => cliModels(c), requiresResult:true, classifyStderr:rawStderr,
  createParser:({agent}) => (row, answer) => ({events:jsonlEvents(row, agent, answer), completed:row.type === 'result'})
}

const drivers = new Map<string, AgentDriver>()
for (const d of [claude, codex, gemini, antigravity, jsonl]) drivers.set(d.protocol, d)
for (const protocol of ['openai-api','anthropic-api'] as const)
  drivers.set(protocol, {protocol, capabilities:protocolCapabilities[protocol], runApi:apiRun, discover:apiModels})

export function getDriver(protocol: string | undefined): AgentDriver | undefined {
  return protocol === undefined ? undefined : drivers.get(protocol)
}

/** Only advertise tools that the structured read-only invocation can enable. */
export function inspectTools(protocol: string | undefined, connection?: Pick<ModelConnection,'args'>): readonly InspectTool[] {
  const caps = getDriver(protocol)?.capabilities
  if (!caps || caps.readOnly === 'unsupported') return []
  const args = connection?.args ?? []
  if (args.some(arg => arg === '--' || caps.reservedArgs?.test(arg))) return []
  // A local or remote override can select a service without the native Responses search tool.
  if (caps.liveWebSearch && !hasCodexSearchProviderOverride(args))
    return ['workspace-read','external-read']
  return ['workspace-read']
}

/** Historical records without a connection only identify the two original stock accounts. */
export function stockProtocol(agent: string): ConnectionProtocol | undefined {
  const protocol = (agent + '-cli') as ConnectionProtocol
  const driver = getDriver(protocol)
  return driver?.native === agent && driver.capabilities.legacyProvider ? protocol : undefined
}

/** Scoped registration for controlled in-process tests. Existing builtins cannot be replaced. */
export function registerTestDriver(driver: AgentDriver): () => void {
  if (drivers.has(driver.protocol)) throw new Error('驱动已注册：' + driver.protocol)
  drivers.set(driver.protocol, driver)
  return () => { if (getDriver(driver.protocol) === driver) drivers.delete(driver.protocol) }
}

import { msg } from './locale'
import type { ChatWebSearchMode, ConnectionProtocol, ModelConnection } from './types'

export type NativeAgent = 'claude' | 'codex' | 'gemini' | 'antigravity'

export interface DriverCapabilities {
  transport: 'cli' | 'http'
  approval: 'stdio' | 'file-tools' | 'batch' | 'none'
  schema: 'argument' | 'file' | 'prompt' | 'envelope' | 'http'
  images: 'add-directory' | 'include-directory' | 'image-argument' | 'envelope' | 'inline'
  readOnly: 'native' | 'snapshot-approval' | 'file-tools' | 'unsupported'
  readOnlyCommands?: true // Read-only review seats may run sandboxed commands.
  reasoning: 'argument' | 'model-id-or-argument' | 'model-id' | 'envelope' | 'http'
  quota: boolean
  mcpPassthrough?: 'claude-config' | 'unsupported'
  mcpNote?: string
  chatWebSearch?: readonly Exclude<ChatWebSearchMode, 'off'>[]
  chatWebSearchNote?: string
  hostChatSearch?: 'tools' | 'prefetch'
  liveWebSearch?: true // Enables a provider-hosted search tool in a structured read-only investigation.
  reservedArgs?: RegExp
  resolvesCatalogAliases?: boolean
  legacyProvider?: string
}

const noChatSearch = '当前连接不支持内置联网搜索，可在消息中粘贴链接使用网页快照。'

const http: DriverCapabilities = {
  chatWebSearch: ['live'],
  hostChatSearch: 'tools',
  get chatWebSearchNote() { return msg('Baton 宿主提供公开搜索与网页读取，遵循本轮审批。') },
  transport:'http', approval:'file-tools', schema:'http', images:'inline',
  readOnly:'file-tools', reasoning:'http', quota:false, mcpPassthrough:'unsupported', get mcpNote() { return msg('HTTP 模型连接暂无 MCP CLI 透传') }
}

/** Wire capabilities used by both the runtime driver and the renderer's permission description. */
export const protocolCapabilities: Record<ConnectionProtocol, DriverCapabilities> = {
  'claude-cli': {
    chatWebSearch: ['live'],
    transport:'cli', approval:'stdio', schema:'argument', images:'add-directory', readOnly:'native',
    reasoning:'argument', quota:true, mcpPassthrough:'claude-config',
    get mcpNote() { return msg('逐轮 --mcp-config；只读轮次仅包含显式只读服务，手动确认模式不透传外部工具') }, resolvesCatalogAliases:true, legacyProvider:'anthropic',
    reservedArgs:/^(?:(?:attach|respawn)$|--(?:dangerously-skip-permissions|allow-dangerously-skip-permissions|permission-mode|permission-prompts?|permission-prompt-tool|allowed-?tools|disallowed-?tools|tools|settings?|setting-sources|add-dir|mcp-config|strict-mcp-config|plugin-dir|agents?|input-format|output-format|resume|continue|session-id|fork-session|from-pr|teleport|cloud|environment|worktree|cwd|system-prompt-snapshot)(?:=|$)|-[phv]*[rcw])/i
  },
  'codex-cli': {
    chatWebSearch: ['cached', 'live'],
    transport:'cli', approval:'batch', schema:'file', images:'image-argument', readOnly:'native', readOnlyCommands:true, reasoning:'argument',
    quota:true, liveWebSearch:true, mcpPassthrough:'unsupported',
    get mcpNote() { return msg('原生 MCP 配置由 Codex 管理；Baton 暂无经验证的逐轮隔离透传') }, legacyProvider:'openai', reservedArgs:/^(?:(?:resume|fork)$|--(?:last|all|dangerously-bypass-approvals-and-sandbox|ask-for-approval|sandbox|full-auto|yolo|config|profile|enable|disable|add-dir|cd)(?:=|$)|-[ascpC])/
  },
  'gemini-cli': {
    chatWebSearch: ['live'],
    hostChatSearch: 'prefetch',
    get chatWebSearchNote() { return msg('开启后由 Baton 宿主检索公开资料并附到本轮，仍可使用网页快照。') },
    transport:'cli', approval:'batch', schema:'prompt', images:'include-directory', readOnly:'native',
    reasoning:'model-id', quota:false, mcpPassthrough:'unsupported', get mcpNote() { return msg('Baton 暂未接入 Gemini CLI MCP 透传') }, reservedArgs:/^(?:--(?:yolo|approval-mode|allowed-tools|policy|admin-policy|sandbox|include-directories|extensions|allowed-mcp-server-names)(?:=|$)|-y|-s)/
  },
  'antigravity-cli': {
    chatWebSearch: ['live'],
    hostChatSearch: 'prefetch',
    get chatWebSearchNote() { return msg('开启后由 Baton 宿主检索公开资料并附到本轮，仍可使用网页快照。') },
    transport:'cli', approval:'batch', schema:'file', images:'add-directory', readOnly:'snapshot-approval',
    reasoning:'model-id-or-argument', quota:true, mcpPassthrough:'unsupported',
    get mcpNote() { return msg('原生 MCP 管理由 Antigravity 负责；Baton 未启用逐轮透传，保留只读 MCP 禁用规则') },
    reservedArgs:/^-{1,2}(?:settings|dangerously-skip-permissions|sandbox|add-dir|project|new-project|remote-agent|remote-control|agent|model|effort|mode|conversation|resume|continue|input-format|output-format|json-schema|disable-slash-commands|print|prompt|prompt-interactive|[cpir])(?:=|$)/
  },
  'jsonl-cli': {
    get chatWebSearchNote() { return msg(noChatSearch) },
    transport:'cli', approval:'none', schema:'envelope', images:'envelope', readOnly:'unsupported', reasoning:'envelope', quota:false, mcpPassthrough:'unsupported', get mcpNote() { return msg('自定义 JSONL 协议没有 MCP 透传约定') }
  },
  'openai-api': http,
  'anthropic-api': http
}

export const hasCodexSearchProviderOverride = (args?: readonly string[]) =>
  args?.some(arg => /^--(?:oss|local-provider|remote)(?:=|$)/.test(arg)) ?? false

export function supportedChatWebSearch(protocol?: ConnectionProtocol, connection?: Pick<ModelConnection, 'args' | 'hostChatSearch'>):
  readonly Exclude<ChatWebSearchMode, 'off'>[] {
  if (!protocol || (protocol === 'codex-cli' && hasCodexSearchProviderOverride(connection?.args))) return []
  const caps = protocolCapabilities[protocol]
  if (connection?.args?.some(arg => arg === '--' || caps?.reservedArgs?.test(arg))) return []
  // Older hosts can expose CLI connections to a newer renderer without implementing the host prefetch path.
  if (caps?.hostChatSearch === 'prefetch' && connection?.hostChatSearch !== true) return []
  return caps?.chatWebSearch ?? []
}

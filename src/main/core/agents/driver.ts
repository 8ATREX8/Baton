import type { AttachmentContent } from '../../attachments'
import type { AskForOperation } from './apiWorkspace'
import type { PermissionMode } from '../../../shared/permissionMode'
import type { AgentEvent, AgentId, ChatDelta, ChatWebSearchMode, DiscoveredModel, McpServerConfig, ModelConnection, QuotaWindow, Usage } from '../../../shared/types'
import type { DriverCapabilities, NativeAgent } from '../../../shared/protocolCapabilities'
import type { WebSearchClient } from '../webSearch'
import type { apiRun } from './httpApi'
import type { ModelFailure } from './failure'
import type { claudeApprovalSession } from './claudeApproval'

export interface DriverParserOptions {
  preview?: AgentRunOptions['preview']
  schema?: object
  discussionReads?: boolean
  readOnlyChat: boolean
  agent: string
}
export interface ParsedRecord {
  events: AgentEvent[]
  startsTurn?: boolean
  completed?: boolean
  finalText?: string
  runnerFailed?: boolean
}
export interface StderrDiagnostic {
  event?: AgentEvent
  diagnostic?: string
  limit?: ModelFailure
  login?: boolean
  runnerError?: boolean
}

type CliConfig = Pick<ModelConnection, 'executable' | 'args'>
export interface CliSessionResume {
  version: string // Exact Windows CLI version verified across fresh linked worktrees.
  args(id: string, cwd: string, model?: string, effort?: string, readOnly?: boolean, approvalArgs?: string[], webSearch?: ChatWebSearchMode): string[]
  sessionId(row: Record<string, unknown>): unknown
  resultSessionId?(row: Record<string, unknown>): unknown
  missing(id: string, row: Record<string, unknown> | string): boolean
  missingStderrEcho?(id: string, line: string): boolean
  accounting?: {
    hasBaseline(baseline?: Usage): boolean
    receipt(row: Record<string, unknown>, usage: Usage, baseline?: Usage): { current: Usage; total?: Usage }
  }
}
interface DriverBase {
  protocol: string
  native?: NativeAgent
  capabilities: DriverCapabilities
  discover?(connection: ModelConnection, key?: string): Promise<DiscoveredModel[]>
  readQuota?(connection: CliConfig, signal: AbortSignal): Promise<QuotaWindow[]>
}
export interface CliDriver extends DriverBase {
  runApi?: undefined
  sessionResume?: CliSessionResume
  buildArgs(model?: string, schema?: string, effort?: string, readOnlyChat?: boolean, liveWebSearch?: boolean, webSearch?: ChatWebSearchMode, disableTools?: boolean): string[]
  createParser(options: DriverParserOptions): (row: Record<string, unknown>, onAnswer?: (value: unknown) => void) => ParsedRecord
  classifyStderr(line: string): StderrDiagnostic
  checkEnvironment?(cwd: string): void
  serializeSchema?(schema: object): string
  sessionSettings?(readOnly: boolean, disableTools?: boolean): object
  encodeInput?(prompt: string, schema?: string): string
  approvals?: {
    supports(connection?: CliConfig): Promise<boolean>
    args(model?: string, effort?: string, webSearch?: ChatWebSearchMode): string[]
    session: typeof claudeApprovalSession
    encode(prompt: string): string
  }
  windowsWritePrompt?: string
  runnerFailureMessage?: string
  bufferFinalText?: boolean
  requiresResult?: boolean
  suppressRaw?: boolean
  ignoreBrokenPipe?: boolean
  exitError?: string
}
export interface HttpDriver extends DriverBase {
  runApi: typeof apiRun
}
export type AgentDriver = CliDriver | HttpDriver

export interface AgentRunOptions {
  /** Host-only. Check every physical send, count normalized receipts, never expose limits to the model. */
  budget?: { check(): void; record(usage: Usage, estimated?: boolean): void }
  preview?: (delta: ChatDelta) => void
  /** Structured proposals receive the entire input from the host, with no tool grants. */
  disableTools?: boolean
  nativeChat?: boolean
  webSearch?: ChatWebSearchMode
  webSearchClient?: WebSearchClient // Process-local only. Never serialized or exposed to model/CLI configuration.
  resumeSessionId?: string
  resumeUsageBaseline?: Usage
  permissionMode?: PermissionMode
  readOnlyChat?: boolean
  /** Chat turns only: an HTTP connection writes returned image bytes to <cwd>/.baton-outputs/ for collection. */
  saveImages?: boolean
  batchApproved?: boolean
  onApproval?: AskForOperation
  connection?: ModelConnection
  apiKey?: string
  mcpServers?: readonly McpServerConfig[] // User-level declarations; never derived from a worktree or prompt.
  agent: AgentId
  model?: string
  prompt: string
  systemPrompt?: string
  compactWriteDone?: boolean
  /** Experimental dispatch only. Allow a completed headless CLI turn to settle before a stalled exit. */
  fastCliExit?: boolean
  attachments?: AttachmentContent[]
  cwd: string
  signal: AbortSignal
  onEvent: (e: AgentEvent, failure?: ModelFailure) => void
}

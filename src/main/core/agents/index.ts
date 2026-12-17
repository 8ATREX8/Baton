import type { AgentEvent, AgentId, InspectTool, ModelConnection, ModelOption, Usage } from '../../../shared/types'
import type { AgentRunDiagnostic } from '../../../shared/agentRunDiagnostic'
import type { ModelFailure } from './failure'
import type { AgentRunOptions } from './driver'
import { getDriver } from './registry'
import { runDriver } from './cliRunner'
export type { AgentRunOptions } from './driver'
export { discoverConnectionModels } from './discovery'
export { supportsClaudeApproval } from './claudeApproval'

function resolveDriver(opts: AgentRunOptions) {
  if (opts.connection?.protocol != null) return getDriver(opts.connection.protocol)
  const implicit = getDriver(opts.agent + '-cli')
  return implicit?.native === opts.agent ? implicit : undefined
}

export const MODEL_OPTIONS: Record<AgentId, ModelOption[]> = {
  claude: [
    { id: 'haiku', label: 'Haiku', tier: 'cheap' },
    { id: 'sonnet', label: 'Sonnet', tier: 'mid' },
    { id: 'opus', label: 'Opus', tier: 'strong' }
  ],
  codex: [
    { id: 'gpt-6-luna@low', label: 'GPT-6 Luna · 低推理', tier: 'cheap' },
    { id: 'gpt-6.2-sol@medium', label: 'GPT-6.2 Sol · 中推理', tier: 'mid' },
    { id: 'gpt-6.2-astra@high', label: 'GPT-6.2 Astra · 高推理', tier: 'strong' },
    { id: 'gpt-6.2-astra@max', label: 'GPT-6.2 Astra · max', tier: 'strong' }
  ]
}

type QuotaConnection = Pick<ModelConnection, 'id' | 'executable' | 'args'> & { protocol?: string }

/** Whether this connection's CLI can report plan quota on request. Connections that cannot are skipped, never an error. */
export function canReadQuota(c: { protocol?: string }): boolean {
  return getDriver(c.protocol)?.capabilities.quota === true
}

/** Ask a connection's CLI for its plan windows. The report is attributed to the connection that was actually read and
 *  carries no verdict. `undefined`: the adapter has no quota capability. A rejection: the CLI could not be asked, which
 *  says nothing about the quota. */
export async function readQuota(c: QuotaConnection, signal: AbortSignal): Promise<Extract<AgentEvent, { kind: 'limit' }> | undefined> {
  const read = getDriver(c.protocol)?.readQuota
  if (!read) return
  return { kind: 'limit', agent: c.id, windows: await read(c, signal) }
}

export interface StructuredRunOptions extends AgentRunOptions {
  schema: object
  discussionReads?: boolean
  requiredInspectTools?: readonly InspectTool[]
}

/** Run the agent read-only and decode its last structured answer. */
export async function runStructured<T>(
  opts: StructuredRunOptions
): Promise<{ ok: boolean; value?: T; invalidWire?: string; error?: string; failure?: ModelFailure; usage?: Usage; diagnostic?: AgentRunDiagnostic }> {
  return runDriver<T>(resolveDriver(opts), opts, opts)
}

/** Spawn the agent headless. Permission refusals are passed to the scheduler separately from model failures. */
export async function runAgent(opts: AgentRunOptions): Promise<{ ok: boolean; error?: string; failure?: ModelFailure; usage?: Usage; sessionId?: string; sessionUsageTotal?: Usage; resumeUnavailable?: boolean; diagnostic?: AgentRunDiagnostic }> {
  return runDriver(resolveDriver(opts), opts)
}

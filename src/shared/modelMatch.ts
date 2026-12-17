import { msg } from './locale'
import type { ConnectionProtocol, ModelReasoning } from './types'

export const isClaudeAlias = (id: string) => /^(?:haiku|sonnet|opus|fable|default)(?:\[1m\])?$/.test(id)

/** Only the native CLI's versioned catalog entry may resolve a rolling alias. */
export function claudeBenchmarkModel(id: string, label: string, resolved?: unknown) {
  if (!isClaudeAlias(id)) return
  if (typeof resolved === 'string' && /^claude-[\w.-]*\d[\w.-]*(?:\[1m\])?$/i.test(resolved)) return resolved
  const name = /^(?:Claude\s+)?(Haiku|Sonnet|Opus|Fable)\s+(\d+(?:\.\d+)+)(?:\s+\([^)]*\))?$/i.exec(label.trim())
  if (name && name[1].toLowerCase() === id.split('[')[0]) return 'claude-' + name[1].toLowerCase() + '-' + name[2].replaceAll('.', '-')
}

export interface ModelSelection {
  id: string
  provider: string
  protocol?: ConnectionProtocol
  reasoning?: ModelReasoning
  connection?: string
  benchmarkModel?: string
  resolveAlias?: boolean
  wholeModel?: boolean
}

type Row = { model:string; provider:string; effort?:string; agent:string }
type Versions = Record<string, Record<string, string>>
export const benchmarkKey = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g,'')
const key = benchmarkKey
function providerKey(s: string) {
  const id = key(s)
  if (id === 'qwen') return 'alibaba'
  if (id === 'moonshot-ai' || id === 'kimi') return 'moonshot'
  if (id === 'gemini') return 'google'
  return id
}

const protocolAgent: Partial<Record<ConnectionProtocol, string[]>> = {
  'codex-cli':['codex','codex-cli'], 'claude-cli':['claude-code','claude-cli'],
  'gemini-cli':['gemini-cli'], 'antigravity-cli':['antigravity-cli','antigravity'],
  'openai-api':['openai-api'], 'anthropic-api':['anthropic-api'], 'jsonl-cli':['jsonl-cli']
}
/** Counterfactual capability needs the same evaluation harness, not only a sole row from another protocol. */
export function sameBenchmarkHarness(protocol: ConnectionProtocol | undefined, agent: string) {
  return !!protocol && protocolAgent[protocol]?.includes(key(agent)) === true
}
export function modelFamily<T extends Row>(rows: T[], selection: ModelSelection, versions?: Versions): T[] {
  const id = selection.reasoning?.model ?? selection.id
  const alias = selection.protocol === 'claude-cli' && isClaudeAlias(id)
  const model = alias ? versions?.[selection.connection ?? '']?.[id] || selection.benchmarkModel : id
  if (!model || isClaudeAlias(model)) return []
  const parts = model.split('/')
  if (parts.length > 2 || parts.some(p => !p)) return []
  const vendor = providerKey(selection.provider), provider = parts.length === 2 ? providerKey(parts[0]) : vendor
  if (provider !== vendor && vendor !== 'openrouter') return []
  const literal = parts.at(-1)!.toLowerCase()
  const scoped = rows.filter(row => providerKey(row.provider) === provider)
  const exact = scoped.filter(row => row.model.toLowerCase() === literal)
  return exact.length ? exact : scoped.filter(row => key(row.model) === key(literal))
}

export function matchEffort<T extends Row>(family: T[], selection: ModelSelection, effort: string) {
  const rows = family.filter(row => (row.effort?.toLowerCase() || 'unreported') === effort)
  const agents = selection.protocol && protocolAgent[selection.protocol]
  const preferred = agents ? rows.filter(row => agents.includes(key(row.agent))) : []
  const candidates = preferred.length ? preferred : rows
  const collision = new Set(family.map(r => r.model.toLowerCase())).size > 1
  const reason = collision ? msg('多个官方模型 ID 归一化后相同') : effort === 'unreported' ? msg('榜单未注明推理档') :
    candidates.length > 1 ? msg('当前连接协议无法唯一确定评测 agent') : undefined
  return { candidates, reason }
}

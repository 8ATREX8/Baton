import { msg } from './locale'
import type { ArcAgi2Row, ArcAgi2Snapshot } from './arcAgi2Data'
import { isClaudeAlias, type ModelSelection } from './modelMatch'
import { groupConnectionModels, modelReasoning } from './modelReasoning'
import type { ModelConnection } from './types'
export * from './arcAgi2Data'

export interface ArcAgi2Selection extends ModelSelection { noReasoningEfforts?: true }
export interface ArcAgi2Choice extends ArcAgi2Selection { connection: string; connectionName: string; selected: boolean }

export function connectionArcAgi2Choices(connection: ModelConnection): ArcAgi2Choice[] {
  const available = new Set(groupConnectionModels(connection, true).flatMap(g => g.options.map(m => m.id)))
  return connection.models.map(m => ({
    id: m.id, provider: connection.provider, protocol: connection.protocol,
    connection: connection.id, connectionName: connection.name, selected: available.has(m.id),
    reasoning: modelReasoning(m, connection.protocol), benchmarkModel: m.benchmarkModel,
    noReasoningEfforts: m.noReasoningEfforts
  }))
}

const key = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
function providerKey(value: string) {
  const id = key(value)
  return ({ gemini: 'google', qwen: 'alibaba', kimi: 'moonshot', 'moonshot-ai': 'moonshot' } as Record<string, string>)[id] ?? id
}
function modelKey(value: string, provider: string) {
  const id = key(value)
  return id.startsWith(provider + '-') ? id.slice(provider.length + 1) : id
}
const undated = (value: string) => value.replace(/-(?:20\d{2}-\d{2}-\d{2}|20\d{6})$/, '')

export interface ArcAgi2Match {
  status: 'exact' | 'family' | 'ambiguous' | 'unmatched'
  rows: ArcAgi2Row[]
  exact: ArcAgi2Row[]
  reason?: string
}

/** No fuzzy name/version or nearest-effort substitution: fallback is explicitly family-only. */
export function matchArcAgi2Model(rows: ArcAgi2Row[], selection: ArcAgi2Selection,
  versions?: ArcAgi2Snapshot['versions']): ArcAgi2Match {
  const missing: ArcAgi2Match = { status: 'unmatched', rows: [], exact: [], reason: msg('未找到同厂商、同版本模型') }
  let model = selection.reasoning?.model ?? selection.id
  if (selection.protocol === 'claude-cli' && isClaudeAlias(model)) {
    model = versions?.[selection.connection ?? '']?.[model] ?? selection.benchmarkModel ?? ''
    if (!model || isClaudeAlias(model)) return { ...missing, reason: msg('CLI 别名尚未解析为正式模型版本') }
  }
  const parts = model.split('/')
  if (parts.length > 2 || parts.some(p => !p)) return missing
  const vendor = providerKey(selection.provider), provider = parts.length === 2 ? providerKey(parts[0]) : vendor
  if (vendor !== provider && vendor !== 'openrouter') return missing
  const wanted = modelKey(parts.at(-1)!, provider)
  const scoped = rows.filter(r => providerKey(r.provider) === provider)
  let family = scoped.filter(r => modelKey(r.model, provider) === wanted)
  if (!family.length && undated(wanted) === wanted) {
    family = scoped.filter(r => undated(modelKey(r.model, provider)) === wanted)
  }
  if (!family.length) return missing
  if (new Set(family.map(r => modelKey(r.model, provider))).size > 1) {
    return { status: 'ambiguous', rows: family, exact: [], reason: msg('存在多个正式模型版本，需指定版本') }
  }
  const effort = selection.reasoning?.effort.toLowerCase() ?? (selection.noReasoningEfforts ? 'none' : 'default')
  const exact = family.filter(r => r.effort === effort || effort === 'default' && r.modelType === 'Base LLM' && r.effort === 'none')
  if (exact.length > 1) return { status: 'ambiguous', rows: family, exact: [], reason: msg('同模型同推理档存在多条评测') }
  return exact.length ? { status: 'exact', rows: family, exact } :
    { status: 'family', rows: family, exact: [], reason: msg('无对应推理档成绩，仅展示该模型已公布的档位') }
}

export function selectArcAgi2Points<T extends ArcAgi2Selection>(snapshot: ArcAgi2Snapshot | null | undefined, selections: T[]) {
  const points = new Map<string, ArcAgi2Row>()
  const matches = selections.map(selection => {
    const match = matchArcAgi2Model(snapshot?.rows ?? [], selection, snapshot?.versions)
    for (const row of match.rows) points.set(row.id, row)
    return { selection, ...match }
  })
  return { points: [...points.values()].sort((a, b) => (a.costPerTaskUsd ?? Infinity) - (b.costPerTaskUsd ?? Infinity) || a.id.localeCompare(b.id)), matches }
}

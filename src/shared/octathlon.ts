import { msg } from './locale'
import { CONNECTION_LEVELS, type ConnectionLevel, type ModelConnection } from './types'
import { groupConnectionModels, modelReasoning } from './modelReasoning'
import { matchEffort, modelFamily, type ModelSelection } from './modelMatch'

export { isClaudeAlias, claudeBenchmarkModel } from './modelMatch'
export { capabilityLabel, costLabel, metricSourceLabel } from './legacyCapabilityLabels'
export { capabilityRoutes, modelMeasurements, measurements, rankPublicEvidence, scoreVersions } from './octathlonRouting'
export type { Catalog, Metric, Measured, CapabilityPick, CapabilityRoute, CapabilityRoutes } from './octathlonRouting'
export * from './octathlonData'
import { scoreFor, perTaskCny, type OctathlonDimension, type OctathlonRow, type OctathlonSnapshot } from './octathlonData'
export interface OctathlonPoint extends OctathlonRow {
  score:number | null; costPerTaskCny:number | null; suiteTasks:number; ambiguous?:boolean; matchReason?:string
}
export type OctathlonSelection = ModelSelection
export interface OctathlonChoice extends OctathlonSelection { connection:string; connectionName:string; selected:boolean }

export function connectionOctathlonChoices(c: ModelConnection): OctathlonChoice[] {
  const available = new Set(groupConnectionModels(c, true).flatMap(group => group.options.map(m => m.id)))
  return c.models.map(m => ({
    id:m.id, provider:c.provider, protocol:c.protocol, connection:c.id, connectionName:c.name, selected:available.has(m.id),
    reasoning:m.reasoning ?? (c.protocol === 'codex-cli' ? modelReasoning(m,c.protocol) : undefined),
    benchmarkModel:c.protocol === 'claude-cli' ? m.benchmarkModel : undefined, resolveAlias:c.protocol === 'claude-cli',
    wholeModel:c.protocol !== 'antigravity-cli'
  }))
}
export function selectOctathlonPoints<T extends OctathlonSelection>(snapshot: OctathlonSnapshot | undefined | null,
  selections: T[], dimension: OctathlonDimension = 'total', families = false) {
  const found = new Map<string,OctathlonPoint>()
  const exactByPoint = new Map<string,T[]>(), familyByPoint = new Map<string,T[]>()
  const missing = new Set<string>(), expanded = new Set<string>()
  const record = (map:Map<string,T[]>, id:string, s:T) => map.set(id,[...map.get(id) ?? [],s])
  for (const s of selections) {
    const family = modelFamily(snapshot?.rows ?? [],s,snapshot?.versions)
    const effort = s.reasoning?.effort.toLowerCase() ?? 'default'
    const showFamily = families || !s.reasoning && s.wholeModel !== false
    const groups = new Set(family.map(row => row.effort?.toLowerCase() || 'unreported'))
    let exact = false
    for (const group of groups) {
      if (group !== effort && group !== 'unreported' && !showFamily) continue
      const { candidates, reason } = matchEffort(family,s,group)
      for (const row of candidates) {
        record(familyByPoint,row.id,s)
        const selected = group === effort && !reason
        if (selected) { exact = true; record(exactByPoint,row.id,s) }
        if (group !== effort) expanded.add(s.id)
        // Family previews may expose other published settings, but a bare/default choice cannot claim that evidence.
        const matchReason = reason ?? (!selected ? msg('该成绩对应其他推理强度') : undefined)
        if (!found.has(row.id) || !matchReason) found.set(row.id,{
          ...row, score:scoreFor(row,dimension), provisional:row.provisional || !!row.testing, suiteTasks:snapshot!.suiteTasks,
          costPerTaskCny:perTaskCny(row), ambiguous:!!matchReason, matchReason
        })
      }
    }
    if (!exact) missing.add(s.id)
  }
  const points = [...found.values()].sort((a,b) => (a.costPerTaskCny ?? Infinity) - (b.costPerTaskCny ?? Infinity) ||
    (b.score ?? -1) - (a.score ?? -1) || a.id.localeCompare(b.id))
  return {points,missing:[...missing],expanded:[...expanded],exactByPoint,familyByPoint}
}
type CompletePoint = OctathlonPoint & {costPerTaskCny:number; score:number}
function complete(p: OctathlonPoint): p is CompletePoint {
  return !p.ambiguous && !p.provisional && p.score !== null && p.costPerTaskCny !== null &&
    p.costTasks === p.suiteTasks && p.suiteTasks > 0
}
export function octathlonFrontier(points: OctathlonPoint[]) {
  const frontier: CompletePoint[] = []
  for (const p of points.filter(complete).sort((a,b) => a.costPerTaskCny - b.costPerTaskCny || b.score - a.score || a.id.localeCompare(b.id))) {
    if (!frontier.length || p.score > frontier[frontier.length-1].score) frontier.push(p)
  }
  return frontier
}
export interface OctathlonTierAdvice {level?:ConnectionLevel; point?:OctathlonPoint; alternative?:OctathlonPoint; ambiguous?:boolean}
export function recommendOctathlonTiers(snapshot: OctathlonSnapshot | undefined | null, selections: OctathlonSelection[],
  count: 1 | 3 | 5, byModel = false) {
  const advice = new Map<string,OctathlonTierAdvice>(), choices = new Map<string,CompletePoint>()
  const enabled = selections.filter(s => !('selected' in s) || s.selected !== false)
  const {points,exactByPoint} = selectOctathlonPoints(snapshot,enabled)
  for (const point of points.filter(complete)) for (const s of exactByPoint.get(point.id) ?? []) {
    const key = byModel ? s.reasoning?.model ?? s.id : s.id
    const previous = choices.get(key)
    if (!previous || point.score > previous.score || point.score === previous.score && point.costPerTaskCny < previous.costPerTaskCny)
      choices.set(key,point)
  }
  const frontier = octathlonFrontier([...choices.values()])
  for (const [key,point] of choices) {
    const i = frontier.findIndex(p => p.score >= point.score), best = frontier[i]
    const position = frontier.length === 1 ? Math.floor(count / 2) : Math.round(i * (count - 1) / (frontier.length - 1))
    advice.set(key,{level:CONNECTION_LEVELS[count][position],point,
      alternative:best.costPerTaskCny < point.costPerTaskCny || best.score > point.score ? best : undefined})
  }
  return advice
}

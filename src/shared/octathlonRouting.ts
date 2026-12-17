import type { Band, ConnectionProtocol, ModelOption, ModelRef, Strategy } from './types'
import { modelRank, PROVIDER_FIRST } from './dispatchPresets'
import { modelReasoning } from './modelReasoning'
import { buildRetryLadder, refKey, retryConstraints } from './retryLadder'
import { matchEffort, modelFamily } from './modelMatch'
import { capabilities, perTaskCny, provisionalFor, scoreFor, type Capability, type OctathlonSnapshot } from './octathlonData'

export type Catalog = Record<string,ModelOption[]>
export interface Metric {
  category:Capability | 'total'; model:string; provider:string; effort:string; score:number; agent:string
  costCny:number | null; costTasks:number; suiteTasks:number; costBasis:string; costPerTaskCny:number | null
  costScope:'suite' | 'category' | 'task'; costTaskIds:string[]
  provisional:boolean; zeroReasons:string[]; sourceRow:string; sourceVersion:string
}
export interface Measured extends Metric {date:string; supported:boolean; ambiguous:boolean; matchReason?:string}
export interface CapabilityPick {ref:ModelRef; metric:Measured}
export interface BelowFloorScore {ref:ModelRef; rank:number; score:number}
export interface CapabilityRoute {ref:ModelRef; metric?:Measured; ladder?:ModelRef[]; priors?:{ref:ModelRef;score:number}[]; version?:string
  belowFloor?:BelowFloorScore[]}
export type CapabilityRoutes = Partial<Record<Band,Partial<Record<Capability | 'total',CapabilityRoute>>>>

const dimensions: (Capability | 'total')[] = ['total',...capabilities]
function selector(option: ModelOption & {protocol?:ConnectionProtocol}, connection?:string) {
  const reasoning = option.reasoning ?? (option.protocol === 'codex-cli' ? modelReasoning(option,option.protocol) : undefined)
  return {...option, reasoning, provider:option.provider ?? '', connection}
}
export function modelMeasurements(option: ModelOption, data: OctathlonSnapshot, connection?:string): Measured[] {
  const s = selector(option,connection), wanted = s.reasoning?.effort.toLowerCase() ?? 'default'
  const family = modelFamily(data.rows,s,data.versions)
  return [...new Set(family.map(row => row.effort?.toLowerCase() || 'unreported'))].flatMap(effort => {
    const {candidates,reason} = matchEffort(family,s,effort)
    return candidates.flatMap(row => dimensions.flatMap(category => {
      const score = scoreFor(row,category)
      if (score === null) return []
      return [{category,model:row.model,provider:row.provider,effort,score,agent:row.agent,
        costCny:row.costCny ?? null,costTasks:row.costTasks ?? 0,suiteTasks:data.suiteTasks,costBasis:row.costBasis ?? '',
        costPerTaskCny:perTaskCny(row),costScope:'suite' as const,costTaskIds:row.costTasks === data.suiteTasks ? data.taskIds : [],
        sourceRow:row.id,sourceVersion:data.sha,date:data.publishedAt,provisional:provisionalFor(row,category),zeroReasons:row.zeroReasons,
        ambiguous:!!reason,matchReason:reason,supported:!reason && wanted === effort}]
    }))
  })
}
export function measurements(option:ModelOption,data:OctathlonSnapshot,connection?:string) {
  return modelMeasurements(option,data,connection).filter(m => m.supported)
}

/** Official suite prices describe the suite. A category score alone cannot supply a category price. */
function priceGroup(m: Metric) {
  if (m.costPerTaskCny === null || !m.costTasks || m.costTaskIds.length !== m.costTasks) return
  if (m.category === 'total' ? m.costScope !== 'suite' || m.costTasks !== m.suiteTasks : m.costScope === 'suite') return
  return JSON.stringify([m.category,m.sourceVersion,m.costScope,[...m.costTaskIds].sort()])
}
function scoreOrder<T extends CapabilityPick>(input:T[]):T[] {
  const rows = new Map<string,T>()
  for (const row of input) {
    const m = row.metric
    if (!m.provisional && !m.ambiguous && m.supported && !rows.has(m.sourceRow)) rows.set(m.sourceRow,row)
  }
  return [...rows.values()].sort((a,b) => b.metric.score - a.metric.score)
}
function comparableLeaders<T extends CapabilityPick>(ranked:T[]) {
  if (!ranked.length) return []
  const best = ranked[0], cohort = priceGroup(best.metric)
  if (!cohort) return []
  const near = ranked.filter(row => row.metric.score >= best.metric.score - 3 && priceGroup(row.metric) === cohort)
  return near.length < 2 ? [] : near.sort((a,b) => a.metric.costPerTaskCny! - b.metric.costPerTaskCny! || b.metric.score - a.metric.score)
}
export function rankPublicEvidence<T extends CapabilityPick>(input:T[], quality:boolean): T[] {
  const ranked = scoreOrder(input)
  const near = quality ? [] : comparableLeaders(ranked)
  return [...near,...ranked.filter(row => !near.includes(row))]
}

/** New policy: do not let price outrank anybody outside its cohort. The caller must
 * supply the whole near-quality pool, including candidates without a public measurement. */
export function comparablePublicCosts(input:readonly (CapabilityPick | undefined)[]): ReadonlyMap<string,number> | undefined {
  if (input.some(row => !row)) return
  const ranked = scoreOrder(input.flatMap(row => row ? [row] : []))
  const m = ranked[0]?.metric, group = m && priceGroup(m)
  if (!m?.costBasis || !group || ranked.length < 2 || ranked.length !== input.length ||
      ranked.some(({metric}) => metric.costBasis !== m.costBasis || priceGroup(metric) !== group ||
        !Number.isFinite(metric.costPerTaskCny) || metric.costPerTaskCny! < 0 || metric.score < m.score-3)) return
  return new Map(ranked.map(({ref,metric}) => [refKey(ref),metric.costPerTaskCny!]))
}

export function scoreVersions(data: OctathlonSnapshot, usableRows?:ReadonlySet<string>) {
  const versions = new Map<Capability | 'total',string>()
  for (const category of dimensions) {
    const evidence = data.rows.flatMap(row => {
      const score = scoreFor(row,category)
      if (usableRows && !usableRows.has(row.id) || score === null || !row.effort ||
          row.effort === 'unreported' || provisionalFor(row,category)) return []
      return [JSON.stringify([row.id,row.provider,row.model,row.effort,row.agent,score,row.costCny,row.costTasks,row.costBasis,[...row.zeroReasons].sort()])]
    }).sort()
    let hash = 2166136261
    for (const ch of JSON.stringify([data.sha,data.publishedAt,[...data.taskIds].sort(),evidence])) hash = Math.imul(hash ^ ch.charCodeAt(0),16777619)
    versions.set(category,(hash >>> 0).toString(16))
  }
  return versions
}

export function capabilityRoutes(strategy:Strategy, options:Catalog, data:OctathlonSnapshot, inspectAgents?:ReadonlySet<string>):CapabilityRoutes {
  const routes: CapabilityRoutes = {}
  if (!data.rows.length) return routes
  const canInspect = (ref:ModelRef) => !inspectAgents || inspectAgents.has(ref.agent)
  const pool = Object.entries(options).flatMap(([agent,models]) => models.map(option => {
    const s = selector(option,agent), ref = {agent,model:option.id}
    return {ref,family:refKey({agent,model:s.reasoning?.model ?? s.id}),pinned:!!s.reasoning,rank:modelRank(option),
      provider:option.provider ?? agent,metrics:canInspect(ref) ? measurements({...option,provider:option.provider ?? agent},data,agent) : []}
  })).filter(c => !strategy.allowedProvider || c.provider === strategy.allowedProvider)
  const byRef = new Map(pool.map(c => [refKey(c.ref),c]))
  for (const [name,rungs] of Object.entries(strategy.ladders)) {
    const band = name as Band
    const enabledRungs = rungs.filter(r => byRef.has(refKey(r)))
    if (!enabledRungs.length) continue
    const base = byRef.get(refKey(enabledRungs[0]))!
    // Keep the original starting tier and effort locks even if that connection cannot perform this inspection.
    const policy = retryConstraints(strategy,rungs,options)
    const toolRungs = inspectAgents ? enabledRungs.filter(r => canInspect(r) && policy.withinScope(r)) : enabledRungs
    const eligible = pool.filter(c => canInspect(c.ref) && (strategy.custom || policy.eligible(c.ref)))
      .sort((a,b) => Number(b.rank === policy.floorRank) - Number(a.rank === policy.floorRank) ||
        (strategy.id === PROVIDER_FIRST ? Number(b.provider === base.provider) - Number(a.provider === base.provider) : 0))
    const versions = scoreVersions(data,new Set(eligible.flatMap(c => c.metrics.map(m => m.sourceRow))))
    const below = strategy.custom ? [] : pool.filter(c => canInspect(c.ref) && c.rank < (policy.floorRank ?? 0) && policy.withinScope(c.ref))
    for (const dimension of dimensions) {
      const candidates = eligible.flatMap(c => c.metrics.filter(m => m.category === dimension).map(metric => ({...c,metric})))
      const quality = strategy.id === 'quality'
      if (strategy.custom) {
        // Custom ladders own their connections, their ordering and every explicit effort.
        const choices = toolRungs.map(ref => {
          const original = byRef.get(refKey(ref))!
          const allowed = candidates.filter(c => c.family === original.family && (!original.pinned || refKey(c.ref) === refKey(ref)))
          return rankPublicEvidence(allowed,quality)[0]
        })
        if (choices.some(Boolean)) (routes[band] ??= {})[dimension] = {ref:choices[0]?.ref ?? toolRungs[0],
          metric:choices[0]?.metric,ladder:toolRungs.map((r,i) => choices[i]?.ref ?? r),version:versions.get(dimension)}
        continue
      }
      const ranked = scoreOrder(candidates)
      const priced = quality ? [] : comparableLeaders(ranked)
      const sameTier = ranked.filter(c => c.rank === policy.floorRank)
      const preferred = strategy.id === PROVIDER_FIRST ? sameTier.find(c => c.provider === base.provider) : undefined
      const first = quality ? ranked[0] : priced[0] ?? preferred ?? sameTier[0] ?? ranked[0]
      // Retain at most two excluded category scores for explanations. They cannot select a model or reopen exploration.
      const belowFloor = dimension === 'total' ? [] : scoreOrder(below.flatMap(c =>
        c.metrics.filter(m => m.category === dimension).map(metric => ({...c,metric}))))
        .slice(0,2).map(c => ({ref:c.ref,rank:c.rank,score:c.metric.score}))
      if (!first) {
        const fallback = canInspect(base.ref) ? base.ref : eligible[0]?.ref
        if (belowFloor.length && fallback) (routes[band] ??= {})[dimension] = {ref:fallback,ladder:[],belowFloor}
        continue
      }
      const scores = new Map(ranked.map(c => [refKey(c.ref),c.metric.score]))
      const ladder = buildRetryLadder(first.ref,[...priced,...ranked].map(c => c.ref),toolRungs,policy,r => scores.get(refKey(r)))
      ;(routes[band] ??= {})[dimension] = {ref:first.ref, metric:first.metric, ladder,
        ...(belowFloor.length && {belowFloor}),
        priors:ranked.map(c => ({ref:c.ref,score:c.metric.score})),version:versions.get(dimension)}
    }
  }
  return routes
}

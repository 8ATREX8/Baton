import type { Catalog, CapabilityRoutes } from '../../shared/capabilities'
import { canUseConnection } from '../../shared/connectionBudget'
import { modelRank } from '../../shared/dispatchPresets'
import { buildRetryLadder, refKey as key, retryConstraints } from '../../shared/retryLadder'
import type { AgentAvailability, ModelRef, PlannedSubtask, RoutingMetric, Strategy, SubtaskInfo } from '../../shared/types'
import { bandFor, routeLadder } from './router'
import { localWeight } from './routingHistory'
import { lowRisk } from './exploration'
import { cascadeEstimate, quotaPressure, selectRoute, type RungEstimate } from './routeEconomics'

type Signals = { now: number; availability?: AgentAvailability[]; allowOverage?: boolean; probeCount?: (r:ModelRef,version:string) => number
  inspectAgents?: ReadonlySet<string>; authorized?: (ref:ModelRef) => boolean }
type Decision = Pick<SubtaskInfo,'ladder'|'capabilityPick'|'routing'>

export function adaptiveRoute(task: PlannedSubtask, strategy: Strategy, routes: CapabilityRoutes | undefined,
  catalog: Catalog, history: RoutingMetric[], signals: Signals = {now:0}): Decision {
  const band = bandFor(task.type,task.difficulty)
  const pick = task.capability && routes?.[band]?.[task.capability]
  const base = routeLadder(task.type,task.difficulty,strategy)
  const inScope = (r:ModelRef) => (!signals.inspectAgents || signals.inspectAgents.has(r.agent)) && (!signals.authorized || signals.authorized(r))
  const supplied = pick?.ladder ?? (pick ? [pick.ref,...base.filter(r => key(r) !== key(pick.ref))] : base)
  const version = pick?.version ?? 'unranked'
  const rows = new Map(history.filter(m => m.band === band && m.dimension === (task.capability ?? task.type)).map(m => [key(m.ref),m]))
  function sampleCounts(chain:ModelRef[]) {
    const samplesByModel = Object.fromEntries(chain.map(ref => [key(ref),rows.get(key(ref))?.samples ?? 0]))
    return {samples:chain.length ? samplesByModel[key(chain[0])] : 0,samplesByModel}
  }
  if (strategy.custom) {
    const ladder = supplied.filter(r => inScope(r) && catalog[r.agent]?.some(m => m.id === r.model &&
      (!strategy.allowedProvider || (m.provider ?? r.agent) === strategy.allowedProvider)))
    const capabilityPick = ladder[0] && pick?.metric && key(ladder[0]) === key(pick.ref) ? {ref:pick.ref,metric:pick.metric} : undefined
    return {ladder,capabilityPick,routing:{source:capabilityPick ? 'benchmark' : 'strategy',samples:0,version}}
  }
  const constraints = retryConstraints(strategy,base,catalog)
  const policy = {...constraints,eligible:(ref:ModelRef) => inScope(ref) && constraints.eligible(ref)}
  const {family} = policy
  const hasBenchmark = !!pick && (pick.ladder ?? [pick.ref]).some(policy.eligible)
  const candidates = (hasBenchmark ? supplied : base).filter(policy.eligible)
  const priorRows = (pick?.priors ?? []).filter(p => policy.eligible(p.ref))
  // The ordinary adaptive pool also includes same-tier alternatives outside the preset ladder.
  // If the preset head lost its tools, keep that existing pool reachable for a dynamic strategy.
  if (!candidates.length && signals.inspectAgents && strategy.replacementPolicy !== 'fixed') {
    const tiers = new Set(base.map(constraints.rank))
    candidates.push(...priorRows.map(p => p.ref), ...Object.entries(catalog).flatMap(([agent,models]) =>
      models.map(m => ({agent,model:m.id})).filter(r => policy.eligible(r) && tiers.has(policy.rank(r))))
      .sort((a,b) => policy.rank(a) - policy.rank(b)))
  }
  const score = (r:ModelRef) => priorRows.find(p => key(p.ref) === key(r))?.score
  const ladder = candidates.length ? buildRetryLadder(candidates[0],candidates,base,policy,score) : []
  const head = ladder[0]
  const initial: Decision = {ladder,capabilityPick:head && pick?.metric && key(head) === key(pick.ref) ? {ref:pick.ref,metric:pick.metric} : undefined,
    routing:{source:hasBenchmark ? 'benchmark' : 'strategy',...sampleCounts(ladder),version}}
  if (!head) return initial
  const eligible = (r:ModelRef) => {
    const row = signals.availability?.find(a => a.agent === r.agent)
    return policy.eligible(r) && canUseConnection(row, signals.allowOverage)
  }
  const extras = Object.entries(catalog).flatMap(([agent, models]) => models.filter(m =>
    modelRank(m) === policy.rank(head)).map(m => ({agent,model:m.id})))
  const pressure = (r:ModelRef) => quotaPressure(r,signals.availability?.find(a => a.agent === r.agent),signals.now)
  const quota = !eligible(head) || pressure(head) > 0
  const fallbacks = ladder.filter(eligible)
  const needDiversion = quota && !fallbacks.some(r => pressure(r) === 0)
  const pool = [...ladder,...priorRows.map(p => p.ref),...extras,...(needDiversion ? base : [])]
  const refs = [...new Map(pool.map(r => [key(r),r])).values()].filter(eligible)
  if (!refs.length) return initial
  const mature = (r:ModelRef) => localWeight(rows.get(key(r))?.samples ?? 0) > 0
  const local = refs.some(mature)
  const probeCount = lowRisk(task) ? signals.probeCount : undefined
  if (!quota && !local && !probeCount) return initial
  const reference = initial.capabilityPick?.metric.score ?? score(head)
  const estimate = (r:ModelRef): RungEstimate => {
    const value = rows.get(key(r)), score = priorRows.find(p => key(p.ref) === key(r))?.score
    const prior = reference !== undefined && score !== undefined ? Math.max(.05,Math.min(.95,.8+(score-reference)/100)) : key(r)===key(head) ? .8 : .77
    if (!value || !mature(r)) return {first:prior,retry:prior,usd:value?.meanAttemptUsd}
    // With few first-only or retry-only observations the pooled rate is the prior for that role.
    const weight = localWeight(value.samples), pooled = (1-weight)*prior + weight*(value.passed+1)/(value.samples+2)
    const rate = (n:number,pass:number) => (1-localWeight(n))*pooled + localWeight(n)*(pass+1)/(n+2)
    return {first:rate(value.first.n,value.first.pass),retry:rate(value.samples-value.first.n,value.passed-value.first.pass),
      usd:value.meanAttemptUsd, ms:value.p95Ms}
  }
  const alternatives = refs.filter(r => needDiversion || fallbacks.some(f => key(f) === key(r)) || mature(r))
  function promote(ref:ModelRef, rest:ModelRef[]) {
    return buildRetryLadder(ref,rest,base.filter(eligible),policy,score)
  }
  const choices = alternatives.map((ref,index) => {
    const chain = promote(ref,fallbacks)
    const rungs = chain.map(estimate)
    const row = rows.get(key(ref))
    const rework = row?.samples ? localWeight(row.samples)*row.retried/row.samples : 0
    return {ref,index,ladder:chain,first:rungs[0].first,pressure:pressure(ref),rework,...cascadeEstimate(rungs)}
  })
  const best = quota || local ? selectRoute(choices,strategy.id) : choices[0]
  if (probeCount) {
    const probes = refs.filter(r => family(r) !== family(best.ref) && pressure(r) === 0 && policy.rank(r) === policy.rank(head))
      .map(ref => ({ref,n:probeCount(ref,version),score:priorRows.find(p => key(p.ref) === key(ref))?.score}))
      .filter(p => p.n < 5 && (reference === undefined || p.score === undefined || p.score >= reference-3))
    const probe = probes.sort((a,b) => a.n-b.n)[0]
    if (probe) {
      const chain = promote(probe.ref,best.ladder)
      return {ladder:chain,routing:{source:'explore',...sampleCounts(chain),version}}
    }
  }
  if (!quota && !local) return initial
  return {ladder:best.ladder, capabilityPick:key(best.ref) === key(head) ? initial.capabilityPick : undefined,
    routing:{source:quota && key(best.ref) !== key(head) ? 'quota' : local ? 'local' : initial.routing!.source,
      ...sampleCounts(best.ladder), version,expectedUsdPerPass:best.usdPerPass,
      ...(quota && key(best.ref) !== key(head) && {from:head})}}
}

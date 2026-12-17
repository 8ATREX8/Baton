import { createHash } from 'node:crypto'
import { canUseConnection } from '../../shared/connectionBudget'
import { bandFor, dispatchEligible, PROVIDER_FIRST } from '../../shared/dispatchPresets'
import { benchmarkKey, isClaudeAlias, sameBenchmarkHarness } from '../../shared/modelMatch'
import { modelReasoning } from '../../shared/modelReasoning'
import { comparablePublicCosts, measurements, type Catalog, type Measured } from '../../shared/octathlonRouting'
import type { OctathlonSnapshot } from '../../shared/octathlonData'
import { permissionSupport } from '../../shared/permissionMode'
import { buildRetryLadder, refKey, retryConstraints } from '../../shared/retryLadder'
import type { AgentAvailability, Band, JobInfo, ModelOption, ModelRef, PlannedSubtask, RoutingMetric, Strategy } from '../../shared/types'
import { lowRisk } from './exploration'
import { quotaPressure } from './routeEconomics'
import { localWeight } from './routingHistory'

// Absolute score buckets. Changes to the cutoffs, role floors or the evidence rules require a new policy id.
export const EVIDENCE_ROUTING_POLICY = 'evidence-v3'
const floors = {easy:1, medium:3, hard:4, design:5} satisfies Record<Band,number>
const qualityFloors = {easy:3, medium:4, hard:5, design:5} satisfies Record<Band,number>
const rankByScore = (score: number) => score >= 80 ? 5 : score >= 65 ? 4 : score >= 50 ? 3 : score >= 35 ? 2 : 1
type Role = 'planner' | 'executor' | 'reviewer'
type Entry = {ref:ModelRef; option:ModelOption; family:string; provider:string; preferred:boolean; metrics:Measured[]}
type Pick = Entry & {rank:number | null; score:number | null; metric?:Measured; row?:RoutingMetric; pressure:number; totalFallback?:true}
export type EvidenceRequest =
  | {role:'executor'; task:PlannedSubtask; probeAllowed?: (ref:ModelRef,version:string) => boolean}
  | {role:'planner'; explicit?:ModelRef}
  | {role:'reviewer'; task?:PlannedSubtask; reviewMode?:JobInfo['reviewMode']; excludeProviders?:ReadonlySet<string>}
type Gate = { inspectAgents?:ReadonlySet<string>; allowed?: (ref:ModelRef) => boolean
  availability?:readonly AgentAvailability[]; allowOverage?:boolean; previousEvidenceFloor?:number }
export type EvidencePause = 'no-eligible-model' | 'no-benchmark-snapshot' | 'no-matching-evidence' | 'missing-dimension' | 'below-floor'
export type EvidenceDecision = {
  policy: typeof EVIDENCE_ROUTING_POLICY
  evidenceVersion: string
  benchmark?: string
  ladder: ModelRef[]
  floor: number | null
  legacyStaticTier?: number // diagnostics only; not a public evidence rank
  eligible: {ref:ModelRef; rank:number | null; evidence:'public' | 'local' | 'combined' | 'unverified' | 'public-total-fallback'}[]
  reason:'ranked' | 'unverified' | 'user-order' | 'no-qualified-model'
  pause?:EvidencePause
}

export function createEvidenceRouter(strategy:Strategy, input:Catalog, snapshot:OctathlonSnapshot | undefined,
  history:readonly RoutingMetric[], at:number, preferredProvider?:string) {
  // Copy the only fields we consume. A refresh or edits to the settings after admission cannot change this session.
  strategy = structuredClone(strategy)
  history = structuredClone(history)
  function benchmarkLiteral(option:ModelOption, agent:string) {
    const base = modelReasoning(option,option.protocol)?.model ?? option.id
    return (option.protocol === 'claude-cli' && isClaudeAlias(base) ?
      snapshot?.versions?.[agent]?.[base] ?? option.benchmarkModel : base)?.split('/').at(-1)?.toLowerCase()
  }
  // Some official rows only publish a URL-style slug. Allow that mapping only for a uniquely identified
  // family in the supplier and harness; a second configured literal must never inherit the same score.
  const literals = new Map<string,Set<string>>()
  const literalKey = (provider:string, protocol:string|undefined, id:string) => JSON.stringify([provider,protocol,benchmarkKey(id)])
  for (const [agent,models] of Object.entries(input)) for (const option of models) {
    const literal = benchmarkLiteral(option,agent)
    if (!literal) continue
    const key = literalKey(option.provider ?? agent,option.protocol,literal), seen = literals.get(key) ?? new Set<string>()
    seen.add(literal)
    literals.set(key,seen)
  }
  const entries: Entry[] = Object.entries(input).flatMap(([agent,models]) => models.flatMap(original => {
    if (original.dispatchable === false) return []
    const option = structuredClone(original)
    const ref = {agent,model:option.id}
    const reasoning = modelReasoning(option, option.protocol)
    const provider = option.provider ?? agent
    const family = refKey({agent,model:reasoning?.model ?? option.id})
    // A native, unresolved rolling alias never inherits a score for a similar label or a different effort.
    const literal = benchmarkLiteral(option,agent)
    const unique = literal !== undefined && literals.get(literalKey(provider,option.protocol,literal))?.size === 1
    return [{ref,option,family,provider,preferred:option.familyDefault === true || !reasoning,
      metrics:snapshot ? measurements({...option,provider},snapshot,agent).filter(m =>
        !m.provisional && !m.ambiguous && literal !== undefined &&
        (m.model.toLowerCase() === literal || unique && benchmarkKey(m.model) === benchmarkKey(literal)) &&
        sameBenchmarkHarness(option.protocol,m.agent) &&
        Number.isFinite(m.score) && m.score >= 0 && m.score <= 100) : []}]
  }))
  const catalog: Catalog = Object.fromEntries(Object.keys(input).map(id => [id,entries.filter(e => e.ref.agent === id).map(e => e.option)]))
  const byKey = new Map(entries.map(e => [refKey(e.ref),e]))
  const sortedFacts = entries.map(e => JSON.stringify([e.ref,e.family,e.provider,e.option.protocol,e.preferred,
    e.metrics.map(m => [m.sourceRow,m.category,m.score,m.costPerTaskCny,m.costBasis,[...m.costTaskIds].sort()]).sort()])).sort()
  const catalogVersion = createHash('sha256').update(JSON.stringify([EVIDENCE_ROUTING_POLICY,strategy.id,
    strategy.allowedProvider,strategy.custom,strategy.replacementPolicy,strategy.familyEfforts,strategy.ladders,
    strategy.planner,strategy.reviewer,strategy.reviewers,strategy.altReviewers,preferredProvider,snapshot?.sha,sortedFacts])).digest('hex').slice(0,24)
  const fingerprint = createHash('sha256').update(JSON.stringify([catalogVersion,
    history.map(row => JSON.stringify(row)).sort()])).digest('hex').slice(0,24)
  function route(request:EvidenceRequest, gate:Gate = {}):EvidenceDecision {
    const task = request.role === 'planner' ? undefined : request.task
    const band = task ? bandFor(task.type,task.difficulty) : 'hard'
    const dimension = task?.capability ?? 'total'
    const base = request.role === 'executor' ? strategy.ladders[band] : request.role === 'planner' ?
      [request.explicit ?? strategy.planner] : [strategy.reviewer,...strategy.reviewers ?? [],...Object.values(strategy.altReviewers ?? {})]
    const legacy = request.role === 'executor' ? retryConstraints(strategy,base,catalog) : undefined
    const inScope = (e:Entry) => dispatchEligible(catalog,e.ref) &&
      (!legacy || legacy.withinScope(e.ref)) &&
      // Both seats call readModel in plan mode, independent of the whole job's write permission.
      (request.role === 'executor' || permissionSupport(e.option.protocol,'plan').execution === 'readonly') &&
      (!strategy.allowedProvider || strategy.allowedProvider === e.provider) &&
      (!strategy.id.startsWith('connection-') || strategy.id === 'connection-' + e.ref.agent) &&
      (!gate.inspectAgents || gate.inspectAgents.has(e.ref.agent)) && (!gate.allowed || gate.allowed(e.ref)) &&
      (request.role !== 'reviewer' || !request.excludeProviders?.has(e.provider))
    const availability = (e:Entry) => gate.availability?.find(a => a.agent === e.ref.agent)
    const canRun = (e:Entry) => {
      const row = availability(e)
      return inScope(e) && canUseConnection(row, gate.allowOverage) && quotaPressure(e.ref,row,at) < 1
    }
    const fixed = strategy.custom || strategy.replacementPolicy === 'fixed' || request.role === 'planner' && !!request.explicit
    // A legacy preset can step UP to a configured tier when its intended one is absent. That
    // availability fallback is not an evidence requirement; old pins/scope still apply above.
    const floor = fixed ? null : request.role === 'executor' ?
      Math.max((strategy.id === 'quality' ? qualityFloors : floors)[band],gate.previousEvidenceFloor ?? 0) : 4
    const finish = (ladder:ModelRef[], candidates:Pick[], reason:EvidenceDecision['reason'], pause?:EvidencePause):EvidenceDecision => ({
      policy:EVIDENCE_ROUTING_POLICY,evidenceVersion:fingerprint,...(snapshot?.sha && {benchmark:snapshot.sha}),ladder,floor,
      ...(legacy?.floorRank !== undefined && {legacyStaticTier:legacy.floorRank}),
      eligible:candidates.map(c => ({ref:c.ref,rank:c.rank,
        evidence:c.totalFallback ? 'public-total-fallback' : c.metric ? c.row ? 'combined' : 'public' : c.row ? 'local' : 'unverified'})),
      reason,...(pause && {pause})
    })
    if (fixed) {
      const seen = new Set<string>()
      const kept = base.filter(ref => {
        const id = refKey(ref), e = byKey.get(id)
        if (!e || !canRun(e) || seen.has(id)) return false
        seen.add(id)
        return true
      }).slice(0,4)
      return kept.length ? finish(kept,[],'user-order') : finish([],[],'no-qualified-model','no-eligible-model')
    }
    function weigh(e:Entry):Pick {
      const metric = e.metrics.find(m => m.category === dimension)
      // Executor outcomes cannot validate a planner or reviewer. Local-only evidence has to be for a comparable task/band.
      const rolling = e.option.protocol === 'claude-cli' && isClaudeAlias(e.option.reasoning?.model ?? e.option.id)
      const row = request.role === 'executor' && !rolling ? history.find(m => refKey(m.ref) === refKey(e.ref) &&
        m.dimension === (task!.capability ?? task!.type) && m.band === band && localWeight(m.first.n) > 0 &&
        m.first.pass >= 0 && m.first.pass <= m.first.n) : undefined
      const local = row && 100 * (row.first.pass + 1) / (row.first.n + 2)
      const score = metric && local !== undefined ? metric.score + localWeight(row!.first.n) * (local - metric.score) :
        metric?.score ?? local ?? null
      // Local results alone qualify comparable execution, not a design/high-risk promotion.
      const rank = score === null ? null : metric ? rankByScore(score) : Math.min(4,rankByScore(score))
      return {...e,metric,row,rank,score,pressure:quotaPressure(e.ref,availability(e),at)}
    }
    const candidates = entries.filter(canRun).map(weigh)
    const exact = candidates.filter(c => c.rank !== null && c.rank >= floor!)
    // Suite-wide capability is weaker evidence, not a replacement for a measured low category.
    // Never use it as a category fallback for final, cross/dual, quality-first or non-low-risk review.
    const totals = !exact.length && request.role === 'reviewer' && request.reviewMode === 'single' &&
      !request.excludeProviders?.size && strategy.id !== 'quality' && task && task.type !== 'inspect' && lowRisk(task) && dimension !== 'total' ?
      candidates.flatMap((c):Pick[] => {
        if (c.metric) return []
        const total = c.metrics.find(m => m.category === 'total')
        return total ? [{...c,metric:total,rank:rankByScore(total.score),score:total.score,totalFallback:true}] : []
      }) : []
    const fallback = totals.filter(c => c.rank! >= floor!)
    const qualified = exact.length ? exact : fallback
    const unknown = candidates.filter(c => c.rank === null && (c.preferred ||
      entries.filter(other => other.family === c.family).length === 1))
    const allowUnknown = request.role === 'planner' ||
      request.role === 'executor' && strategy.id !== 'quality' && floor! <= 3 && lowRisk(request.task)
    const baseIndex = (p:Pick) => { const i = base.findIndex(r => refKey(r) === refKey(p.ref)); return i < 0 ? Infinity : i }
    const fallbackOrder = (a:Pick,b:Pick) => a.pressure-b.pressure || Number(b.preferred)-Number(a.preferred) ||
      (baseIndex(a) === baseIndex(b) ? 0 : baseIndex(a)-baseIndex(b)) || stable(a,b)
    const probe = request.role === 'executor' && allowUnknown && request.probeAllowed &&
      unknown.filter(p => p.pressure === 0 && request.probeAllowed!(p.ref,catalogVersion)).sort(fallbackOrder)[0]
    if (allowUnknown && (probe || !qualified.length)) {
      const only = probe || unknown.sort(fallbackOrder)[0]
      if (only) return finish([only.ref],[only],'unverified') // One attempt; swapping unknown models is not a quality upgrade.
    }
    if (!qualified.length) {
      const pause:EvidencePause = !candidates.length ? 'no-eligible-model' : totals.length || candidates.some(c => c.rank !== null) ? 'below-floor' :
        !snapshot ? 'no-benchmark-snapshot' : candidates.some(c => c.metrics.length) ? 'missing-dimension' : 'no-matching-evidence'
      return finish([],[],'no-qualified-model',pause)
    }
    const quality = strategy.id === 'quality', providerFirst = strategy.id === PROVIDER_FIRST
    // Benchmark prices are compared only by the existing same-snapshot/category/coverage policy.
    const qualityTop = [...qualified].sort((a,b) => b.score! - a.score! || fallbackOrder(a,b))[0]
    const near = qualified.filter(c => c.score! >= qualityTop.score! - (quality ? 0 : strategy.id === 'economy' ? 5 : 3))
    const localCost = near.length > 1 && near.every(c => c.row?.cohortBilling === 'api' &&
      Number.isFinite(c.row.usdPerPass) && c.row.usdPerPass! >= 0)
    const allTimed = near.every(p => Number.isFinite(p.row?.p95Ms) && p.row!.p95Ms! >= 0)
    const preferred = preferredProvider ?? byKey.get(refKey(base[0] ?? strategy.planner))?.provider
    const publicCost = !quality && !providerFirst && !localCost && !fallback.length ?
      comparablePublicCosts(near.map(c => c.metric ? {ref:c.ref,metric:c.metric} : undefined)) : undefined
    // A comparison axis is selected once for the pool, never switched per pair.
    const price = (c:Pick) => quality || providerFirst ? 0 : localCost ? c.row!.usdPerPass! : publicCost?.get(refKey(c.ref)) ?? 0
    const order = (a:Pick,b:Pick) => a.pressure-b.pressure ||
      (providerFirst ? Number(b.provider === preferred)-Number(a.provider === preferred) : 0) ||
      price(a)-price(b) ||
      (!quality && allTimed ? a.row!.p95Ms! - b.row!.p95Ms! : 0) || b.score! - a.score! || fallbackOrder(a,b)
    const first = near.sort(order)[0]
    if (request.role !== 'executor') return finish([first.ref],[first],'ranked')
    const ranks = new Map(qualified.map(c => [refKey(c.ref),c]))
    const policy = {
      rank:(r:ModelRef) => ranks.get(refKey(r))?.rank ?? 0,
      family:(r:ModelRef) => byKey.get(refKey(r))!.family,
      eligible:(r:ModelRef) => ranks.has(refKey(r)),
      withinScope:(r:ModelRef) => ranks.has(refKey(r)),
      floorRank:floor!
    }
    // Preserve the existing retry cap, family dedupe, monotonic escalation and candidate threshold.
    const rest = [...qualified].sort((a,b) => a.rank!-b.rank! || b.score!-a.score! || fallbackOrder(a,b))
    const ladder = buildRetryLadder(first.ref,rest.map(c => c.ref),[],policy,r => ranks.get(refKey(r))?.score ?? undefined)
    return finish(ladder,ladder.map(ref => ranks.get(refKey(ref))!),'ranked')
  }
  return {version:fingerprint,catalogVersion,route}
}

export type EvidenceRouter = ReturnType<typeof createEvidenceRouter>
export type EvidenceTrialFactory = (strategy:Strategy, catalog:Catalog, history:readonly RoutingMetric[], now:number) => EvidenceRouter

function stable(a:Entry,b:Entry) {
  return refKey(a.ref) < refKey(b.ref) ? -1 : refKey(a.ref) === refKey(b.ref) ? 0 : 1
}

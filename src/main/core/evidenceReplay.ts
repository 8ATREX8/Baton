import type { Catalog } from '../../shared/octathlonRouting'
import type { OctathlonSnapshot } from '../../shared/octathlonData'
import { matchesModelIdentity, withinBillingLimit } from '../../shared/modelIdentity'
import { permissionSupport } from '../../shared/permissionMode'
import type { RoleModel } from '../../shared/roleAuthorization'
import { refKey } from '../../shared/retryLadder'
import { CONNECTION_LEVELS, INSPECT_TOOLS, type JobInfo, type ModelRef, type PlannedSubtask } from '../../shared/types'
import { inspectTools } from './agents/registry'
import { createEvidenceRouter, EVIDENCE_ROUTING_POLICY, type EvidenceDecision, type EvidencePause } from './evidenceRoute'
import { routingHistory } from './routingHistory'

const find = (models:RoleModel[], r:ModelRef) => models.find(m => m.identity.connection === r.agent && m.identity.optionId === r.model)
const timeOf = (job:JobInfo) => job.planStartedAt ?? job.startedAt ?? job.createdAt
function catalogOf(job:JobInfo):Catalog {
  const s = job.strategy!
  const defaultRefs = new Set([s.planner,s.reviewer,...s.reviewers ?? [],...Object.values(s.ladders).flat()].map(refKey))
  const groups = new Map<string,Catalog[string]>()
  for (const {identity:i,rank} of job.roleAuthorization!.models) {
    const models = groups.get(i.connection) ?? []
    const ref = {agent:i.connection,model:i.optionId}
    if (!models.some(m => m.id === i.optionId)) models.push({
      id:i.optionId,label:i.optionId,provider:i.provider,protocol:i.protocol,tier:rank >= 5 ? 'strong' : rank <= 1 ? 'cheap' : 'mid',
      level:CONNECTION_LEVELS[5][rank - 1],dispatchable:true,...(defaultRefs.has(refKey(ref)) && {familyDefault:true}),
      ...(i.effort !== undefined && {reasoning:{model:i.modelId,effort:i.effort,effortInId:i.effortInId}})
    })
    groups.set(i.connection,models)
  }
  return Object.fromEntries(groups)
}

/** No same-job evidence; older records without terms cannot identify a concrete model variant reliably. */
function comparableJobs(jobs:readonly JobInfo[], at:number, target:JobInfo) {
  const pool = target.roleAuthorization!.models
  return jobs.filter(j => j.id !== target.id && j.mode === 'auto' && j.roleAuthorization &&
    j.finishedAt !== undefined && j.finishedAt < at && (j.reviewMode ?? 'single') === (target.reviewMode ?? 'single') &&
    (j.permissionMode ?? 'auto') === (target.permissionMode ?? 'auto')).map(j => ({...j,subtasks:j.subtasks.map(t => ({
      ...t,attempts:t.attempts.filter(a => {
        const source = find(j.roleAuthorization!.models,a.ref), destination = find(pool,a.ref)
        return !!source && !!destination && matchesModelIdentity(source.identity,destination.identity) &&
          withinBillingLimit(source,destination) && withinBillingLimit(destination,source)
      })
    })).filter((t,i) => t.attempts.length === j.subtasks[i].attempts.length)}))
}
type Entry = {n:number; role:'planner'|'executor'|'reviewer'; baseline?:ModelRef; observed?:ModelRef; proposed:EvidenceDecision}
const roleCounts = () => ({same:0,changed:0,paused:0,unverified:0,totalFallback:0,pauses:{} as Partial<Record<EvidencePause,number>>})
export function replayEvidence(jobs:readonly JobInfo[], snapshot?:OctathlonSnapshot, seenAt?:number, includeRows = false) {
  const skipped = {noStrategyOrAuthority:0,noExecutorBaseline:0,missingInspectionTools:0,noReviewObservation:0}
  const counts = {planner:roleCounts(),executor:roleCounts(),reviewer:roleCounts()}
  const all = jobs.filter(j => j.mode === 'auto').sort((a,b) => timeOf(a)-timeOf(b))
  const rows:Entry[] = []
  let eligibleJobs = 0, benchmarkJobs = 0
  const snapshotAvailableAt = snapshot && seenAt !== undefined ?
    Math.max(Date.parse(snapshot.publishedAt + 'T23:59:59.999Z'),seenAt) : Infinity
  function add(row:Entry) {
    if (includeRows) rows.push(row)
    const head = row.proposed.ladder[0], c = counts[row.role]
    if (!head) c.paused++
    else if (row.baseline && refKey(head) === refKey(row.baseline)) c.same++
    else c.changed++
    if (row.proposed.reason === 'unverified') c.unverified++
    if (row.proposed.eligible[0]?.evidence === 'public-total-fallback') c.totalFallback++
    if (row.proposed.pause) c.pauses[row.proposed.pause] = (c.pauses[row.proposed.pause] ?? 0) + 1
  }
  for (const job of all) {
    if (!job.strategy || !job.roleAuthorization?.models.length) { skipped.noStrategyOrAuthority++; continue }
    eligibleJobs++
    const when = timeOf(job), catalog = catalogOf(job)
    const publicEvidence = snapshot && when > snapshotAvailableAt ? snapshot : undefined
    if (publicEvidence) benchmarkJobs++
    const at = when - 1
    const router = createEvidenceRouter(job.strategy,catalog,publicEvidence,
      routingHistory(comparableJobs(all,when,job),at),at)
    const n = eligibleJobs
    const allowed = (r:ModelRef, readOnly:boolean) => {
      const model = find(job.roleAuthorization!.models,r)
      return !!model?.identity.protocol && permissionSupport(model.identity.protocol,
        readOnly ? 'plan' : job.permissionMode ?? 'auto').execution !== 'unsupported'
    }
    if (job.planRef) add({n,role:'planner',baseline:job.planRef,proposed:router.route({
      // Current persistence records a grant even for the preset planner. A different saved selection
      // is definitely pinned; replay cannot distinguish deliberately clicking the preset itself.
      role:'planner',
      explicit:job.leaderGrant && refKey(job.planRef) !== refKey(job.strategy.planner) ? job.planRef : undefined
    },{allowed:r => allowed(r,true)})})
    for (const t of job.subtasks) {
      const baseline = (t.reassessment?.previous?.ladder ?? t.ladder)[0]
      if (!baseline) { skipped.noExecutorBaseline++; continue }
      const task:PlannedSubtask = {...t,difficulty:t.reassessment?.previous?.difficulty ?? t.difficulty}
      const observed = t.attempts[0]?.ref
      const need = task.type === 'inspect' ? task.requiredTools?.length ? task.requiredTools : [INSPECT_TOOLS[0]] : []
      // The stored authorization proves model identity, not MCP or host web-search configuration.
      if (need.includes('external-read')) { skipped.missingInspectionTools++; continue }
      const agents = need.length ? new Set(Object.entries(catalog).filter(([,models]) => models.some(m =>
        need.every(tool => inspectTools(m.protocol).includes(tool)))).map(([id])=>id)) : undefined
      add({n,role:'executor',baseline,observed,proposed:router.route({role:'executor',task},
        {inspectAgents:agents,allowed:r => allowed(r,task.type === 'inspect')})})
      if (job.reviewMode === 'off' || task.type === 'inspect') continue
      const executed = observed && find(job.roleAuthorization.models,observed)
      const reviews = t.attempts[0]?.reviews?.filter(r => r.ref && find(job.roleAuthorization!.models,r.ref)) ?? []
      if (!executed || !reviews.length) { skipped.noReviewObservation++; continue }
      const exclude = new Set<string>()
      if (job.reviewMode === 'cross' || job.reviewMode === 'dual') exclude.add(executed.identity.provider)
      for (const review of reviews) {
        add({n,role:'reviewer',baseline:review.ref,proposed:router.route({role:'reviewer',task,reviewMode:job.reviewMode,excludeProviders:exclude},
          {allowed:r => allowed(r,true)})})
        const provider = find(job.roleAuthorization.models,review.ref)?.identity.provider
        if (job.reviewMode === 'dual' && provider) exclude.add(provider)
      }
    }
  }
  return {policy:EVIDENCE_ROUTING_POLICY,source:'historical-shadow',automaticJobs:all.length,eligibleJobs,benchmarkJobs,counts,skipped,
    ...(includeRows && {rows}),limits:['no-provider-calls','quota-at-admission-not-recorded','same-as-preset-planner-pin-not-recorded',
      'no-counterfactual-outcomes']}
}

import type { Attempt, AttemptCause, JobInfo, RoutingMetric } from '../../shared/types'
import type { FailureKind } from './agents/failure'
import { bandFor } from './router'
import { attemptCharge, callCharge, totalCharge, type Charge } from '../../shared/dispatchCost'

export function modelCause(kind?: FailureKind): AttemptCause {
  if (kind === 'output') return 'quality'
  if (kind === 'quota') return 'quota'
  return kind ? 'environment' : 'unknown'
}

/** Old records only contribute a quality failure when they contain an actual verdict. */
export function outcome(a: Attempt): AttemptCause | 'passed' | undefined {
  if (!a.result || a.result === 'cancelled') return
  if (a.quota) return 'quota'
  if (a.result === 'passed') return 'passed'
  if (a.cause) return a.cause
  if (a.failureCode === 'merge-conflict') return 'merge-conflict'
  if (a.failureCode === 'no-changes') return 'quality'
  if (a.failureCode === 'review-rejected' && !a.reviews?.some(r => !r.error && !r.pass && r.blockedByEnvironment === false)) return 'unknown'
  if (a.reviews?.some(r => r.quota)) return 'quota'
  if (a.failureCode === 'review-call-failed' || a.failureCode === 'missing-source' || a.failureCode === 'interrupted') return 'environment'
  if (a.reviews?.some(r => r.blockedByEnvironment)) return 'environment'
  if (a.reviews?.some(r => !r.error && !r.pass && r.blockedByEnvironment === false)) return 'quality'
  return 'unknown'
}

export const localWeight = (samples: number) => samples < 5 ? 0 : (samples - 4) / (samples + 4)
const day = 86_400_000
type Sample = { attempt: Attempt; result: NonNullable<ReturnType<typeof outcome>>; time: number; first: boolean; retried: boolean;
  charge?: Charge; chain?: { charge: Charge; passed: boolean } }

function executed(a: Attempt) {
  if (a.result === 'skipped') return false
  if (a.execFinishedAt !== undefined || a.usage) return true
  return !!a.result && a.result !== 'cancelled' && a.failureCode !== 'merge-conflict'
}

/** Each row is one dimension, band and concrete connection/model/effort. Never add type and capability rows together. */
export function routingHistory(jobs: Iterable<JobInfo>, now: number): RoutingMetric[] {
  const groups = new Map<string, { metric: RoutingMetric; values: Sample[] }>()
  for (const job of jobs) {
    if (job.mode !== 'auto') continue
    const shared: Charge[] = []
    if (job.planStartedAt !== undefined || job.planUsage) shared.push(callCharge(job.planRef ?? job.leader,job.planUsage))
    for (const final of [...job.previousFinalReviews ?? [],job.finalReview]) {
      if (final && !final.reused && (final.finishedAt ?? job.finishedAt ?? Infinity) <= now) shared.push(callCharge(final.ref,final.usage))
    }
    if (job.reportSynthesis && (job.reportSynthesis.finishedAt ?? Infinity) <= now) shared.push(callCharge(job.reportSynthesis.ref,job.reportSynthesis.usage))
    const calledTasks = job.subtasks.filter(s => s.attempts.some(a => a.startedAt <= now && executed(a))).length
    const total = totalCharge(shared)
    const overhead = total.usd !== undefined && calledTasks ? {...total,usd:total.usd/calledTasks} : total
    for (const task of job.subtasks) {
      const band = bandFor(task.type, task.difficulty)
      const called = task.attempts.filter(executed)
      const charges = new Map(called.map(a => [a,attemptCharge(a,job.strategy?.reviewer,now)]))
      const completed = (task.status === 'passed' || task.status === 'failed') && called.every(a =>
        a.cause !== 'permission' && a.finishedAt !== undefined && a.finishedAt <= now)
      if (shared.length && called.length) charges.set(called[0],totalCharge([charges.get(called[0])!,overhead]))
      const replan = task.reassessment
      if (called.length && replan?.ref && (replan.finishedAt ?? Infinity) <= now) {
        charges.set(called[0],totalCharge([charges.get(called[0])!,callCharge(replan.ref,replan.usage)]))
      }
      const chain = completed ? {charge:totalCharge([...charges.values()]),passed:task.status === 'passed'} : undefined
      let first = true
      for (const [i, attempt] of task.attempts.entries()) {
        const result = outcome(attempt)
        const time = attempt.finishedAt ?? attempt.startedAt
        if (!result || time > now) continue
        const valid = result === 'quality' || result === 'passed'
        if (time >= now - 90 * day) {
          const retried = result === 'quality' && task.attempts.slice(i + 1).some(a => a.startedAt <= now && executed(a))
          const sample = {attempt, result, time, first, retried, charge:charges.get(attempt), chain:attempt === called[0] ? chain : undefined}
          for (const dimension of task.capability ? [task.type, task.capability] : [task.type]) {
            const key = JSON.stringify([dimension, band, attempt.ref.agent, attempt.ref.model])
            let group = groups.get(key)
            if (!group) {
              group = {metric:{dimension, band, ref:attempt.ref, samples:0, passed:0, retried:0, first:{n:0,pass:0},
                excluded:{quota:0,environment:0,'merge-conflict':0,unknown:0}}, values:[]}
              groups.set(key, group)
            }
            group.values.push(sample)
          }
        }
        if (valid) first = false
      }
    }
  }
  return [...groups.values()].map(({metric, values}) => {
    const times: number[] = []
    const ordered = values.sort((a,b) => b.time - a.time)
    let decisions = 0
    const recent: Sample[] = []
    for (const sample of ordered) {
      recent.push(sample)
      if ((sample.result === 'quality' || sample.result === 'passed') && ++decisions === 50) break
    }
    const cost = totalCharge(recent.flatMap(s => s.result === 'permission' ? [] : s.charge ?? []))
    const chains = recent.flatMap(s => s.chain ?? [])
    const cohort = totalCharge(chains.map(c => c.charge))
    const passed = chains.filter(c => c.passed).length
    metric.billing = cost.kind
    if (chains.length) metric.cohortBilling = cohort.kind
    if (passed && cohort.usd !== undefined) metric.usdPerPass = cohort.usd / passed
    for (const s of recent) {
      if (s.result !== 'passed' && s.result !== 'quality') {
        metric.excluded[s.result] = (metric.excluded[s.result] ?? 0) + 1
        continue
      }
      metric.samples++
      if (s.result === 'passed') metric.passed++
      if (s.retried) metric.retried++
      if (s.first) { metric.first.n++; if (s.result === 'passed') metric.first.pass++ }
      if (s.attempt.finishedAt !== undefined && s.time >= s.attempt.startedAt) times.push(s.time - s.attempt.startedAt)
    }
    if (times.length) metric.p95Ms = times.sort((a,b) => a-b)[Math.ceil(.95 * times.length)-1]
    if (metric.samples && cost.usd !== undefined) metric.meanAttemptUsd = cost.usd / metric.samples
    return metric
  })
}

import type { Attempt, JobInfo, JobStatus, SubtaskInfo } from '../../shared/types'
import { classifyFailure } from '../core/agents/failure'
import { failureAttempt, NO_CODE_CHANGES } from '../../shared/jobs'

export * from './fsm'
export const activeJob = (status: JobStatus) => status === 'planning' || status === 'running'
export const doneTask = (s: SubtaskInfo) => ['passed', 'failed', 'blocked', 'cancelled'].includes(s.status)

// A diamond has one shared descendant, even if several paths lead to it.
export function downstreamCount(tasks: SubtaskInfo[], key: string) {
  const seen = new Set([key])
  for (const parent of seen) {
    for (const task of tasks) {
      if (!doneTask(task) && task.dependsOn.includes(parent)) seen.add(task.key)
    }
  }
  return seen.size - 1
}

export function schedule(tasks: SubtaskInfo[], slots = Infinity) {
  const state = new Map(tasks.map(s => [s.key, s.status]))
  const blocked: SubtaskInfo[] = []
  for (let changed = true; changed;) {
    changed = false
    for (const s of tasks) {
      if (state.get(s.key) !== 'waiting') continue
      if (s.dependsOn.some(k => ['failed', 'blocked', 'cancelled'].includes(state.get(k) ?? 'blocked'))) {
        state.set(s.key, 'blocked')
        blocked.push(s)
        changed = true
      }
    }
  }
  const ready = tasks.filter(s => state.get(s.key) === 'waiting' && s.dependsOn.every(k => state.get(k) === 'passed'))
  ready.sort((a, b) => downstreamCount(tasks, b.key) - downstreamCount(tasks, a.key))
  return { blocked, ready: ready.slice(0, Math.max(0, slots)) }
}

export function archiveCandidateReviews(attempt: Attempt) {
  if (attempt.candidateRevision && (attempt.reviews?.length || attempt.checkedRevision || attempt.checkNote)) {
    (attempt.reviewHistory ??= []).push({revision:attempt.candidateRevision,reviewers:attempt.reviewers ?? [],reviews:attempt.reviews ?? [],
        usage:attempt.reviewUsage,checkedRevision:attempt.checkedRevision,checkNote:attempt.checkNote,impactChecks:attempt.impactChecks})
  }
  delete attempt.reviews
  delete attempt.reviewUsage
}

export function clearCandidateApproval(attempt: Attempt) {
  archiveCandidateReviews(attempt)
  delete attempt.checkedRevision
  delete attempt.checkNote
  delete attempt.impactChecks
  delete attempt.acceptancePaths
  delete attempt.scopeChecked
  delete attempt.manualApproval
}

export { retainedDraft } from '../../shared/fallbackRetry'

export function reviewOutcome(attempt: Attempt) {
  const votes = (attempt.reviewers ?? []).map(ref =>
    attempt.reviews?.findLast(r => r.ref.agent === ref.agent && r.ref.model === ref.model))
  if (votes.some(r => r && !r.error && !r.pass)) return 'rejected'
  if (!votes.length || votes.some(r => !r || r.error)) return 'incomplete'
  return 'accepted'
}

/** Legacy records predate failure codes. Interpret their saved fields at the storage boundary. */
export function migrateFailures(job: JobInfo) {
  const previous = job.failureCode
  let attemptsChanged = false
  if (!job.failureCode && job.status === 'failed' && !job.subtasks.length && !job.consensus && job.error) {
    if (job.error.includes('被中断')) job.failureCode = 'interrupted'
    else if (job.error.startsWith('当前项目「')) job.failureCode = 'missing-source'
    else job.failureCode = job.error.startsWith('规划失败') && classifyFailure(job.error).kind !== 'protocol' ? 'plan-call-failed' : 'plan-rejected'
  }
  for (const s of job.subtasks) for (const a of s.attempts) {
    if (a.failureCode || !a.feedback || a.result === 'passed') continue
    attemptsChanged = true
    if (a.reviews?.some(r => !r.pass && !r.error)) a.failureCode = 'review-rejected'
    else if (a.reviews?.some(r => r.error)) a.failureCode = 'review-call-failed'
    else if (a.feedback.startsWith(NO_CODE_CHANGES)) a.failureCode = 'no-changes'
    else if (a.feedback.startsWith('当前项目「')) a.failureCode = 'missing-source'
    else if (a.feedback.startsWith('检查命令未通过')) a.failureCode = 'check-failed'
    else a.failureCode = 'execution-failed'
  }
  if (!job.failureCode && job.subtasks.length && job.error) {
    const copiedFromTask = job.subtasks.some(s => s.status === 'failed' && failureAttempt(s)?.feedback === job.error)
    if (copiedFromTask || /^\d+ 个子任务未完成(?:\n|$)/.test(job.error)) job.failureCode = 'subtasks-incomplete'
  }
  return attemptsChanged || previous !== job.failureCode
}

import type { Attempt, AttemptCause, AttemptResult, JobInfo, JobStatus, ModelRef, SubtaskInfo, SubtaskStatus } from '../../shared/types'
import { pendingInspectionSnapshot } from '../../shared/acceptance'

type AttemptPhase = NonNullable<Attempt['phase']>
const jobEdges: Record<JobStatus, JobStatus[]> = {
  queued: ['planning', 'cancelled'], planning: ['running', 'answered', 'failed', 'cancelled'],
  running: ['review', 'answered', 'failed', 'cancelled'], review: ['merged', 'discarded'],
  failed: ['running', 'merged', 'discarded'], cancelled: ['running', 'merged', 'discarded'],
  answered: ['running', 'discarded'], merged: [], discarded: []
}
const taskEdges: Record<SubtaskStatus, SubtaskStatus[]> = {
  waiting: ['running', 'blocked', 'failed', 'cancelled'], running: ['waiting', 'verifying', 'passed', 'failed', 'cancelled'],
  verifying: ['waiting', 'running', 'passed', 'failed', 'cancelled'], failed: ['waiting'], blocked: ['waiting'],
  cancelled: ['waiting'], passed: []
}
export const attemptEdges: Record<AttemptPhase, readonly AttemptPhase[]> = {
  executing: ['checking', 'reviewing', 'integrating'],
  checking: ['reviewing', 'integrating', 'rejected'],
  reviewing: ['checking', 'integrating', 'rejected'],
  integrating: ['checking', 'integrated'],
  integrated: [], rejected: []
}

function transition<T extends string>(from: T, to: T, edges: Record<T, readonly T[]>): T {
  if (from !== to && !edges[from].includes(to)) throw new Error(`无效状态流转 ${from} → ${to}`)
  return to
}

export function moveJob(job: JobInfo, to: JobStatus) { job.status = transition(job.status, to, jobEdges) }
export function moveTask(task: SubtaskInfo, to: SubtaskStatus) { task.status = transition(task.status, to, taskEdges) }

export function reopenWorkbench(job: JobInfo, revision: string) {
  if (job.status !== 'review' || !job.dispatchSoul || !revision || job.workbench?.head !== revision)
    throw new Error('工作台候选已变化，请刷新后重试。')
  job.status = 'running'
  job.workbenchCheck = {revision,status:'running'}
  delete job.finishedAt
}

export function reopenInspection(job: JobInfo, task: SubtaskInfo, revision: string) {
  if (!['failed','cancelled','review'].includes(job.status) || pendingInspectionSnapshot(task) !== revision)
    throw new Error('调查快照已变化，请刷新后重新确认。')
  task.status = 'waiting'
  job.status = 'running'
}

export function startAttempt(n: number, ref: ModelRef, rung?: number): Attempt {
  return { n, ref, rung, startedAt: Date.now(), phase: 'executing' }
}

export function moveAttempt(attempt: Attempt, to: AttemptPhase) {
  if (attempt.phase === undefined) {
    // Historical attempts have no phase. Only an actual operation establishes their first checkpoint.
    if (to === 'rejected' || to === 'integrated') throw new Error(`无效状态流转 undefined → ${to}`)
    attempt.phase = to
  } else attempt.phase = transition(attempt.phase, to, attemptEdges)
}

/** The phase is the durable place to resume; a failed call can end at any checkpoint. */
export function settleAttempt(attempt: Attempt, result: AttemptResult, cause?: AttemptCause, finishedAt = Date.now()) {
  attempt.result = result
  attempt.finishedAt = finishedAt
  if (cause !== undefined) attempt.cause = cause
}

export function resumeAttempt(attempt: Attempt) {
  if (attempt.phase !== 'checking' && attempt.phase !== 'reviewing' && attempt.phase !== 'integrating')
    throw new Error(`不能续验尝试阶段 ${attempt.phase}`)
  delete attempt.result
  delete attempt.finishedAt
  delete attempt.cause
  delete attempt.quota
}

/** Pure diagnostic for modern checkpoints. Phase-less historical attempts do not prove how they finished. */
export function assertJobInvariants(job: JobInfo): void {
  if (job.status === 'review' && job.subtasks.some(task => task.status !== 'passed'))
    throw new Error('待合并作业仍有未通过的子任务')
  for (const task of job.subtasks) {
    const last = task.attempts.at(-1)
    for (const attempt of task.attempts) {
      if (!attempt.phase) continue
      if ((attempt.result !== undefined) !== (attempt.finishedAt !== undefined))
        throw new Error(`${task.key}/${attempt.n} 的结束时间与结果不一致`)
      if (attempt.phase === 'integrated' && (attempt.result !== 'passed' || attempt.failureCode !== undefined))
        throw new Error(`${task.key}/${attempt.n} 已集成却缺少通过结果或仍有失败标记`)
      if (attempt.result === 'passed' && attempt.phase !== 'integrated' && attempt.phase !== 'executing')
        throw new Error(`${task.key}/${attempt.n} 在未完成的验收阶段被标记通过`)
    }
    if (task.status !== 'passed' || !last?.phase) continue
    // Manual conversations can finish with an explicit text answer and no code changes.
    const textAnswer = job.mode === 'manual' && !!job.answer && !last.candidateRevision
    if (last.result !== 'passed' || (task.type !== 'inspect' && !textAnswer && last.phase !== 'integrated'))
      throw new Error(`${task.key} 通过但末次尝试未完成`)
  }
}

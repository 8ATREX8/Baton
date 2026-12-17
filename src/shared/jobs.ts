import type { JobInfo, SubtaskInfo, TaskEvent } from './types'
import type { PermissionMode } from './permissionMode'
import { summarizeStream } from './streamSummary'
import { deliveryAcceptance, isManuallyApproved, verifiedEdit } from './acceptance'

export const NO_CODE_CHANGES = '没有产生任何代码改动'

/** The permission a turn actually runs with. Chat turns from before chat permissions are read-only. */
export function effectivePermission(job: Pick<JobInfo, 'mode' | 'manualChat' | 'chatPermissionApplied' | 'permissionMode'>): PermissionMode {
  if (job.mode === 'consensus' || (job.manualChat && !job.chatPermissionApplied)) return 'plan'
  return job.permissionMode ?? 'auto'
}

/**
 * The permission the next message of a conversation starts from when the user has not picked one. In a
 * single-model conversation every turn saved before chat permissions took effect passes on read-only, so a
 * stored 'auto' from an older record never turns into a chat that writes.
 */
export function inheritedPermission(job: Pick<JobInfo, 'mode' | 'manualChat' | 'chatPermissionApplied' | 'permissionMode'>): PermissionMode {
  return job.mode === 'manual' && !job.chatPermissionApplied ? 'plan' : effectivePermission(job)
}

/** A chat turn that answers from a read-only snapshot instead of running in its own worktree. */
export function isReadOnlyChat(job: Pick<JobInfo, 'mode' | 'manualChat' | 'chatPermissionApplied' | 'permissionMode'>) {
  return !!job.manualChat && effectivePermission(job) === 'plan'
}

export function failureAttempt(task: SubtaskInfo) {
  const last = task.attempts.at(-1)
  if (last?.failureCode !== 'no-changes') return last
  return task.attempts.findLast(a => a.result !== 'skipped' && a.feedback && a.failureCode !== 'no-changes') ?? last
}

/**
 * What the executor said it did in the attempt that passed: its last prose before verification began.
 * Reviewer replies and earlier failed attempts are left out.
 */
export function workSummary(events: TaskEvent[]): string | undefined {
  return summarizeStream(events).workSummary
}

export function isInspectionJob(job: JobInfo) {
  return job.subtasks.length > 0 && job.subtasks.every(s => s.type === 'inspect')
}

export function hasPassedChanges(job: JobInfo) {
  if (job.permissionMode === 'plan') return false
  return job.subtasks.some(s => s.type !== 'inspect' && s.status === 'passed')
}

export function needsDeliveryVerification(job: JobInfo,task: SubtaskInfo) {
  const candidate = task.attempts?.at(-1)
  return task.status !== 'passed' || deliveryAcceptance(job, task) === 'blocked' ||
    (!isManuallyApproved(candidate) && !!(candidate?.checkCommand && (!candidate.candidateRevision || candidate.checkedRevision !== candidate.candidateRevision)))
}

export function isPartialDelivery(job: JobInfo) {
  return job.subtasks.some(task => needsDeliveryVerification(job,task))
}

// A workbench save can replace files without creating another executor attempt.
// Its whole-branch receipt is required even when the merge-time command is disabled.
export function needsWorkbenchReview(job: JobInfo) {
  if (!job.dispatchSoul || job.mode !== 'auto' || job.mergeIntent || ['merged','discarded'].includes(job.status)) return false
  const head = job.workbench?.head
  if (!head) return !!job.workbenchCheck || !!job.finalReview?.stale
  return job.workbenchCheck?.status !== 'passed' || job.workbenchCheck.revision !== head ||
    job.subtasks.some(task=>task.type!=='inspect' && !verifiedEdit(job,task,head))
}

/** Each click publishes one checked commit. A dependent waits until its prerequisite is on the target. */
export function partialDeliveryCandidates(job: JobInfo) {
  if (job.dispatchSoul && (job.workbench?.head || needsWorkbenchReview(job))) return []
  const delivered = new Set(job.partialMerges?.map(merge => merge.subtaskKey))
  return job.subtasks.filter(task => {
    if (task.type === 'inspect' || task.status !== 'passed' || delivered.has(task.key) ||
        deliveryAcceptance(job, task) === 'blocked') return false
    const a = task.attempts.at(-1)
    const approved = isManuallyApproved(a)
    if (!a?.candidateRevision || a.phase !== 'integrated' || a.result !== 'passed' ||
        !a.baseRevision || (!approved && a.checkedRevision !== a.candidateRevision)) return false
    if (job.mode === 'auto' && job.reviewMode !== 'off' && !(job.dispatchSoul && task.skipReview) && !approved && (!a.reviewers?.length || !a.reviewers.every(ref => {
      const vote = a.reviews?.findLast(v => v.ref.agent === ref.agent && v.ref.model === ref.model)
      return vote?.pass && !vote.error
    }))) return false
    return task.dependsOn.every(key => {
      const dep = job.subtasks.find(other => other.key === key)
      return dep?.status === 'passed' && deliveryAcceptance(job, dep) !== 'blocked' &&
        (dep.type === 'inspect' || delivered.has(key))
    })
  })
}

/** Project merges require a finished turn whose accepted changes have all their dependencies. */
export function canMerge(job: JobInfo): boolean {
  if (needsWorkbenchReview(job)) return false
  if (job.permissionMode === 'plan' || job.chatWorkspace?.supersededBy) return false
  if (job.goal && !['verified', 'cancelled'].includes(job.goal.status)) return false
  if (job.mode === 'consensus' || !['review', 'failed', 'cancelled'].includes(job.status) || !hasPassedChanges(job)) return false
  if (isPartialDelivery(job)) return partialDeliveryCandidates(job).length > 0
  const passed = new Set(job.subtasks.filter(s => s.status === 'passed').map(s => s.key))
  return job.subtasks.every(s => !passed.has(s.key) || s.dependsOn.every(key => passed.has(key)))
}

/** When the turn began working. An older follow-up has no record of when it left the queue. */
export function turnStartedAt(job: JobInfo): number | undefined {
  return job.consensus?.retryStartedAt ?? job.startedAt ?? (job.parentId ? undefined : job.createdAt)
}

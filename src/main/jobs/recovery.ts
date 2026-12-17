import type { JobInfo } from '../../shared/types'
import { hasPassedChanges, isInspectionJob, isReadOnlyChat } from '../../shared/jobs'
import * as wt from '../core/worktree'
import { hasProjectOperation } from '../core/projectMerge'
import { errMsg, type JobContext } from './context'
import { activeJob, doneTask, moveAttempt, moveJob, moveTask, schedule, settleAttempt } from './state'
import { cleanEditCheck } from './workbenchReview'
import { expireEditCheck } from './editCheckSettings'
import { cleanCheckWorkspace } from './finalCheck'
import { recoverChecking } from './checkCandidate'

export async function cleanClosedJob(ctx: JobContext, job: JobInfo) {
  await ctx.trees.cleanupAttempts(job)
  if (job.mergeIntent && job.subtasks.some(s => s.attempts.some(a => a.worktreePath && a.branch))) {
    throw new Error('部分执行工作树仍待清理')
  }
  if (job.chatWorkspace) {
    const id = job.chatWorkspace.id
    const otherOwner = [...ctx.store.jobs.values()].some(j => j.id !== job.id && j.chatWorkspace?.id === id &&
      j.status === 'review' && !j.chatWorkspace.supersededBy)
    if (!otherOwner) await ctx.trees.releaseChatWorkspace(job)
    else job.worktreePath = ''
  } else if (job.worktreePath) await ctx.trees.withLock(job.id, () => ctx.trees.removeJobWorkspace(job))
  // A failed attempt's dirty snapshot can contain files absent from the accepted commit.
  // Keep that private ref until the owner explicitly deletes the conversation.
  for (const s of job.subtasks) await ctx.trees.releasePins(job, s, undefined, false, job.status === 'merged')
  const intent = job.mergeIntent
  delete job.mergeIntent
  delete job.discardPending
  try {
    if (intent && job.status === 'merged') ctx.store.touch(job)
    else ctx.store.save(job)
  } catch (error) {
    if (intent) job.mergeIntent = intent
    throw error
  }
}

/** Git has accepted the revision. Keep the journal until both persistence and cleanup succeed. */
export async function finishProjectMerge(ctx: JobContext, job: JobInfo, intent: NonNullable<JobInfo['mergeIntent']>) {
  job.mergeIntent = intent
  if (intent.partialTaskKey) {
    const previous = job.partialMerges
    if (!previous?.some(item => item.revision === intent.revision && item.subtaskKey === intent.partialTaskKey)) {
      job.partialMerges = [...(previous ?? []), {revision:intent.revision, subtaskKey:intent.partialTaskKey, files:intent.files}]
    }
    delete job.mergeIntent
    try { ctx.store.touch(job) }
    catch (error) {
      job.partialMerges = previous
      job.mergeIntent = intent
      throw error // Recovery will reconcile the same Git SHA without repeating the write.
    }
    return
  }
  job.changedFiles = intent.files
  job.mergeOutcome = { preservedFiles: intent.preservedFiles ?? job.mergeOutcome?.preservedFiles ?? [] }
  moveJob(job, 'merged')
  try {
    ctx.store.touch(job)
    await cleanClosedJob(ctx, job)
  } catch (error) {
    job.mergeIntent = intent
    job.mergeOutcome.cleanupWarning = '代码已经合入。合并记录或清理待重试：' + errMsg(error)
    try { ctx.store.touch(job) }
    catch { /* The pre-merge journal is still on disk for startup reconciliation. */ }
  }
}

async function recoverDispatchHead(job: JobInfo, candidate: string) {
  const repo = job.repoRoot ?? job.repoPath
  const previous = job.integratedRevision ?? job.workbench?.base
  let revision: string | undefined
  try {
    revision = await wt.discussionRevision(repo,job.branch)
    if (revision === job.integratedRevision || (previous && await wt.matchesDispatchMerge(repo,revision,previous,candidate))) {
      job.integratedRevision = revision
      return
    }
  } catch { /* An unconfirmed HEAD is never eligible for merge. */ }
  if (job.workbench && revision) job.workbench.head = revision
  job.workbenchCheck = {revision:revision ?? '',status:'pending',detail:'恢复时分支与已验收版本不一致，请核对后重新验证。'}
  if (job.finalReview) job.finalReview.stale = true
}

/** Reconcile saved intent with Git before publishing the first job list. Never spend model calls here. */
export function recoverJob(ctx: JobContext, job: JobInfo): Promise<void> | undefined {
  delete job.finalReviewRunning
  if (expireEditCheck(ctx,job)) ctx.store.save(job)
  const repo = job.repoRoot ?? job.repoPath
  if (job.workbenchCheck?.status === 'running') {
    job.workbenchCheck.status = 'pending'
    job.workbenchCheck.detail = '工作台验证被中断，请重新验证此版本。'
    return cleanEditCheck(ctx,job).then(() => { ctx.store.touch(job); return recoverJob(ctx,job) })
  }
  if (job.finalCheck?.status === 'running') {
    job.finalCheck.status = 'interrupted'
    job.finalCheck.detail = '合并前全量检查被中断，候选已保留。'
    return cleanCheckWorkspace(ctx, job).then(() => { ctx.store.touch(job); return recoverJob(ctx, job) })
  }
  if (job.discardPending) {
    moveJob(job, 'discarded')
    return cleanClosedJob(ctx, job)
  }
  if (job.mergeIntent) {
    const intent = job.mergeIntent
    try {
      if (wt.alreadyIntegrated(repo, job.baseBranch, intent.revision)) return finishProjectMerge(ctx, job, intent)
    } catch {
      return // The saved intent is the evidence for the next reconciliation.
    }
    return hasProjectOperation(repo).then(active => {
      if (!active && job.status !== 'merged') {
        delete job.mergeIntent
        expireEditCheck(ctx,job)
        try { ctx.store.save(job) }
        catch (error) { job.mergeIntent = intent; throw error }
      }
    })
  }
  if (!activeJob(job.status)) {
    // Only a read-only chat's worktree is a disposable snapshot. A writing chat can own changes awaiting review.
    if (isReadOnlyChat(job) && job.worktreePath) return ctx.trees.closeInspectionWorkspace(job)
    if (job.status === 'discarded' && job.subtasks.some(s => s.attempts.some(a => a.pinned || a.worktreePath))) {
      return cleanClosedJob(ctx, job)
    }
    if (job.subtasks.some(s => s.attempts.some(a => a.worktreePath)) ||
        (job.goal?.kind === 'chat' && job.goal.status === 'paused' && job.status === 'review')) return cleanup()
    return
  }
  job.finishedAt ??= Date.now()
  if (isReadOnlyChat(job)) {
    moveJob(job, job.answer ? 'answered' : 'failed')
    if (!job.answer) {
      job.failureCode = 'interrupted'
      job.error = 'Baton 关闭时，本条回复被中断。'
    }
    return ctx.trees.closeInspectionWorkspace(job)
  }
  for (const s of job.subtasks) {
    if (s.reassessment?.status==='started') {
      s.reassessment.status='kept'
      s.reassessment.finishedAt=job.finishedAt
      s.reassessment.note='Baton 关闭时重估被中断，保留原计划'
    }
    const a = s.attempts.at(-1)
    if (a?.phase === 'integrating' && a.candidateRevision && wt.alreadyIntegrated(repo, job.branch, a.candidateRevision)) {
      const complete = () => {
        moveAttempt(a, 'integrated')
        settleAttempt(a, 'passed', undefined, a.finishedAt ?? job.finishedAt)
        if (a.workbench) a.workbench.head = a.candidateRevision
        delete a.failureCode
        delete a.feedback
        moveTask(s, 'passed')
      }
      if (job.dispatchSoul) return recoverDispatchHead(job,a.candidateRevision).then(() => {
        complete()
        return recoverJob(ctx,job)
      })
      complete()
    }
  }
  if (hasPassedChanges(job) && job.subtasks.every(s => s.status === 'passed')) {
    moveJob(job, 'review')
    if (job.mode === 'auto' && job.leader && ctx.settings.get().finalReview) {
      job.finalReview ??= { ref: job.leader, verdict: 'error', summary: 'Baton 关闭时终审被中断', issues: [] }
    }
    return cleanup()
  }
  if (!job.manualChat && isInspectionJob(job) && job.answer && job.subtasks.every(s => s.status === 'passed')) {
    moveJob(job, 'answered')
    return ctx.trees.closeInspectionWorkspace(job)
  }
  moveJob(job, 'failed')
  job.failureCode = 'interrupted'
  job.error = 'Baton 关闭时作业被中断'
  if (job.consensus) {
    for (const o of job.consensus.opinions) {
      if (o.status === 'running') Object.assign(o, { status: 'error', error: job.error })
      for (const f of o.followUps ?? []) {
        if (f.status === 'running') Object.assign(f, { status: 'error', error: job.error, finishedAt: job.finishedAt })
      }
    }
    if (job.worktreePath) return ctx.trees.withLock(job.id, () => ctx.trees.removeJobWorkspace(job))
    return
  }
  for (const s of job.subtasks) {
    const a = s.attempts.at(-1)
    if (!doneTask(s) && s.status !== 'waiting') moveTask(s, a?.phase ? 'failed' : 'cancelled')
    for (const attempt of s.attempts) {
      if (attempt.expertDiagnosis && !attempt.expertDiagnosis.finishedAt) {
        attempt.expertDiagnosis.finishedAt = job.finishedAt
        attempt.expertDiagnosis.error = 'Baton 关闭时只读专家诊断中断'
      }
      if (attempt.result) continue
      settleAttempt(attempt, attempt.phase ? 'failed' : 'cancelled', undefined, attempt.finishedAt ?? job.finishedAt)
      attempt.failureCode ??= 'interrupted'
      attempt.feedback ??= job.error
    }
  }
  for (const s of schedule(job.subtasks, 0).blocked) moveTask(s, 'blocked')
  for (const s of job.subtasks) if (s.status === 'waiting') moveTask(s, 'cancelled')
  if ((!job.manualChat && isInspectionJob(job)) || job.permissionMode === 'plan') return ctx.trees.closeInspectionWorkspace(job)
  return cleanup()

  async function cleanup() {
    // Review/paused may already be saved if a restart interrupted the previous reconciliation.
    // Rebuild only the recorded last acceptance, never checkpoint an arbitrary descendant.
    const lease = job.chatWorkspace
    if (job.goal?.kind === 'chat' && job.goal.status === 'paused' && job.status === 'review' && job.worktreePath &&
        lease && !lease.closed && !lease.supersededBy) {
      const accepted = job.subtasks.findLast(s => s.status === 'passed' && s.attempts.at(-1)?.phase === 'integrated')?.attempts.at(-1)
      const previous = job.workbench?.head ?? lease.start
      if (accepted?.candidateRevision && accepted.baseRevision === previous) {
        const expected = await wt.prepareWorktree(repo, lease.id, ctx.trees.root, job.baseBranch)
        if (expected.worktreePath === job.worktreePath && expected.branch === job.branch && !await hasProjectOperation(job.worktreePath)) {
          const head = await wt.recoveredSerialMerge(expected, previous, accepted.candidateRevision)
          if (head) await ctx.trees.checkpointChat(job, head)
        }
      }
    }
    for (const s of job.subtasks) {
      const a = s.attempts.at(-1)
      if (a?.phase === 'checking' && a.candidateRevision) await recoverChecking(ctx, job, s, a)
      if (a && !a.pinned && a.candidateRevision && a.baseRevision && (a.phase === 'reviewing' || a.phase === 'integrating')) {
        await ctx.trees.pin(job, s, a, a.baseRevision, a.candidateRevision)
      }
    }
    await ctx.trees.cleanupAttempts(job, job.subtasks, true)
    for (const s of job.subtasks) if (s.status === 'passed') await ctx.trees.releasePins(job, s, undefined, true)
  }
}

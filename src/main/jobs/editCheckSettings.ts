import { createHash } from 'node:crypto'
import type { JobInfo } from '../../shared/types'
import type { JobContext } from './context'

export const EDIT_CHECK_CHANGED = '检查设置已变化，请重新验证此版本。'

// Include both host stages for a folded task. A separate merge-time check has its own receipt.
export function editCheckPlan(ctx: JobContext, job: JobInfo) {
  const repo = ctx.settings.repo(job.repoPath)
  const folded = job.subtasks.find(task=>task.type !== 'inspect' && task.foldedStepCount)?.foldedStepCount
  const quick = repo.checkCommand.trim()
  const command = (folded && repo.finalCheckMode!=='off' && repo.finalCheckCommand?.trim()) || quick || job.goal?.command
  const settingsHash = createHash('sha256').update(JSON.stringify([command,quick,repo.linkNodeModules])).digest('hex')
  return {command,quick,folded,settingsHash,link:repo.linkNodeModules}
}

export function staleEditCheck(ctx: JobContext, job: JobInfo) {
  const check = job.workbenchCheck
  if (!job.dispatchSoul || job.mode !== 'auto' || !job.workbench?.head || job.deletedAt ||
      job.status === 'merged' || job.status === 'discarded' ||
      (check?.status !== 'passed' && check?.status !== 'awaiting-approval')) return false
  // An older success without proof of which checks ran is not reusable.
  return !check.settingsHash || check.settingsHash !== editCheckPlan(ctx,job).settingsHash
}

/** The journal must be reconciled with Git before changing an in-flight delivery. */
export function expireEditCheck(ctx: JobContext, job: JobInfo) {
  if (job.mergeIntent || !staleEditCheck(ctx,job)) return false
  job.workbenchCheck = {revision:job.workbench!.head!,status:'pending',detail:EDIT_CHECK_CHANGED}
  if (job.finalReview) job.finalReview.stale = true
  if (job.goal?.status === 'verified' || job.goal?.status === 'active') {
    job.goal.status = 'blocked'
    job.goal.reason = '检查设置已变化，请继续目标以重新验证当前版本。'
  }
  return true
}

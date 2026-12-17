import { existsSync } from 'node:fs'
import type { Attempt, JobInfo, SubtaskInfo, WorkbenchReviewWave } from '../../shared/types'
import { attemptOutcomes, hasRequiredVotes, impactedOutcomes, manualEditRows, outcomeSatisfied, requiredReviewVotes, workbenchWave } from '../../shared/acceptance'
import * as wt from '../core/worktree'
import { linkDeps, unlinkDeps } from '../core/verify'
import { collectReviews } from './candidate'
import { checkCandidate } from './checkCandidate'
import { EDIT_CHECK_CHANGED, editCheckPlan } from './editCheckSettings'
import type { JobContext } from './context'
import { moveAttempt, reviewOutcome } from './state'

// Keep edited versions in the existing vote and usage ledger. The original attempt,
// integration commit and draft refs still describe exactly what the executor delivered.
function reviewWave(task: SubtaskInfo, host: Attempt, revision: string) {
  const original = task.attempts.at(-1)!
  const previous = workbenchWave(task,revision)
  // Acknowledgements belong to the previous host check, even if the file revision was unchanged.
  const existing = previous?.manualApproval ? undefined : previous
  const wave: WorkbenchReviewWave = existing ?? {
    workbenchEdit:true, revision, candidateRevision:revision, baseRevision:host.baseRevision,
    n:original.n, ref:original.ref, startedAt:Date.now(),
    reviewers:[...original.reviewers ?? []], reviews:[],
    reviewerOrigins:original.reviewerOrigins, reviewerOverrides:original.reviewerOverrides
  }
  if (!existing) (original.reviewHistory ??= []).push(wave)
  wave.checkCommand = host.checkCommand
  wave.checkedRevision = host.checkedRevision
  wave.checkedTree = host.checkedTree
  wave.checkNote = host.checkNote
  if (wave.phase !== 'rejected') moveAttempt(wave,'reviewing')
  return wave
}

export async function verifyCheckout(job: JobInfo, revision: string) {
  if (job.workbench?.head !== revision || await wt.checkoutHead(job.worktreePath) !== revision ||
      !await wt.cleanChatCheckout(job)) throw new Error('工作台候选已变化，请保存后重新验证当前版本。')
}

async function intact(info: wt.WorktreeInfo, revision: string) {
  try { return await wt.checkoutHead(info.worktreePath) === revision && await wt.cleanChatCheckout(info) }
  catch { return false }
}

export async function cleanEditCheck(ctx: JobContext, job: JobInfo) {
  const info = await wt.prepareWorktree(job.repoRoot ?? job.repoPath, job.id+'-edit-check', ctx.trees.root, job.baseBranch)
  await unlinkDeps(info.worktreePath)
  const revision = job.workbenchCheck?.revision
  if (revision && existsSync(info.worktreePath) && !await intact(info,revision)) {
    for (const task of job.subtasks) {
      const wave = workbenchWave(task,revision)
      if (wave) wave.invalidated = true
    }
    ctx.store.save(job)
  }
  await ctx.trees.withLock(job.id,()=>wt.removeWorktree(info.repoRoot,info))
}

/** One immutable checkout, one host pass, and the original review policy for every code step. */
export async function verifyWorkbench(ctx: JobContext, job: JobInfo, revision: string, signal: AbortSignal) {
  const writers = job.subtasks.filter(task=>task.type!=='inspect')
  const first = writers[0]
  const base = job.workbench?.base
  if (!first || !base || !job.strategy || writers.some(task=>task.status!=='passed' || !task.outcomes?.length ||
      task.attempts.at(-1)?.phase!=='integrated')) throw new Error('缺少完整的原验收条件，请保留草稿并重新规划。')
  await verifyCheckout(job,revision)
  const {command,quick,folded,settingsHash,link} = editCheckPlan(ctx,job)
  const host: Attempt = {n:first.attempts.at(-1)!.n,ref:first.attempts.at(-1)!.ref,startedAt:Date.now(),
    workbenchEdit:true,baseRevision:base,candidateRevision:revision,checkCommand:command}
  moveAttempt(host,'checking')
  const scope = {...first,foldedStepCount:folded,
    writePaths:writers.every(task=>task.writePaths) ? writers.flatMap(task=>task.writePaths!) : undefined}
  const tree = await wt.prepareWorktree(job.repoRoot ?? job.repoPath,job.id+'-edit-check',ctx.trees.root,job.baseBranch)
  signal.throwIfAborted()
  await ctx.trees.withLock(job.id,()=>wt.addWorktree(tree.repoRoot,tree,revision))
  try {
    const diff = await wt.getReviewDiff(tree.repoRoot,tree,revision,base)
    if (diff.kind!=='content') throw new Error('工作台没有可验收的净改动，请核对文件或丢弃本轮。')
    if (link) await linkDeps(job.repoPath,tree.worktreePath)
    await checkCandidate(ctx,job,scope,host,tree,signal,undefined,quick)
    if (host.checkedRevision !== revision || !host.checkedTree)
      throw new Error('工作台提交缺少同一版本的宿主通过记录。')
    await unlinkDeps(tree.worktreePath)
    if (!await wt.cleanChatCheckout(tree)) throw new Error('宿主检查留下未提交文件，无法确认工作台版本。')
    let needsApproval = false
    let editedPaths: string[] | undefined
    for (const task of writers) {
      signal.throwIfAborted()
      if (editCheckPlan(ctx,job).settingsHash !== settingsHash) throw new Error(EDIT_CHECK_CHANGED)
      const wave = reviewWave(task,host,revision)
      if (task.skipReview || job.reviewMode==='off') {
        if (requiredReviewVotes(job,task)) throw new Error('本次验证缺少必要验收席位。')
        editedPaths ??= await wt.editedPaths(tree.worktreePath,base,revision)
        wave.impactChecks = impactedOutcomes(job,task,editedPaths)
      } else {
        try {
          await collectReviews(ctx,job,task,wave,job.strategy,tree.worktreePath,diff.evidence,signal)
        } finally {
          // Votes are durable as they arrive. Keep their usage but quarantine votes from a changed checkout.
          if (!await intact(tree,revision)) {
            wave.invalidated = true
            ctx.store.save(job)
            throw new Error('验收过程中核验副本被修改，未采纳本次结果。')
          }
        }
        if (!hasRequiredVotes(job,task,wave) || reviewOutcome(wave)!=='accepted')
          throw new Error('工作台候选尚未获得完整验收票。')
      }
      if (!attemptOutcomes(task,wave).every(outcomeSatisfied)) {
        if (!manualEditRows(job,task,wave).length) throw new Error('工作台候选缺少「'+task.title+'」的分项验收证据。')
        needsApproval = true
      }
    }
    await verifyCheckout(job,revision)
    signal.throwIfAborted()
    return {needsApproval,settingsHash}
  } finally {
    await unlinkDeps(tree.worktreePath)
    await ctx.trees.withLock(job.id,()=>wt.removeWorktree(tree.repoRoot,tree))
  }
}

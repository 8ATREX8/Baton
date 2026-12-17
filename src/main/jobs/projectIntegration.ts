import type { JobInfo, LocalFileState, MergeResult } from '../../shared/types'
import { isPartialDelivery, needsWorkbenchReview } from '../../shared/jobs'
import * as wt from '../core/worktree'
import { hasProjectOperation, MergeCheckSettingsError, mergeIntoProject, planProjectMerge, projectMergeError, type ProjectMergePlan } from '../core/projectMerge'
import { errMsg, type JobContext } from './context'
import { finishProjectMerge } from './recovery'
import { approvedFinalCheck, resolveEffectiveFinalCheckMode } from './finalCheck'
import { selectPartialDelivery } from './partialDelivery'

export function mergedResult(job: JobInfo, alreadyMerged = false): MergeResult {
  return structuredClone({ ok: true, job, mergedFiles: job.changedFiles ?? [], preservedFiles: [],
    ...job.mergeOutcome, ...(alreadyMerged ? { alreadyMerged: true } : {}) })
}

export async function projectCandidate(job: JobInfo, root: string) {
  const previous = job.mergeIntent
  const partial = previous ? previous.partialTaskKey && {revision:previous.revision, partialTaskKey:previous.partialTaskKey}
    : isPartialDelivery(job) && await selectPartialDelivery(root, job)
  const revision = (partial && partial.revision) || previous?.revision || await wt.discussionRevision(root, job.branch)
  if (job.dispatchSoul && !partial && !previous) {
    const expected = job.workbench?.head ?? job.integratedRevision
    if (needsWorkbenchReview(job) || (expected && expected !== revision))
      throw new Error('当前分支与已验收版本不一致，请重新验证工作台候选。')
  }
  if (job.chatWorkspace && job.workbench?.head && job.workbench.head !== revision)
    throw new Error('会话分支已经变化，请从对应版本的聊天候选合并')
  return { partial, revision }
}

/** Runs under the project root lock. Only a validated write gets a durable merge intent. */
export async function mergeProjectJob(
  ctx: JobContext,
  job: JobInfo,
  root: string,
  checkedPreMerge = false,
  forceFullCheck = false,
  signal?: AbortSignal
): Promise<MergeResult> {
  const base = job.baseBranch
  const previous = job.mergeIntent
  let savedIntent = false
  let integratedDuringPreflight = false
  let preserved: LocalFileState[] = previous?.preservedFiles ?? []
  const { partial, revision } = await projectCandidate(job, root)
  async function finish(intent: NonNullable<JobInfo['mergeIntent']>, alreadyMerged = false): Promise<MergeResult> {
    job.repoRoot = root
    await finishProjectMerge(ctx, job, intent)
    return intent.partialTaskKey
      ? structuredClone({ok:true, job, mergedFiles:intent.files, preservedFiles:intent.preservedFiles ?? [], alreadyMerged})
      : mergedResult(job, alreadyMerged)
  }
  const uncertain = (detail: string) => ({
    ...projectMergeError(base, detail, false, preserved),
    summary: '合并结果待核对。作业和候选引用已保留，请检查主仓库后重试。'
  })
  async function recordExistingMerge() {
    const originalBase = job.workbench?.base ?? job.subtasks.flatMap(s => s.attempts).find(a => a.baseRevision)?.baseRevision
    const intent = job.mergeIntent ?? { revision, ...(partial && {partialTaskKey:partial.partialTaskKey}),
      files: job.changedFiles ?? await wt.integratedFiles(root, job, revision, originalBase) }
    return finish(intent, true)
  }
  if (wt.alreadyIntegrated(root, base, revision)) return recordExistingMerge()
  if (job.status === 'merged') return uncertain('目标分支现已不含先前记录的合并提交。')
  const plan = await planProjectMerge(root, base, revision)
  if (!plan.ok) return plan
  function assertCurrent(checked: ProjectMergePlan) {
    signal?.throwIfAborted()
    const currentMode = resolveEffectiveFinalCheckMode(ctx.settings.repo(job.repoPath), root, forceFullCheck)
    const required = checkedPreMerge || currentMode !== 'off' || !!(job.dispatchSoul && (!previous || job.workbench?.head))
    // Disabling checks while a verified merge is in flight requires a fresh click under that policy.
    if ((checkedPreMerge && currentMode === 'off') || (required && !approvedFinalCheck(ctx, job, checked, forceFullCheck)))
      throw new MergeCheckSettingsError('合并版本或检查设置已变化。请核对当前设置，再点「重试合并」。')
    return required
  }
  let result: Awaited<ReturnType<typeof mergeIntoProject>>
  try {
    result = await mergeIntoProject(plan, async checked => {
      if (assertCurrent(checked) && !partial && !previous && await wt.discussionRevision(root, job.branch) !== revision)
        throw new Error('作业候选已变化，请重新验证后合并。')
      if (partial) {
        const validated = await selectPartialDelivery(root, job)
        if (validated.revision !== revision || validated.partialTaskKey !== partial.partialTaskKey)
          throw new Error('部分交付范围已变化，请重新核对并拆分交付。')
      }
      preserved = checked.preservedFiles
      const files = checked.mergedTree ? await wt.changedFilesBetween(root, checked.targetHead, checked.mergedTree) :
        (await wt.getDiff(root, job, revision)).map(({ path, status, additions, deletions }) => ({ path, status, additions, deletions }))
      if (!files.length && wt.alreadyIntegrated(root, base, revision)) {
        integratedDuringPreflight = true
        throw new Error('候选提交已合入目标分支')
      }
      assertCurrent(checked)
      const lastIntent = job.mergeIntent
      job.mergeIntent = { revision, files, ...(partial && {partialTaskKey:partial.partialTaskKey}),
        ...(preserved.length ? { preservedFiles: preserved } : {}) }
      try { ctx.store.save(job) }
      catch (error) {
        if (lastIntent) job.mergeIntent = lastIntent
        else delete job.mergeIntent
        throw error
      }
      savedIntent = true
    }, assertCurrent)
  } catch (error) {
    result = projectMergeError(base, error, !savedIntent, preserved)
  }
  if (!result.ok) {
    if (integratedDuringPreflight) return recordExistingMerge()
    if (!savedIntent) return result
    try {
      if (!wt.alreadyIntegrated(root, base, revision)) {
        // A failed fence never invoked Git merge. A foreign operation may have started after our journal.
        if (!result.untouched && await hasProjectOperation(root)) return uncertain(result.rawDetail ?? result.summary)
        const intent = job.mergeIntent
        if (result.untouched && previous) job.mergeIntent = previous
        else delete job.mergeIntent
        try { ctx.store.save(job) }
        catch (error) { job.mergeIntent = intent; throw error }
        return result
      }
    } catch (error) {
      return uncertain([result.rawDetail ?? result.summary, errMsg(error)].join('\n'))
    }
  }
  return finish(job.mergeIntent!, !result.ok)
}

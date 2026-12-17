import type { Attempt, InspectTool, JobInfo, SubtaskInfo } from '../../shared/types'
import { checkInspection, type Inspection } from '../core/inspection'
import { FINDINGS_SCHEMA } from '../core/router'
import { outcome } from '../core/routingHistory'
import * as wt from '../core/worktree'
import type { SlotAdmission } from './attempts'
import { errMsg, type JobContext } from './context'
import { excerpt, handoffLedger } from './handoffLedger'
import { inspectToolError, requiredInspectTools } from './models'
import { sameExecutor } from './nextRung'
import { JobStateSaveError } from './store'

/** A skipped connection is not an execution. Operational failures interrupt a quality streak. */
export function diagnosisCheckpoint(attempts: Attempt[], stage: 'retry'|'self-repair'|'stop'): Attempt | undefined {
  const actual = attempts.filter(a => a.result !== 'skipped')
  const streak = actual.slice(actual.findLastIndex(a => !!a.fallbackDraftSha || outcome(a) !== 'quality') + 1)
  const latest = streak.at(-1)
  if (!latest) return
  // A terminal read explains an undiagnosed streak. A quota skip or an already diagnosed repair adds no new read.
  if (stage === 'stop' && (latest !== attempts.at(-1) || streak.some(a => a.expertDiagnosis))) return
  if (stage === 'self-repair' || latest.expertDiagnosis || streak.length >= 2) return latest
}

export async function diagnoseRetry(ctx: JobContext, job: JobInfo, task: SubtaskInfo, source: Attempt, draft: Attempt | undefined,
  signal: AbortSignal, slots: { acquire(connection:string, readOnly?:boolean):Promise<SlotAdmission>; release():void }): Promise<SlotAdmission> {
  const diagnosis: NonNullable<Attempt['expertDiagnosis']> = {startedAt:Date.now()}
  let tree: wt.WorktreeInfo | undefined
  let admitted = false
  const tools = [...new Set<InspectTool>(['workspace-read',...requiredInspectTools(task)])]
  try {
    const ref = ctx.models.authorizedReadLeader(job)
    if (!ctx.models.hasInspectTools(ref.agent,tools)) throw new Error(inspectToolError(tools))
    const admission = await slots.acquire(ref.agent,true)
    if (admission === 'cancelled') return admission
    admitted = true
    signal.throwIfAborted()
    if (admission === 'recheck' && !sameExecutor(ref,ctx.models.authorizedReadLeader(job))) return 'recheck'
    // Commit the checkpoint before sending. Recovery can clean this tree and resume the retry without billing twice.
    source.expertDiagnosis = diagnosis
    if (source.worktreePath || source.branch) throw new Error('上次尝试的工作区仍待清理')
    await ctx.trees.withLock(job.id,async () => {
      const info = await wt.prepareWorktree(job.repoRoot ?? job.repoPath,task.id + '-expert' + source.n,ctx.trees.root,job.branch)
      diagnosis.revision = draft?.candidateRevision ?? await wt.discussionRevision(job.worktreePath,job.branch)
      tree = info
      source.worktreePath = info.worktreePath
      source.branch = info.branch
      ctx.store.save(job)
      await wt.addWorktree(info.repoRoot,info,diagnosis.revision)
    })
    const prompt = '只读专家诊断。查阅当前工作区和失败记录，在 findings 中给出可核查的根因与最小修复建议，'
      + '在 evidence 中写出依据，无法确定时说明限制。\n任务：' + excerpt(task.prompt,1500)
      + '\n验收要求：' + excerpt(task.acceptance,1000) + '\n检查的提交：' + diagnosis.revision
      + handoffLedger(task,job.subtasks,task.attempts)
    ctx.store.push(task.id,{kind:'phase',text:'只读专家诊断 · 第 ' + source.n + ' 次尝试 · ' + ctx.models.modelLabel(ref)})
    const result = await ctx.models.readModel<Inspection>(job,ref,prompt,FINDINGS_SCHEMA,tree!.worktreePath,task.id,signal,undefined,lookup => {
      if (!sameExecutor(ref,ctx.models.authorizedReadLeader(job,lookup))) throw new Error('发送前诊断授权或模型已改变')
      diagnosis.ref = ref
      ctx.store.save(job)
    },tools)
    diagnosis.usage = result.usage
    if (result.usage?.costUsd) ctx.store.recordUsage(job)
    signal.throwIfAborted()
    if (!result.ok) throw new Error(result.error || '未取得专家诊断')
    const report = checkInspection(result.value, tools, { allowSoftSourceWarning: true })
    if (report.kind !== 'passed') throw new Error(report.text)
    diagnosis.advice = excerpt(report.text,1200)
    ctx.store.push(task.id,{kind:'phase',text:'专家建议 · ' + diagnosis.advice})
  } catch (error) {
    if (error instanceof JobStateSaveError) throw error
    source.expertDiagnosis = diagnosis
    diagnosis.error = signal.aborted ? '已取消' : excerpt(errMsg(error),500)
    ctx.store.push(task.id,{kind:'phase',text:'专家诊断未完成 · ' + diagnosis.error})
  } finally {
    try {
      if (tree) await ctx.trees.dropAttempt(job,tree,source)
      if (source.expertDiagnosis === diagnosis) {
        diagnosis.finishedAt = Date.now()
        ctx.store.save(job)
      }
    } finally {
      if (admitted) slots.release()
    }
  }
  return signal.aborted ? 'cancelled' : 'ready'
}

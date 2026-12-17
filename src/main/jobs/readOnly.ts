import { workbenchWave } from '../../shared/acceptance'
import { measureLatency } from './turnLatency'
import type { FinalReview, JobInfo, ModelRef, Opinion, OpinionFollowUp, Synthesis } from '../../shared/types'
import { consensusPrompt, finalReviewPrompt, participantFollowUpPrompt, reportPrompt, synthesisPrompt } from '../prompts'
import { FINAL_REVIEW_SCHEMA, OPINION_SCHEMA, REPORT_SCHEMA, SYNTHESIS_SCHEMA } from '../core/router'
import { formatProjectRulesForPrompt } from '../projectRules'
import * as wt from '../core/worktree'
import { unavailableReason, UnavailableError } from './models'
import { errMsg, stringList, type JobContext } from './context'

export const DISCUSSION_INTERRUPTED = 'Baton 关闭时讨论被中断'
export type DiscussionRetry = {
  opinion?: Opinion
  leader: ModelRef
  includedStreams?: string[]
  followUp?: { opinion: Opinion; entry: OpinionFollowUp }
}

export async function finishInspection(ctx: JobContext, job: JobInfo, signal: AbortSignal) {
  let status: JobInfo['status'] = job.subtasks.every(s => s.status === 'passed') ? 'answered' : 'failed'
  try {
    const only = job.subtasks.length===1 && job.subtasks[0]
    if (job.dispatchSoul && !job.planProposal && only && only.status==='passed' && only.findings) {
      job.answer=only.findings
    } else if (!signal.aborted && job.subtasks.some(s => s.findings)) {
      const ref = ctx.models.leaderFor(job, '调查汇总')
      job.reportSynthesis = { ref, startedAt: Date.now() }
      ctx.store.push(job.id, {kind:'phase', text:'调查汇总 · ' + ctx.models.modelLabel(ref)})
      ctx.store.touch(job)
      const prompt = reportPrompt(job) + (job.planProposal ?
        '\n这是只读计划回合。请结合调查结果给出对下列实施计划的具体补充、文件与验收依据。\n' + job.planProposal.markdown : '')
      const result = await ctx.models.readModel<{answer:string}>(job, ref, prompt, REPORT_SCHEMA, job.worktreePath, job.id, signal)
      job.reportSynthesis.usage = result.usage
      job.reportSynthesis.quota = result.quota
      if (!result.ok || typeof result.value?.answer !== 'string' || !result.value.answer.trim()) {
        throw new Error(result.error || '主导模型没有返回汇总答复')
      }
      const answer = result.value.answer.trim()
      if (job.planProposal) {
        job.planProposal.markdown = (job.planProposal.markdown ?? job.planProposal.summary) + '\n\n## 调查结论\n\n' + answer
        job.answer = job.planProposal.markdown
      } else job.answer = answer
    }
  } catch (err) {
    status = 'failed'
    job.error = '调查汇总失败：' + errMsg(err)
  } finally {
    if (job.reportSynthesis) {
      job.reportSynthesis.finishedAt = Date.now()
      if (job.reportSynthesis.usage?.costUsd) ctx.store.recordUsage(job)
    }
  }
  try {
    await ctx.trees.closeInspectionWorkspace(job)
    if (signal.aborted) {
      status = 'cancelled'
      delete job.answer
      delete job.error
    }
  } catch (err) {
    status = 'failed'
    job.error = [job.error, '清理调查工作树失败：' + errMsg(err)].filter(Boolean).join('\n')
  }
  ctx.finish(job, status)
}

export async function finalReview(ctx: JobContext, job: JobInfo, signal: AbortSignal) {
  let ref = job.leader!
  let usage: FinalReview['usage']
  let quota: boolean | undefined
  let startedAt: number | undefined
  job.finalReviewRunning = true
  ctx.store.notify(job)
  try {
    const tree = job.dispatchSoul ? await wt.checkoutTree(job.worktreePath) : undefined
    if (job.dispatchSoul) {
      const writers=job.subtasks.filter(s=>s.type!=='inspect')
      const task=writers[0]
      const wave = task && job.workbenchCheck?.status==='passed' && workbenchWave(task,job.workbenchCheck.revision)
      const attempt = wave || task?.attempts.at(-1)
      const voters=attempt?.reviewers
      if (writers.length===1 && !task.skipReview && !attempt?.manualApproval && attempt && (wave || attempt.phase==='integrated') &&
          attempt.checkedRevision===attempt.candidateRevision && attempt.checkedTree && voters?.length &&
          voters.every(v=>attempt.reviews?.findLast(r=>r.ref.agent===v.agent && r.ref.model===v.model && !r.error)?.pass) &&
          tree===attempt.checkedTree) {
        job.finalReview={tree,reused:true,ref:voters[0],verdict:'pass',summary:'集成内容与已通过交叉验收的候选一致，沿用原验收结论。',issues:[]}
        return
      }
    }
    const diff = await wt.getReviewDiff(job.repoRoot ?? job.repoPath, job)
    ref = ctx.models.leaderFor(job, '终审')
    ctx.store.push(job.id, { kind: 'phase', text: `终审 · ${ctx.models.modelLabel(ref)}` })
    startedAt = Date.now()
    const reviewer = ref
    const r = await measureLatency(ctx.store, job.id, 'final-review-call', () => ctx.models.readModel<FinalReview>(job, reviewer, finalReviewPrompt(job, diff.evidence), FINAL_REVIEW_SCHEMA, job.worktreePath, job.id, signal), signal)
    usage = r.usage
    quota = r.quota || (job.goal && r.failure?.kind === 'quota') || undefined
    const v = r.value
    if (signal.aborted) throw new Error('已取消终审')
    if (!r.ok) throw new Error(r.error ?? '终审模型调用失败')
    if (!v || !['pass', 'concerns'].includes(v.verdict) || typeof v.summary !== 'string' || !stringList(v.issues)) {
      throw new Error('终审模型没有返回有效结论')
    }
    job.finalReview = { ref, tree, verdict: v.verdict, summary: v.summary, issues: v.issues, usage }
  } catch (err) {
    job.finalReview = { ref, verdict: 'error', summary: errMsg(err), issues: [], usage, quota: quota || (err instanceof UnavailableError && err.quota) || undefined }
  } finally {
    if (job.finalReview && (startedAt !== undefined || job.goal)) {
      job.finalReview.startedAt = startedAt
      job.finalReview.finishedAt = Date.now()
    }
    delete job.finalReviewRunning
    ctx.finish(job, 'review')
  }
}

export async function discuss(ctx: JobContext, job: JobInfo, signal: AbortSignal, retry?: DiscussionRetry) {
  const info = job.consensus!
  let workspaceOpen = !retry
  let status: JobInfo['status'] = 'answered'
  try {
    if (retry) {
      await ctx.trees.withLock(job.id, async () => {
        const tree = await wt.prepareWorktree(job.repoRoot ?? job.repoPath, job.id, ctx.trees.root, job.baseBranch)
        if (!info.snapshotCommit) {
          info.snapshotCommit = await wt.discussionRevision(tree.repoRoot, job.baseBranch, job.startedAt ?? job.createdAt)
          ctx.store.push(job.id, {kind:'phase', text:'从原分支的 Git 历史恢复讨论快照 · ' + info.snapshotCommit.slice(0, 12)})
        }
        signal.throwIfAborted()
        Object.assign(job, tree)
        job.workbench ??= { base: info.snapshotCommit }
        ctx.store.save(job)
        await wt.addWorktree(tree.repoRoot, tree, info.snapshotCommit)
        workspaceOpen = true
      })
      signal.throwIfAborted()
    }
    const rules = await formatProjectRulesForPrompt(job.worktreePath, ctx.settings.repo(job.repoPath).injectProjectRules)
    if (retry?.followUp) {
      const { opinion, entry } = retry.followUp
      const lookup = ctx.models.availabilityForDecision()
      try {
        signal.throwIfAborted()
        const blocked = lookup(opinion.ref.agent)
        if (blocked) {
          entry.quota = ['blocked', 'overage', 'budget'].includes(blocked.state) || undefined
          throw new Error((entry.quota ? '额度不可用：' : '') + unavailableReason(blocked, ctx.models.registry?.get(opinion.ref.agent)?.name))
        }
        ctx.models.checkRetryModel(job, opinion.ref, true, lookup)
        ctx.store.push(entry.id, { kind: 'phase', text: '点名追问 · ' + ctx.models.modelLabel(opinion.ref) })
        entry.startedAt ??= Date.now()
        ctx.store.save(job)
        const prompt = rules + participantFollowUpPrompt(job, opinion, entry.prompt)
        const r = await ctx.models.readModel<{ answer: string }>(job, opinion.ref, prompt, REPORT_SCHEMA, job.worktreePath, entry.id, signal)
        entry.quota = r.quota
        entry.usage = r.usage
        if (!r.ok || signal.aborted) throw new Error(signal.aborted ? '已取消追问' : r.error ?? '参与模型调用失败')
        if (typeof r.value?.answer !== 'string' || !r.value.answer.trim()) throw new Error('参与模型没有返回有效的追问回应')
        entry.reply = r.value.answer.trim()
        entry.status = 'done'
        info.needsSynthesis = true
      } catch (err) {
        if (err instanceof UnavailableError && err.quota) entry.quota = true
        entry.error = signal.aborted ? (signal.reason === DISCUSSION_INTERRUPTED ? DISCUSSION_INTERRUPTED : '已取消追问') : errMsg(err)
        entry.status = 'error'
        if (!info.synthesis) job.error = entry.error
      } finally {
        entry.finishedAt = Date.now()
        if (entry.usage?.costUsd) ctx.store.recordUsage(job)
        ctx.store.touch(job)
      }
      status = info.synthesis ? 'answered' : (entry.status === 'done' ? 'answered' : signal.aborted ? 'cancelled' : 'failed')
    } else {
      const question = await ctx.withConversation(job, job.prompt)
      const participants = retry ? (retry.opinion ? [retry.opinion] : []) : info.opinions
      const lookup = ctx.models.availabilityForDecision()
      await Promise.all(participants.map(async o => {
        try {
          signal.throwIfAborted()
          const blocked = lookup(o.ref.agent)
          if (blocked) {
            o.quota = ['blocked', 'overage', 'budget'].includes(blocked.state) || undefined
            throw new Error((o.quota ? '额度不可用：' : '') + unavailableReason(blocked, ctx.models.registry?.get(o.ref.agent)?.name))
          }
          if (retry) ctx.models.checkRetryModel(job, o.ref, true, lookup)
          ctx.store.push(o.streamId, { kind: 'phase', text: (retry ? '补答 · ' : '独立作答 · ') + ctx.models.modelLabel(o.ref) })
          o.startedAt = Date.now()
          ctx.store.save(job)
          const r = await ctx.models.readModel<Opinion>(job, o.ref, rules + consensusPrompt(question), OPINION_SCHEMA, job.worktreePath, o.streamId, signal)
          o.quota = r.quota
          o.usage = r.usage
          if (!r.ok || signal.aborted) throw new Error(signal.aborted ? '已取消' : r.error ?? '参与模型调用失败')
          const v = r.value
          if (!v || typeof v.recommendation !== 'string' || typeof v.reasoning !== 'string' ||
              ![1, 2, 3, 4, 5].includes(v.confidence!)) throw new Error('参与模型没有返回有效意见')
          o.recommendation = v.recommendation
          o.reasoning = v.reasoning
          o.confidence = v.confidence
          o.status = 'done'
          info.needsSynthesis = true
          if (info.includedStreams && !info.includedStreams.includes(o.streamId)) {
            info.includedStreams = [...info.includedStreams, o.streamId]
          }
        } catch (err) {
          if (err instanceof UnavailableError && err.quota) o.quota = true
          o.error = errMsg(err)
          o.status = 'error'
        }
        if (o.startedAt != null) o.finishedAt = Date.now()
        ctx.store.touch(job)
      }))
      if (signal.aborted) throw new Error('已取消')
      if (retry?.opinion?.status === 'error') throw new Error('补答失败：' + retry.opinion.error)
      if (!info.opinions.some(o => o.status === 'done')) {
        throw new Error(info.opinions.map(o => `【${ctx.models.modelLabel(o.ref)}】未作答：${o.error}`).join('\n'))
      }
      const included = retry?.includedStreams ?? info.includedStreams
      const ref = retry?.leader ?? (info.continuation ? job.leader : undefined) ?? ctx.models.leaderFor(job, '讨论汇总')
      if (retry || info.continuation) ctx.models.checkRetryModel(job, ref)
      if (retry && (info.synthStartedAt != null || info.synthUsage || info.synthesis || info.synthQuota)) {
        (info.previousCalls ??= []).push({role:'synthesis', ref:info.synthRef ?? job.leader ?? ref, startedAt:info.synthStartedAt,
          finishedAt:info.synthFinishedAt, usage:info.synthUsage, quota:info.synthQuota})
      }
      info.synthRef = ref
      ctx.store.push(job.id, { kind: 'phase', text: `讨论汇总 · ${ctx.models.modelLabel(ref)}` })
      info.synthStartedAt = Date.now()
      delete info.synthFinishedAt
      delete info.synthQuota
      delete info.synthUsage
      ctx.store.touch(job)
      try {
        const r = await ctx.models.readModel<Synthesis>(job, ref, rules + synthesisPrompt(question, info.opinions, job.connectionSnapshot, included), SYNTHESIS_SCHEMA, job.worktreePath, job.id, signal)
        info.synthQuota = r.quota
        info.synthUsage = r.usage
        if (!r.ok) throw new Error(r.error ?? '主导模型调用失败')
        signal.throwIfAborted()
        const v = r.value
        if (!v || typeof v.decision !== 'string' || typeof v.agreement !== 'string' || typeof v.dissent !== 'string' ||
            !stringList(v.nextSteps)) throw new Error('主导模型没有返回有效的讨论结论')
        info.synthesis = { decision: v.decision, agreement: v.agreement, dissent: v.dissent, nextSteps: v.nextSteps }
        if (retry?.includedStreams !== undefined) info.includedStreams = retry.includedStreams
        delete info.needsSynthesis
      } catch (err) {
        if (err instanceof UnavailableError && err.quota) info.synthQuota = true
        throw new Error('讨论汇总失败：' + errMsg(err))
      } finally {
        info.synthFinishedAt = Date.now()
        ctx.store.save(job)
      }
    }
  } catch (err) {
    status = retry && info.synthesis && !info.needsSynthesis ? 'answered' : 'failed'
    job.error = errMsg(err)
    const pending = retry?.opinion
    if (pending?.status === 'running') {
      pending.status = 'error'
      pending.error = signal.aborted ? '已取消补答' : job.error
    }
    const pendingFollowUp = retry?.followUp?.entry
    if (pendingFollowUp?.status === 'running') {
      pendingFollowUp.status = 'error'
      pendingFollowUp.error = signal.aborted ? '已取消追问' : job.error
      pendingFollowUp.finishedAt = Date.now()
    }
  }
  try {
    if (workspaceOpen) await ctx.trees.withLock(job.id, () => ctx.trees.removeJobWorkspace(job))
    if (signal.aborted) {
      status = retry?.followUp && info.synthesis ? 'answered' : 'cancelled'
      if (!retry) delete info.synthesis
      if (!retry?.followUp) delete job.error
      if (signal.reason === DISCUSSION_INTERRUPTED) {
        status = retry?.followUp && info.synthesis ? 'answered' : 'failed'
        if (!retry?.followUp) job.error = DISCUSSION_INTERRUPTED
      }
    }
  } catch (err) {
    status = 'failed'
    job.error = [job.error, '清理讨论工作树失败：' + errMsg(err)].filter(Boolean).join('\n')
  }
  ctx.finish(job, status)
}

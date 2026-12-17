import { msg } from '../../shared/locale'
import type { Attempt, JobInfo, SubtaskInfo } from '../../shared/types'
import { pendingInspectionSnapshot, pendingReviewEvidence } from '../../shared/acceptance'
import { failureAttempt } from '../../shared/jobs'
import { interruptedFallback } from '../../shared/attemptSelection'

/** `summary` is the headline; `detail` (the reviewer's feedback) shows under it, two lines until opened. */
interface FailureNotice { id: string; message: string; summary?: string; detail?: string; pending?: boolean; setupModels?: boolean }

// Preserve the backend diagnostic in the expandable details, including any unknown tools.
function missingExecutor(message: string) {
  const match = message.trim().match(/^(.+) 缺少可用执行模型，请检查授权、额度、权限和所需工具(?: (.*))?$/)
  if (!match) return
  const tools = match[2]?.split(msg("、")).map(tool =>
    tool === 'external-read' ? msg('读取外部资料') : tool === 'workspace-read' ? msg('读取本地项目') : tool)
  return msg("「{0}」暂无符合要求的模型。{1}请核对模型的派单资格、权限和额度，再重新规划。", match[1], tools?.length ? msg('这项任务需要') + tools.join(msg("、")) + msg("。") : '')
}

export function pendingAcceptanceLabel(a?: Attempt) {
  if (a?.result === 'failed' && a.inspectionOutcomes?.length && !a.inspectionOutcomes.some(row => row.status === 'rejected')) {
    if (a.inspectionOutcomes.some(row => row.status === 'host-pending')) return msg('待宿主验证')
    if (a.inspectionOutcomes.some(row => row.status === 'unverified')) return msg('待补调研证据')
  }
  if (a?.failureCode === 'check-unavailable') return msg('待宿主验证')
  if (!a || (a.failureCode !== 'review-evidence-pending' && a.failureCode !== 'review-call-failed')) return
  const pending = pendingReviewEvidence(a)
  if (pending === 'host-pending') return msg('待宿主验证')
  if (pending === 'unverified') return msg('待补验收证据')
}

export function taskPendingLabel(task: SubtaskInfo) {
  if (pendingInspectionSnapshot(task)) return msg('待补验调查')
  return task.status === 'failed' ? pendingAcceptanceLabel(task.attempts.at(-1)) : undefined
}

export function failurePresentation(job: JobInfo) {
  const recovered = job.mode === 'auto' && job.status === 'failed' && !!job.answer && !job.subtasks.length &&
    job.failureCode === 'plan-rejected'
  const notices: FailureNotice[] = []
  if (recovered) return { recovered, notices }
  if (job.status === 'failed' || job.failureCode === 'subtasks-incomplete') for (const task of job.subtasks) {
    if (task.status !== 'failed') continue
    const a = failureAttempt(task)
    if (!a?.feedback || (job.failureCode === 'interrupted' && a.failureCode === 'interrupted')) continue
    const count = task.attempts.filter(attempt => attempt.result !== 'skipped').length
    if (!count) {
      const reasons = [...new Set(task.attempts.map(attempt => attempt.feedback).filter(Boolean))]
      notices.push({ id:task.id, message:task.title + msg(' · 所有模型暂不可用：') + reasons.join(msg("、")) })
      continue
    }
    const pending = pendingAcceptanceLabel(a)
    const stage = pending ?? (a.failureCode === 'permission-denied' ? msg('因权限限制停止') :
      a.failureCode === 'check-timeout' ? msg('快速检查超时') : a.failureCode === 'check-failed' ? msg('宿主检查失败') : a.failureCode === 'review-rejected' ? msg('验收未通过，代码已提交到本次尝试') :
      a.failureCode === 'review-call-failed' ? msg('验收调用失败，尚无通过结论') : a.failureCode === 'state-save-failed' ? msg('本地作业状态保存失败') : msg('未完成'))
    const summary = msg("{0}（共尝试 {1} 次）· 第 {2} 次{3}", task.title, count, a.n, stage)
    notices.push({ id: task.id, message: `${summary}。 ${a.feedback}`, summary, detail: a.feedback, pending:!!pending })
  }
  if (job.error && !(job.failureCode === 'subtasks-incomplete' && notices.length)) {
    const setup = job.mode === 'auto' && job.status === 'failed' ? missingExecutor(job.error) : undefined
    const summary = setup ?? (job.failureCode === 'plan-rejected' && !job.subtasks.length ? msg('规划请求被拒绝，本轮派出 0 个子任务。') : undefined)
    notices.unshift({ id: job.id, message: job.error, summary, setupModels: !!setup })
  }
  return { recovered, notices }
}

export function resumeLabel(job: JobInfo, task: SubtaskInfo): string | undefined {
  if (job.worktreePath && ['failed','cancelled','review'].includes(job.status) && pendingInspectionSnapshot(task))
    return msg('补验调查快照')
  if (!job.worktreePath || !['failed', 'cancelled'].includes(job.status) || !['failed', 'cancelled'].includes(task.status) ||
      !task.dependsOn.every(key => job.subtasks.some(s => s.key === key && s.status === 'passed'))) return
  const last = task.attempts.at(-1)
  if (interruptedFallback(last)) return msg('续接高档草稿')
  if (last?.phase === 'checking' && last.pinned && last.failureCode === 'permission-denied') return msg('重新授权宿主检查')
  if (last?.phase === 'checking' && last.pinned && last.candidateRevision) return msg('重新验证此版本')
  if (last?.candidateRevision && pendingAcceptanceLabel(last)) return msg('重新验证此版本')
  if (last?.phase === 'reviewing' && last.candidateRevision) return msg('补验收')
  if (last?.phase === 'integrating' && last.candidateRevision) return msg('继续集成')
  if (task.attempts.some(a => a.phase === 'rejected' && a.pinned)) return msg('续接草稿')
  return msg('续接子任务')
}

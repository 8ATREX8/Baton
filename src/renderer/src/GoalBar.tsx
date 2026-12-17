import { goalReason } from './ipcStatus'
import { msg } from '../../shared/locale'
import type { GoalAction } from '../../shared/goal'
import type { JobInfo } from '../../shared/types'

export default function GoalBar({ job, busy, canResume, pendingApproval, onAction }: {
  job: JobInfo
  busy: boolean
  canResume: boolean
  pendingApproval: boolean
  onAction: (action: GoalAction) => void
}) {
  const goal = job.goal!
  const closed = ['merged', 'discarded'].includes(job.status)
  const live = goal.status === 'active'
  const chat = job.mode === 'manual'
  const pending = job.subtasks.find(t => t.status === 'verifying' || t.status === 'running')
  const failed = job.subtasks.find(t => t.status === 'failed')
  const labels = { active: msg('目标运行中'), paused: msg('目标已暂停'), blocked: msg('目标待处理'), verified: msg('本地验收通过'), answered: msg('已答复'), cancelled: msg('目标已取消') }
  const phase = !live ? goal.reason && goalReason(goal.reason) : pendingApproval ? msg('等待已有权限审批') : goal.phase === 'checking' ? msg('正在验证当前候选的全量检查') :
    chat ? msg('用当前模型串行推进') : job.finalReviewRunning ? msg('正在终审') : pending ? pending.title : job.status === 'planning' ? msg('正在规划') : msg('按计划派单')
  return <section id="active-dispatch-goal" className="dispatch-goal" aria-label={chat ? msg('聊天目标') : msg('派单目标')} tabIndex={-1}>
    <div className="dispatch-goal-detail">
      <span role="status"><strong>{labels[goal.status]}</strong>{phase && ' · ' + phase}</span>
      <span className="dispatch-goal-title" title={job.prompt}>{job.title}{chat && !!goal.rounds && msg(' · 已开始 ') + goal.rounds + msg(' 个阶段')}{!chat && job.subtasks.length > 0 &&
        ' · ' + job.subtasks.filter(t => t.status === 'passed').length + '/' + job.subtasks.length + msg(' 步通过')}
        {!live && failed ? msg(' · 未通过：') + failed.title : ''}</span>
    </div>
    {!closed && (live || goal.status === 'paused' || goal.status === 'blocked') && <div className="dispatch-goal-controls">
      {live ? <button type="button" className="link" disabled={busy} onClick={() => onAction('pause')}>{msg("暂停目标")}</button>
        : <button type="button" className="link" disabled={busy || !canResume} onClick={() => onAction('resume')}>{msg("继续目标")}</button>}
      <button type="button" className="link" disabled={busy} onClick={() => onAction('cancel')}>{msg("取消目标")}</button>
    </div>}
  </section>
}

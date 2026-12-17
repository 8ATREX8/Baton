import { msg } from '../../shared/locale'
import { useEffect, useState, type ReactNode } from 'react'
import type { JobInfo, SubtaskInfo } from '../../shared/types'
import { toolCountText, type StreamSummary } from '../../shared/streamSummary'
import { readStreamSummary } from './hooks/useStreamSummary'
import { ActivityFeed } from './activity'
import { Icon } from './icons'
import StatusIcon, { subtaskStatusKind } from './ui/StatusIcon'
import { taskPendingLabel } from './jobPresentation'
import Menu, { type MenuItem } from './ui/Menu'
import { SUB_STATUS_LABEL, modelLabel, type Models } from './ui'

export interface ActivityStream { id: string; label?: string }

/**
 * What a finished turn did, folded to one line: 「读取 6 次 · 运行命令 2 次 · 共 18 条活动」. Only the stored
 * summaries are read; the steps themselves load when the line is opened.
 */
export function ActivityFold({ streams, revision = '' }: { streams: ActivityStream[]; revision?: string }) {
  const [summaries, setSummaries] = useState<StreamSummary[]>()
  const [open, setOpen] = useState(false)
  const ids = streams.map(s => s.id).join('\n')
  useEffect(() => {
    let alive = true
    if (!ids) return setSummaries([])
    void Promise.all(ids.split('\n').map(id => readStreamSummary(id).catch(() => ({ stepCount: 0 }) as StreamSummary)))
      .then(rows => { if (alive) setSummaries(rows) })
    return () => { alive = false }
  }, [ids, revision])
  if (!summaries) return null
  const steps = summaries.reduce((n, s) => n + s.stepCount, 0)
  if (!steps) return null
  // A count is only shown when every stream kept one; an older stream would make it look smaller than it was.
  const counted = summaries.every(s => s.stepCount === 0 || s.toolCounts)
  const totals: Record<string, number> = {}
  if (counted) for (const s of summaries) for (const [verb, n] of Object.entries(s.toolCounts ?? {})) totals[verb] = (totals[verb] ?? 0) + n
  const tools = toolCountText(totals)
  const withSteps = streams.filter((_, i) => summaries[i].stepCount > 0)
  return <details className="activity-fold" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><Icon name="terminal" size={13}/><span>{tools ? tools + ' · ' : ''}{steps === 1 ? msg('共 1 条活动') : msg('共 {0} 条活动', steps)}</span></summary>
    {open && <div className="activity-list">{withSteps.map(s =>
      <ActivityFeed key={s.id} id={s.id} label={withSteps.length > 1 ? s.label : undefined}/>)}</div>}
  </details>
}

/** The streams of a dispatch or development turn: planning and wrap-up, then each subtask that ran. */
export function jobStreams(job: JobInfo): ActivityStream[] {
  if (job.mode === 'manual') {
    if (job.goal?.kind === 'chat' && job.subtasks.length) return [{id:job.id,label:msg('目标运行与检查')},
      ...job.subtasks.filter(s => s.attempts.length).map((s,i) => ({id:s.id,label:msg('阶段 ') + (i + 1)}))]
    return [{ id: job.subtasks[0]?.id ?? job.id }]
  }
  return [{ id: job.id, label: msg('主导规划与汇总') }, ...job.subtasks.filter(s => s.attempts.length).map(s => ({ id: s.id, label: s.title }))]
}

/** One segment per state so progress reads at a glance. */
export function Progress({ job }: { job: JobInfo }) {
  const n = job.subtasks.length
  if (!n) return null
  const passed = job.subtasks.filter(s => s.status === 'passed' && !taskPendingLabel(s)).length
  const active = job.subtasks.filter(s => s.status === 'running' || s.status === 'verifying').length
  const pending = job.subtasks.filter(taskPendingLabel).length
  const failed = job.subtasks.filter(s => ['failed', 'blocked', 'cancelled'].includes(s.status) && !taskPendingLabel(s)).length
  const seg = (count: number, cls: string) => count > 0 && <i className={cls} style={{ width: (100 * count / n) + '%' }}/>
  return <div className="turn-progress" aria-label={msg("子任务进度 {0}/{1}", passed, n)}>
    <div className="turn-progress-bar">{seg(passed, 'passed')}{seg(active, 'active')}{seg(pending, 'pending')}{seg(failed, 'failed')}</div>
    <span>{msg("子任务")} {passed}/{n} {msg("通过")}{active > 0 && ' · ' + active + msg(' 进行中')}{pending > 0 && ' · ' + pending + msg(' 待验证')}{failed > 0 && ' · ' + failed + msg(' 未通过')}</span>
  </div>
}

/**
 * A dispatch turn's subtasks as a checklist: state, who is on it, and — for one that stopped — the ways to carry
 * on, right on its row instead of in the turn's button row.
 */
export function TaskChecklist({ job, models, actions, onShowTasks }: {
  job: JobInfo; models: Models | null; actions: (task: SubtaskInfo) => ReactNode; onShowTasks?: () => void
}) {
  if (!job.subtasks.length) return null
  return <section className="task-checklist" aria-label={msg("任务清单")}>
    <header>
      <Progress job={job}/>
      {onShowTasks && <button type="button" className="link task-checklist-more" onClick={onShowTasks} title={msg("在右侧面板的「进度」页查看每个子任务")}>{msg("在进度页查看")}<Icon name="chevron" size={11}/></button>}
    </header>
    <ol>{job.subtasks.map(task => {
      const attempt = task.attempts.findLast(a => a.result !== 'skipped') ?? task.attempts.at(-1)
      const extra = actions(task)
      const pending = taskPendingLabel(task)
      return <li key={task.id} className={'checklist-row ' + (pending ? 'pending' : task.status)} data-subtask-id={task.id}>
        <StatusIcon kind={pending ? 'attention' : subtaskStatusKind(task.status)} label={pending ?? SUB_STATUS_LABEL[task.status]}/>
        <span className="checklist-row-title">{task.title}</span>
        <small className="checklist-row-meta">{[attempt && modelLabel(models, attempt.ref, job.connectionSnapshot),
          attempt && attempt.n > 1 && msg('第 {0} 次', attempt.n), pending ?? SUB_STATUS_LABEL[task.status]].filter(Boolean).join(' · ')}</small>
        {extra && <div className="checklist-row-actions">{extra}</div>}
      </li>
    })}</ol>
  </section>
}

export interface TurnMenuItem { id: string; label: string; run: () => void; disabled?: boolean }

/** The turn's less frequent actions behind 「⋯」: run details, the diagnostic report, the 进度 page and so on. */
export function TurnMenu({ items }: { items: (TurnMenuItem | false | undefined | null)[] }) {
  const shown = items.filter((item): item is TurnMenuItem => !!item)
  if (!shown.length) return null
  const menu: MenuItem<string>[] = shown.map(item => ({ value: item.id, label: item.label, disabled: item.disabled }))
  return <Menu label={msg("更多操作")} items={menu} placement="bottom-start" onSelect={id => shown.find(item => item.id === id)?.run()}
    trigger={props => <button type="button" {...props} className="turn-action turn-more" aria-label={msg("更多操作")} title={msg("更多操作")}>
      <Icon name="more" size={14}/></button>}/>
}

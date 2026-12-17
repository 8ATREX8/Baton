import { msg } from '../../shared/locale'
import { useId, useMemo, useState } from 'react'
import type { JobInfo, SubtaskInfo } from '../../shared/types'
import { actuallyExecuted } from '../../shared/attemptSelection'
import { taskPendingLabel } from './jobPresentation'
import { Elapsed, GROUPS, StateDot, taskState } from './TaskTree'
import { dispatchMemberSlots, memberSlot, memberStyle, taskExecutor } from './memberIdentity'
import { Icon } from './icons'
import { modelLabel, type Models } from './ui'
import './plan-bar.css'

/** The plan bar shows only for a dispatch round that is running and has split its work into subtasks. */
export function showsPlanBar(job: JobInfo | undefined): job is JobInfo {
  return !!job && job.mode === 'auto' && (job.status === 'planning' || job.status === 'running') && job.subtasks.length > 0
}

/** What the round is doing right now, in a few words: one task by name, several by count. */
export function planSummary(job: JobInfo): { progress: string; detail: string } {
  const n = job.subtasks.length
  const by = (status: SubtaskInfo['status']) => job.subtasks.filter(s => s.status === status)
  const passed = by('passed').length, running = by('running'), verifying = by('verifying'), waiting = by('waiting')
  const parts: string[] = []
  if (running.length === 1) parts.push(msg('正在执行「') + running[0].title + msg("」"))
  else if (running.length > 1) parts.push(running.length + msg(' 项并行执行中'))
  if (verifying.length === 1 && !running.length) parts.push(msg('正在验收「') + verifying[0].title + msg("」"))
  else if (verifying.length) parts.push(verifying.length + msg(' 项待验收'))
  if (!parts.length) parts.push(waiting.length ? waiting.length + msg(' 项等待前置') : msg('正在汇总与终审'))
  return { progress: msg('派单进度 ') + passed + '/' + n, detail: parts.join(' · ') }
}

/**
 * A folded line over the composer while a dispatch round runs: a small progress bar and what is happening now.
 * Opened, it lists every subtask; picking one opens the 进度 page on it.
 */
export default function PlanBar({ job, models, onOpenTasks, onFocusTask }: {
  job: JobInfo; models: Models | null; onOpenTasks: () => void; onFocusTask: (subtaskId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const slots = useMemo(() => dispatchMemberSlots(job), [job])
  const n = job.subtasks.length
  const { progress, detail } = planSummary(job)
  const groups = GROUPS.map(g => ({ ...g, count: job.subtasks.filter(s => g.statuses.includes(s.status) && !taskPendingLabel(s)).length }))
    .filter(g => g.count)
  const pending = job.subtasks.filter(taskPendingLabel).length
  return <section className={'plan-bar' + (open ? ' open' : '')} aria-label={msg("派单进度")}>
    <div className="plan-bar-head">
      <button type="button" className="plan-bar-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
        title={open ? msg('收起子任务清单') : msg('展开子任务清单')}>
        <Icon name="chevron" size={12} className="plan-bar-caret"/>
        <span className="tt-bar plan-bar-meter" aria-hidden="true">
          {groups.map(g => <i key={g.id} className={g.tone} style={{ width: 100 * g.count / n + '%' }}/>)}
          {pending > 0 && <i className="warn" style={{ width: 100 * pending / n + '%' }}/>}
        </span>
        <b className="plan-bar-progress">{progress}</b>
        <span className="plan-bar-detail">{detail}</span>
      </button>
      <button type="button" className="plan-bar-open" onClick={onOpenTasks} title={msg("在右侧面板查看每个子任务")} aria-label={msg("打开进度面板")}>
        <Icon name="board" size={14}/><span>{msg("进度面板")}</span>
      </button>
    </div>
    {open && <ol className="plan-bar-list" id={id} aria-label={msg("子任务清单")}>{job.subtasks.map((task, i) => {
      const { tone, label } = taskState(task)
      const ref = taskExecutor(task)
      const slot = memberSlot(slots, ref)
      const runs = task.attempts.filter(actuallyExecuted)
      const live = task.status === 'running' || task.status === 'verifying'
      return <li key={task.id}>
        <button type="button" className={'plan-bar-item' + (slot ? ' member' : '')} style={memberStyle(slot)} data-tone={tone}
          onClick={() => onFocusTask(task.id)} title={msg('在进度面板中查看「') + task.title + msg("」")}>
          <span className="tt-num">#{i + 1}</span>
          <StateDot tone={tone}/>
          <span className="plan-bar-title">{task.title}</span>
          {ref && <span className="member-chip">{modelLabel(models, ref, job.connectionSnapshot).split(' · ')[0]}</span>}
          <span className={'tt-state ' + tone}>{label}</span>
          <Elapsed start={runs[0]?.startedAt} end={runs.at(-1)?.finishedAt} live={live}/>
        </button>
      </li>
    })}</ol>}
  </section>
}

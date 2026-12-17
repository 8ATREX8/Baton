import { msg, formatLocale } from '../../shared/locale'
import { useEffect, useState } from 'react'
import type { JobInfo, ModelRef } from '../../shared/types'
import { turnStartedAt } from '../../shared/jobs'
import { useEvents } from './views'
import { steps, toolVerb } from '../../shared/streamSummary'
import { readStreamSummary } from './hooks/useStreamSummary'
export { steps, type Step } from '../../shared/streamSummary'
import { Icon } from './icons'
import WindowedRows from './WindowedRows'

const ACTIVE = new Set<JobInfo['status']>(['planning', 'running'])
const SHOWN = 4

/** Re-renders every second while `on`, so a running clock keeps moving. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [on])
  return on ? now : Date.now()
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return s + msg(' 秒')
  if (s < 3600) return Math.floor(s / 60) + msg(' 分 ') + String(s % 60).padStart(2, '0') + msg(' 秒')
  return Math.floor(s / 3600) + msg(' 小时 ') + String(Math.floor(s / 60) % 60).padStart(2, '0') + msg(' 分')
}

/** "已运行 1 分 05 秒" while the turn works, "用时 …" once it ends. */
export function TurnClock({ job }: { job: JobInfo }) {
  const running = ACTIVE.has(job.status)
  const now = useNow(running)
  const start = turnStartedAt(job)
  if (!start || (!running && !job.finishedAt)) return null
  const ms = (running ? now : job.finishedAt!) - start
  return <span className={'turn-clock' + (running ? ' running' : '')} title={new Date(start).toLocaleString(formatLocale()) + msg(' 开始')}>
    <Icon name="clock" size={12}/>{(job.consensus?.retryStartedAt ? msg('本次') : '') + (running ? msg('已运行 ') : msg('用时 ')) + fmtDuration(ms)}
  </span>
}

/**
 * How many steps each stream recorded, for labelling a record picker. Read once per change of `key`,
 * so a finished run costs one read per stream and a running one refreshes as its tasks change state.
 */
export function useStepCounts(ids: string[], key: string): Record<string, number> {
  const [counts, setCounts] = useState<Record<string, number>>({})
  const list = ids.join('\n')
  useEffect(() => {
    let alive = true
    if (!list) return setCounts({})
    void Promise.all(list.split('\n').map(async id => [id, (await readStreamSummary(id)).stepCount] as const))
      .then(rows => { if (alive) setCounts(Object.fromEntries(rows)) }, () => {})
    return () => { alive = false }
  }, [list, key])
  return counts
}

export const STEP_ICON = { text: 'chat', tool: 'terminal', phase: 'route', error: 'info' } as const

/** The latest few steps of one live stream; the full record stays in 运行详情. */
export function ActivityFeed({ id, label, executor, onInspectTask }: { id: string; label?: string; executor?: string; onInspectTask?: (id: string) => void }) {
  const list = steps(useEvents(id))
  const [all, setAll] = useState(false)
  const shown = all ? list : list.slice(-SHOWN)
  const more = list.length > SHOWN
  return <div className="activity">
    {label && (onInspectTask ? <button type="button" className="activity-label wb-live-task" data-subtask-id={id}
      title={msg('查看「') + label + msg('」的改动')} onClick={() => onInspectTask(id)}><span>{label}</span><Icon name="chevron" size={12}/></button>
      : <div className="activity-label">{label}</div>)}
    {executor && <div className="muted small-text">{executor}</div>}
    {!list.length ? <p className="activity-wait">{msg("等待模型响应…")}</p> : <ol aria-live="polite" className={all && more ? 'activity-all' : undefined}>
      {more && <li className="activity-more">
        {all ? msg('共 ') + list.length + msg(' 条活动') : msg('已记录 ') + list.length + msg(' 条活动，显示最近 ') + shown.length + msg(' 条')}
        <button type="button" className="activity-more-toggle" aria-expanded={all} onClick={() => setAll(a => !a)}>
          {all ? msg('只看最近 ') + SHOWN + msg(' 条') : msg('显示全部')}</button>
      </li>}
      <WindowedRows ordered rows={shown} estimate={26} rowKey={step => step.key} renderRow={(step, i) =>
        <li key={step.key} className={'activity-step ' + step.kind + (i === shown.length - 1 ? ' current' : '')}>
        <Icon name={STEP_ICON[step.kind]} size={13}/>
        {step.verb && <b>{toolVerb(step.verb)}</b>}
        <span className={step.kind === 'tool' ? 'mono' : undefined}>{step.text}</span>
      </li>}/>
    </ol>}
  </div>
}

/** Normal chat streams on one task; a chat Goal advances that subscription one phase at a time. */
export function chatActivityStream(job: JobInfo): string {
  if (job.goal?.kind !== 'chat') return job.subtasks[0]?.id ?? job.id
  if (job.goal.phase === 'checking') return job.id
  return job.subtasks.findLast(s => ['running', 'verifying'].includes(s.status))?.id ?? job.subtasks.at(-1)?.id ?? job.id
}

/** Streams that are producing output right now, labelled when more than one runs at once. */
export function liveStreams(job: JobInfo, label: (ref: ModelRef) => string): { id: string; label?: string }[] {
  if (!ACTIVE.has(job.status)) return []
  if (job.mode === 'consensus') {
    const opinions = job.consensus?.opinions ?? []
    const running = opinions.filter(o => o.status === 'running')
    if (!running.length) return [{ id: job.id }]
    return running.map(o => ({ id: o.streamId, label: running.length > 1 ? label(o.ref) : undefined }))
  }
  if (job.mode === 'manual') return job.subtasks.length || job.goal?.kind === 'chat' ? [{ id: chatActivityStream(job) }] : []
  const busy = job.subtasks.filter(s => s.status === 'running' || s.status === 'verifying')
  if (job.status === 'planning' || !busy.length) return [{ id: job.id }]
  return busy.map(s => ({ id: s.id, label: busy.length > 1 || job.subtasks.length > 1 ? s.title : undefined }))
}

export function LiveActivity({ job, label, onInspectTask }: { job: JobInfo; label: (ref: ModelRef) => string; onInspectTask?: (id: string) => void }) {
  const streams = liveStreams(job, label)
  if (!streams.length) return null
  return <div className="activity-list">{streams.map(s => {
    const task = job.subtasks.find(task => task.id === s.id)
    const attempt = job.mode === 'auto' && task?.attempts.at(-1)
    return <ActivityFeed key={s.id} id={s.id} label={(onInspectTask && task?.title) || s.label}
      executor={attempt && !attempt.result ? msg('执行模型 ') + label(attempt.ref) + msg(' · 第 {0} 次尝试', attempt.n) : undefined}
      onInspectTask={task ? onInspectTask : undefined}/>
  })}</div>
}

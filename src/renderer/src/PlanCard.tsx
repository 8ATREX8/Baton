import { msg } from '../../shared/locale'
import { useRef, useState } from 'react'
import type { JobInfo, PermissionMode } from '../../shared/types'
import { PERMISSION_MODES } from '../../shared/permissionMode'
import { cleanError } from './ui'
import Markdown from './Markdown'

export default function PlanCard({ job, onStarted }: { job: JobInfo; onStarted?: (job: JobInfo) => void }) {
  const plan = job.planProposal!
  const [mode, setMode] = useState<Exclude<PermissionMode, 'plan'>>('auto')
  const [busy, setBusy] = useState(false)
  const [submittedProposal, setSubmittedProposal] = useState<typeof plan>()
  const [changedHead, setChangedHead] = useState<string>()
  const [error, setError] = useState('')
  const pending = useRef(false)
  // A newer snapshot can remove executionJobId if the queued baseline moved.
  const applied = submittedProposal === plan || !!plan.executionJobId
  async function execute(confirmedHead?: string) {
    if (pending.current || applied) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const result = await window.baton.applyPlan(job.id, mode, confirmedHead)
      if (result.changedHead) setChangedHead(result.changedHead)
      if (result.job) { setSubmittedProposal(plan); setChangedHead(undefined); onStarted?.(result.job) }
    } catch (err) { setError(cleanError(err)) }
    finally { pending.current = false; setBusy(false) }
  }
  return <section className="plan-card" aria-label={msg("实施计划")}>
    <header><b>{msg("实施计划")}</b>{plan.baseCommit && <code title={plan.baseCommit}>{msg("基线")} {plan.baseCommit.slice(0, 8)}</code>}</header>
    <Markdown source={plan.markdown || plan.summary}/>
    {!plan.markdown && !!plan.subtasks?.length && <ol>{plan.subtasks.map(step => <li key={step.key}><b>{step.title}</b>
      <Markdown source={step.prompt}/>{step.acceptance && <p>{msg("验收：")}{step.acceptance}</p>}</li>)}</ol>}
    {error && <p className="turn-failure" role="alert">{error}</p>}
    {!applied && changedHead && <p className="plan-baseline" role="alert">{msg("项目版本已从")} {plan.baseCommit?.slice(0, 8)} {msg("变为")} {changedHead.slice(0, 8)}{msg("。请核对计划后再确认执行。")}</p>}
    <div className="approval-buttons">
      {applied ? <span>{msg("已创建执行回合")}</span> : <>
        <label>{msg("执行权限")} <select value={mode} disabled={busy} onChange={e => {
          const selection = PERMISSION_MODES.find(item => item.value === e.currentTarget.value)
          if (selection && selection.value !== 'plan') setMode(selection.value)
        }}>{PERMISSION_MODES.filter(item => item.value !== 'plan').map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
        <button type="button" disabled={busy} className="turn-primary" onClick={() => void execute(changedHead)}>
          {busy ? msg('正在核对计划…') : changedHead ? msg('确认按新基线执行') : msg('按计划执行')}</button>
        {changedHead && <button type="button" className="turn-action" disabled={busy} onClick={() => setChangedHead(undefined)}>{msg("取消")}</button>}
      </>}
    </div>
  </section>
}

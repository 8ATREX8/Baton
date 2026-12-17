import { msg } from '../../shared/locale'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { ApprovalDecision, ApprovalRequest, JobInfo } from '../../shared/types'
import { cleanError, modelLabel, type Models } from './ui'
import { Icon } from './icons'
import Kbd from './ui/Kbd'

const DECIDED: Record<ApprovalDecision, string> = { get allow_once() { return msg('已允许一次') }, get allow_similar() { return msg('已允许本轮同类操作') }, get deny() { return msg('已拒绝') } }

/**
 * Whether a card that just appeared may take keyboard focus. It never does while the person is typing or
 * working in another control; then the status strip and the card's own colour are what draw the eye.
 */
function focusIsFree() {
  const active = document.activeElement
  if (!active || active === document.body) return true
  if (active.closest('.approval-card')) return false
  return !active.matches('input, textarea, select, [contenteditable="true"], [role="menu"] *, [role="dialog"] *')
}

function RequestCard({ request, job, models, autoFocus, onDecided }: {
  request: ApprovalRequest; job: JobInfo; models: Models | null; autoFocus: boolean; onDecided: (decision: ApprovalDecision) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const card = useRef<HTMLElement>(null)
  const task = job.subtasks.find(s => s.id === request.subtaskId)
  const batch = request.kind === 'plan_apply'
  const read = request.kind === 'file_read'
  const similar = !batch && !read
  useEffect(() => { if (autoFocus && focusIsFree()) card.current?.focus({ preventScroll: true }) }, [])

  async function decide(decision: ApprovalDecision) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      await window.baton.resolveApproval(request.id, decision)
      onDecided(decision)
    } catch (err) { pending.current = false; setBusy(false); setError(cleanError(err)) }
  }
  /** On the card itself: Enter allows once, A allows the same kind for this turn, Esc denies. Buttons keep their own keys. */
  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (e.target !== e.currentTarget || e.nativeEvent.isComposing || e.ctrlKey || e.altKey || e.metaKey || busy) return
    if (e.key === 'Enter') void decide('allow_once')
    else if ((e.key === 'a' || e.key === 'A') && similar) void decide('allow_similar')
    else if (e.key === 'Escape') void decide('deny')
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  return <section ref={card} className="approval-card" aria-label={request.title} aria-live={read ? 'polite' : undefined} tabIndex={-1}
    aria-keyshortcuts={similar ? 'Enter A Escape' : 'Enter Escape'} data-approval-id={request.id} onKeyDown={onKeyDown}>
    <header><Icon name="shield" size={16}/><b>{request.title}</b></header>
    <div className="approval-actor">{modelLabel(models, {agent: request.agent, model: request.model}, job.connectionSnapshot)}
      {' · ' + (task?.title ?? job.title)}{request.attemptN !== undefined && msg(' · 第 {0} 次尝试', request.attemptN)}</div>
    {request.path && (read ? <pre aria-label={msg("申请读取的路径")}>{request.path}</pre> : <code>{request.path}</code>)}
    {request.command && <pre aria-label={msg("完整命令")}>{request.command}</pre>}
    {request.cwd && <div className="approval-dir">{msg("工作目录")} <code>{request.cwd}</code></div>}
    {request.detail && request.detail !== request.command && <pre aria-label={batch ? msg('改动方案') : msg('操作详情')}>{request.detail}</pre>}
    {request.degradedNote && <p>{request.degradedNote}</p>}
    {error && <p className="turn-failure" role="alert">{error}</p>}
    <div className="approval-buttons">
      <button type="button" className="turn-primary" disabled={busy} onClick={() => void decide('allow_once')}>{read ? msg('允许读取一次') : batch ? msg('允许写入工作树') : msg('允许一次')}</button>
      {similar && <button type="button" className="turn-action" disabled={busy} onClick={() => void decide('allow_similar')}>{msg("本轮同类允许")}</button>}
      <button type="button" className="turn-action danger" disabled={busy} onClick={() => void decide('deny')}>{msg("拒绝")}</button>
      <span className="approval-keys" aria-hidden="true"><Kbd keys="Enter"/>{msg("允许")}{similar && <><Kbd keys="A"/>{msg("同类")}</>}<Kbd keys="Esc"/>{msg("拒绝")}</span>
    </div>
  </section>
}

/**
 * The approval requests of one turn, shown inside that turn where the work is happening. A request answered here
 * leaves a one-line record behind, so the turn still says what was allowed or refused.
 */
export default function ApprovalBanner({ requests, turns, models }: { requests: ApprovalRequest[]; turns: JobInfo[]; models: Models | null }) {
  const [decided, setDecided] = useState<{ id: string; title: string; decision: ApprovalDecision }[]>([])
  // Requests already on screen when this list first rendered do not pull focus; only ones that arrive later do.
  const [initial] = useState(() => new Set(requests.map(r => r.id)))
  const rows = requests.flatMap(request => {
    const job = turns.find(turn => turn.id === request.jobId)
    if (!job) return []
    return [<RequestCard key={request.id} request={request} job={job} models={models} autoFocus={!initial.has(request.id)}
      onDecided={decision => setDecided(list => [...list, { id: request.id, title: request.title, decision }])}/>]
  })
  const done = decided.filter(d => !requests.some(r => r.id === d.id))
  if (!rows.length && !done.length) return null
  return <div className="approval-queue" aria-label={msg("等待授权")}>
    {rows}
    {done.map(d => <p key={d.id} className={'approval-done ' + d.decision} role="status">
      <Icon name={d.decision === 'deny' ? 'close' : 'check'} size={13}/>{DECIDED[d.decision]} · {d.title}</p>)}
  </div>
}

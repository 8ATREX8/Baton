import { msg } from '../../shared/locale'
// The workbench's 讨论 page: the leader as root and each participant beneath it, live while they answer.
import { useMemo, useState } from 'react'
import type { JobInfo, Opinion } from '../../shared/types'
import { turnStartedAt } from '../../shared/jobs'
import { totalCharge, callCharge } from '../../shared/dispatchCost'
import { cleanError, fmtTokens, jobUsage, modelLabel, type Models } from './ui'
import { AgentAvatar, Icon } from './icons'
import { ActivityFeed } from './activity'
import { Elapsed, LiveLine, StateDot, type Tone } from './TaskTree'
import { consensusFlags, discussionStage, opinionCounts, opinionTone, shortError, splitModelLabel, TONE_LABEL, usageText } from './consensusParts'
import { OpinionErrorText, RetryOpinion, useLeaderLogin, useParticipantAccess } from './OpinionRetry'
import { discussionMemberSlots, memberSlot, memberStyle, type MemberSlot } from './memberIdentity'
import './consensus.css'

function Overview({ job, onSnapshot }: { job: JobInfo; onSnapshot: () => void }) {
  const { opinions = [], snapshotCommit, synthRef, synthUsage, previousCalls = [] } = job.consensus ?? {}
  const c = opinionCounts(opinions)
  const segments: [number, Tone, string][] = [[c.answered, 'ok', msg('已答')], [c.running, 'run', msg('作答中')], [c.failed, 'bad', msg('失败')], [c.stopped, 'off', msg('已停止')]]
  const usage = jobUsage(job)
  const charge = totalCharge([...opinions.map(o => callCharge(o.ref, o.usage)), ...(synthUsage ? [callCharge(synthRef ?? job.leader, synthUsage)] : []),
    ...previousCalls.map(p => callCharge(p.ref, p.usage))])
  const live = job.status === 'planning' || job.status === 'running'
  return <div className="tt-summary ds-overview">
    {c.total > 0 && <div className="tt-bar" aria-hidden="true">{segments.filter(([n]) => n).map(([n, tone]) =>
      <i key={tone} className={tone} style={{ width: 100 * n / c.total + '%' }}/>)}</div>}
    <div className="tt-counts">
      {segments.filter(([n]) => n).map(([n, tone, label]) => <span key={tone}><StateDot tone={tone}/>{label + ' ' + n}</span>)}
      <span className="ds-overview-time" title={msg("本轮总耗时")}><Icon name="clock" size={12}/>
        <Elapsed start={turnStartedAt(job)} end={job.finishedAt} live={live}/></span>
      {(usage.inputTokens != null || usage.outputTokens != null) && <span title={msg("各方作答与主导汇总的合计用量")}>
        {fmtTokens(usage.inputTokens)} {msg("输入 /")} {fmtTokens(usage.outputTokens)} {msg("输出")}{charge.usd !== undefined && ' · US$' + Number(charge.usd.toPrecision(3))}</span>}
      {snapshotCommit && <button type="button" className="tt-ghost ds-snapshot" onClick={onSnapshot}
        title={msg('各方读取的项目版本 ') + snapshotCommit + msg('。点击在「文件」中查看')}><Icon name="folder" size={12}/>{msg("快照")} {snapshotCommit.slice(0, 7)}</button>}
    </div>
  </div>
}

function ParticipantRow({ o, job, models, slot, open, onToggle }: {
  o: Opinion; job: JobInfo; models: Models | null; slot?: MemberSlot; open: boolean; onToggle: () => void
}) {
  const label = modelLabel(models, o.ref, job.connectionSnapshot)
  const { name, effort } = splitModelLabel(label)
  const tone = opinionTone(o)
  const used = usageText(o.usage, o.ref)
  return <button type="button" className={'tt-row ' + tone + (slot ? ' member' : '')} style={memberStyle(slot)} data-stream={o.streamId}
    aria-expanded={open} onClick={onToggle} title={label}>
    <StateDot tone={tone}/>
    <span className="tt-body">
      <span className="tt-head"><AgentAvatar agent={o.ref.agent} models={models} snapshot={job.connectionSnapshot} size={15}/>
        <b className="tt-title">{name}</b>{effort && <span className="tt-chip">{effort}</span>}</span>
      <span className="tt-meta"><span className={'tt-state ' + tone}>{TONE_LABEL[tone]}</span>
        {o.status === 'done' && o.confidence != null && <span>{msg("信心")} {o.confidence}/5</span>}
        {o.status === 'error' && <span className={tone === 'bad' ? 'bad-text' : undefined}>{shortError(o.error, 40)}</span>}</span>
      {o.status === 'running' && <LiveLine id={o.streamId}/>}
      {used && <small className="tt-stats">{used}</small>}
    </span>
    <span className="tt-side"><Elapsed start={o.startedAt} end={o.finishedAt} live={o.status === 'running'}/>
      <Icon name="chevron" size={12} className="tt-caret"/></span>
  </button>
}

export default function DiscussionTree({ job, models, conversationBusy, onLocate, onSnapshot }: {
  job: JobInfo; models: Models | null; conversationBusy: boolean
  onLocate: (streamId: string) => void; onSnapshot: () => void
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const access = useParticipantAccess(job, models)
  const leader = useLeaderLogin(job)
  const opinions = job.consensus?.opinions ?? []
  const slots = useMemo(() => discussionMemberSlots(job), [job])
  const { active, canResume, canSummarize } = consensusFlags(job, conversationBusy)
  const stage = discussionStage(job)
  const ref = job.consensus?.synthRef ?? job.leader
  const toggle = (id: string) => setOpen(prev => {
    const next = new Set(prev)
    if (!next.delete(id)) next.add(id)
    return next
  })
  async function retry(streamId?: string) {
    setBusy(true)
    setError('')
    try { await window.baton.retryDiscussion(job.id, streamId) }
    catch (err) { setError(cleanError(err)) }
    finally { setBusy(false) }
  }
  return <div className="tt ds-tree">
    <Overview job={job} onSnapshot={onSnapshot}/>
    {error && <p role="alert" className="turn-failure ds-error">{error}</p>}
    <ul className="tt-tree" aria-label={msg("本轮的主导与参与模型")}>
      <li>
        <button type="button" className={'tt-row lead ' + stage.tone} aria-expanded={open.has(job.id)} onClick={() => toggle(job.id)}>
          <StateDot tone={stage.tone}/>
          <span className="tt-body">
            <span className="tt-head"><b className="tt-title">{msg("主导")}</b><span className={'tt-state ' + stage.tone}>{stage.label}</span></span>
            {ref && <span className="wb-owner"><AgentAvatar agent={ref.agent} models={models} snapshot={job.connectionSnapshot} size={15}/>
              <span>{modelLabel(models, ref, job.connectionSnapshot)}</span></span>}
            {stage.live && <LiveLine id={job.id}/>}
          </span>
          <span className="tt-side"><Elapsed start={job.consensus?.synthStartedAt} end={job.consensus?.synthFinishedAt} live={stage.live && !opinions.some(o => o.status === 'running')}/>
            <Icon name="chevron" size={12} className="tt-caret"/></span>
        </button>
        {(open.has(job.id) || canSummarize) && <div className="tt-detail">
          {open.has(job.id) && <ActivityFeed id={job.id}/>}
          {canSummarize && <button type="button" className="turn-action" disabled={busy || leader.needsLogin} onClick={() => void retry()}
            title={leader.needsLogin ? msg('请先从左下角登录主导模型') : msg('主导模型将汇总已有意见')}><Icon name="retry" size={14}/>{msg("仅重新汇总")}</button>}
        </div>}
        {opinions.length > 0 && <ul className="tt-kids">{opinions.map(o => {
          const a = access(o)
          return <li key={o.streamId}>
            <ParticipantRow o={o} job={job} models={models} slot={memberSlot(slots, o.ref)} open={open.has(o.streamId)} onToggle={() => toggle(o.streamId)}/>
            {open.has(o.streamId) && <div className="tt-detail">
              <ActivityFeed id={o.streamId}/>
              {o.status === 'error' && <OpinionErrorText o={o} access={a} active={active}/>}
              <button type="button" className="tt-link" onClick={() => onLocate(o.streamId)}><Icon name="chat" size={13}/>{msg("定位到对话中查看")}</button>
              {canResume && o.status === 'error' && <RetryOpinion access={a} busy={busy} onRetry={() => void retry(o.streamId)}/>}
            </div>}
          </li>
        })}</ul>}
      </li>
    </ul>
    {!opinions.length && <p className="wb-notice" role="status">{job.status === 'queued' ? msg('排队中，前一条消息处理完后开始。') : msg('正在准备讨论，参与模型开始作答后会列在主导下面。')}</p>}
  </div>
}

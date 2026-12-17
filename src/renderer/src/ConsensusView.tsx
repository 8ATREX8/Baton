import { msg } from '../../shared/locale'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { conclusionPrompt } from './conclusion'
import { usePref } from './WorkbenchFiles'
import type { JobInfo } from '../../shared/types'
import { cleanError, modelLabel, type Models } from './ui'
import { LogBox, StreamLog, TurnError } from './views'
import { Icon } from './icons'
import { LiveActivity } from './activity'
import { ActivityFold, TurnMenu } from './TurnBlocks'
import SynthesisBlock, { synthesisMeta } from './SynthesisBlock'
import OpinionTabs, { type OpinionView } from './OpinionTabs'
import { useLeaderLogin, useParticipantAccess } from './OpinionRetry'
import { consensusFlags, countLabel, defaultOpinion, opinionCounts } from './consensusParts'

/** Asks the conversation to open one participant's answer, e.g. from the workbench's 讨论 page. */
export interface OpinionFocus { streamId: string; nonce: number }

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every(id => b.has(id))

export default function ConsensusView({ job, models, conversationBusy, onExecute, onExecuteCustom, onRetry, onStarted, focus, onCompare, onShowRecords, approvals }: {
  job: JobInfo; models: Models | null; conversationBusy: boolean; onExecute: () => void; onRetry?: () => void
  /** 微调后执行: dispatch an edited version of the conclusion instead of the standard one. */
  onExecuteCustom?: (prompt: string) => void
  onStarted?: (job: JobInfo) => void
  focus?: OpinionFocus; onCompare?: () => void
  /** Opens the run records on the panel's 记录 page. */
  onShowRecords?: () => void
  /** This turn's approval requests, such as a participant asking to read a file. */
  approvals?: ReactNode
}) {
  const [panel, setPanel] = useState<'opinions' | null>(null)
  // Chosen once, when the answers open (or by the reader); later answers arriving never take the selection away.
  const [selected, setSelected] = useState<string>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const starting = useRef(false)
  const access = useParticipantAccess(job, models)
  const leader = useLeaderLogin(job)
  const root = useRef<HTMLDivElement>(null)
  const { opinions = [], synthesis, needsSynthesis, retryStartedAt, continuation, includedStreams } = job.consensus ?? {}
  // 聚焦 or 同屏并排, remembered per conversation.
  const [view, setView] = usePref<OpinionView>('baton.consensus.view.' + (job.conversationId ?? job.id), 'focus')
  const [tweak, setTweak] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const [askError, setAskError] = useState('')
  const askLock = useRef(false)
  const counts = opinionCounts(opinions)
  const { active, canResume, canSummarize, canExecute, showPrevious } = consensusFlags(job, conversationBusy)
  const running = opinions.filter(o => o.status === 'running')
  const answering = opinions.find(o => o.followUps?.some(f => f.status === 'running'))
  // Which answers the next summary uses: the standing conclusion's picks until the reader changes them.
  const answered = opinions.filter(o => o.status === 'done').map(o => o.streamId)
  const appliedIds = includedStreams ? answered.filter(id => includedStreams.includes(id)) : []
  const applied = new Set(appliedIds.length ? appliedIds : answered)
  const pickKey = [...applied].join('\0') + '|' + answered.join('\0')
  const [pickState, setPickState] = useState<{ key: string; ids: ReadonlySet<string> }>()
  const picked = pickState?.key === pickKey ? pickState.ids : applied
  const canPick = canResume && answered.length >= 2
  const pickedIds = answered.filter(id => picked.has(id))
  const partial = canPick && pickedIds.length < answered.length
  function togglePick(id: string) {
    const next = new Set(picked)
    if (next.has(id)) { if (next.size > 1) next.delete(id) } else next.add(id)
    setPickState({ key: pickKey, ids: next })
  }
  const synthNeedsLogin = leader.needsLogin
  let status = ''
  if (job.status === 'queued') status = msg('已排队，前一条消息处理完后继续。')
  else if (job.status === 'planning') status = msg('正在准备讨论…')
  // A follow-up to one participant: only that model is working, the leader is not summarizing yet.
  else if (active && answering) status = modelLabel(models, answering.ref, job.connectionSnapshot) + msg(' 正在回答点名追问…')
  else if (active && !running.length) status = counts.answered && (needsSynthesis || !synthesis) ? msg('主导模型正在汇总 ') + counts.answered + msg(' 份意见…') : msg('正在结束讨论…')
  else if (active && retryStartedAt) status = modelLabel(models, running[0].ref, job.connectionSnapshot) + msg(' 正在补答…')
  else if (active) status = continuation ? msg('各方正在阅读所选轮次的答复并回应分歧…') : msg('各方正在独立作答…')
  else if (job.status === 'discarded') status = msg('已丢弃讨论。')
  else if (canSummarize && synthNeedsLogin) status = leader.state === 'authenticating' ? msg('等待主导模型登录，随后即可重新汇总。') : msg('请在左下角登录主导模型，然后重新汇总。')
  else if (job.status === 'cancelled') status = msg('已停止讨论。')
  else if (needsSynthesis && counts.answered) status = msg('最新意见尚待汇总。')
  else if (!synthesis) status = msg('本次讨论没有结论。')

  useEffect(() => {
    if (!focus || !opinions.some(o => o.streamId === focus.streamId)) return
    setPanel('opinions')
    setSelected(focus.streamId)
    requestAnimationFrame(() => root.current?.querySelector('.op-panel')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }))
  }, [focus?.nonce])

  function toggleOpinions() {
    if (panel === 'opinions') return setPanel(null)
    if (!selected || !opinions.some(o => o.streamId === selected)) setSelected(defaultOpinion(opinions, canResume))
    setPanel('opinions')
  }
  async function retry(streamId?: string) {
    setBusy(true)
    setError('')
    try { await window.baton.retryDiscussion(job.id, streamId) }
    catch (err) { setError(cleanError(err)) }
    finally { setBusy(false) }
  }
  /** Re-runs only the leader's summary, over the picked answers when they are not all of them. */
  async function resummarize(ids?: string[]) {
    setBusy(true)
    setError('')
    try {
      if (ids && typeof window.baton.resynthesizeDiscussion === 'function') await window.baton.resynthesizeDiscussion(job.id, ids)
      else await window.baton.retryDiscussion(job.id)
    } catch (err) { setError(cleanError(err)) }
    finally { setBusy(false) }
  }
  /** One participant answers a follow-up; the conclusion stays until the user re-summarizes. */
  async function ask(streamId: string, prompt: string) {
    if (askLock.current) return false
    askLock.current = true
    setAsking(true)
    setAskError('')
    try {
      await window.baton.askDiscussionParticipant(job.id, streamId, prompt)
      return true
    } catch (err) {
      setAskError(cleanError(err))
      return false
    } finally {
      askLock.current = false
      setAsking(false)
    }
  }
  async function continueRound(id: string) {
    if (starting.current) return
    starting.current = true
    setBusy(true)
    setError('')
    try {
      const next = await window.baton.continueDiscussion(id)
      onStarted?.(next)
    } catch (err) { setError(cleanError(err)) }
    finally { starting.current = false; setBusy(false) }
  }
  async function action() {
    if (!active && !confirm(msg('丢弃这次讨论？'))) return
    setBusy(true)
    setError('')
    try {
      if (active) await window.baton.cancel(job.id)
      else await window.baton.discard(job.id)
    } catch (err) { setError(cleanError(err)) }
    finally { setBusy(false) }
  }
  return <div className="turn-response consensus-response" ref={root}>
    {status && <p className={'turn-status' + (active ? ' is-active' : '')} role="status">{status}</p>}
    {synthesis && <SynthesisBlock synthesis={synthesis} previous={showPrevious}
      meta={synthesisMeta(job, job.consensus?.synthRef ?? job.leader ? modelLabel(models, (job.consensus?.synthRef ?? job.leader)!, job.connectionSnapshot) : undefined)}/>}
    {active ? <LiveActivity job={job} label={ref => modelLabel(models, ref, job.connectionSnapshot)}/>
      : <ActivityFold revision={job.status + ':' + opinions.map(o => o.status).join()} streams={[{ id: job.id, label: msg('主导汇总') },
        ...opinions.map(o => ({ id: o.streamId, label: modelLabel(models, o.ref, job.connectionSnapshot) }))]}/>}
    {approvals}
    {error && <p role="alert" className="turn-failure">{error}</p>}
    {job.error && <TurnError message={job.error}/>}
    <div className="turn-controls">
      {['answered','failed','cancelled'].includes(job.status) && counts.answered > 0 &&
        <button className="turn-action" disabled={conversationBusy || busy} onClick={() => void continueRound(job.id)}
          title={msg("只把本轮问题和各方已提交的完整答复交给原参与者，再由主导汇总")}><Icon name="chat" size={14}/>{msg("继续讨论这一轮")}</button>}
      {canExecute && <button className="turn-primary" onClick={onExecute}><Icon name="sparkles" size={14}/>{msg("按结论执行")}</button>}
      {canExecute && onExecuteCustom && <button type="button" className="turn-action" aria-expanded={tweak !== null}
        title={msg("先改一改要执行的指令，再带入输入框切到派单")} onClick={() => setTweak(tweak === null ? conclusionPrompt(job) : null)}>
        <Icon name="edit" size={14}/>{msg("微调后执行")}</button>}
      {!!opinions.length && <button className="turn-action" aria-expanded={panel === 'opinions'} onClick={toggleOpinions}><Icon name="users" size={14}/>{msg("各方意见")} <small aria-live="polite">{countLabel(counts)}</small></button>}
      {canSummarize && <button className="turn-action" onClick={() => void resummarize(partial ? pickedIds : undefined)} disabled={busy || synthNeedsLogin}
        title={synthNeedsLogin ? msg('请先从左下角登录主导模型') : msg('主导模型将汇总已有意见')}><Icon name="retry" size={14}/>{msg("仅重新汇总")}</button>}
      {active && <button className="turn-action danger" disabled={busy} onClick={action}><Icon name="stop" size={13}/>{msg("取消")}</button>}
      {onRetry && !(canResume && (counts.failed + counts.stopped)) && !canSummarize && <button className="turn-action" disabled={busy}
        onClick={continuation ? () => void continueRound(continuation.sourceId) : onRetry}
        title={msg("所有参与模型将重新作答")}><Icon name="retry" size={14}/>{msg("重新发起讨论")}</button>}
      <TurnMenu items={[
        job.status !== 'queued' && onShowRecords && { id: 'records', label: msg('运行详情'), run: onShowRecords },
        job.status === 'failed' && { id: 'report', label: msg('打开诊断报告'),
          run: () => void window.baton.openRunReport(job.id).catch(err => setError(cleanError(err))) }
      ]}/>
    </div>
    {tweak !== null && canExecute && onExecuteCustom && <div className="synth-tweak" role="group" aria-label={msg("微调执行指令")}>
      <textarea aria-label={msg("执行指令")} rows={8} value={tweak} autoFocus onChange={e => setTweak(e.target.value)}
        onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setTweak(null) } }}/>
      <div className="synth-tweak-tools">
        <small>{msg("可以删改步骤或补充范围约束。带入后切到派单模式，在输入框确认后再发送。")}</small>
        <button type="button" className="turn-action" onClick={() => setTweak(null)}>{msg("取消")}</button>
        <button type="button" className="turn-primary" disabled={!tweak.trim()} onClick={() => { onExecuteCustom(tweak.trim()); setTweak(null) }}>
          <Icon name="sparkles" size={13}/>{msg("带入派单")}</button>
      </div>
    </div>}
    {panel === 'opinions' && <OpinionTabs job={job} models={models} opinions={opinions}
      selected={selected ?? defaultOpinion(opinions, canResume) ?? ''} onSelect={setSelected} access={access}
      canResume={canResume} active={active} busy={busy} onRetry={id => void retry(id)} onCompare={onCompare}
      view={view} onView={setView}
      picks={{ canPick, picked, changed: !sameSet(picked, applied), answered: answered.length, busy,
        blocked: synthNeedsLogin ? msg('请先从左下角登录主导模型') : undefined, onToggle: togglePick, onApply: () => void resummarize(pickedIds) }}
      ask={{ can: canResume && typeof window.baton?.askDiscussionParticipant === 'function', busy: asking, error: askError, onAsk: ask }}/>}
  </div>
}

/** A discussion's run records on the panel's 记录 page: who led, each participant's record, the report and discarding. */
export function DiscussionRecords({ job, models }: { job: JobInfo; models: Models | null }) {
  const [stream, setStream] = useState(job.id)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const opinions = job.consensus?.opinions ?? []
  const active = ['queued', 'planning', 'running'].includes(job.status)
  async function act(fn: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try { await fn() }
    catch (err) { setError(cleanError(err)) }
    finally { setBusy(false) }
  }
  return <div className="run-records">
    {job.leader && <p className="turn-plan-summary">{msg("主导 ·")} {modelLabel(models, job.consensus?.synthRef ?? job.leader, job.connectionSnapshot)}</p>}
    <label className="stream-select">{msg("运行记录")} <select value={stream} onChange={e => setStream(e.target.value)}>
      <option value={job.id}>{msg("主导汇总")}</option>
      {opinions.map(o => <option key={o.streamId} value={o.streamId}>{modelLabel(models, o.ref, job.connectionSnapshot)}</option>)}
    </select></label>
    <LogBox key={stream}><StreamLog id={stream} running={active && (stream === job.id || opinions.some(o => o.streamId === stream && o.status === 'running'))}/></LogBox>
    {error && <p role="alert" className="turn-failure">{error}</p>}
    <div className="run-records-actions">
      <button type="button" className="turn-action" disabled={busy} onClick={() => void act(() => window.baton.openRunReport(job.id))}>{msg("打开诊断报告")}</button>
      {!active && job.status !== 'discarded' && <button type="button" className="turn-action danger" disabled={busy} onClick={() =>
        confirm(msg('丢弃这次讨论？')) && void act(() => window.baton.discard(job.id))}><Icon name="trash" size={13}/>{msg("丢弃")}</button>}
    </div>
  </div>
}

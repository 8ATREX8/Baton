import { msg } from '../../shared/locale'
// 各方意见 in the conversation: a row of short, equal-height summaries over one full-width reader (聚焦), or every
// answer in columns side by side (同屏并排). Each finished answer can be asked a follow-up and picked for the summary.
import { useMemo, useState } from 'react'
import type { JobInfo, Opinion } from '../../shared/types'
import { modelLabel, type Models } from './ui'
import { AgentAvatar, Icon } from './icons'
import { ActivityFeed } from './activity'
import Markdown from './Markdown'
import { Elapsed, LiveLine, StateDot } from './TaskTree'
import { opinionTone, plainPreview, shortError, splitModelLabel, TONE_LABEL, usageText } from './consensusParts'
import { OpinionErrorText, RetryOpinion, type ParticipantAccess } from './OpinionRetry'
import { discussionMemberSlots, memberSlot, memberStyle, type MemberSlots } from './memberIdentity'
import { useCopied } from './useCopied'
import './consensus.css'

export type OpinionView = 'focus' | 'side'

/** Which answered opinions the next summary uses. Offered once two or more have answered and the turn can resume. */
export interface OpinionPicks {
  canPick: boolean
  picked: ReadonlySet<string>
  /** The picks differ from the ones the standing conclusion used. */
  changed: boolean
  answered: number
  busy: boolean
  /** Why re-summarizing is unavailable right now, e.g. the leader needs to sign in. */
  blocked?: string
  onToggle: (streamId: string) => void
  onApply: () => void
}

/** Asking one participant a follow-up, which only that model answers. */
export interface OpinionAsk {
  can: boolean
  busy: boolean
  error: string
  onAsk: (streamId: string, prompt: string) => Promise<boolean>
}

function Confidence({ value }: { value?: number }) {
  if (value == null) return null
  return <span className="op-conf" title={msg('信心 ') + value + '/5'}>{msg("信心")} {value}/5<i className="op-conf-bar" aria-hidden="true"><b style={{ width: value * 20 + '%' }}/></i></span>
}

const excluded = (o: Opinion, picks?: OpinionPicks) => !!picks?.canPick && o.status === 'done' && !picks.picked.has(o.streamId)

function Card({ o, job, models, slots, selected, access, picks, onSelect, onKey }: {
  o: Opinion; job: JobInfo; models: Models | null; slots: MemberSlots; selected: boolean; access: ParticipantAccess; picks?: OpinionPicks
  onSelect: () => void; onKey: (e: React.KeyboardEvent<HTMLButtonElement>) => void
}) {
  const label = modelLabel(models, o.ref, job.connectionSnapshot)
  const { name, effort } = splitModelLabel(label)
  const tone = opinionTone(o)
  const slot = memberSlot(slots, o.ref)
  const out = excluded(o, picks)
  return <button type="button" role="tab" id={'op-tab-' + o.streamId} aria-selected={selected} aria-controls={'op-panel-' + job.id}
    tabIndex={selected ? 0 : -1} className={'op-card ' + tone + (selected ? ' on' : '') + (slot ? ' member' : '') + (out ? ' excluded' : '')}
    style={memberStyle(slot)} data-stream={o.streamId} onClick={onSelect} onKeyDown={onKey}>
    <span className="op-card-head">
      <AgentAvatar agent={o.ref.agent} models={models} snapshot={job.connectionSnapshot} size={16}/>
      <span className="op-name" title={label}>{name}</span>
      {effort && <span className="op-effort">{effort}</span>}
    </span>
    <span className="op-card-meta">
      <StateDot tone={tone}/><span>{TONE_LABEL[tone]}</span>
      <Elapsed start={o.startedAt} end={o.finishedAt} live={o.status === 'running'}/>
      {o.status === 'done' && <Confidence value={o.confidence}/>}
      {out && <span className="op-excluded">{msg("未计入汇总")}</span>}
    </span>
    <span className="op-preview">{o.status === 'done' ? plainPreview(o.recommendation) || msg('（没有建议正文）')
      : o.status === 'running' ? <LiveLine id={o.streamId}/>
      : access.previousLoginError ? msg('上次作答时未通过登录验证。') : shortError(o.error) || msg('未完成')}</span>
  </button>
}

/** 参与汇总: whether this answer goes into the next summary. The last picked answer cannot be dropped. */
function Include({ o, label, picks }: { o: Opinion; label: string; picks?: OpinionPicks }) {
  if (!picks?.canPick || o.status !== 'done') return null
  const on = picks.picked.has(o.streamId)
  const last = on && picks.picked.size === 1
  const title = last ? msg('至少保留 1 份意见参与汇总') : on ? msg('取消后，重新汇总时不采用这份意见') : msg('重新汇总时采用这份意见')
  return <label className="op-include" title={title}>
    <input type="checkbox" checked={on} disabled={last || picks.busy} aria-label={msg('参与汇总：') + label} onChange={() => picks.onToggle(o.streamId)}/>{msg("参与汇总")}</label>
}

/** Earlier follow-ups to this participant: the question, then its reply, its live activity, or why it failed. */
function FollowUps({ o }: { o: Opinion }) {
  if (!o.followUps?.length) return null
  return <ol className="op-followups" aria-label={msg("点名追问")}>{o.followUps.map(f => <li key={f.id} className={'op-fu ' + f.status}>
    <p className="op-fu-q"><Icon name="chat" size={12}/><span>{f.prompt}</span></p>
    {f.status === 'done' ? <div className="op-fu-a"><Markdown source={f.reply ?? ''}/></div>
      : f.status === 'running' ? <div className="op-fu-a"><ActivityFeed id={f.id}/></div>
      : <p className="op-fu-error" role="status">{msg("追问没有完成：")}{shortError(f.error) || msg('未知错误')}</p>}
  </li>)}</ol>
}

/** The question box under one participant: Enter sends, Shift+Enter breaks the line, Esc folds it away. */
function AskBox({ name, others, ask, onSubmit, onClose }: {
  name: string; others: string[]; ask: OpinionAsk; onSubmit: (prompt: string) => Promise<boolean>; onClose: () => void
}) {
  const [text, setText] = useState('')
  const quick = msg('请逐条回应') + (others.length ? others.join(msg("、")) : msg('其他模型')) +
    msg('与你的主要分歧：哪些观点你认同并愿意调整，哪些你坚持，理由是什么？最后给出你更新后的建议。')
  async function submit() {
    const prompt = text.trim()
    if (!prompt || ask.busy) return
    if (await onSubmit(prompt)) { setText(''); onClose() }
  }
  return <div className="op-ask" role="group" aria-label={msg('追问 ') + name}>
    <textarea aria-label={msg("追问内容")} rows={2} autoFocus value={text} placeholder={msg('向 ') + name + msg(' 追问或反驳，只有它会回答，结论不会被覆盖')}
      onChange={e => setText(e.target.value)} onKeyDown={e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() }
        else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit() }
      }}/>
    <div className="op-ask-tools">
      <button type="button" className="op-chip" disabled={ask.busy} onClick={() => setText(quick)}>{msg("让 TA 回应其他模型的分歧")}</button>
      <button type="button" className="turn-action" onClick={onClose}>{msg("收起")}</button>
      <button type="button" className="turn-primary" disabled={ask.busy || !text.trim()} onClick={() => void submit()}>
        {ask.busy ? msg('正在发送…') : msg('发送追问')}</button>
    </div>
    {ask.error && <p role="alert" className="turn-failure">{ask.error}</p>}
  </div>
}

function Body({ o, access, active, canResume, busy, onRetry }: {
  o: Opinion; access: ParticipantAccess; active: boolean; canResume: boolean; busy: boolean; onRetry: (streamId: string) => void
}) {
  return <>
    {o.status === 'done' ? <>
      <Markdown source={o.recommendation ?? ''}/>
      <details className="op-reason"><summary>{msg("理由")}</summary><Markdown source={o.reasoning ?? ''}/></details>
    </> : o.status === 'running' ? <ActivityFeed id={o.streamId}/>
      : <OpinionErrorText o={o} access={access} active={active}/>}
    <FollowUps o={o}/>
    {canResume && o.status === 'error' && <RetryOpinion access={access} busy={busy} onRetry={() => onRetry(o.streamId)}/>}
  </>
}

export default function OpinionTabs({ job, models, opinions, selected, onSelect, access, canResume, active, busy, onRetry, onCompare,
  view = 'focus', onView, picks, ask }: {
  job: JobInfo; models: Models | null; opinions: Opinion[]; selected: string; onSelect: (streamId: string) => void
  access: (o: Opinion) => ParticipantAccess; canResume: boolean; active: boolean; busy: boolean
  onRetry: (streamId: string) => void; onCompare?: () => void
  view?: OpinionView; onView?: (view: OpinionView) => void; picks?: OpinionPicks; ask?: OpinionAsk
}) {
  const current = opinions.find(o => o.streamId === selected) ?? opinions[0]
  const [copied, copy] = useCopied()
  const [asking, setAsking] = useState<string>()
  const slots = useMemo(() => discussionMemberSlots(job), [job])
  if (!current) return null
  const labelOf = (o: Opinion) => modelLabel(models, o.ref, job.connectionSnapshot)
  const side = view === 'side' && opinions.length > 1
  const move = (e: React.KeyboardEvent<HTMLButtonElement>, i: number) => {
    const n = opinions.length
    const next = e.key === 'ArrowRight' ? (i + 1) % n : e.key === 'ArrowLeft' ? (i + n - 1) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1
    if (next < 0) return
    e.preventDefault()
    onSelect(opinions[next].streamId)
    document.getElementById('op-tab-' + opinions[next].streamId)?.focus()
  }
  const canAsk = (o: Opinion) => !!ask?.can && o.status === 'done'
  const askBox = (o: Opinion) => asking === o.streamId && canAsk(o) && <AskBox key={o.streamId} name={splitModelLabel(labelOf(o)).name} ask={ask!}
    others={opinions.filter(x => x !== o && x.status === 'done').map(x => splitModelLabel(labelOf(x)).name)}
    onSubmit={prompt => ask!.onAsk(o.streamId, prompt)} onClose={() => setAsking(undefined)}/>
  const askButton = (o: Opinion) => canAsk(o) && <button type="button" className="turn-action" aria-expanded={asking === o.streamId}
    title={msg("只问这个模型，它会看到其他模型的意见；回答后可以重新汇总")} onClick={() => setAsking(asking === o.streamId ? undefined : o.streamId)}>
    <Icon name="chat" size={13}/>{msg("追问此模型")}</button>
  const body = (o: Opinion) => <Body o={o} access={access(o)} active={active} canResume={canResume} busy={busy} onRetry={onRetry}/>

  const label = labelOf(current)
  const tone = opinionTone(current)
  const used = usageText(current.usage, current.ref)
  const slot = memberSlot(slots, current.ref)
  return <div className={'op-panel' + (side ? ' side' : '')}>
    {opinions.length > 1 && <div className="op-toolbar">
      <div className="wb-seg op-view" role="group" aria-label={msg("意见查看方式")}>
        <button type="button" aria-pressed={!side} onClick={() => onView?.('focus')} title={msg("上方是各方摘要，下方读一份全文")}>{msg("聚焦")}</button>
        <button type="button" aria-pressed={side} onClick={() => onView?.('side')} title={msg("在对话里同时读各方全文")}>{msg("同屏并排")}</button>
      </div>
      {picks?.canPick && <small className="op-pick-count" title={msg("勾选的意见会交给主导模型重新汇总")}>{msg("参与汇总")} {picks.picked.size}/{picks.answered}</small>}
    </div>}
    {side ? <div className="op-columns" data-count={opinions.length}>{opinions.map(o => {
      const on = o === current, l = labelOf(o), { name, effort } = splitModelLabel(l), t = opinionTone(o), s = memberSlot(slots, o.ref)
      return <article key={o.streamId} className={'op-col ' + t + (on ? ' on' : '') + (s ? ' member' : '') + (excluded(o, picks) ? ' excluded' : '')}
        style={memberStyle(s)} data-stream={o.streamId} aria-label={l} onClick={() => { if (!on) onSelect(o.streamId) }}>
        <header className="op-col-head">
          <button type="button" className="op-col-title" aria-pressed={on} title={on ? l : msg('聚焦阅读 ') + l} onClick={() => onSelect(o.streamId)}>
            <AgentAvatar agent={o.ref.agent} models={models} snapshot={job.connectionSnapshot} size={16}/><b>{name}</b>
            {effort && <span className="op-effort">{effort}</span>}</button>
          <span className="op-col-meta"><StateDot tone={t}/><span>{TONE_LABEL[t]}</span>
            {o.status === 'done' && <Confidence value={o.confidence}/>}
            <Elapsed start={o.startedAt} end={o.finishedAt} live={o.status === 'running'}/>
            {excluded(o, picks) && <span className="op-excluded">{msg("未计入汇总")}</span>}</span>
          <Include o={o} label={l} picks={picks}/>
        </header>
        <div className="op-col-body">{body(o)}</div>
        {canAsk(o) && <footer className="op-col-foot">{askButton(o)}{askBox(o)}</footer>}
      </article>
    })}</div> : <>
      <div role="tablist" aria-label={msg("各方意见")} className="op-strip" data-count={opinions.length}>
        {opinions.map((o, i) => <Card key={o.streamId} o={o} job={job} models={models} slots={slots} selected={o === current} access={access(o)}
          picks={picks} onSelect={() => onSelect(o.streamId)} onKey={e => move(e, i)}/>)}
      </div>
      <section role="tabpanel" id={'op-panel-' + job.id} aria-labelledby={'op-tab-' + current.streamId}
        className={'op-reader ' + tone + (slot ? ' member' : '')} style={memberStyle(slot)}>
        <header className="op-reader-head">
          <div className="op-reader-title"><AgentAvatar agent={current.ref.agent} models={models} snapshot={job.connectionSnapshot} size={18}/>
            <b title={label}>{label}</b></div>
          <div className="op-reader-meta"><StateDot tone={tone}/><span>{TONE_LABEL[tone]}</span>
            {current.status === 'done' && <Confidence value={current.confidence}/>}
            <Elapsed start={current.startedAt} end={current.finishedAt} live={current.status === 'running'}/>
            {used && <span className="op-usage">{used}</span>}</div>
          <div className="op-reader-tools">
            <Include o={current} label={label} picks={picks}/>
            {current.status === 'done' && <button type="button" className="turn-action" onClick={() => copy(current.recommendation ?? '')}>
              <Icon name={copied ? 'check' : 'copy'} size={13}/>{copied ? msg('已复制') : msg('复制建议')}</button>}
            {askButton(current)}
            {onCompare && opinions.length > 1 && <button type="button" className="turn-action" onClick={onCompare}
              title={msg("在右侧工作台的「结论」页并排查看各方全文")}><Icon name="columns" size={13}/>{msg("并排对比")}</button>}
          </div>
        </header>
        <div className="op-reader-body">
          {body(current)}
          {askBox(current)}
        </div>
      </section>
    </>}
    {picks?.canPick && picks.changed && <div className="op-pick-bar" role="status">
      <Icon name="info" size={14}/>
      <span>{msg("已选")} {picks.picked.size} {msg("份意见参与汇总，与当前结论采用的不同。重新汇总只调用主导模型，不会让各方重答。")}</span>
      <button type="button" className="turn-action" disabled={picks.busy || !!picks.blocked} title={picks.blocked} onClick={picks.onApply}>
        <Icon name="retry" size={13}/>{msg("按已选")} {picks.picked.size} {msg("份重新汇总")}</button>
    </div>}
  </div>
}

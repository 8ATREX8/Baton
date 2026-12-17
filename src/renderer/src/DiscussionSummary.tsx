import { msg } from '../../shared/locale'
// The workbench's 结论 page: where each participant stands, the leader's conclusion, and a side-by-side reading of every answer.
import { useMemo } from 'react'
import type { JobInfo, Opinion } from '../../shared/types'
import { modelLabel, type Models } from './ui'
import { AgentAvatar, Icon } from './icons'
import { ActivityFeed } from './activity'
import Markdown from './Markdown'
import SynthesisBlock, { synthesisMeta } from './SynthesisBlock'
import { discussionMemberSlots, memberSlot, memberStyle, type MemberSlot } from './memberIdentity'
import { Elapsed, LiveLine, StateDot } from './TaskTree'
import { useWide } from './WorkbenchFiles'
import { consensusFlags, opinionTone, plainPreview, shortError, splitModelLabel, synthesisMarkdown, TONE_LABEL, usageText } from './consensusParts'
import { useCopied } from './useCopied'
import './consensus.css'

export type DiscussionView = 'summary' | 'compare'

function Stance({ o }: { o: Opinion }) {
  if (o.status === 'done') return <>{plainPreview(o.recommendation, 1) || msg('（没有建议正文）')}</>
  if (o.status === 'running') return <LiveLine id={o.streamId}/>
  return <span className={opinionTone(o) === 'bad' ? 'bad-text' : 'muted'}>{shortError(o.error, 60) || msg('未完成')}</span>
}

function CompareColumn({ o, job, models, slot }: { o: Opinion; job: JobInfo; models: Models | null; slot?: MemberSlot }) {
  const label = modelLabel(models, o.ref, job.connectionSnapshot)
  const tone = opinionTone(o)
  const used = usageText(o.usage, o.ref)
  return <article className={'ds-col ' + tone + (slot ? ' member' : '')} style={memberStyle(slot)} aria-label={label}>
    <header><AgentAvatar agent={o.ref.agent} models={models} snapshot={job.connectionSnapshot} size={16}/><b title={label}>{label}</b>
      <span className="ds-col-meta"><StateDot tone={tone}/>{TONE_LABEL[tone]}{o.confidence != null && o.status === 'done' && msg(' · 信心 ') + o.confidence + '/5'}
        <Elapsed start={o.startedAt} end={o.finishedAt} live={o.status === 'running'}/>{used && <span>{used}</span>}</span></header>
    <div className="ds-col-body">{o.status === 'done' ? <>
      <Markdown source={o.recommendation ?? ''}/>
      <h4>{msg("理由")}</h4><Markdown source={o.reasoning ?? ''}/>
    </> : o.status === 'running' ? <ActivityFeed id={o.streamId}/>
      : <p className={tone === 'bad' ? 'bad-text' : 'muted'}>{o.error ?? msg('未完成')}</p>}</div>
  </article>
}

export default function DiscussionSummary({ job, models, conversationBusy, full, view, onView, onFullCompare, onExecute }: {
  job: JobInfo; models: Models | null; conversationBusy: boolean; full: boolean
  view: DiscussionView; onView: (view: DiscussionView) => void; onFullCompare: () => void; onExecute: () => void
}) {
  const [setNode, wide] = useWide(720)
  const [copied, copy] = useCopied()
  const { opinions = [], synthesis } = job.consensus ?? {}
  const { canExecute, showPrevious } = consensusFlags(job, conversationBusy)
  const roomy = wide || full
  const slots = useMemo(() => discussionMemberSlots(job), [job])
  const comparing = view === 'compare' && roomy && opinions.length > 1
  return <div className="ds-summary" ref={setNode}>
    <div className="ds-toolbar">
      {opinions.length > 1 && (roomy
        ? <div className="wb-seg" role="group" aria-label={msg("结论显示方式")}>
          <button type="button" aria-pressed={!comparing} onClick={() => onView('summary')}>{msg("结论")}</button>
          <button type="button" aria-pressed={comparing} onClick={() => onView('compare')}>{msg("并排对比")}</button></div>
        : <button type="button" className="tt-ghost ds-full" onClick={onFullCompare} title={msg("工作台较窄，进入全屏后并排查看各方全文")}>
          <Icon name="expand" size={12}/>{msg("全屏并排对比")}</button>)}
    </div>
    {comparing ? <div className="ds-compare" style={{ gridTemplateColumns: `repeat(${opinions.length}, minmax(0, 1fr))` }}>
      {opinions.map(o => <CompareColumn key={o.streamId} o={o} job={job} models={models} slot={memberSlot(slots, o.ref)}/>)}
    </div> : <div className="ds-scroll">
      {opinions.length > 0 && <table className="ds-table" aria-label={msg("各方立场")}>
        <thead><tr><th>{msg("模型")}</th><th>{msg("状态")}</th><th>{msg("信心")}</th><th>{msg("核心立场")}</th></tr></thead>
        <tbody>{opinions.map(o => {
          const label = modelLabel(models, o.ref, job.connectionSnapshot), tone = opinionTone(o), slot = memberSlot(slots, o.ref)
          // The identity colour is a bar drawn by CSS on the first cell: the row's text stays exactly the stance.
          return <tr key={o.streamId} data-stream={o.streamId} className={slot ? 'member' : undefined} style={memberStyle(slot)}>
            <td title={label}><span className="ds-model"><AgentAvatar agent={o.ref.agent} models={models} snapshot={job.connectionSnapshot} size={14}/>
              <span>{splitModelLabel(label).name}</span></span></td>
            <td><span className="ds-state"><StateDot tone={tone}/>{TONE_LABEL[tone]}</span></td>
            <td>{o.status === 'done' && o.confidence != null ? o.confidence + '/5' : '—'}</td>
            <td className="ds-stance"><Stance o={o}/></td>
          </tr>
        })}</tbody>
      </table>}
      {synthesis ? <SynthesisBlock synthesis={synthesis} previous={showPrevious} className="ds-synthesis"
        meta={synthesisMeta(job, job.consensus?.synthRef ?? job.leader ? modelLabel(models, (job.consensus?.synthRef ?? job.leader)!, job.connectionSnapshot) : undefined)}/>
        : <p className="wb-notice" role="status">{['planning', 'running', 'queued'].includes(job.status) ? msg('各方答完后，主导模型会在这里给出结论。') : msg('本次讨论没有结论。')}</p>}
      {showPrevious && synthesis && <p className="ds-note">{msg("有新的意见尚未汇总。重新汇总完成前，这里显示的是上次的结论，暂不能按结论执行。")}</p>}
    </div>}
    <div className="ds-actions">
      <button type="button" className="turn-action" disabled={!synthesis} onClick={() => synthesis && copy(synthesisMarkdown(synthesis))}>
        <Icon name={copied ? 'check' : 'copy'} size={13}/>{copied ? msg('已复制') : msg('复制最终方案')}</button>
      <button type="button" className="turn-primary" disabled={!canExecute} onClick={onExecute}
        title={canExecute ? msg('按这个结论新开一轮派单') : msg('讨论得出最新结论后才能执行')}><Icon name="sparkles" size={14}/>{msg("按结论执行")}</button>
    </div>
  </div>
}

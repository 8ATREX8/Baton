import { toolVerb } from '../../shared/streamSummary'
import { msg } from '../../shared/locale'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { failureAttempt } from '../../shared/jobs'
import { stripAnsi } from '../../shared/checkDiagnostics'
import type { ChatPreview, ChatThinking, JobInfo, MergeFailure } from '../../shared/types'
import { usageText } from './consensusParts'
import { useEvents } from './hooks/useEvents'
import { resumeLabel } from './jobPresentation'
import { useMerge } from './useMerge'
import { MergeBlocked, MergeSuccess } from './MergeFeedback'
import Markdown, { CopyButton } from './Markdown'
import { subscribeStream } from './hooks/streamEvents'
import { chatActivityStream, fmtDuration, steps, useNow } from './activity'
import WindowedRows from './WindowedRows'
import { Icon } from './icons'
import { ActivityFold, jobStreams, TurnMenu } from './TurnBlocks'

/** Historical development turns can still own mergeable changes, review notes, or an executable plan. */
export function isChatReply(job: JobInfo) {
  if (job.mode !== 'manual') return false
  // A chat that changed the project shows its changes and merge controls like any development turn.
  if (job.manualChat) return !['review', 'merged', 'discarded'].includes(job.status) && !job.changedFiles?.length &&
    job.subtasks.every(task => task.attempts.every(a => !a.candidateRevision))
  if (job.planProposal) return false
  if (job.status === 'answered') return !job.subtasks.length
  return (job.status === 'failed' || job.status === 'cancelled') && !job.changedFiles?.length &&
    job.subtasks.every(task => task.status !== 'passed' && task.attempts.every(a => !a.candidateRevision && !a.pinned))
}

export function Thinking({thinking, since}: {thinking:ChatThinking; since?:number}) {
  const now = useNow(since !== undefined)
  return <details className="chat-thinking"><summary>{msg("思考过程 · 已思考")} {fmtDuration(thinking.elapsedMs + (since === undefined ? 0 : Math.max(0, now - since)))}</summary>
    <div>{thinking.text}</div></details>
}

function LiveReply({ id }: { id: string }) {
  const events = useEvents(id)
  const list = useMemo(() => steps(events), [events])
  const latest = list.at(-1)
  const [view, setView] = useState<ChatPreview>()
  useEffect(() => {
    let active = true, received = false
    const off = subscribeStream(window.baton, id, rows => {
      const event = rows.findLast(row => row.event.kind === 'chat_preview')?.event
      if (event?.kind === 'chat_preview') { received = true; setView(event.preview) }
    })
    void window.baton.getChatPreview?.(id).then(initial => { if (active && !received) setView(initial) }, () => {})
    return () => { active = false; off() }
  }, [id])
  const event = events.findLast(row => row.event.kind === 'text')?.event
  const text = view?.body ?? (event?.kind === 'text' ? event.text : '')
  return <>
    {latest && <details className="chat-process"><summary>{msg("共")} {list.length} {msg("步 ·")} {latest.verb && toolVerb(latest.verb)} {latest.text}</summary>
      <ol><WindowedRows ordered rows={list} estimate={26} rowKey={step => step.key} renderRow={step =>
        <li key={step.key}>{step.verb && toolVerb(step.verb)} {step.text}</li>}/></ol></details>}
    {view?.thinking && <Thinking thinking={view.thinking} since={view.thinkingSince}/>}
    {text ? <Markdown source={text} className="turn-answer"/> : <p className="turn-status is-active" role="status">{view?.thinkingSince ? msg('正在思考…') : msg('正在回复…')}</p>}
  </>
}

function ChatChanges({ job, onChanges, onInspectProjectChanges, onFixMergeCheck, busy }: {
  job: JobInfo; onChanges?: () => void; onInspectProjectChanges?: (job: JobInfo) => void
  onFixMergeCheck?: (job: JobInfo, failure?: MergeFailure) => void; busy?: boolean
}) {
  const action = useMerge(job)
  const [error,setError] = useState('')
  const saved = action.job
  const lease = saved.chatWorkspace
  const files = saved.changedFiles
  const chatGoal = saved.goal?.kind === 'chat'
  const task = chatGoal ? saved.subtasks.findLast(step => step.status === 'failed' || step.status === 'cancelled') : saved.subtasks[0]
  const retry = task && (!chatGoal || saved.goal?.status === 'cancelled') && resumeLabel(saved,task)
  const warnings = lease?.outOfPlanFiles ?? task?.attempts.flatMap(a=>a.outOfPlanFiles ?? [])
  const check = action.check
  const persistedCheckFailure: MergeFailure | undefined = action.eligible && !action.blocked && check &&
    ['failed', 'timed-out', 'interrupted'].includes(check.status) && check.detail ? {
      ok: false,
      untouched: true,
      baseBranch: saved.baseBranch,
      summary: stripAnsi(check.detail).split('\n', 1)[0] || msg('合并前检查未通过，已保留候选。'),
      blockers: [{
        reason: 'check-failed',
        items: (check.failedFiles ?? []).map(path => ({ path })),
        ...(check.firstError ? { detail: msg('首个报错：') + check.firstError } : {}),
        guidance: msg('合并前检查未通过或超时，主仓库未被修改。可点「让 AI 修复」把报错带入输入框，或排查后重试合并。')
      }],
      preservedFiles: [],
      rawDetail: stripAnsi(check.detail)
    } : undefined
  const activeBlock = action.blocked ?? persistedCheckFailure
  const canFixCheck = !!onFixMergeCheck && !busy &&
    !!activeBlock?.blockers.some(group => group.reason === 'check-failed')
  const buttons = <div className="turn-controls">
    <button type="button" className="turn-action" onClick={onChanges}>{msg("查看改动")}</button>
    {retry && task && !lease?.supersededBy && <button type="button" className="turn-action" disabled={busy} onClick={() =>
      void window.baton.run({retrySubtask:{jobId:saved.id,subtaskId:task.id,
        ...(retry === msg('重新验证此版本') && {recheckRevision:task.attempts.at(-1)?.candidateRevision})}}).catch(e=>setError(String(e)))}>{retry}</button>}
    {action.eligible && <><button type="button" className="turn-primary" data-merge-action disabled={busy || action.pending || action.checking}
      title={action.title} onClick={() => void action.merge()}>{action.label}</button>
      {canFixCheck && <button type="button" className="turn-action" disabled={busy || action.pending || action.checking}
        onClick={() => onFixMergeCheck!(saved, activeBlock)}><Icon name="sparkles" size={14}/>{msg("让 AI 修复")}</button>}
      {activeBlock && onInspectProjectChanges && <button type="button" className="turn-action"
        title={activeBlock.blockers.some(g => g.reason === 'staged-changes' || g.reason === 'path-overlap') ? msg('去处理主仓库改动：在改动页的主仓库面板中暂存、取消暂存或储藏，然后重试合并') : undefined}
        onClick={() => onInspectProjectChanges(saved)}><Icon name="diff" size={14}/>{msg("查看主仓库改动")}</button>}
      <button type="button" className="turn-action" disabled={busy || action.pending || action.checking} onClick={() => {
        if (confirm(msg('丢弃本会话这批累计改动？'))) void window.baton.discard(saved.id).catch(e => setError(String(e)))
      }}>{msg("丢弃")}</button>
      <TurnMenu items={[
        { id: 'merge-full', label: msg('全量检查后合并'), disabled: busy || action.pending || action.checking, run: () => void action.merge({ forceFullCheck: true }) }
      ]}/></>}
  </div>
  return <section className="chat-changes" aria-label={msg("聊天改动")}>
    {lease?.turnFiles && <p>{msg("本轮修改")} {lease.turnFiles.length} {msg("个文件 · 会话累计")} {files?.length ?? 0} {msg("个文件")}</p>}
    {!!lease?.turnFiles?.length && <small>{lease.turnFiles.slice(0,4).map(f => f.path).join(msg("、"))}{lease.turnFiles.length > 4 && msg(' 等')}</small>}
    {!!warnings?.length && <p role="note">{msg("以下文件曾超出授权清单，请在合并前核对：")}{warnings.join(msg("、"))}</p>}
    {lease?.supersededBy && <p>{msg("本轮改动已累计至后续聊天。")}</p>}
    {saved.status === 'merged' && <MergeSuccess branch={saved.baseBranch} count={files?.length} outcome={saved.mergeOutcome}/>}
    {saved.status === 'discarded' && <p>{msg("累计改动已丢弃。")}</p>}
    {activeBlock ? <MergeBlocked result={activeBlock}>{buttons}</MergeBlocked> : buttons}
    {(error || action.error) && <p role="alert">{error || action.error}</p>}
  </section>
}

export default function ManualChatReply({ job, onRetry, approvals, onChanges, onInspectProjectChanges, onFixMergeCheck, busy }: {
  job: JobInfo; onRetry?: () => void; approvals?: ReactNode; onChanges?: () => void
  onInspectProjectChanges?: (job: JobInfo) => void; onFixMergeCheck?: (job: JobInfo, failure?: MergeFailure) => void; busy?: boolean
}) {
  if (job.status === 'queued') return <p className="turn-status" role="status">{msg("已排队，上一条回复结束后发送。")}</p>
  const goal = job.goal?.kind === 'chat' ? job.goal : undefined
  const stream = chatActivityStream(job)
  if (job.status === 'running' || job.status === 'planning') return <><LiveReply key={stream} id={stream}/>{approvals}</>
  const failed = job.status === 'failed'
  const task = job.subtasks.find(s => s.status === 'failed')
  const detail = (task && failureAttempt(task)?.feedback) || job.error
  // Old headless adapters appended advice about external files even for a denied command inside the project.
  const summary = detail?.split(msg('Baton 后台无法弹出确认框。'))[0].trim() || detail || msg('模型未能完成回复。')
  const usage = usageText(job.planUsage, job.manual)
  const answer = job.status === 'answered' ? job.answer || job.planSummary
    : goal || ['review','merged','discarded'].includes(job.status) ? job.answer : undefined
  return <>
    {job.chatThinking && <Thinking thinking={job.chatThinking}/>}
    {answer && <><Markdown source={answer} className="turn-answer"/><div className="chat-actions"><CopyButton source={answer}/></div></>}
    {job.manualChat && (['review','merged','discarded'].includes(job.status) ||
      job.subtasks.some(s => s.attempts.some(a => a.pinned || (goal && a.phase === 'integrated')))) &&
      <ChatChanges job={job} onChanges={onChanges} onInspectProjectChanges={onInspectProjectChanges} onFixMergeCheck={onFixMergeCheck} busy={busy}/>}
    {failed && <p className="turn-failure" role="alert">{summary}</p>}
    {failed && detail && summary !== detail && <details><summary>{msg("查看原始提示")}</summary>{detail}</details>}
    {job.status === 'cancelled' && <p className="turn-status">{msg("已停止回复。")}</p>}
    {approvals}
    <ActivityFold streams={jobStreams(job)} revision={job.status}/>
    {usage && <small className="muted">{usage}</small>}
    {onRetry && <div className="turn-controls"><button type="button" className="turn-action" title={msg("把这个问题重新发一遍")} onClick={onRetry}>
      <Icon name="retry" size={14}/>{msg("重新发送")}</button></div>}
  </>
}

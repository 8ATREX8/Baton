import { presetText } from '../../shared/dispatchPresets'
import { msg } from '../../shared/locale'
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import type { ChangedFile, JobInfo, MergeFailure, Strategy, SubtaskInfo } from '../../shared/types'
import { stripAnsi } from '../../shared/checkDiagnostics'
import { failurePresentation, resumeLabel, taskPendingLabel } from './jobPresentation'
import { manualApprovalCandidate, pendingManualChecks, workbenchApprovals } from '../../shared/acceptance'
import { isInspectionJob, needsWorkbenchReview, partialDeliveryCandidates } from '../../shared/jobs'
import { useMerge } from './useMerge'
import { readStreamSummary } from './hooks/useStreamSummary'
import Markdown, { CopyButton } from './Markdown'
import { Thinking } from './ManualChatReply'
import PlanCard from './PlanCard'
import { turnPermissionLabel } from './PermissionModePicker'
import { MergeBlocked, MergeSuccess } from './MergeFeedback'
import { LogBox, StreamLog, TurnError } from './views'
import { Icon } from './icons'
import { chatActivityStream, LiveActivity, useStepCounts } from './activity'
import { ActivityFold, TaskChecklist, TurnMenu, jobStreams } from './TurnBlocks'
import { Attempts } from './TaskTree'
import SubtaskFallback from './SubtaskFallback'
import { capabilityLabel } from '../../shared/legacyCapabilityLabels'
import { JOB_STATUS_LABEL, SUB_STATUS_LABEL, cleanError, fmtTokens, jobUsage, modelLabel, type Models } from './ui'

function progress(job: JobInfo, models: Models | null): string {
  switch (job.status) {
    case 'queued': return msg('已排队，前一条消息处理完后继续。')
    case 'planning': return msg('正在处理你的消息…')
    case 'running': {
      if (job.workbenchCheck?.status === 'running') return msg('正在重新验证工作台版本…')
      if (job.finalReviewRunning) return msg('候选改动已集成，终审进行中。现在可以查看改动，终审结束后才可合并。')
      if (job.reportSynthesis) return modelLabel(models, job.reportSynthesis.ref, job.connectionSnapshot) + msg(' 正在汇总调查结果…')
      if (isInspectionJob(job)) {
        const active = job.subtasks.filter(s => s.status === 'running').length
        const done = job.subtasks.filter(s => s.status === 'passed').length
        return msg('已收到 ') + done + '/' + job.subtasks.length + msg(' 份调查结果') + (active ? msg("，") + active + msg(' 项进行中') : '')
      }
      const busy = job.subtasks.filter(s => s.status === 'running' || s.status === 'verifying')
      if (busy.length > 1) return msg('正在并行处理 ') + busy.length + msg(' 个子任务')
      const current = busy[0]
      if (current) return (current.status === 'verifying' ? msg('正在验收') : msg('正在执行')) + ' · ' + current.title
      return job.subtasks.length && job.subtasks.every(s => s.status === 'passed') ? msg('正在汇总验收结果…') : msg('正在准备任务…')
    }
    case 'review': return needsWorkbenchReview(job) ? '' : job.subtasks.some(taskPendingLabel) ? msg('代码已保存，仍有验收证据待补。') : msg('改动已就绪，等待你确认合并。')
    case 'merged': return ''
    case 'discarded': return msg('已丢弃这次作业。')
    case 'cancelled': return msg('已取消。')
    case 'failed': return job.error ? '' : msg('这次作业未能完成。')
    case 'answered': return ''
  }
}

/** For older turns and auto jobs the executor's own account of its work lives only in the run log. */
function useWorkSummaries(job: JobInfo, wanted: boolean) {
  const [summaries, setSummaries] = useState<{ id: string; title: string; text: string }[]>([])
  const ids = wanted ? job.subtasks.filter(s => s.type !== 'inspect' && s.status === 'passed').map(s => s.id).join('\n') : ''
  useEffect(() => {
    if (!ids) return setSummaries([])
    let alive = true
    void Promise.all(ids.split('\n').map(async id => {
      const text = (await readStreamSummary(id)).workSummary
      return text ? [{ id, title: job.subtasks.find(s => s.id === id)!.title, text }] : []
    })).then(rows => { if (alive) setSummaries(rows.flat()) }, () => {})
    return () => { alive = false }
  }, [ids])
  return summaries
}

/** The files a turn changed: recorded at merge, or read from the pending branch before that. */
/** The commits already published from a partly accepted turn, and what is still waiting as a draft. */
function PartialMerges({ job }: { job: JobInfo }) {
  const merges = job.partialMerges ?? []
  const delivered = new Set(merges.map(m => m.subtaskKey))
  const remaining = job.subtasks.filter(t => t.type !== 'inspect' && !delivered.has(t.key))
  const title = (key: string) => job.subtasks.find(t => t.key === key)?.title ?? key
  return <section className="merge-feedback success partial-merged" aria-label={msg("已合并通过部分")}>
    <h3>{msg("已合并通过部分到")} {job.baseBranch}</h3>
    <ul>{merges.map(item => <li key={item.revision}><b>{title(item.subtaskKey)}</b> · {item.subtaskKey} · <code>{item.revision.slice(0,8)}</code>
      {!!item.files.length && ' · ' + item.files.length + msg(' 个文件')}</li>)}</ul>
    {!!remaining.length && !['merged','discarded'].includes(job.status) &&
      <p>{msg("仍有")} {remaining.length} {msg("项未合并：")}{remaining.map(t => t.title).join(msg("、"))}{msg("。草稿保留，验收通过后可继续合并。")}</p>}
  </section>
}

function ChangedFiles({ job, live, onShow }: { job: JobInfo; live: boolean; onShow?: () => void }) {
  const [files, setFiles] = useState<ChangedFile[] | undefined>(job.changedFiles)
  useEffect(() => {
    if (job.changedFiles) return setFiles(job.changedFiles)
    if (!live) return setFiles(undefined)
    let alive = true
    window.baton.getDiff(job.id).then(diff => { if (alive) setFiles(diff) }, () => {})
    return () => { alive = false }
  }, [job.id, job.changedFiles, live])
  if (!files?.length) return null
  const shown = files.slice(0, 8)
  return <div className="changed-files" aria-label={msg("改动的文件")}>
    <div className="changed-files-head"><Icon name="file" size={13}/>{msg("改动了")} {files.length} {msg("个文件")}<span className="add">+{files.reduce((n, f) => n + f.additions, 0)}</span>
      <span className="del">−{files.reduce((n, f) => n + f.deletions, 0)}</span>
      {onShow && <button type="button" className="link changed-files-open" onClick={onShow} title={msg("在右侧面板的「改动」页查看差异")}>{msg("查看改动")}<Icon name="chevron" size={11}/></button>}</div>
    {shown.map(f => <div key={f.path} className="changed-file" title={f.path}>
      <span className={'fstatus s' + f.status}>{f.status}</span><span className="fpath">{f.path}</span>
      <span className="add">+{f.additions}</span><span className="del">−{f.deletions}</span>
    </div>)}
    {files.length > shown.length && <div className="changed-file more">{msg("还有")} {files.length - shown.length} {msg("个文件")}</div>}
  </div>
}

function WorkbenchChecklist({ job, busy, onConfirm }: { job: JobInfo; busy: boolean; onConfirm: () => void }) {
  const [checked, setChecked] = useState<string[]>([])
  const items = workbenchApprovals(job).flatMap(({rows})=>rows)
  if (!items.length) return null
  const keyFor = (row: typeof items[number]) => JSON.stringify([row.delivery,row.key])
  return <div className="edit-checklist" role="group" aria-label={msg("核对工作台版本")}>
    {items.map(row => {
      const key = keyFor(row)
      return <label key={key}>
        <input type="checkbox" disabled={busy} checked={checked.includes(key)} onChange={event => {
          const selected = event.currentTarget.checked
          setChecked(old=>selected ? [...old,key] : old.filter(value=>value!==key))
        }}/>
        <span><b>{row.title}</b><br/>{row.steps}</span>
      </label>
    })}
    <button type="button" className="turn-primary" disabled={busy || !items.every(row=>checked.includes(keyFor(row)))}
      onClick={onConfirm}>{msg("确认放行此版本")}</button>
    <small>{msg("仅对当前提交生效，保留待实机核对项。合并需另行确认。")}</small>
  </div>
}

export default function JobView({ job: savedJob, models, strategies, onRetry, onPlanStarted, onInspectTask, onInspectProjectChanges, onFixMergeCheck, onShowTasks,
  onShowChanges, onShowRecords, onModelSettings, onProjectSettings, conversationBusy, approvals }: {
  job: JobInfo; models: Models | null; strategies: Strategy[]; onRetry?: () => void; onInspectTask: (id: string) => void
  onInspectProjectChanges?: (job: JobInfo) => void
  onFixMergeCheck?: (job: JobInfo, failure?: MergeFailure) => void
  onPlanStarted?: (job: JobInfo) => void
  /** Opens this turn in the panel's 进度 page, the one place subtasks are listed. */
  onShowTasks?: () => void
  /** Opens this turn's changes on the panel's 改动 page. */
  onShowChanges?: () => void
  /** Opens this turn's run details on the panel's 记录 page. */
  onShowRecords?: () => void
  onModelSettings?: () => void
  onProjectSettings?: () => void
  conversationBusy?: boolean
  /** This turn's approval requests, shown where the work is happening. */
  approvals?: ReactNode
}) {
  const merging = useMerge(savedJob)
  const { job, eligible, blocked, merged, check, retryFinal, partial } = merging
  const outOfPlanFiles = [...new Set(job.subtasks.flatMap(task => task.attempts.flatMap(attempt => attempt.outOfPlanFiles ?? [])))]
  const [pendingAction, setPendingAction] = useState(false)
  const [confirmApproveTaskId, setConfirmApproveTaskId] = useState<string | null>(null)
  const busy = pendingAction || merging.pending
  const [error, setError] = useState('')
  useEffect(() => { setConfirmApproveTaskId(null) }, [job.id, job.status])
  const manualChecks = pendingManualChecks(job, { passedOnly: true })
  const active = job.status === 'planning' || job.status === 'running' || job.status === 'queued'
  const hasWorkspace = !!job.worktreePath && !['merged', 'discarded', 'answered'].includes(job.status)
  const passed = job.subtasks.filter(s => s.status === 'passed').length
  const passedChanges = job.subtasks.filter(s => s.type !== 'inspect' && s.status === 'passed').length
  const unverifiedHostOff = !active && job.mode === 'auto' && job.reviewMode === 'off' &&
    passedChanges > 0 && !['merged', 'discarded', 'answered'].includes(job.status) &&
    job.subtasks.some(s => {
      if (s.type === 'inspect' || s.status !== 'passed') return false
      const last = s.attempts.at(-1)
      return !last?.checkedRevision || last.checkedRevision !== last.candidateRevision
    })
  const { recovered, notices } = failurePresentation(job)
  const answer = job.answer || (job.status === 'answered' ? job.planSummary : undefined)
  const review = job.finalReview
  const summaries = useWorkSummaries(job, !active && !answer && !job.dispatchReport?.length)
  const completed = !active && !answer && !review && !job.dispatchReport?.length && !summaries.length && job.mode === 'auto' ? job.subtasks.filter(s => s.status === 'passed') : []
  const status = recovered ? msg('旧版曾将这条回复标记为未完成。') : progress(job, models)

  async function act(fn: () => Promise<unknown>) {
    setPendingAction(true)
    setError('')
    try { await fn() }
    catch (err) { setError(cleanError(err)) }
    finally { setPendingAction(false) }
  }
  const mergeButton = eligible && <button type="button" data-merge-action className={partial ? 'turn-action' : 'turn-primary'}
    disabled={busy || merging.checking} title={merging.title} onClick={() => void merging.merge()}><Icon name="merge" size={14}/>{merging.label}
  </button>
  const strategy = job.strategy ?? strategies.find(s => s.id === job.strategyId)
  const previewDuringReview = job.mode === 'auto' && job.status === 'running' && job.finalReviewRunning === true
  const checkedChanges = previewDuringReview ? job.subtasks.filter(task => {
    const attempt = task.attempts.findLast(a => a.phase === 'integrated')
    return task.type !== 'inspect' && task.status === 'passed' && !!attempt?.checkedRevision &&
      attempt.checkedRevision === attempt.candidateRevision
  }).length : 0
  const canShowChanges = hasWorkspace && !isInspectionJob(job) && (!active || previewDuringReview) && job.subtasks.length > 0

  /** The ways to carry on a stopped task: resume or recheck it, or hand it to another model. Null when it needs none. */
  function taskActions(task: SubtaskInfo, named: boolean): ReactNode {
    if (conversationBusy || job.permissionMode === 'plan') return null
    const label = resumeLabel(job, task)
    if (!label) return null
    const last = task.attempts.at(-1)
    const pinned = task.attempts.findLast(a => a.pinned && a.phase === 'rejected')?.candidateRevision
    const approval = manualApprovalCandidate(job, task)
    const canFallback = job.mode === 'auto' && !strategy?.custom && task.type !== 'inspect' &&
      !(last?.candidateRevision && ['checking','reviewing','integrating'].includes(last.phase ?? ''))
    return <><button className="turn-action" disabled={busy} onClick={() =>
      act(() => window.baton.run({ retrySubtask: { jobId:job.id, subtaskId:task.id,
        ...(label === msg('重新验证此版本') && {recheckRevision:last?.candidateRevision}),
        ...(label === msg('补验调查快照') && {recheckRevision:last?.baseRevision}) } }))}>
      <Icon name="retry" size={14}/>{label}{named && ' · ' + task.title}</button>
      {approval && <button type="button" className="turn-action" disabled={busy}
        aria-expanded={confirmApproveTaskId === task.id}
        onClick={() => setConfirmApproveTaskId(prev => prev === task.id ? null : task.id)}>{msg("认可代码并放行集成")}{named && ' · ' + task.title}</button>}
      {approval && confirmApproveTaskId === task.id && <div role="group" aria-label={msg("确认认可代码并放行集成")} className="fallback-confirm manual-approve-confirm">
        <p><b>{msg("确认认可候选提交")} <code>{approval.revision.slice(0, 8)}</code> {msg("并放行集成？")}</b></p>
        <p>{msg("当前评审 0 条代码缺陷退回，以下剩余项尚未完成自动实测，合入后将保留为「待你合入后实机核对」：")}</p>
        <ul>{approval.pendingItems.map((item, i) => <li key={item.key ?? i}><b>{item.title}</b>{item.evidence ? ' · ' + item.evidence : ''}</li>)}</ul>
        <p>{msg("放行后会把代码集成到作业分支，保留原评审记录。")}<b>{msg("合并前检查按「设置 → 当前项目」执行。")}</b>{msg("如需在隔离版本运行全量测试，请选「⋯ → 全量检查后合并」。")}</p>
        <button type="button" className="turn-action" disabled={busy} onClick={() => setConfirmApproveTaskId(null)}>{msg("取消")}</button>
        <button type="button" className="turn-action" disabled={busy} onClick={() => void act(async () => {
          await window.baton.approveSubtask(job.id, task.id, approval.revision)
          setConfirmApproveTaskId(null)
        })}>{msg("确认放行并集成")}</button>
      </div>}
      {(canFallback || (last?.phase === 'reviewing' && last.candidateRevision) ||
        (job.mode==='auto' && !['checking','integrating'].includes(last?.phase ?? '') &&
         (models || job.roleAuthorization || task.ladder.some(ref=>!['claude','codex'].includes(ref.agent))))) &&
        <SubtaskFallback key={JSON.stringify([job.id,job.status,task.status,last?.n,last?.phase,pinned])}
          job={job} task={task} models={models} busy={busy} allowFallback={canFallback} act={act}/>}</>
  }

  const persistedCheckFailure: MergeFailure | undefined = eligible && !blocked && check &&
    ['failed', 'timed-out', 'interrupted'].includes(check.status) && check.detail ? {
      ok: false,
      untouched: true,
      baseBranch: job.baseBranch,
      summary: stripAnsi(check.detail).split('\n', 1)[0] || msg('合并前全量检查未通过，已保留候选。'),
      blockers: [{
        reason: 'check-failed',
        items: (check.failedFiles ?? []).map(path => ({ path })),
        ...(check.firstError ? { detail: msg('首个报错：') + check.firstError } : {}),
        guidance: msg('合并前检查未通过或超时，主仓库未被修改。可点「让 AI 修复」把报错带入输入框，或排查后重试合并。')
      }],
      preservedFiles: [],
      rawDetail: stripAnsi(check.detail)
    } : undefined
  const activeBlock = blocked ?? persistedCheckFailure
  const canFixCheck = !!onFixMergeCheck && !conversationBusy &&
    !!activeBlock?.blockers.some(group => group.reason === 'check-failed')

  return <div className="turn-response">
    {job.manualChat && job.chatThinking && <Thinking thinking={job.chatThinking}/>}
    {job.permissionMode === 'plan' && job.planProposal ? <PlanCard job={job} onStarted={onPlanStarted}/> :
      answer && <Markdown className="turn-answer" source={answer}/>}
    {job.manualChat && answer && !active && <div className="chat-actions"><CopyButton source={answer}/></div>}
    {!answer && summaries.length === 1 && <Markdown className="turn-answer" source={summaries[0].text}/>}
    {!answer && summaries.length > 1 && <div className="turn-answer work-summaries">{summaries.map(s =>
      <section key={s.id}><b>{s.title}</b><Markdown source={s.text}/></section>)}</div>}
    {!answer && !summaries.length && review && !review.stale && review.verdict !== 'error' && <Markdown className="turn-answer" source={review.summary}/>}
    {!!completed.length && <div className="turn-answer">{msg("已完成")}{completed.length === 1 ? msg("「") + completed[0].title + msg("」。") :
      <ul>{completed.map(s => <li key={s.id}>{s.title}</li>)}</ul>}</div>}
    {!!job.dispatchReport?.length && <div className="soul-detail">
      {job.workbenchCheck && <b>{msg("编辑前的派单记录")}</b>}
      {job.dispatchReport.map((row,index)=><details key={index}>
        <summary>{row.task} · {modelLabel(models,row.executor,job.connectionSnapshot)} · {row.files.length} {msg("个文件 ·")} {row.checked ? msg('宿主检查通过') : msg('待宿主验证')} · {row.reviews ? row.reviews+msg(' 票通过') : msg('无 AI 验收票')}</summary>
        <div>{row.files.join(msg("、"))}</div>{row.pointer && <pre>{row.pointer}</pre>}
      </details>)}
    </div>}
    {job.mode === 'auto' && <TaskChecklist job={job} models={models} actions={task => taskActions(task, false)} onShowTasks={onShowTasks}/>}
    {active ? <LiveActivity job={job} label={ref => modelLabel(models, ref, job.connectionSnapshot)} onInspectTask={onInspectTask}/>
      : <ActivityFold streams={jobStreams(job)} revision={job.status + ':' + job.subtasks.map(t => t.attempts.length).join()}/>}
    {approvals}
    {previewDuringReview && passedChanges > 0 && <p className="muted small-text">{msg("宿主检查已通过")} {checkedChanges}/{passedChanges} {msg("项；终审尚未出结论。")}</p>}
    {(!active || previewDuringReview) && !isInspectionJob(job) && passedChanges > 0 && <ChangedFiles job={job} live={hasWorkspace} onShow={canShowChanges ? onShowChanges : undefined}/>}
    {status && !activeBlock && <p className={'turn-status' + (active ? ' is-active' : '')} role="status">{status}</p>}
    {!active && !needsWorkbenchReview(job) && partial && passedChanges > 0 && !['merged','discarded'].includes(job.status) && (eligible
      ? <section className="merge-feedback partial-delivery" aria-label={msg("部分交付")}>
        <p>{msg("整批暂不可合并，可先合并已独立验收的部分：")}</p>
        <ul>{partialDeliveryCandidates(job).map(task => <li key={task.key}><b>{task.title}</b> · {task.key}</li>)}</ul>
        <p>{msg("每次合并一份已验收的提交，其余草稿保留。")}</p>
      </section>
      : <p className="merge-feedback partial-delivery">{msg("整批暂不可合并。请拆分交付或补齐当前提交的依赖和验收证据，剩余草稿保留。")}</p>)}
    {!!job.partialMerges?.length && <PartialMerges job={job}/>}
    {!active && job.status==='review' && needsWorkbenchReview(job) && <section className="merge-feedback" aria-label={msg("工作台待验证")}>
      <b>{job.workbenchCheck?.status==='awaiting-approval' ? msg('工作台改动待核对') : msg('工作台改动待验证')} · {job.workbench?.head?.slice(0,8)}</b>
      <p>{job.workbenchCheck?.detail || msg('文件已编辑，旧版验收只保留为历史。将对当前提交重新跑检查和原定验收，不重做任务。')}</p>
      {job.workbenchCheck?.status==='awaiting-approval' && <WorkbenchChecklist key={job.id+':'+job.workbench?.head+':'+job.workbenchCheck.settingsHash}
        job={job} busy={!!conversationBusy || busy}
        onConfirm={()=>void act(()=>window.baton.approveWorkbench(job.id,job.workbench!.head!))}/>}
      {job.goal && job.goal.status !== 'cancelled' ? <p>{job.workbenchCheck?.status==='awaiting-approval'
        ? msg('如需人工确认，请先点击「取消目标」。') : msg('请继续目标以验证当前版本。')}</p> :
        <button type="button" className="turn-action" disabled={busy || conversationBusy || !job.workbench?.head}
          onClick={() => void act(()=>window.baton.recheckWorkbench(job.id,job.workbench!.head!))}>{msg("重新验证此版本")}</button>}
    </section>}
    {job.workbenchCheck?.status==='passed' && job.status==='review' && !needsWorkbenchReview(job) &&
      <p className="merge-feedback success">{msg("工作台版本")} {job.workbenchCheck.revision.slice(0,8)} {manualChecks.some(item=>item.source==='manual-override') ? msg('已人工确认') : msg('已重新验证')}</p>}
    {notices.map(n => <TurnError key={n.id} message={n.message} summary={n.summary} detail={n.detail} pending={n.pending}/>)}
    {onProjectSettings && !unverifiedHostOff && !active && job.subtasks.some(task => taskPendingLabel(task) === msg('待宿主验证')) &&
      <p className="check-next">{msg("需要在本机运行项目检查。")}<button type="button" className="link" onClick={onProjectSettings}>{msg("查看检查命令")}</button></p>}
    {review && <details className={'turn-review ' + (review.stale ? 'stale' : review.verdict)}>
      <summary>{review.stale ? msg('原终审已过期，仅供回顾') : review.verdict === 'pass' ? msg('终审通过') : review.verdict === 'concerns' ? msg('终审提出 ') + review.issues.length + msg(' 个问题') : msg('终审未完成')}</summary>
      <div className="turn-review-body"><small>{modelLabel(models, review.ref, job.connectionSnapshot)}</small>
        {(review.stale || answer || summaries.length > 0 || review.verdict === 'error') && <Markdown source={review.summary}/>}
        {review.issues.length > 0 && <ul>{review.issues.map((issue, i) => <li key={i}>{issue}</li>)}</ul>}
      </div>
    </details>}
    {(error || merging.error) && <p role="alert" className="turn-failure">{error || merging.error}</p>}
    {!!outOfPlanFiles.length && <section className="permission-outside" aria-label={msg("计划外文件")}>
      <b>{msg("以下文件曾超出该次授权清单，合并前请核对最终差异")}</b>
      <ul>{outOfPlanFiles.map(file => <li key={file}><code>{file}</code></li>)}</ul>
    </section>}
    {unverifiedHostOff && <section className="manual-check-summary review-off-notice" aria-label={msg("未配置快速检查提醒")}>
      <b>{msg("当前未启用子任务 AI 验收，且本项目未配置快速检查命令")}</b>
      {onProjectSettings && <button type="button" className="link" onClick={onProjectSettings}>{msg("配置快速检查")}</button>}
      <small>{msg("合并前请查看改动差异与终审结论；你也可以在「设置 → 当前项目」配置快速检查命令，或在「设置 → 验收方式」重新开启子任务 AI 验收。")}</small>
    </section>}
    {!!manualChecks.length && !active && job.status !== 'discarded' && <section className="manual-check-summary" aria-label={msg("待你合入后实机核对")}>
      <b>{msg("待你合入后实机核对（")}{manualChecks.length} {msg("项）")}</b>
      <ul>{manualChecks.map(item => <li key={item.id}>
        <span>{job.subtasks.length > 1 ? `${item.taskTitle} · ${item.title}` : item.title}</span>
        {item.steps && <small> · {item.steps}</small>}
      </li>)}</ul>
      {eligible && <small>{msg("这些项目不影响合并。合并前检查按「设置 → 当前项目」执行。")}</small>}
    </section>}
    {job.status === 'merged' && <MergeSuccess branch={job.baseBranch} count={merged?.mergedFiles.length ?? job.changedFiles?.length}
      outcome={merged ?? job.mergeOutcome}/>}
    {activeBlock && <MergeBlocked result={activeBlock}>{mergeButton}
      {canFixCheck && <button type="button" className="turn-action" disabled={busy || merging.checking}
        onClick={() => onFixMergeCheck!(job, activeBlock)}><Icon name="sparkles" size={14}/>{msg("让 AI 修复")}</button>}
      {onInspectProjectChanges && <button type="button" className="turn-action" onClick={() => onInspectProjectChanges(job)}
        title={activeBlock.blockers.some(g => g.reason === 'staged-changes' || g.reason === 'path-overlap') ? msg('去处理主仓库改动：在改动页的主仓库面板中暂存、取消暂存或储藏，然后重试合并') : undefined}>
        <Icon name="diff" size={14}/>{msg("查看主仓库改动")}</button>}
    </MergeBlocked>}
    <div className="turn-controls">
      {!activeBlock && mergeButton}
      {onModelSettings && notices.some(n => n.setupModels) &&
        <button type="button" className="turn-action" onClick={onModelSettings}><Icon name="gauge" size={14}/>{msg("打开模型设置")}</button>}
      {active && <button className="turn-action danger" disabled={busy} onClick={() => act(() => window.baton.cancel(job.id))}><Icon name="stop" size={13}/>{msg("取消")}</button>}
      {/* A dispatch turn offers these on each task's checklist row; older single-model turns keep them here. */}
      {job.mode !== 'auto' && job.subtasks.map(task => <Fragment key={task.id}>{taskActions(task, job.subtasks.length > 1)}</Fragment>)}
      {onRetry && <button className="turn-action" onClick={onRetry} title={job.mode === 'auto' ? msg('用原问题新开一轮，由主导模型重新规划') : msg('把这个问题重新发一遍')}>
        <Icon name="retry" size={14}/>{job.mode === 'auto' ? msg('重新规划') : msg('重试')}</button>}
      <TurnMenu items={[
        canShowChanges && onShowChanges && { id: 'changes', label: msg('查看改动'), run: onShowChanges },
        eligible && { id: 'merge-full', label: msg('全量检查后合并'), disabled: busy || merging.checking, run: () => void merging.merge({ forceFullCheck: true }) },
        job.subtasks.length > 0 && onShowTasks && { id: 'tasks', label: msg('在进度页查看子任务（') + passed + '/' + job.subtasks.length + msg("）"), run: onShowTasks },
        job.status !== 'queued' && onShowRecords && { id: 'records', label: msg('运行详情'), run: onShowRecords },
        job.status === 'failed' && { id: 'report', label: msg('打开诊断报告'), disabled: busy, run: () => void act(() => window.baton.openRunReport(job.id)) }
      ]}/>
    </div>
  </div>
}

/**
 * The record a person most likely opened 运行详情 for: the task that is working now, else the one that failed.
 * The job's own stream only holds planning and wrap-up, so it is the default only when no task stands out.
 */
export function defaultStream(job: JobInfo): string {
  if (job.mode === 'manual') return chatActivityStream(job)
  const pick = (states: SubtaskInfo['status'][]) => job.subtasks.find(s => states.includes(s.status) && s.attempts.length)?.id
  return pick(['running', 'verifying']) ?? (['failed', 'cancelled'].includes(job.status) ? pick(['failed']) : undefined) ?? job.id
}

function RunDetails({ job, models, strategy }: { job: JobInfo; models: Models | null; strategy?: Strategy }) {
  const [stream, setStream] = useState(() => defaultStream(job))
  const counts = useStepCounts(job.subtasks.length ? [job.id, ...job.subtasks.map(s => s.id)] : [],
    job.status + job.subtasks.map(s => s.status + s.attempts.length).join())
  const count = (id: string) => counts[id] == null ? '' : msg("（") + counts[id] + msg(' 条）')
  const usage = jobUsage(job)
  const ref = job.planRef ?? job.leader ?? job.manual
  const sub = job.subtasks.find(s => s.id === stream)
  const running = sub ? sub.status === 'running' || sub.status === 'verifying' : job.status === 'planning' || job.status === 'running'
  return <>
    <dl className="turn-facts">
      <div><dt>{msg("状态")}</dt><dd>{JOB_STATUS_LABEL[job.status]}</dd></div>
      <div><dt>{msg("本轮权限")}</dt><dd>{turnPermissionLabel(job)}</dd></div>
      {job.permissionSummary && <div><dt>{msg("审批记录")}</dt><dd>{msg("允许")} {job.permissionSummary.allowed} {msg("项 · 拒绝")} {job.permissionSummary.denied} {msg("项")}</dd></div>}
      <div><dt>{msg("项目")}</dt><dd>{job.repoPath}</dd></div>
      {ref && <div><dt>{job.mode === 'manual' ? msg('模型') : msg('主导')}</dt><dd>{modelLabel(models, ref, job.connectionSnapshot)}</dd></div>}
      {job.reportSynthesis && <div><dt>{msg("调查汇总")}</dt><dd>{modelLabel(models, job.reportSynthesis.ref, job.connectionSnapshot)}</dd></div>}
      {job.mode === 'auto' && strategy && <div><dt>{msg("策略")}</dt><dd>{presetText(strategy.id, strategy.name)}</dd></div>}
      {(usage.inputTokens != null || usage.outputTokens != null) && <div><dt>{msg("用量")}</dt><dd>{fmtTokens(usage.inputTokens)} {msg("输入 /")} {fmtTokens(usage.outputTokens)} {msg("输出")}</dd></div>}
      {usage.costUsd != null && <div><dt>{msg("已报告费用")}</dt><dd>${usage.costUsd.toFixed(3)}</dd></div>}
      {job.branch && <div><dt>{msg("分支")}</dt><dd title={job.worktreePath}>{job.branch} → {job.baseBranch}</dd></div>}
    </dl>
    {job.mode === 'auto' && !!job.subtasks.length && job.planSummary && <p className="turn-plan-summary">{job.planSummary}</p>}
    {job.answer && job.failureCode === 'plan-rejected' && job.error && <p className="turn-failure">{job.error}</p>}
    {job.subtasks.length > 0 && <label className="stream-select">{msg("运行记录")} <select value={stream} onChange={e => setStream(e.target.value)}>
      <option value={job.id}>{msg("主导规划与汇总")}{count(job.id)}</option>
      {job.subtasks.map(s => <option value={s.id} key={s.id}>{SUB_STATUS_LABEL[s.status]} · {s.title}{count(s.id)}</option>)}
    </select></label>}
    {job.mode === 'auto' && sub && <section className="turn-routing" aria-label={msg("选人依据")}>
      <b>{msg("合格阶梯")}</b>
      <ol className="turn-rungs">{sub.ladder.map((r,i) => <li key={i}>{modelLabel(models,r,job.connectionSnapshot)}</li>)}</ol>
      <p>{msg("细类：")}{capabilityLabel(sub.capability)} {msg("· 本地有效样本：")}{sub.routing?.samples ?? sub.attempts[0]?.selection?.localSamples ?? msg('未记录')}</p>
      <Attempts task={sub} job={job} models={models}/>
      {sub.stopReason && <p className="tt-stop">{msg("停止原因：")}{sub.stopReason}</p>}
    </section>}
    {job.mode !== 'auto' && sub && <Attempts task={sub} job={job} models={models}/>}
    <LogBox key={stream}><StreamLog id={stream} running={running}/></LogBox>
  </>
}

/**
 * Everything a person opens 运行详情 for, shown on the panel's 记录 page: the facts of the turn, the plan, who was
 * picked and why, every run record, the diagnostic report, and discarding the turn's draft.
 */
export function RunRecords({ job, models, strategies }: { job: JobInfo; models: Models | null; strategies: Strategy[] }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const active = job.status === 'planning' || job.status === 'running' || job.status === 'queued'
  const hasWorkspace = !!job.worktreePath && !['merged', 'discarded', 'answered'].includes(job.status)
  const strategy = job.strategy ?? strategies.find(s => s.id === job.strategyId)
  async function act(fn: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try { await fn() }
    catch (err) { setError(cleanError(err)) }
    finally { setBusy(false) }
  }
  return <div className="run-records">
    {job.status === 'queued' ? <p className="wb-notice" role="status">{msg("这条消息还在排队，开始运行后这里会有记录。")}</p>
      : <RunDetails key={job.id} job={job} models={models} strategy={strategy}/>}
    {error && <p role="alert" className="turn-failure">{error}</p>}
    <div className="run-records-actions">
      <button type="button" className="turn-action" disabled={busy} onClick={() => void act(() => window.baton.openRunReport(job.id))}>{msg("打开诊断报告")}</button>
      {hasWorkspace && !active && <button type="button" className="turn-action danger" disabled={busy} onClick={() =>
        confirm(msg('丢弃这个作业的所有改动？')) && void act(() => window.baton.discard(job.id))}><Icon name="trash" size={13}/>{msg("丢弃")}</button>}
    </div>
  </div>
}

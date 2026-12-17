import { msg, formatLocale } from '../../shared/locale'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { JobInfo, SubtaskInfo, SubtaskStatus } from '../../shared/types'
import { capabilityLabel, metricSourceLabel, costLabel } from '../../shared/legacyCapabilityLabels'
import { needsWorkbenchReview, turnStartedAt } from '../../shared/jobs'
import { actuallyExecuted, attemptSelectionLabel, inferAttemptSelection } from '../../shared/attemptSelection'
import { modelReasoning } from '../../shared/modelReasoning'
import { pendingAcceptanceLabel, taskPendingLabel } from './jobPresentation'
import { sumUsage } from '../../shared/usage'
import { attemptCharge, totalCharge } from '../../shared/dispatchCost'
import { bandFor } from '../../shared/dispatchPresets'
import { ActivityFeed, STEP_ICON, steps, useNow } from './activity'
import { useEvents } from './views'
import { useLatestStep } from './hooks/useStreamSummary'
import { toolVerb, type Step } from '../../shared/streamSummary'
import { AgentAvatar, Icon } from './icons'
import { effortLabel, fmtTokens, JOB_STATUS_LABEL, modelLabel, SUB_STATUS_LABEL, TYPE_LABEL, type Models } from './ui'
import { usePref } from './WorkbenchFiles'
import { dispatchMemberSlots, memberSlot, memberStyle, taskExecutor, type MemberSlots } from './memberIdentity'
import './task-tree.css'

/** run and check pulse; the rest are still. */
export type Tone = 'wait' | 'run' | 'check' | 'warn' | 'ok' | 'bad' | 'off'

const TONE: Record<SubtaskStatus, Tone> = {
  waiting: 'wait', running: 'run', verifying: 'check', passed: 'ok', failed: 'bad', blocked: 'bad', cancelled: 'off'
}
const ACTIVE = new Set<SubtaskStatus>(['running', 'verifying'])
const SETTLED = new Set<SubtaskStatus>(['passed', 'failed', 'cancelled', 'blocked'])
const FAILED = new Set<SubtaskStatus>(['failed', 'cancelled', 'blocked'])

/** A subtask's tone and label, with an acceptance still to be checked taking precedence over its status. */
export function taskState(task: SubtaskInfo): { tone: Tone; label: string } {
  const pending = taskPendingLabel(task)
  return pending ? { tone: 'warn', label: pending } : { tone: TONE[task.status], label: SUB_STATUS_LABEL[task.status] }
}

export const GROUPS: { id: string; label: string; tone: Tone; statuses: SubtaskStatus[] }[] = [
  { id: 'running', get label() { return msg('执行中') }, tone: 'run', statuses: ['running'] },
  { id: 'verifying', get label() { return msg('验收中') }, tone: 'check', statuses: ['verifying'] },
  { id: 'waiting', get label() { return msg('等待') }, tone: 'wait', statuses: ['waiting'] },
  { id: 'passed', get label() { return msg('通过') }, tone: 'ok', statuses: ['passed'] },
  { id: 'failed', get label() { return msg('未通过') }, tone: 'bad', statuses: ['failed', 'blocked', 'cancelled'] }
]

export function StateDot({ tone }: { tone: Tone }) {
  return <i className={'tt-dot ' + tone} aria-hidden="true"/>
}

/** Compact clock for rows: 0:42, 12:05, 1:02:09. */
function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const mm = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0')
  return s >= 3600 ? Math.floor(s / 3600) + ':' + String(mm).padStart(2, '0') + ':' + ss : mm + ':' + ss
}

export function Elapsed({ start, end, live }: { start?: number; end?: number; live: boolean }) {
  const now = useNow(live)
  if (!start || (!live && !end)) return null
  return <span className={'tt-time' + (live ? ' live' : '')} title={(live ? msg('已运行，') : msg('用时，')) + new Date(start).toLocaleTimeString(formatLocale()) + msg(' 开始')}>
    {clock((live ? now : end!) - start)}</span>
}

function tries(task: SubtaskInfo) {
  return task.attempts.filter(actuallyExecuted)
}

/** The executor that actually ran, or the first rung while the task waits. */
export function TaskOwner({ task, job, models, slots }: { task: SubtaskInfo; job: JobInfo; models: Models | null; slots?: MemberSlots }) {
  const attempt = tries(task).at(-1)
  const ref = attempt?.ref ?? task.ladder[0]
  if (!ref) return <span className="wb-owner">{task.status === 'failed' ? msg('未派出') : msg('待派单')}</span>
  const slot = memberSlot(slots, ref)
  const option = models?.[ref.agent]?.find(m => m.id === ref.model)
  const reasoning = modelReasoning(option ?? { id: ref.model, label: ref.model }, ref.agent === 'codex' ? 'codex-cli' : undefined)
  const label = modelLabel(models, ref, job.connectionSnapshot)
  return <span className={'wb-owner' + (slot ? ' member' : '')} style={memberStyle(slot)}>
    <AgentAvatar agent={ref.agent} models={models} snapshot={job.connectionSnapshot} size={15}/>
    <span>{job.dispatchSoul && task.assignedModel && ref.agent===task.assignedModel.agent && ref.model===task.assignedModel.model ? msg('队长点名：') : !attempt && msg('预计 · ')}{label}{!label.includes(' · ') && ' · ' + (reasoning ? effortLabel(reasoning.effort) : option ? msg('连接默认') : msg('推理档未记录'))}</span>
  </span>
}

/** The newest thing a stream did, on one line: what DSH-style sidebars call the live line. */
export function LiveLine({ id }: { id: string }) {
  return typeof window !== 'undefined' && typeof window.baton?.getStreamSummary === 'function' ? <SummaryLiveLine id={id}/> : <LegacyLiveLine id={id}/>
}

function SummaryLiveLine({ id }: { id: string }) {
  return <LiveStep step={useLatestStep(id)}/>
}

function LegacyLiveLine({ id }: { id: string }) {
  return <LiveStep step={steps(useEvents(id)).at(-1)}/>
}

function LiveStep({ step }: { step?: Step }) {
  const text = step?.text.split('\n').find(line => line.trim())?.trim()
  return <span className={'tt-live ' + (step?.kind ?? 'wait')} aria-live="polite">
    <Icon name={step ? STEP_ICON[step.kind] : 'clock'} size={12}/>
    {step ? <>{step.verb && <b>{toolVerb(step.verb)}</b>}<span className={step.kind === 'tool' ? 'mono' : undefined}>{text}</span></>
      : <span>{msg("等待模型响应…")}</span>}
  </span>
}

function pickText(task: SubtaskInfo): string | undefined {
  const choice = task.routing, pick = task.capabilityPick
  if (!choice && !task.capability) return
  const parts = task.capability ? [capabilityLabel(task.capability)] : []
  if (choice) {
    parts.push(({local:msg('本地实测 · ') + choice.samples + msg(' 次有效尝试'),quota:msg('额度偏低或不可用，已分流'),explore:msg('低风险探索'),
      benchmark:msg('按公开榜单派单'),strategy:msg('按策略顺序派单')})[choice.source])
    if (choice.expectedUsdPerPass !== undefined) parts.push(msg('预计每通过一项 US$') + Number(choice.expectedUsdPerPass.toPrecision(4)))
  }
  if (pick) parts.push(msg('首选 ') + effortLabel(pick.metric.effort === 'default' ? undefined : pick.metric.effort) + ' · ' +
    metricSourceLabel(pick.metric) + ' ' + Number(pick.metric.score.toFixed(2)) + msg(' 分 · ') + costLabel(pick.metric))
  else if (!choice) parts.push(msg('按策略顺序派单'))
  return parts.join(' · ')
}

/** Tokens and cost reported by every attempt and review of a subtask, on one line. */
function taskStats(task: SubtaskInfo, job: JobInfo): string[] {
  const usage = sumUsage([task.reassessment?.usage,...task.attempts.flatMap(a => [a.usage, a.reviewUsage,a.expertDiagnosis?.usage])])
  const costs = task.attempts.filter(a => a.result !== 'skipped' && (a.execFinishedAt !== undefined || a.usage)).map(a => attemptCharge(a,job.strategy?.reviewer))
  const charge = totalCharge(costs)
  return [
    usage?.inputTokens != null && msg('输入 ') + fmtTokens(usage.inputTokens),
    usage?.outputTokens != null && msg('输出 ') + fmtTokens(usage.outputTokens),
    costs.length > 0 && (charge.usd !== undefined ? 'API US$' + Number(charge.usd.toPrecision(4)) :
      ({subscription:msg('订阅额度'),local:msg('本地推理'),mixed:msg('混合计费'),unknown:msg('费用未知'),api:msg('费用未知')})[charge.kind])
  ].filter((part): part is string => !!part)
}

/** How a retried subtask got its newest executor: escalated, retried by the same model, or handed down. */
function ChoiceChip({ task, job, models }: { task: SubtaskInfo; job: JobInfo; models: Models | null }) {
  const last = tries(task).at(-1)
  const selection = last && last.n > 1 ? inferAttemptSelection(job, task, last, models) : undefined
  if (!last || !selection) return null
  return <span className={'tt-choice ' + selection.transition} title={selection.reason}>
    {selection.transition === 'escalate' && '↑ '}{attemptSelectionLabel(selection)} {msg("· 第")} {last.n} {msg("次")}</span>
}

function DifficultyMeter({ level }: { level: number }) {
  return <span className="diff-meter" data-level={level} title={msg("难度 {0}/5", level)} aria-label={msg("难度 {0}/5", level)}>
    {[1, 2, 3, 4, 5].map(i => <i key={i} className={i <= level ? 'on' : ''}/>)}</span>
}

/** A prerequisite with its place in the plan, counted from 1. */
interface Prerequisite { task: SubtaskInfo; n: number }

/** What holds a subtask back: unfinished prerequisites while it waits, failed ones once it is blocked. */
export function prerequisites(task: SubtaskInfo, job: JobInfo): Prerequisite[] {
  if (task.status !== 'waiting' && task.status !== 'blocked') return []
  const place = new Map(job.subtasks.map((s, i) => [s.key, i]))
  return task.dependsOn.flatMap(key => {
    const i = place.get(key)
    if (i === undefined) return []
    const dep = job.subtasks[i]
    return (task.status === 'waiting' ? dep.status !== 'passed' : FAILED.has(dep.status)) ? [{ task: dep, n: i + 1 }] : []
  })
}

/**
 * Jumps to the prerequisites a subtask waits on or failed with. They sit beside the row, never inside it:
 * the row itself is a button, and a button cannot hold another.
 */
function Blockers({ task, job, onReveal }: { task: SubtaskInfo; job: JobInfo; onReveal: (id: string) => void }) {
  const list = prerequisites(task, job)
  if (!list.length) return null
  const waiting = task.status === 'waiting'
  const verb = waiting ? msg('等待前置') : msg('前置失败')
  return <div className="tt-blockers" role="group" aria-label={verb + msg('任务')}>{list.map(p =>
    <button key={p.task.id} type="button" className={'tt-blocker ' + (waiting ? 'wait' : 'bad')} title={msg('跳到 #') + p.n + msg("「") + p.task.title + msg("」")}
      onClick={() => onReveal(p.task.id)}><Icon name="route" size={11}/>{verb + ' #' + p.n + ' ' + p.task.title}</button>)}
  </div>
}

export function TaskRow({ task, job, models, wide, selected, open, n, slots, focused, onClick }: {
  task: SubtaskInfo; job: JobInfo; models: Models | null; wide?: boolean; selected?: boolean; open?: boolean
  /** Place in the plan, counted from 1. */
  n?: number; slots?: MemberSlots; focused?: boolean; onClick: () => void
}) {
  const { tone, label } = taskState(task)
  const active = ACTIVE.has(task.status)
  const runs = tries(task)
  const stats = taskStats(task, job)
  const titles = new Map(job.subtasks.map(s => [s.key, s.title]))
  const band = bandFor(task.type, task.difficulty)
  const review = task.type !== 'inspect' && (band === 'hard' || band === 'design') && (job.reviewMode === 'cross' || job.reviewMode === 'dual')
  const pick = pickText(task)
  const slot = memberSlot(slots, taskExecutor(task))
  return <button type="button" className={'tt-row ' + tone + (SETTLED.has(task.status) ? ' settled' : '') + (selected ? ' on' : '') + (wide ? ' wide' : '') + (slot ? ' member' : '')}
    style={memberStyle(slot)} data-subtask-id={task.id} data-focused={focused || undefined} aria-pressed={selected} aria-expanded={open} onClick={onClick} title={pick}>
    <StateDot tone={tone}/>
    <span className="tt-body">
      <span className="tt-head">{n !== undefined && <span className="tt-num">#{n}</span>}<b className="tt-title">{task.title}</b><span className="tt-chip">{TYPE_LABEL[task.type]}</span>
        {review && <span className="tt-chip accent">{job.reviewMode === 'dual' ? msg('双审') : msg('交叉审查')}</span>}</span>
      <span className="tt-meta">
        <span className={'tt-state ' + tone}>{label}</span>
        <DifficultyMeter level={task.difficulty}/>
        <ChoiceChip task={task} job={job} models={models}/>
        {task.status === 'waiting' && task.dependsOn.length > 0 && <span>{msg('依赖 ') + task.dependsOn.map(k => titles.get(k) ?? k).join(msg("、"))}</span>}
        {task.status === 'blocked' && <span className="bad-text">{msg("前置任务失败")}</span>}
        {task.capability && <span className="tt-cap">{capabilityLabel(task.capability)}</span>}
      </span>
      <TaskOwner task={task} job={job} models={models} slots={slots}/>
      {active && <LiveLine id={task.id}/>}
      {stats.length > 0 && <small className="tt-stats" title={msg("本子任务所有尝试和验收已报告的用量与费用")}>{stats.join(' · ')}</small>}
    </span>
    <span className="tt-side">
      <Elapsed start={runs[0]?.startedAt} end={runs.at(-1)?.finishedAt} live={active}/>
      {open !== undefined && <Icon name="chevron" size={12} className="tt-caret"/>}
    </span>
  </button>
}

/** What the leader is doing for this round: planning, waiting on its subtasks, summarizing or reviewing. */
function leadPhase(job: JobInfo): { label: string; tone: Tone; live: boolean } {
  const n = job.subtasks.length
  switch (job.status) {
    case 'queued': return { label: msg('排队中'), tone: 'wait', live: false }
    case 'planning': return { label: job.mode === 'manual' ? msg('准备中') : msg('正在规划'), tone: 'run', live: true }
    case 'running':
      if (job.reportSynthesis && !job.reportSynthesis.finishedAt) return { label: msg('正在汇总调查结果'), tone: 'run', live: true }
      if (n && job.subtasks.every(s => SETTLED.has(s.status))) return { label: msg('正在汇总与终审'), tone: 'run', live: true }
      return { label: job.mode === 'manual' ? msg('执行中') : msg('已派出 ') + n + msg(' 个子任务'), tone: 'wait', live: false }
  }
  if (needsWorkbenchReview(job)) return { label: msg('工作台待验证'), tone:'warn', live:false }
  const review = job.finalReview
  if (review?.stale) return { label: msg('原终审已过期'), tone: 'warn', live: false }
  if (review?.verdict === 'pass') return { label: msg('终审通过'), tone: 'ok', live: false }
  if (review?.verdict === 'concerns') return { label: msg('终审提出 ') + review.issues.length + msg(' 个问题'), tone: 'warn', live: false }
  const tone: Tone = job.status === 'failed' ? 'bad' : job.status === 'cancelled' || job.status === 'discarded' ? 'off' : 'ok'
  return { label: JOB_STATUS_LABEL[job.status], tone, live: false }
}

function LeadRow({ job, models, slots, board }: { job: JobInfo; models: Models | null; slots?: MemberSlots; board?: boolean }) {
  const phase = leadPhase(job)
  const ref = job.planRef ?? job.leader ?? job.manual
  const slot = memberSlot(slots, ref)
  return <div className={'tt-row lead ' + phase.tone + (slot ? ' member' : '') + (board ? ' board' : '')} style={memberStyle(slot)}>
    <StateDot tone={phase.tone}/>
    <span className="tt-body">
      <span className="tt-head"><b className="tt-title">{job.mode === 'manual' ? msg('所选模型') : msg('主导')}</b>
        <span className={'tt-state ' + phase.tone}>{phase.label}</span></span>
      {ref && <span className={'wb-owner' + (slot ? ' member' : '')} style={memberStyle(slot)}>
        <AgentAvatar agent={ref.agent} models={models} snapshot={job.connectionSnapshot} size={15}/>
        <span>{modelLabel(models, ref, job.connectionSnapshot)}</span></span>}
      {phase.live && <LiveLine id={job.id}/>}
    </span>
    <span className="tt-side"><Elapsed start={turnStartedAt(job)} end={job.finishedAt} live={job.status === 'planning' || job.status === 'running'}/></span>
  </div>
}

const RESULT: Record<string, { mark: string; tone: Tone; label: string }> = {
  passed: { mark: '✓', tone: 'ok', get label() { return msg('通过') } }, failed: { mark: '✗', tone: 'bad', get label() { return msg('未通过') } },
  error: { mark: '✗', tone: 'bad', get label() { return msg('出错') } }, cancelled: { mark: '–', tone: 'off', get label() { return msg('已取消') } },
  skipped: { mark:'–', tone:'off', get label() { return msg('跳过') } }
}

export function Attempts({ task, job, models, slots }: { task: SubtaskInfo; job: JobInfo; models: Models | null; slots?: MemberSlots }) {
  if (!task.attempts.length) return null
  return <ol className="tt-attempts" aria-label={msg("尝试记录")}>{task.attempts.map(a => {
    const pending = pendingAcceptanceLabel(a)
    const r = pending ? {mark:'◷',tone:'warn',label:pending} : a.result ? RESULT[a.result] : { mark: '●', tone: 'run' as Tone, label: msg('进行中') }
    const selection = inferAttemptSelection(job,task,a,models)
    const rejected = a.reviews?.some(v => !v.pass)
    const slot = memberSlot(slots, a.ref)
    return <li key={a.n} className={r.tone}>
      <span className="tt-attempt-head"><b>{r.mark} {msg("第 {0} 次", a.n)}</b>
        <AgentAvatar agent={a.ref.agent} models={models} snapshot={job.connectionSnapshot} size={14}/>
        {slot && <i className="member-dot" style={memberStyle(slot)} aria-hidden="true"/>}
        <span>{modelLabel(models, a.ref, job.connectionSnapshot)}</span><small>{r.label}</small>
        {a.failureCode === 'check-timeout' && <small>{msg("快速检查超时")}</small>}
        {a.failureCode === 'check-failed' && <small className="tt-check-failed">{msg("宿主检查失败")}</small>}</span>
      {job.mode === 'auto' && actuallyExecuted(a) && <p className="tt-selection"><b>{attemptSelectionLabel(selection)}</b> {msg("· 选人依据：")}{selection.reason}</p>}
      {a.permissionNote && <p className="tt-selection"><b>{msg("权限说明")}</b> · {a.permissionNote}</p>}
      {!!a.outOfPlanFiles?.length && <div className="permission-outside"><b>{msg("计划外文件")}</b>
        <ul>{a.outOfPlanFiles.map(file => <li key={file}><code>{file}</code></li>)}</ul></div>}
      {a.manualApproval && a.manualApproval.revision === a.candidateRevision && <p className="tt-selection"><b>{msg("人工放行集成")}</b> {msg("· 已认可代码并跳过待实测评审门（待实机核对")} {a.manualApproval.pendingItems.length} {msg("项，原评审记录已保留）")}</p>}
      {a.reviews?.map((v, i) => <p key={i} className={'tt-review ' + (v.pass ? 'ok' : v.error ? 'warn' : 'bad')}>
        <b>{v.pass ? '✓' : v.error ? '◷' : '✗'} {modelLabel(models, v.ref, job.connectionSnapshot)}</b>
        {v.quota && msg('额度问题 · ')}{v.error ?? (v.feedback || (v.pass ? msg('通过') : msg('未通过')))}</p>)}
      {a.feedback && a.result !== 'passed' && !rejected && <p className="tt-review bad">{a.quota ? msg('额度问题 · ') : ''}{a.feedback}</p>}
    </li>
  })}</ol>
}

function TaskDetail({ task, job, models, slots, inspectLink = true, onInspect }: {
  task: SubtaskInfo; job: JobInfo; models: Models | null; slots?: MemberSlots; inspectLink?: boolean; onInspect: (id: string) => void
}) {
  const started = tries(task).length > 0
  const latest=task.attempts.at(-1)
  return <div className="tt-detail">
    {job.dispatchSoul && task.assignedModel && <div className="soul-detail">{msg("队长点名：")}{modelLabel(models,task.assignedModel,job.connectionSnapshot)}{task.assignReason && msg("（")+task.assignReason+msg("）")}
      {task.foldedStepCount && <div>{msg("轻活直通已合并")} {task.foldedStepCount} {msg("步")}</div>}
      {latest?.scopeChecked && <div>{msg("越界检查通过")}</div>}
      {(latest?.handoffPointer || latest?.altarTag) && <pre>{latest.handoffPointer ?? latest.altarTag}</pre>}
    </div>}
    {started ? <ActivityFeed id={task.id}/> : !task.stopReason && <p className="activity-wait">{task.status === 'blocked' ? msg('前置任务失败，这项没有开始。') : msg('尚未开始。')}</p>}
    <Attempts task={task} job={job} models={models} slots={slots}/>
    {task.stopReason && <p className="tt-stop">{msg("停止原因：")}{task.stopReason}</p>}
    {task.findings && <details className="tt-more"><summary>{msg("调查结果")}</summary><p>{task.findings}</p></details>}
    {(task.prompt || task.acceptance) && <details className="tt-more"><summary>{msg("任务说明与验收标准")}</summary>
      {task.prompt && <p>{task.prompt}</p>}
      {task.acceptance && <><b>{msg("验收标准")}</b><p>{task.acceptance}</p></>}
    </details>}
    {inspectLink && task.type !== 'inspect' && started && <button type="button" className="tt-link" onClick={() => onInspect(task.id)}>
      <Icon name="diff" size={13}/>{msg("查看这项的改动")}</button>}
  </div>
}

export function TaskCounts({ job, extra }: { job: JobInfo; extra?: ReactNode }) {
  const n = job.subtasks.length
  if (!n) return null
  const groups = GROUPS.map(g => ({ ...g, count: job.subtasks.filter(s => g.statuses.includes(s.status) && !taskPendingLabel(s)).length })).filter(g => g.count)
  const pending = job.subtasks.filter(taskPendingLabel).length
  if (pending) groups.push({id:'pending',label:msg('待验证'),tone:'warn',statuses:[],count:pending})
  return <div className="tt-summary">
    <div className="tt-bar" aria-hidden="true">{groups.map(g => <i key={g.id} className={g.tone} style={{ width: 100 * g.count / n + '%' }}/>)}</div>
    <div className="tt-counts">{groups.map(g => <span key={g.id}><StateDot tone={g.tone}/>{g.label + ' ' + g.count}</span>)}{extra}</div>
  </div>
}

/** One line on how a finished subtask ended: what it found, or why it stopped. */
function outcome(task: SubtaskInfo): string | undefined {
  const first = (text?: string) => text?.split('\n').find(line => line.trim())?.trim()
  if (task.status === 'passed') return first(task.findings) ?? msg('已通过验收')
  if (!FAILED.has(task.status)) return
  return first(task.stopReason) ?? first(task.attempts.findLast(a => a.feedback)?.feedback)
    ?? (task.status === 'blocked' ? msg('前置任务失败，这项没有开始。') : task.status === 'cancelled' ? msg('已取消') : undefined)
}

/** A subtask on the parallel board: everything the tree row says, laid out to watch several at once. */
function TaskCard({ task, n, job, models, slots, open, focused, onToggle, onInspect, onReveal }: {
  task: SubtaskInfo; n: number; job: JobInfo; models: Models | null; slots: MemberSlots; open: boolean; focused: boolean
  onToggle: () => void; onInspect: (id: string) => void; onReveal: (id: string) => void
}) {
  const { tone, label } = taskState(task)
  const active = ACTIVE.has(task.status), settled = SETTLED.has(task.status)
  const runs = tries(task)
  const stats = taskStats(task, job)
  const slot = memberSlot(slots, taskExecutor(task))
  const ended = settled ? outcome(task) : undefined
  return <article className={'tt-card' + (settled ? ' settled' : '') + (open ? ' open' : '') + (slot ? ' member' : '')}
    style={memberStyle(slot)} data-tone={tone} data-subtask-id={task.id} data-focused={focused || undefined} tabIndex={-1} aria-label={'#' + n + ' ' + task.title}>
    <div className="tt-card-head">
      <span className="tt-num">#{n}</span><StateDot tone={tone}/><b className="tt-title" title={task.title}>{task.title}</b>
      <span className={'tt-state ' + tone}>{label}</span>
      <Elapsed start={runs[0]?.startedAt} end={runs.at(-1)?.finishedAt} live={active}/>
    </div>
    <TaskOwner task={task} job={job} models={models} slots={slots}/>
    <div className="tt-meta"><span className="tt-chip">{TYPE_LABEL[task.type]}</span><DifficultyMeter level={task.difficulty}/>
      <ChoiceChip task={task} job={job} models={models}/></div>
    {active && <LiveLine id={task.id}/>}
    <Blockers task={task} job={job} onReveal={onReveal}/>
    {ended && <p className={'tt-card-outcome ' + tone} title={ended}>{ended}</p>}
    <div className="tt-card-foot">
      {stats.length > 0 && <small className="tt-stats" title={msg("本子任务所有尝试和验收已报告的用量与费用")}>{stats.join(' · ')}</small>}
      <span className="tt-card-actions">
        <button type="button" className="tt-ghost" aria-expanded={open} aria-label={msg('详情：#') + n + ' ' + task.title} onClick={onToggle}>{msg("详情")}<Icon name="chevron" size={11} className="tt-caret"/></button>
        {task.type !== 'inspect' && runs.length > 0 && <button type="button" className="tt-ghost" aria-label={msg('查看改动：#') + n + ' ' + task.title}
          onClick={() => onInspect(task.id)}><Icon name="diff" size={12}/>{msg("查看改动")}</button>}
      </span>
    </div>
    {open && <TaskDetail task={task} job={job} models={models} slots={slots} inspectLink={false} onInspect={onInspect}/>}
  </article>
}

/** Working cards first, then those waiting, then the finished ones, each group in plan order. */
const BOARD_RANK: Record<SubtaskStatus, number> = { running: 0, verifying: 0, waiting: 1, passed: 2, failed: 2, blocked: 2, cancelled: 2 }

export type TaskFocus = { subtaskId: string; nonce: number }

/**
 * The sidebar's task page: the leader as root, every subtask on a thread beneath it with its executor
 * and, while it runs, the latest thing it did. Rows open to the recent activity. With two or more subtasks
 * the page can also lay them out as cards, to watch parallel work side by side.
 */
export function TaskTree({ job, turns, models, onInspect, onJump, focus, onFocusHandled }: {
  job: JobInfo; turns: JobInfo[]; models: Models | null; onInspect: (id: string) => void; onJump: (job: JobInfo) => void
  /** A subtask to open, scroll to and highlight, asked for from outside (the plan bar over the composer). */
  focus?: TaskFocus; onFocusHandled?: () => void
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [unfold, setUnfold] = useState(false)
  const [view, setView] = usePref<'tree' | 'board'>('baton.tasks.view', 'tree')
  const [flash, setFlash] = useState<{ id: string; nonce: number }>()
  const root = useRef<HTMLDivElement>(null)
  const slots = useMemo(() => dispatchMemberSlots(job), [job])
  const numbers = new Map(job.subtasks.map((s, i) => [s.id, i + 1]))
  const board = view === 'board' && job.subtasks.length >= 2
  const live = job.status === 'planning' || job.status === 'running'
  const settled = job.subtasks.filter(s => SETTLED.has(s.status))
  // While work is still going on, finished rows fold away so the live ones stay in view.
  const folded = live && !unfold && settled.length >= 3 && settled.length < job.subtasks.length
  const shown = folded ? job.subtasks.filter(s => !SETTLED.has(s.status)) : job.subtasks
  const others = turns.filter(t => t.id !== job.id && t.subtasks.length > 0)
  function toggle(id: string) {
    setOpen(prev => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }
  /** Bring one subtask into view: out of the folded rows if need be, opened, scrolled to and briefly highlighted. */
  function reveal(id: string) {
    const target = job.subtasks.find(s => s.id === id)
    if (!target) return
    if (SETTLED.has(target.status)) setUnfold(true)
    setOpen(prev => prev.has(id) ? prev : new Set(prev).add(id))
    setFlash({ id, nonce: Date.now() })
  }
  useEffect(() => {
    if (!focus) return
    reveal(focus.subtaskId)
    onFocusHandled?.()
  }, [focus?.nonce])
  useEffect(() => {
    if (!flash) return
    const el = [...root.current?.querySelectorAll<HTMLElement>('[data-subtask-id]') ?? []].find(e => e.dataset.subtaskId === flash.id)
    const still = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el?.scrollIntoView?.({ block: 'nearest', behavior: still ? 'auto' : 'smooth' })
    el?.focus({ preventScroll: true })
    const timer = setTimeout(() => setFlash(undefined), 1600)
    return () => clearTimeout(timer)
  }, [flash])
  const allOpen = job.subtasks.length > 0 && job.subtasks.every(s => open.has(s.id))
  const ordered = board ? [...job.subtasks].sort((a, b) => BOARD_RANK[a.status] - BOARD_RANK[b.status]) : []
  return <div className="tt" ref={root}>
    <TaskCounts job={job} extra={job.subtasks.length > 1 && <>
      <div className="tt-seg" role="group" aria-label={msg("进度视图")}>
        <button type="button" aria-pressed={!board} onClick={() => setView('tree')}>{msg("树状")}</button>
        <button type="button" aria-pressed={board} onClick={() => setView('board')}>{msg("并行看板")}</button>
      </div>
      <button type="button" className="tt-ghost"
        onClick={() => setOpen(allOpen ? new Set() : new Set(job.subtasks.map(s => s.id)))}>{allOpen ? msg('全部收起') : msg('全部展开')}</button></>}/>
    {board ? <section className="tt-board" role="region" aria-label={msg("并行执行看板")}>
      <LeadRow job={job} models={models} slots={slots} board/>
      <ul className="tt-cards">{ordered.map(task => <li key={task.id}>
        <TaskCard task={task} n={numbers.get(task.id)!} job={job} models={models} slots={slots} open={open.has(task.id)}
          focused={flash?.id === task.id} onToggle={() => toggle(task.id)} onInspect={onInspect} onReveal={reveal}/>
      </li>)}</ul>
    </section> : <ul className="tt-tree" aria-label={msg("本轮的主导与子任务")}>
      <li>
        <LeadRow job={job} models={models} slots={slots}/>
        {job.subtasks.length > 0 && <ul className="tt-kids">
          {folded && <li><button type="button" className="tt-fold-row" onClick={() => setUnfold(true)}
            title={settled.map(s => s.title).join('\n')}>
            <Icon name="check" size={12}/>{msg('已结束 ') + settled.length + msg(' 项')}<span>{settled.map(s => s.title).join(' · ')}</span></button></li>}
          {shown.map(task => <li key={task.id}>
            <TaskRow task={task} job={job} models={models} n={numbers.get(task.id)} slots={slots} focused={flash?.id === task.id}
              open={open.has(task.id)} onClick={() => toggle(task.id)}/>
            <Blockers task={task} job={job} onReveal={reveal}/>
            {open.has(task.id) && <TaskDetail task={task} job={job} models={models} slots={slots} onInspect={onInspect}/>}
          </li>)}
        </ul>}
      </li>
    </ul>}
    {!job.subtasks.length && !live && <>
      <p className="wb-notice" role="status">{job.status === 'queued' ? msg('排队中，前一条消息处理完后开始。')
        : job.mode === 'consensus' ? msg('讨论没有子任务，各方意见在对话中查看。')
        : job.mode === 'auto' && job.status === 'answered' ? msg('这一轮由主导直接回答，没有派出子任务。') : msg('本轮没有子任务。')}</p>
      {others.length > 0 && <div className="tt-others"><span>{msg("有子任务的轮次")}</span>
        {others.slice(-5).reverse().map(t => <button key={t.id} type="button" onClick={() => onJump(t)} title={t.title}>
          <b>{msg('第 {0} 轮', turns.indexOf(t) + 1)}</b><span>{t.title}</span><small>{t.subtasks.length} {msg("项")}</small></button>)}
      </div>}
    </>}
    {!job.subtasks.length && job.status === 'planning' && <p className="wb-notice" role="status">{msg("拆好子任务后会挂在主导下面。")}</p>}
  </div>
}

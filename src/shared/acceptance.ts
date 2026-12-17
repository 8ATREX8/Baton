import { msg } from './locale'
import type { Attempt, JobInfo, ManualApprovalItem, ReviewRecord, SubtaskInfo, WorkbenchReviewWave } from './types'
import { archivedOutcomes } from './acceptanceArchives'
import { interruptedFallback } from './attemptSelection'
import { stripAnsi } from './checkDiagnostics'

export type OutcomeVerifyBy = 'auto' | 'manual'
export interface OutcomeSpec {
  key: string
  title: string
  steps: string
  rejectWhen: string
  protocols: string[]
  requiresHostCheck?: boolean
  verifyBy?: OutcomeVerifyBy
  sharedPaths?: string[]
}
export type OutcomeStatus = 'passed' | 'rejected' | 'unverified' | 'host-pending' | 'interrupted'
export interface OutcomeRecord extends OutcomeSpec {
  status: OutcomeStatus
  evidence: string
  revision: string
  delivery: string
}
export const outcomeLabels: Record<OutcomeStatus,string> = {
  get passed() { return msg('已通过') }, get rejected() { return msg('退回修复') }, get unverified() { return msg('待验证') }, get 'host-pending'() { return msg('待宿主验证') }, get interrupted() { return msg('调用未完成') }
}

export function outcomeVerifyBy(spec: Pick<OutcomeSpec, 'verifyBy'>): OutcomeVerifyBy {
  return spec.verifyBy === 'manual' ? 'manual' : 'auto'
}
export function isManualOutcome(spec: Pick<OutcomeSpec, 'verifyBy'>): boolean {
  return spec.verifyBy === 'manual'
}
export function isManuallyApproved(attempt?: Attempt): boolean {
  return !!attempt?.candidateRevision && attempt.manualApproval?.revision === attempt.candidateRevision
}
export function outcomeSatisfied(row: Pick<OutcomeRecord, 'status' | 'verifyBy'>): boolean {
  return row.status === 'passed' || (isManualOutcome(row) && (row.status === 'unverified' || row.status === 'host-pending'))
}

function text(value: unknown): value is string { return typeof value === 'string' && !!value.trim() }
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(text) }
function object(value: unknown): value is Record<string,unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readOutcomeSpecs(raw: unknown): OutcomeSpec[] {
  if (!Array.isArray(raw)) throw new Error(msg('分项验收标准必须是数组'))
  const seen = new Set<string>()
  return raw.map(row => {
    if (!object(row) || !text(row.key) || !/^[a-z0-9_-]{1,48}$/.test(row.key) || seen.has(row.key) ||
        !text(row.title) || !text(row.steps) || !text(row.rejectWhen) || !strings(row.protocols) ||
        (row.requiresHostCheck !== undefined && typeof row.requiresHostCheck !== 'boolean')) throw new Error(msg('分项验收标准缺失或标识重复'))
    if (row.verifyBy !== undefined && row.verifyBy !== 'auto' && row.verifyBy !== 'manual') {
      throw new Error(msg('分项验收方式必须为 auto 或 manual'))
    }
    seen.add(row.key)
    const paths = row.sharedPaths ?? []
    if (!strings(paths) || paths.some(p => p.startsWith('/') || p.includes('\\') || /[:*?]/.test(p) ||
      p.split('/').some(part => !part || part === '..' || part === '.'))) throw new Error(msg('共享依赖须为仓库内文件或目录'))
    return {key:row.key,title:row.title.trim(),steps:row.steps.trim(),rejectWhen:row.rejectWhen.trim(),protocols:[...new Set(row.protocols)],
      ...(row.requiresHostCheck === true && {requiresHostCheck:true}),
      ...(row.verifyBy !== undefined && {verifyBy:row.verifyBy}),
      ...(paths.length && {sharedPaths:[...new Set(paths)]})}
  })
}

/** A change to a declared shared dependency must demonstrate the affected promise on its own commit. */
export function impactedOutcomes(job: JobInfo, current: SubtaskInfo, changedPaths: string[]): OutcomeSpec[] {
  // Descendants cannot be required to deliver before their prerequisite is integrated.
  const excluded = new Set([current.key])
  for (const key of excluded) {
    for (const task of job.subtasks) {
      if (task.dependsOn.includes(key)) excluded.add(task.key)
    }
  }
  return job.subtasks.filter(t => !excluded.has(t.key)).flatMap(task => {
    const previous = task.attempts.findLast(a => a.phase === 'integrated')
    if (task.status !== 'passed' && !previous) return []
    const overlap = previous?.acceptancePaths?.some(p => changedPaths.includes(p))
    return (task.outcomes ?? []).filter(spec => overlap || spec.sharedPaths?.some(path =>
      changedPaths.some(changed => changed === path || changed.startsWith(path + '/'))))
      .map(spec => ({...spec,key:task.key + '/' + spec.key,title:task.title + ' · ' + spec.title}))
  })
}

/** The host supplies the scope, commit and dependency owner. A missing or untested path never earns a pass. */
export function readOutcomeEvidence(task: SubtaskInfo, revision: string, raw: unknown): OutcomeRecord[] {
  const specs = task.outcomes ?? []
  if (!Array.isArray(raw) || raw.length !== specs.length) throw new Error(msg('验收意见未逐项提供证据'))
  return specs.map(spec => {
    const rows = raw.filter(row => object(row) && row.key === spec.key)
    const row = rows[0]
    if (rows.length !== 1 || !text(row.evidence) || !strings(row.protocols) ||
      !['passed','rejected','unverified','host-pending'].includes(row.status)) throw new Error(msg('验收证据不完整：') + spec.title)
    const covered = [...new Set<string>(row.protocols)]
    const missing = spec.protocols.filter(p => !covered.includes(p))
    const incomplete = row.status === 'passed' && missing.length > 0
    return {...spec, revision, delivery:task.key, protocols:covered,
      status:incomplete ? 'unverified' : row.status,
      evidence:row.evidence.trim() + (incomplete ? msg(' · 待验证：') + missing.join(msg("、")) : '')}
  })
}

export function checkedVote(task: SubtaskInfo, revision: string, vote: {pass:boolean; feedback:string; blockedByEnvironment?:boolean; outcomes?:unknown; followUps?:unknown}, checkedRevision?:string) {
  const outcomes = readOutcomeEvidence(task,revision,vote.outcomes)
  const separate = strings(vote.followUps) && vote.followUps.length ? {followUps:[...new Set(vote.followUps)]} : {}
  for (const row of outcomes) {
    if (row.requiresHostCheck && row.status === 'passed' && checkedRevision !== revision) {
      row.status = 'host-pending'
      row.evidence += msg(' · 尚无本候选的宿主检查记录')
    }
  }
  const defects = outcomes.filter(r => r.status === 'rejected')
  const waiting = outcomes.filter(r => !outcomeSatisfied(r))
  const manualPending = outcomes.filter(r => isManualOutcome(r) && (r.status === 'unverified' || r.status === 'host-pending'))
  if (defects.length) return {outcomes,...separate,pass:false,feedback:defects.map(r => r.title + ' · ' + r.evidence).join('\n')}
  if (waiting.length || (!manualPending.length && (!vote.pass || vote.blockedByEnvironment))) {
    return {outcomes,...separate,pass:false,feedback:'',...(vote.blockedByEnvironment && {blockedByEnvironment:true}),
      error:waiting.map(r => r.title + ' · ' + r.evidence).join('\n') || vote.feedback || msg('缺少分项验收依据')}
  }
  return {outcomes,...separate,pass:true,feedback:vote.feedback}
}

/** An older report is evidence for rechecking, not a signed result for each planned outcome. */
export function inspectionOutcomes(task: SubtaskInfo): OutcomeRecord[] {
  const a = task.attempts.at(-1)
  const specs = task.outcomes ?? []
  return specs.map(spec => {
    const saved = a?.inspectionOutcomes?.find(row => row.key === spec.key && row.revision === a.baseRevision)
    if (saved) return saved
    return {...spec, delivery:task.key, revision:a?.baseRevision ?? '', protocols:[],
      status:spec.requiresHostCheck ? 'host-pending' : a?.quota ? 'interrupted' : 'unverified',
      evidence:task.stopReason || a?.feedback || (task.findings ? msg('原调查报告已保存，尚缺逐项验证。\n') + task.findings : msg('尚无此项调查证据'))}
  })
}

export function pendingInspectionSnapshot(task: SubtaskInfo) {
  const a = task.attempts.at(-1)
  if (task.type === 'inspect' && task.status === 'passed' && a?.result === 'passed' && !a.inspectionOutcomes &&
      inspectionOutcomes(task).some(row => !outcomeSatisfied(row))) return a.baseRevision
}

/** Only the current seat and revision can request another check. Earlier calls remain in the ledger. */
export function pendingReviewEvidence(a: Attempt): 'host-pending'|'unverified'|undefined {
  if (!a.candidateRevision || a.phase !== 'reviewing') return
  const records = (a.reviewers ?? []).map(ref => a.reviews?.findLast(v => v.ref.agent === ref.agent && v.ref.model === ref.model))
  const rows = records.flatMap(v => v?.error ? v.outcomes ?? [] : [])
    .filter(row => row.revision === a.candidateRevision && !outcomeSatisfied(row))
  if (rows.some(row => row.status === 'host-pending')) return 'host-pending'
  if (rows.some(row => row.status === 'unverified')) return 'unverified'
}

const priority: OutcomeStatus[] = ['rejected','host-pending','interrupted','unverified','passed']
function pendingStatus(a: Attempt): OutcomeStatus {
  if (a.checkCommand && a.checkedRevision !== a.candidateRevision) return 'host-pending'
  if (a.cause === 'quota' || a.quota || a.reviews?.some(r => r.error && r.quota)) return 'interrupted'
  return 'unverified'
}

export function attemptOutcomes(task: SubtaskInfo, a: Attempt): OutcomeRecord[] {
  if (!a.candidateRevision) return []
  const revision = a.candidateRevision
  const votes = (a.reviewers ?? []).map(ref => a.reviews?.findLast(r => r.ref.agent === ref.agent && r.ref.model === ref.model))
  return [...task.outcomes ?? [],...a.impactChecks ?? []].map(spec => {
    const rows = votes.map(v => v?.outcomes?.find(r => r.key === spec.key && r.revision === revision))
    const records = rows.filter((r): r is OutcomeRecord => !!r)
    const statuses = records.map(r => r.status)
    if (!votes.length || rows.some(r => !r)) statuses.push(pendingStatus(a))
    if ((a.checkCommand || spec.requiresHostCheck) && a.checkedRevision !== revision) statuses.push('host-pending')
    const status = priority.find(s => statuses.includes(s)) ?? 'unverified'
    const recordedEvidence = stripAnsi([...new Set(records.map(r => r.evidence))].join('\n')).trim()
    const fallbackEvidence = isManualOutcome(spec)
      ? (a.feedback ? stripAnsi(a.feedback).trim() : a.checkedRevision === revision ? msg('宿主检查已通过，本项需合入后实机核对') : msg('本项需合入后实机核对'))
      : stripAnsi(a.feedback || a.checkNote || '').trim() || msg('尚无本提交的分项证据')
    return {...spec,revision,delivery:task.key,status,protocols:[...new Set(records.flatMap(r => r.protocols))],
      evidence:recordedEvidence || fallbackEvidence}
  })
}

/** SOUL fixes the seat count up front. Legacy dual allocates seats by difficulty and supplier availability. */
export function requiredReviewVotes(job: JobInfo, task: SubtaskInfo, attempt = task.attempts.at(-1)) {
  if (job.mode !== 'auto' || task.type === 'inspect') return 0
  if (job.reviewMode === 'dual') {
    const hasPair = attempt?.reviewers?.length === 2 || attempt?.reviewerOrigins?.length === 2
    return job.dispatchSoul || hasPair ? 2 : 0
  }
  return job.dispatchSoul && job.reviewMode === 'single' ? 1 : 0
}

export function hasRequiredVotes(job: JobInfo, task: SubtaskInfo, attempt?: Attempt) {
  const count = requiredReviewVotes(job,task,attempt)
  if (!count) return true
  if (!attempt?.candidateRevision || attempt.reviewers?.length !== count || task.skipReview) return false
  const identities = new Set<string>()
  for (const [slot,ref] of attempt.reviewers.entries()) {
    const vote = attempt.reviews?.findLast(r => r.ref.agent === ref.agent && r.ref.model === ref.model)
    if (!vote?.pass || vote.error || vote.outcomes?.some(row => row.revision !== attempt.candidateRevision)) return false
    const identity = attempt.reviewerOverrides?.[slot]?.identity ?? job.roleAuthorization?.models.find(
      m => m.identity.connection === ref.agent && m.identity.optionId === ref.model)?.identity
    // Two effort variants of the same model cannot fill both seats.
    identities.add(identity ? JSON.stringify([identity.provider,identity.modelId]) : JSON.stringify([ref.agent,ref.model]))
  }
  return identities.size === count
}

export function deliveryAcceptance(job: JobInfo, task: SubtaskInfo): 'passed'|'blocked'|'unrecorded' {
  if (task.type === 'inspect' && task.outcomes?.length)
    return task.status === 'passed' && inspectionOutcomes(task).every(outcomeSatisfied) ? 'passed' : 'blocked'
  const latest = task.attempts.findLast(a => !!a.candidateRevision)
  if (job.dispatchSoul && task.type !== 'inspect' && !task.outcomes?.length) return 'blocked'
  if (!hasRequiredVotes(job,task,latest)) return 'blocked'
  if (latest?.candidateRevision && archivedOutcomes(latest.candidateRevision).some(row => row.status === 'rejected')) return 'blocked'
  if (!task.outcomes?.length && !latest?.impactChecks?.length) return 'unrecorded'
  const attempt = latest
  if (!attempt || attempt.phase !== 'integrated' || task.status !== 'passed') return 'blocked'
  const rows = attemptOutcomes(task,attempt)
  if (!requiredReviewVotes(job,task) && isManuallyApproved(attempt)) return rows.some(row => row.status === 'rejected') ? 'blocked' : 'passed'
  if (job.dispatchSoul && task.skipReview) {
    return job.reviewMode!=='dual' && attempt.checkedRevision===attempt.candidateRevision && rows.every(outcomeSatisfied) ? 'passed' : 'blocked'
  }
  if (job.reviewMode === 'off') {
    if (attempt.checkCommand && attempt.checkedRevision !== attempt.candidateRevision) return 'blocked'
    return rows.some(row => row.status === 'rejected') ? 'blocked' : 'passed'
  }
  return rows.every(outcomeSatisfied) ? 'passed' : 'blocked'
}

export interface ManualApprovalCandidate {
  revision: string
  pendingItems: ManualApprovalItem[]
}

function isEnvBlockedVote(v: ReviewRecord | undefined, revision: string): v is ReviewRecord {
  if (!v || v.pass || v.quota || !v.error) return false
  if (v.blockedByEnvironment === true) {
    return !v.outcomes?.some(r => r.revision === revision && r.status === 'rejected')
  }
  const rows = v.outcomes?.filter(r => r.revision === revision) ?? []
  return rows.length > 0 && rows.every(r => r.status !== 'rejected') &&
    rows.some(r => r.status === 'unverified' || r.status === 'host-pending')
}

/** Strictly limits manual approval to pinned reviewing drafts with 0 code defects rejected, blocked only by unverified/host-pending/environment. */
export function manualApprovalCandidate(job: JobInfo, task: SubtaskInfo): ManualApprovalCandidate | undefined {
  if (requiredReviewVotes(job,task) || (job.dispatchSoul && !task.outcomes?.length)) return
  if (job.mode === 'consensus' || job.permissionMode === 'plan' || job.deletedAt || job.mergeIntent || !job.worktreePath) return
  if (!['failed', 'cancelled'].includes(job.status) || task.type === 'inspect' || !['failed', 'cancelled'].includes(task.status)) return
  if (!task.dependsOn.every(key => job.subtasks.some(s => s.key === key && s.status === 'passed'))) return
  const last = task.attempts.at(-1)
  if (!last || last.phase !== 'reviewing' || !last.pinned || !last.candidateRevision) return
  if (last.failureCode === 'review-rejected' || interruptedFallback(last)) return
  const revision = last.candidateRevision
  if (archivedOutcomes(revision).some(row => row.status === 'rejected')) return
  const reviewers = last.reviewers ?? []
  const solo = job.dispatchSoul && task.skipReview && job.reviewMode!=='dual' && !reviewers.length &&
    last.failureCode==='review-evidence-pending' && last.checkedRevision===revision && !!last.checkCommand
  if (!reviewers.length && !solo) return
  const votes = reviewers.map(ref => last.reviews?.findLast(r => r.ref.agent === ref.agent && r.ref.model === ref.model))
  if (votes.some(r => r && !r.error && !r.pass)) return
  if (!votes.every(v => !!v && ((v.pass && !v.error) || isEnvBlockedVote(v, revision)))) return
  const blockedVotes = votes.filter((v): v is ReviewRecord => isEnvBlockedVote(v, revision))
  if (!blockedVotes.length && !solo) return
  const rows = attemptOutcomes(task, last)
  if (rows.some(r => r.status === 'rejected')) return
  const pendingRows = rows.filter(r => r.status === 'unverified' || r.status === 'host-pending')
  if (solo && !pendingRows.length) return
  const pendingItems: ManualApprovalItem[] = pendingRows.length
    ? pendingRows.map(r => ({ key: r.key, title: r.title, status: r.status, evidence: r.evidence }))
    : [...new Set(blockedVotes.map(v => (v.error || v.feedback || msg('评审环境受限，待实机核对')).trim()))].map((evidence, idx) => ({
        key: `env-${idx + 1}`,
        title: task.acceptance?.trim() || task.title,
        status: 'unverified' as const,
        evidence
      }))
  return { revision, pendingItems }
}

export interface ManualCheckEntry {
  id: string
  taskId: string
  taskKey: string
  taskTitle: string
  title: string
  steps?: string
  evidence?: string
  status: OutcomeStatus
  source: 'manual-outcome' | 'manual-override'
}

export function workbenchWave(task: SubtaskInfo, revision: string) {
  return task.attempts.at(-1)?.reviewHistory?.findLast((wave): wave is WorkbenchReviewWave =>
    'workbenchEdit' in wave && wave.workbenchEdit && !wave.invalidated && wave.revision === revision)
}

/** Workbench edits replace the delivery candidate, never the executor's original history. */
export function verifiedEdit(job: JobInfo, task: SubtaskInfo, revision: string) {
  const wave = workbenchWave(task,revision)
  if (!wave || wave.candidateRevision !== revision || wave.checkedRevision !== revision || !wave.checkedTree ||
      !hasRequiredVotes(job,task,wave) || !task.outcomes?.length) return false
  if (!task.skipReview && job.reviewMode !== 'off' && (!wave.reviewers.length || !wave.reviewers.every(ref => {
    const last = wave.reviews.findLast(v=>v.ref.agent===ref.agent && v.ref.model===ref.model)
    return last?.pass && !last.error
  }))) return false
  return attemptOutcomes(task,wave).every(outcomeSatisfied) ||
    (isManuallyApproved(wave) && manualEditRows(job,task,wave).length > 0)
}

// Only a completed, host-checked wave without model seats can be acknowledged by hand.
// Never use the first draft's approval for an edit, or infer success from a failed recheck.
export function manualEditRows(job: JobInfo, task: SubtaskInfo, wave: WorkbenchReviewWave) {
  const revision = wave.revision
  if (!job.dispatchSoul || (!task.skipReview && job.reviewMode !== 'off') || requiredReviewVotes(job,task,wave) ||
      !task.outcomes?.length || wave.invalidated || wave.phase !== 'reviewing' || !wave.checkCommand ||
      wave.candidateRevision !== revision || wave.checkedRevision !== revision || !wave.checkedTree ||
      wave.reviewers.length || wave.reviews.length || archivedOutcomes(revision).some(row=>row.status==='rejected')) return []
  const pending = attemptOutcomes(task,wave).filter(row=>!outcomeSatisfied(row))
  return pending.every(row=>row.status === 'unverified') ? pending : []
}

export function workbenchApprovals(job: JobInfo) {
  const revision = job.workbench?.head
  const pending: { wave: WorkbenchReviewWave; rows: OutcomeRecord[] }[] = []
  if (!revision || job.workbenchCheck?.status !== 'awaiting-approval' || job.workbenchCheck.revision !== revision ||
      job.mode !== 'auto' || job.permissionMode === 'plan' || job.status !== 'review' ||
      (job.goal && job.goal.status !== 'cancelled')) return []
  for (const task of job.subtasks) {
    if (task.type === 'inspect') continue
    const wave = workbenchWave(task,revision)
    if (!wave || task.status !== 'passed' || task.attempts.at(-1)?.phase !== 'integrated') return []
    if (verifiedEdit(job,task,revision)) continue
    const rows = manualEditRows(job,task,wave)
    if (!rows.length) return []
    pending.push({wave,rows})
  }
  return pending
}

export function pendingManualChecks(job: JobInfo, { passedOnly = false }: { passedOnly?: boolean } = {}): ManualCheckEntry[] {
  const entries: ManualCheckEntry[] = []
  for (const task of job.subtasks) {
    if (passedOnly && task.status !== 'passed') continue
    if (task.type === 'inspect') {
      for (const row of inspectionOutcomes(task)) {
        if (isManualOutcome(row) && row.status !== 'passed' && row.status !== 'rejected') {
          entries.push({
            id: `${task.id}:${row.key}`, taskId: task.id, taskKey: task.key, taskTitle: task.title,
            title: row.title, steps: row.steps, evidence: row.evidence, status: row.status, source: 'manual-outcome'
          })
        }
      }
      continue
    }
    const latest = job.workbenchCheck && job.workbench?.head
      ? workbenchWave(task,job.workbench.head) : task.attempts.findLast(a => !!a.candidateRevision)
    if (!latest) continue
    const approved = isManuallyApproved(latest)
    const rows = attemptOutcomes(task, latest)
    const coveredKeys = new Set<string>()
    for (const row of rows) {
      if (row.status === 'passed' || row.status === 'rejected') continue
      if (isManualOutcome(row) || approved) {
        coveredKeys.add(row.key)
        entries.push({
          id: `${task.id}:${row.key}`, taskId: task.id, taskKey: task.key, taskTitle: task.title,
          title: row.title, steps: row.steps, evidence: row.evidence, status: row.status,
          source: isManualOutcome(row) ? 'manual-outcome' : 'manual-override'
        })
      }
    }
    if (approved && latest.manualApproval?.pendingItems.length) {
      latest.manualApproval.pendingItems.forEach((item, idx) => {
        if (item.key && coveredKeys.has(item.key)) return
        entries.push({
          id: `${task.id}:override:${item.key ?? idx}`, taskId: task.id, taskKey: task.key, taskTitle: task.title,
          title: item.title, evidence: item.evidence, status: item.status ?? 'unverified', source: 'manual-override'
        })
      })
    }
  }
  return entries
}

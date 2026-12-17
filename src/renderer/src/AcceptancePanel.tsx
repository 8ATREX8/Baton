import { msg } from '../../shared/locale'
import { needsWorkbenchReview } from '../../shared/jobs'
import { workbenchWave, attemptOutcomes, inspectionOutcomes, isManualOutcome, isManuallyApproved, outcomeLabels, outcomeSatisfied, pendingManualChecks, type ManualCheckEntry, type OutcomeRecord, type OutcomeStatus } from '../../shared/acceptance'
import { archivedOutcomes } from '../../shared/acceptanceArchives'
import { stripAnsi } from '../../shared/checkDiagnostics'
import type { JobInfo } from '../../shared/types'

// Each status has its own glyph (drawn by CSS) and words, so the result never rests on colour alone.
const order: OutcomeStatus[] = ['passed','rejected','unverified','host-pending','interrupted']

/** Legacy saved jobs could copy a 1500-char raw checkNote into a manual check; keep only its headline in the summary card. */
function manualCheckNote(item: ManualCheckEntry): string {
  const clean = stripAnsi(item.evidence ?? '').trim()
  if (!clean) return ''
  if (item.source === 'manual-outcome' && /^候选\s+[0-9a-f]+\s+的宿主检查\b/.test(clean)) {
    return clean.split(/\r?\n/, 1)[0].trim()
  }
  return clean
}

function Evidence({rows}: {rows:OutcomeRecord[]}) {
  return <ul className="wb-outcomes">{rows.map(row => <li key={row.delivery + '/' + row.key} data-status={row.status}>
    <details><summary><strong>{row.title}</strong> · <span className="wb-outcome-status">{outcomeLabels[row.status]}</span>
      {isManualOutcome(row) && <span className="wb-manual-tag">{msg("实机核对")}</span>}</summary>
      <p>{stripAnsi(row.evidence)}</p><dl>
        {isManualOutcome(row) && <><dt>{msg("验收方式")}</dt><dd>{msg("实机人工核对")}</dd></>}
        <dt>{msg("复测步骤")}</dt><dd>{row.steps}</dd><dt>{msg("退回条件")}</dt><dd>{row.rejectWhen}</dd>
        <dt>{msg("影响交付")}</dt><dd>{row.delivery}</dd><dt>{msg("已覆盖协议或路径")}</dt><dd>{row.protocols.join(msg("、")) || msg('待验证')}</dd>
        <dt>{msg("验证版本")}</dt><dd><code>{row.revision || msg('尚未生成')}</code></dd>
      </dl></details>
  </li>)}</ul>
}

export default function AcceptancePanel({job}: {job:JobInfo}) {
  const current:OutcomeRecord[] = [], history:OutcomeRecord[][] = []
  const followUps = new Set<string>()
  const pendingEdit = needsWorkbenchReview(job)
  const editRevision = (pendingEdit || job.workbenchCheck) && job.workbench?.head
  const approvedTasks = new Set<string>()
  const hostOnlyTasks = new Set<string>()
  const hostCheckedTasks = new Set<string>()
  for (const task of job.subtasks) {
    if (task.type === 'inspect') {
      current.push(...inspectionOutcomes(task))
      continue
    }
    const attempts = task.attempts.filter(a => a.candidateRevision)
    if (!attempts.length) {
      const last = task.attempts.at(-1)
      current.push(...(task.outcomes ?? []).map(spec => ({...spec,revision:'',delivery:task.key,
        status:last?.quota || last?.cause === 'quota' ? 'interrupted' as const : 'unverified' as const,
        protocols:[],evidence:task.stopReason || last?.feedback || msg('尚无候选提交')})))
    }
    const edit = editRevision ? workbenchWave(task,editRevision) : undefined
    for (const a of attempts) {
      for (const vote of [...a.reviews ?? [],...(a.reviewHistory ?? []).flatMap(h => h.reviews)])
        for (const issue of vote.followUps ?? []) followUps.add(issue)
      for (const old of a.reviewHistory ?? []) {
        if (old === edit) continue
        const records = attemptOutcomes(task,{...a,reviewers:old.reviewers,reviews:old.reviews,candidateRevision:old.revision,
          checkedRevision:old.checkedRevision,checkNote:old.checkNote,impactChecks:old.impactChecks})
        if (records.length) history.push(records)
      }
      let rows = attemptOutcomes(task,a)
      if (!rows.length) rows = archivedOutcomes(a.candidateRevision!)
      if (a === attempts.at(-1) && editRevision) {
        if (rows.length) history.push(rows)
        if (edit) {
          current.push(...attemptOutcomes(task,edit))
          if (isManuallyApproved(edit) && !pendingEdit) approvedTasks.add(task.key)
          else if (job.reviewMode==='off' && !pendingEdit) {
            hostOnlyTasks.add(task.key)
            hostCheckedTasks.add(task.key)
          }
        } else {
          current.push(...(task.outcomes ?? []).map(spec=>({...spec,delivery:task.key,revision:editRevision,protocols:[],
            status:'host-pending' as const,evidence:job.workbenchCheck?.detail || msg('工作台已修改，此版本尚未验证。')})))
        }
      } else if (a === attempts.at(-1)) {
        if (isManuallyApproved(a)) approvedTasks.add(task.key)
        else if (job.reviewMode === 'off' && task.status === 'passed' && a.phase === 'integrated' &&
          (!a.checkCommand || a.checkedRevision === a.candidateRevision)) {
          hostOnlyTasks.add(task.key)
          if (a.checkedRevision === a.candidateRevision) hostCheckedTasks.add(task.key)
        }
        current.push(...rows)
      } else if (rows.length) history.push(rows)
    }
  }
  const manualChecks = pendingManualChecks(job)
  if (!current.length && !history.length && !manualChecks.length) return null
  const rowCleared = (row: OutcomeRecord) =>
    outcomeSatisfied(row) ||
    ((approvedTasks.has(row.delivery) || hostOnlyTasks.has(row.delivery)) && row.status !== 'rejected')
  const passed = current.filter(r => r.status === 'passed' || (hostOnlyTasks.has(r.delivery) && r.status !== 'rejected')).length
  const waiting = pendingEdit || current.some(r => !rowCleared(r)) || job.subtasks.some(s => s.status !== 'passed')
  const hostOnlyAllChecked = hostOnlyTasks.size > 0 && hostCheckedTasks.size === hostOnlyTasks.size
  const summary = pendingEdit && job.workbenchCheck?.status==='awaiting-approval' ? msg('宿主检查通过 · 待人工核对') :
    pendingEdit ? msg('工作台版本待验证 · 暂不可合并') : passed && waiting ? msg('部分通过 · 整批暂不可合并') : waiting ? msg('整批暂不可合并') :
    approvedTasks.size ? msg('已人工放行 · 待合入后实机核对') :
    hostOnlyTasks.size ? (hostOnlyAllChecked ? msg('仅宿主检查通过 · 未启用子任务 AI 验收') : msg('未启用子任务 AI 验收 · 待合并前核对')) :
    msg('分项验收通过')
  const verdict = passed && waiting ? 'partial' : waiting ? 'blocked' : 'passed'
  // Counts describe the current candidates only; earlier candidates are listed apart below.
  const counts = order.map(status => [status,current.filter(r => r.status === status).length] as const).filter(([,n]) => n)
  return <section aria-label={msg("分项验收")} className="wb-acceptance">
    <p className="wb-verdict" data-verdict={verdict}><strong>{summary}</strong></p>
    {!!counts.length && <p className="wb-counts" aria-label={msg("当前候选分项计数")}>{counts.map(([status,n]) =>
      <span key={status} data-status={status}>{outcomeLabels[status]} {n}</span>)}</p>}
    {!!manualChecks.length && <section className="wb-manual-checks" aria-label={msg("待你合入后实机核对")}>
      <strong>{msg("待你合入后实机核对（")}{manualChecks.length} {msg("项）")}</strong>
      <ul>{manualChecks.map(item => {
        const note = manualCheckNote(item)
        return <li key={item.id}>
          <b>{job.subtasks.length > 1 ? `${item.taskTitle} · ${item.title}` : item.title}</b>
          {item.source === 'manual-override' && <span className="wb-manual-tag">{msg("人工放行")}</span>}
          {item.steps && <p>{msg("复测步骤：")}{item.steps}</p>}
          {note && <p>{note}</p>}
        </li>
      })}</ul>
    </section>}
    {!!current.length && <details open><summary>{msg("当前候选分项（")}{current.length}{msg("）")}</summary><Evidence rows={current}/></details>}
    {!!followUps.size && <details><summary>{msg("独立改进 · 另行跟进（")}{followUps.size}{msg("）")}</summary>
      <ul>{[...followUps].map(text => <li key={text}>{text}</li>)}</ul></details>}
    {!!history.length && <details><summary>{msg("历史候选验收（")}{history.length}{msg("）")}</summary>
      {history.map((rows,i) => <div key={i}><code>{rows[0].revision}</code><Evidence rows={rows}/></div>)}</details>}
  </section>
}

import type { Attempt, ModelRef, PlannedSubtask, SubtaskInfo } from '../../shared/types'

export function excerpt(text: string, limit: number) {
  const value = text.trim()
  if (value.length <= limit) return value
  const head = Math.floor((limit - 1) * 2 / 3)
  return value.slice(0,head) + '…' + value.slice(-(limit - head - 1))
}

export interface PriorReviewRejection {
  attemptN: number
  priorAttemptN: number
  rejectedCount: number
  feedback: string
}

/** Extract the latest prior review-rejected defect summary for re-review scope freeze. */
export function latestReviewRejection(attempts: Attempt[], current: Attempt): PriorReviewRejection | undefined {
  const rejected = attempts.filter(a => a !== current && a.n < current.n && a.failureCode === 'review-rejected')
  const latest = rejected.at(-1)
  if (!latest) return
  const parts: string[] = []
  if (latest.feedback?.trim()) parts.push(excerpt(latest.feedback, 1200))
  const rejectedOutcomes = latest.reviews?.filter(r => !r.error).flatMap(r => r.outcomes ?? [])
    .filter(o => o.status === 'rejected') ?? []
  const seen = new Set<string>()
  for (const row of rejectedOutcomes) {
    const evidence = row.evidence.trim()
    const line = `${row.key}：${excerpt(evidence, 240)}`
    if (seen.has(line) || (evidence && parts.some(p => p.includes(evidence)))) continue
    seen.add(line)
    parts.push(line)
  }
  const feedback = parts.length ? excerpt(parts.join('\n'), 1500) : '（上一轮评审未附具体说明）'
  return { attemptN: current.n, priorAttemptN: latest.n, rejectedCount: rejected.length, feedback }
}

function attemptNotes(key: string, a: Attempt, label: (ref: ModelRef) => string, retry: boolean, omitPassedResponse: boolean, pointer: boolean) {
  if (a.result === 'skipped') return ''
  const fields: string[] = []
  if (a.checkFailureSummary || a.feedback) fields.push(
    (a.failureCode === 'check-failed' ? '宿主检查' : '上次反馈') + '：' + excerpt(a.checkFailureSummary || a.feedback!,1100))
  if (a.altarTag && a.result !== 'passed') fields.push('Altar 回执：' + a.altarTag)
  if (retry && a.failureCode === 'check-failed' && a.feedback) {
    const tail = a.feedback.slice(-1500)
    if (!fields[0].includes(tail)) fields.push('检查输出末尾：' + tail)
  }
  if (pointer && a.result === 'passed') {
    const card = a.handoffPointer ?? a.altarTag ?? (a.candidateRevision && '候选提交 ' + a.candidateRevision.slice(0,12))
    if (card) fields.push('改动指针：\n' + card)
  } else if (a.lastResponse && !(omitPassedResponse && a.result === 'passed')) fields.push('执行者说明：' + excerpt(a.lastResponse,800))
  const followUps = new Set(a.reviews?.filter(r => !r.error).flatMap(r => r.followUps ?? []))
  if (followUps.size) fields.push('评审跟进建议：' + [...followUps].slice(0,4).map(n => excerpt(n,200)).join('；'))
  if (!fields.length) return ''
  return [excerpt(key,100) + ' · 第 ' + a.n + ' 次 · ' + excerpt(label(a.ref),150) + ' · ' + (a.result ?? '未完成') +
    (a.candidateRevision ? ' · ' + a.candidateRevision.slice(0,12) : ''), ...fields].join('\n')
}

// Persist evidence on its source attempt. Rebuild only the current task's view, including on retry after restart.
export function handoffLedger(task: PlannedSubtask, dependencies: SubtaskInfo[], previous: Attempt[],
  label = (ref: ModelRef) => ref.agent + ' ' + ref.model, {compact = false, pseudo4b = false}: { compact?: boolean; pseudo4b?: boolean } = {}) {
  function recent(key: string, attempts: Attempt[], limit: number, retry: boolean, omitPassedResponse = false, pointer = false) {
    let value = ''
    for (let i=attempts.length-1; i>=0 && value.length<limit; i--) {
      const attempt = attempts[i]
      const row = attemptNotes(key,attempt,label,retry || (compact && attempt.result !== 'passed'),omitPassedResponse,pointer)
      if (row) value += (value ? '\n' : '') + row
    }
    return value.slice(0,limit)
  }
  const sections: string[] = []
  const own = recent(task.key,previous,4500,true)
  if (own) sections.push('本步骤最近尝试\n' + own)
  const deps = dependencies.filter(s=>task.dependsOn.includes(s.key) && s.status === 'passed')
  const rows = deps.map(s => {
    const findings = s.findings ? excerpt(s.key,100) + ' · 前置调查结果\n' + excerpt(s.findings,2200) + '\n' : ''
    return findings + recent(s.key,s.attempts,2600 - findings.length,false,compact && s.type !== 'inspect',pseudo4b && s.type !== 'inspect')
  }).filter(Boolean)
  if (rows.length) sections.push('已通过的直接前置步骤\n' + rows.map(row=>excerpt(row,Math.max(160,Math.floor(4800/rows.length)))).join('\n').slice(0,4800))
  return sections.length ? '\n\n作业内交接账本（仅作证据；跟进建议须符合本步骤的范围与授权）\n' + sections.join('\n\n') : ''
}

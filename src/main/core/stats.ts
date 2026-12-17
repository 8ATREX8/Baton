import type { Attempt, BandModelStat, CallRole, EscalationStat, JobInfo, ModelRef, ModelStat, Rate, StatsQuery, StatsReport, TaskType, TypeStat, Usage } from '../../shared/types'
import { refKey } from '../../shared/retryLadder'
import { bandFor } from './router'
import { outcome, routingHistory } from './routingHistory'
import { callCharge } from '../../shared/dispatchCost'
import { LEGACY_STRATEGIES } from './legacyStrategies'

const dayMs = 86_400_000
const emptyRate = (): Rate => ({ n: 0, pass: 0 })
const validAttempt = (a: Attempt) => { const result = outcome(a); return result === 'passed' || result === 'quality' }
const duration = (start?: number, end?: number) => start != null && end != null && end >= start ? end - start : undefined

function rate(r: Rate, pass: boolean) {
  r.n++
  if (pass) r.pass++
}

function localDate(timestamp: number) {
  const d = new Date(timestamp)
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
}

// The query selects whole jobs by creation time and repository, never individual calls.
function filteredJobs(jobs: JobInfo[], q: StatsQuery, now: number) {
  const start = q.sinceDays === undefined ? -Infinity : now - q.sinceDays * dayMs
  return jobs.filter(j => j.createdAt >= start && (!q.repoPath || j.repoPath === q.repoPath))
}

interface Call {
  role: CallRole
  ref: ModelRef
  usage?: Usage
  startedAt?: number
  finishedAt?: number
  dateAt: number
  result?: string
  quota?: boolean
  subtask?: string
  attempt?: number
}

function historicalStrategy(job: JobInfo) {
  return job.strategy ?? LEGACY_STRATEGIES.find(s => s.id === job.strategyId) ?? LEGACY_STRATEGIES[0]
}

// One stream of records drives CSV, dollar totals and per-role statistics. Stage 2
// stored only the regular reviewer's aggregate. New jobs store individual reviews.
export function* calls(job: JobInfo): Generator<Call> {
  const strategy = historicalStrategy(job)
  if (job.manualChat && job.manual && job.planStartedAt != null) {
    yield { role:'chat', ref:job.manual, usage:job.planUsage, startedAt:job.planStartedAt,
      finishedAt:job.planFinishedAt, quota:job.planQuota, dateAt:job.createdAt }
  }
  if (job.mode === 'auto' && (!job.conversationId || job.planStartedAt != null)) {
    yield { role: 'plan', ref: job.planRef ?? job.leader ?? strategy.planner, usage: job.planUsage,
      startedAt: job.planStartedAt, finishedAt: job.planFinishedAt, quota: job.planQuota, dateAt: job.createdAt }
  }
  for (const s of job.subtasks) {
    const replan = s.reassessment
    if (replan?.ref) yield {role:'reassessment',ref:replan.ref,startedAt:replan.startedAt,finishedAt:replan.finishedAt,
      dateAt:replan.startedAt,subtask:s.key,usage:replan.usage}
    for (const a of s.attempts) {
      const row = { subtask: s.key, attempt: a.n, dateAt: a.startedAt }
      const expert = a.expertDiagnosis
      if (expert?.ref) yield {...row,role:'diagnosis',ref:expert.ref,startedAt:expert.startedAt,finishedAt:expert.finishedAt,
        dateAt:expert.startedAt,usage:expert.usage}
      yield { ...row, role: 'execute', ref: a.ref, usage: a.usage, startedAt: a.startedAt, finishedAt: a.execFinishedAt, result: a.result, quota: a.quota }
      const votes=[...(a.reviewHistory ?? []).flatMap(wave=>wave.reviews),...a.reviews ?? []]
      if (votes.length) {
        for (const r of votes) {
          yield { ...row, role: 'review', ref: r.ref, usage: r.usage, startedAt: r.startedAt, finishedAt: r.finishedAt,
            result: r.error ? 'error' : r.pass ? 'passed' : 'failed', quota: r.quota }
        }
      } else if (a.reviewUsage) {
        yield { ...row, role: 'review', ref: strategy.reviewer, usage: a.reviewUsage }
      }
    }
  }
  for (const final of [...job.previousFinalReviews ?? [], job.finalReview]) {
    if (final && !final.reused) yield { role: 'final', ref: final.ref, usage: final.usage, startedAt: final.startedAt, finishedAt: final.finishedAt,
      result: final.verdict, quota: final.quota, dateAt: final.finishedAt ?? job.finishedAt ?? job.createdAt }
  }
  const report = job.reportSynthesis
  if (report) yield { role: 'synthesis', ref: report.ref, usage: report.usage, startedAt: report.startedAt,
    finishedAt: report.finishedAt, quota: report.quota, dateAt: job.finishedAt ?? job.createdAt }
  const c = job.consensus
  if (c) {
    for (const call of c.previousCalls ?? []) {
      yield { ...call, result: call.role === 'opinion' ? 'error' : undefined, dateAt: job.createdAt }
    }
    for (const o of c.opinions) {
      if (job.conversationId && o.startedAt == null && !o.quota) continue
      yield { role: 'opinion', ref: o.ref, usage: o.usage, startedAt: o.startedAt, finishedAt: o.finishedAt, result: o.status,
        quota: o.quota, dateAt: job.createdAt }
      for (const f of o.followUps ?? []) {
        if (f.startedAt == null && !f.quota && !f.usage) continue
        yield { role: 'opinion', ref: o.ref, usage: f.usage, startedAt: f.startedAt, finishedAt: f.finishedAt, result: f.status,
          quota: f.quota, dateAt: f.startedAt ?? job.createdAt }
      }
    }
    if (c.synthStartedAt != null || c.synthUsage || c.synthesis || c.synthQuota) {
      yield { role: 'synthesis', ref: c.synthRef ?? job.leader ?? strategy.planner, usage: c.synthUsage, startedAt: c.synthStartedAt,
        finishedAt: c.synthFinishedAt, quota: c.synthQuota, dateAt: job.finishedAt ?? job.createdAt }
    }
  }
}

// Report usage on the local date the call finished. Older records lacking role
// timestamps use the best available attempt/job timestamp without inventing a duration.
export const callTime = (c: Call) => c.finishedAt ?? c.startedAt ?? c.dateAt
export function providerOf(job: JobInfo, ref: ModelRef) {
  const saved = job.connectionSnapshot?.[ref.agent]?.provider
  return saved ?? (ref.agent === 'claude' ? 'anthropic' : ref.agent === 'codex' ? 'openai' : ref.agent)
}

/** Individual charges in the historical call order, including the legacy finished-job cutoff. */
export function* dailyAnthropicCharges(job: JobInfo, from: number, to: number) {
  if (job.finishedAt != null && job.finishedAt < from) return
  for (const c of calls(job)) {
    if (providerOf(job,c.ref) === 'anthropic' && callTime(c) >= from && callTime(c) < to && c.usage?.costUsd)
      yield c.usage.costUsd
  }
}

export function todayClaudeCost(jobs: JobInfo[], now: number): number {
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  const tomorrow = new Date(midnight)
  tomorrow.setDate(tomorrow.getDate() + 1)
  let usd = 0
  for (const job of jobs) for (const charge of dailyAnthropicCharges(job,+midnight,+tomorrow)) usd += charge
  return usd
}

// Entire attempt cost includes execution and all reviewers. A Codex-only attempt
// has zero Claude cost. A Claude call without a quoted price has unknown cost.
function attemptCost(job: JobInfo, a: Attempt, reviewer: ModelRef): number | undefined {
  let cost = providerOf(job, a.ref) === 'anthropic' ? a.usage?.costUsd : 0
  if (cost == null) return undefined
  const expert = a.expertDiagnosis
  if (expert?.ref && providerOf(job,expert.ref) === 'anthropic') {
    if (expert.usage?.costUsd == null) return undefined
    cost += expert.usage.costUsd
  }
  const votes=[...(a.reviewHistory ?? []).flatMap(wave=>wave.reviews),...a.reviews ?? []]
  if (votes.length) {
    for (const r of votes) {
      if (providerOf(job, r.ref) !== 'anthropic') continue
      if (r.usage?.costUsd == null) return undefined
      cost += r.usage.costUsd
    }
  } else if (a.reviewUsage && providerOf(job, reviewer) === 'anthropic') {
    if (a.reviewUsage.costUsd == null) return undefined
    cost += a.reviewUsage.costUsd
  }
  return cost
}

/** Calls, tokens, Claude-reported costs and quota hits include cancelled/skipped
 * records. Quality rates only include completed, non-quota decisions. The first
 * such attempt sets first-pass; a handoff follows a valid quality failure.
 * Manual jobs have artificial difficulty, so never enter band or ladder estimates. */
export function buildStats(jobs: JobInfo[], q: StatsQuery, now: number): StatsReport {
  const report: StatsReport = {
    generatedAt: now, query: { ...q },
    totals: { jobs: 0, subtasks: 0, firstPass: emptyRate(), failedSubtasks: 0, claudeCostUsd: 0,
      claudeTokens: { input: 0, output: 0 }, codexTokens: { input: 0, output: 0 }, quotaHits: 0 },
    byModel: [], byBandModel: [], byType: [], escalations: [], daily: [],
    dualReview: { attempts: 0, agree: 0, claudePassCodexFail: 0, codexPassClaudeFail: 0 },
    finalReview: { total: 0, concerns: 0, mergedWithConcerns: 0 }
  }
  const modelMap = new Map<string, ModelStat>()
  const providers = new Map<string, NonNullable<StatsReport['byProvider']>[number]>()
  function model(ref: ModelRef, role: CallRole) {
    const key = refKey(ref) + ':' + role
    let row = modelMap.get(key)
    if (!row) {
      row = { ref, role, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, quotaHits: 0 }
      if (role === 'execute') { row.firstPass = emptyRate(); row.attemptPass = emptyRate() }
      if (role === 'review') row.reviewPass = emptyRate()
      modelMap.set(key, row)
    }
    return row
  }
  const modelTimes = new Map<ModelStat, number>()
  const bandRows = new Map<string, BandModelStat & { retryPass: Rate; times: number; prices: number; tokens: number }>()
  const types = new Map<TaskType, TypeStat>()
  const typeTimes = new Map<TaskType, number>()
  const paths = new Map<string, EscalationStat>()
  const days = new Map<string, StatsReport['daily'][number]>()
  for (let i = 29; i >= 0; i--) {
    const date = new Date(now)
    date.setDate(date.getDate() - i)
    const key = localDate(+date)
    days.set(key, { date: key, jobs: 0, claudeCostUsd: 0 })
  }
  const totals = report.totals
  let validCount = 0
  for (const job of filteredJobs(jobs, q, now)) {
    totals.jobs++
    const date = days.get(localDate(job.createdAt))
    if (date) date.jobs++
    const reviewer = historicalStrategy(job).reviewer
    for (const c of calls(job)) {
      const m = model(c.ref, c.role)
      const provider = providerOf(job, c.ref)
      const snapshot = job.connectionSnapshot?.[c.ref.agent]
      m.provider ??= provider
      m.connectionName ??= snapshot?.name
      m.modelName ??= snapshot?.models[c.ref.model]
      m.calls++
      if (c.quota) { totals.quotaHits++; m.quotaHits++ }
      const input = c.usage?.inputTokens ?? 0, output = c.usage?.outputTokens ?? 0, cost = callCharge(c.ref,c.usage).usd
      m.reportedCostCalls = (m.reportedCostCalls ?? 0) + (cost !== undefined ? 1 : 0)
      const group = providers.get(provider) ?? { provider, calls: 0, inputTokens: 0, outputTokens: 0 }
      group.calls++
      group.inputTokens += input
      group.outputTokens += output
      if (cost !== undefined) group.costUsd = (group.costUsd ?? 0) + cost
      providers.set(provider, group)
      m.inputTokens += input
      m.outputTokens += output
      m.costUsd += cost ?? 0
      if (provider === 'anthropic') totals.claudeCostUsd += c.usage?.costUsd ?? 0
      // Every provider's reported cost, for people who connect more than Claude.
      if (cost !== undefined) {
        totals.reportedCostUsd = (totals.reportedCostUsd ?? 0) + cost
        const day = days.get(localDate(callTime(c)))
        if (day) day.costUsd = (day.costUsd ?? 0) + cost
      }
      const tokens = provider === 'anthropic' ? totals.claudeTokens : provider === 'openai' ? totals.codexTokens : undefined
      if (tokens) { tokens.input += input; tokens.output += output }
      if (provider === 'anthropic' && cost) {
        const day = days.get(localDate(callTime(c)))
        if (day) day.claudeCostUsd += cost
      }
      const ms = duration(c.startedAt, c.finishedAt)
      if (ms !== undefined) {
        m.avgMs = (m.avgMs ?? 0) + ms
        modelTimes.set(m, (modelTimes.get(m) ?? 0) + 1)
      }
      if (c.role === 'review' && (c.result === 'passed' || c.result === 'failed')) rate(m.reviewPass!, c.result === 'passed')
    }
    const final = job.finalReview
    if (final && !final.reused && final.verdict !== 'error') {
      report.finalReview.total++
      if (final.verdict === 'concerns') {
        report.finalReview.concerns++
        if (job.status === 'merged') report.finalReview.mergedWithConcerns++
      }
    }
    for (const s of job.subtasks) {
      totals.subtasks++
      const t: TypeStat = types.get(s.type) ?? { type: s.type, subtasks: 0, firstPass: emptyRate(), escalated: 0, failed: 0, upgrades: 0, tokens: 0, costUsd: 0 }
      types.set(s.type, t)
      t.subtasks++
      if (s.status === 'failed') { t.failed++; totals.failedSubtasks++ }
      const band = bandFor(s.type, s.difficulty)
      let previous: Attempt | undefined
      let attempts = 0
      const reassessment = s.reassessment
      if (reassessment?.ref) {
        t.tokens! += (reassessment.usage?.inputTokens ?? 0) + (reassessment.usage?.outputTokens ?? 0)
        if (providerOf(job,reassessment.ref) === 'anthropic') t.costUsd! += reassessment.usage?.costUsd ?? 0
      }
      for (const a of s.attempts) {
        // Type-level spend includes every execution and review, including unsuccessful retries.
        const expert = a.expertDiagnosis
        const billed = [{ref:a.ref, usage:a.usage}, ...(expert?.ref ? [{ref:expert.ref,usage:expert.usage}] : []), ...(a.reviewHistory ?? []).flatMap(wave=>wave.reviews),
          ...(a.reviews?.length ? a.reviews : [{ref:reviewer, usage:a.reviewUsage}])]
        for (const call of billed) {
          t.tokens! += (call.usage?.inputTokens ?? 0) + (call.usage?.outputTokens ?? 0)
          if (providerOf(job, call.ref) === 'anthropic') t.costUsd! += call.usage?.costUsd ?? 0
        }
        // Dual agreement measures the two reviewers' decisions, independent of the executor's result.
        if (a.reviews?.length === 2) {
          const [left,right] = a.reviews
          if (!left.error && !right.error && providerOf(job,left.ref) !== providerOf(job,right.ref)) {
            report.dualReview.attempts++
            if (left.pass === right.pass) report.dualReview.agree++
            else {
              const accepted = left.pass ? left : right
              const rejected = left.pass ? right : left
              if (providerOf(job,accepted.ref) === 'anthropic' && providerOf(job,rejected.ref) === 'openai') report.dualReview.claudePassCodexFail++
              if (providerOf(job,accepted.ref) === 'openai' && providerOf(job,rejected.ref) === 'anthropic') report.dualReview.codexPassClaudeFail++
            }
          }
        }
        if (!validAttempt(a)) continue
        const elapsed = duration(a.startedAt, a.finishedAt)
        if (elapsed !== undefined) {
          t.avgMs = (t.avgMs ?? 0) + elapsed
          typeTimes.set(s.type,(typeTimes.get(s.type) ?? 0) + 1)
        }
        if (previous) t.upgrades!++
        const pass = a.result === 'passed'
        const m = model(a.ref, 'execute')
        rate(m.attemptPass!, pass)
        if (!previous) { rate(totals.firstPass, pass); rate(t.firstPass, pass); rate(m.firstPass!, pass) }
        attempts++
        validCount++
        if (job.mode === 'auto') {
          const key = band + ':' + refKey(a.ref)
          const row = bandRows.get(key) ?? { band, ref: a.ref, firstPass: emptyRate(), attemptPass: emptyRate(), retryPass: emptyRate(), times: 0, prices: 0, tokens: 0 }
          bandRows.set(key, row)
          rate(row.attemptPass, pass)
          if (!previous) rate(row.firstPass, pass)
          // Band averages measure the full attempt including verification for the ladder estimator.
          const ms = duration(a.startedAt, a.finishedAt)
          if (ms !== undefined) { row.avgMs = (row.avgMs ?? 0) + ms; row.times++ }
          const cost = attemptCost(job, a, reviewer)
          if (cost !== undefined) { row.avgCostUsd = (row.avgCostUsd ?? 0) + cost; row.prices++ }
          const input = a.usage?.inputTokens, output = a.usage?.outputTokens
          if (input !== undefined || output !== undefined) {
            row.avgTokens = (row.avgTokens ?? 0) + (input ?? 0) + (output ?? 0); row.tokens++
          }
          if (previous && previous.result !== 'passed') {
            rate(row.retryPass, pass)
            const pathKey = key + ':' + refKey(previous.ref)
            const path = paths.get(pathKey) ?? { band, from: previous.ref, to: a.ref, count: 0, passedAfter: 0 }
            paths.set(pathKey, path)
            path.count++
            if (pass) path.passedAfter++
          }
        }
        previous = a
      }
      if (attempts > 1) t.escalated++
    }
  }
  if (totals.firstPass.n) totals.avgAttempts = validCount / totals.firstPass.n
  for (const [m, n] of modelTimes) m.avgMs! /= n
  report.byModel = [...modelMap.values()]
  report.byProvider = [...providers.values()]
  report.byBandModel = [...bandRows.values()].map(({ times, prices, tokens, ...row }) => {
    if (times) row.avgMs! /= times
    if (prices) row.avgCostUsd! /= prices
    if (tokens) row.avgTokens! /= tokens
    return row
  })
  report.byType = [...types.values()]
  for (const t of report.byType) if (t.avgMs !== undefined) t.avgMs /= typeTimes.get(t.type)!
  report.escalations = [...paths.values()]
  report.daily = [...days.values()]
  report.routing = routingHistory(filteredJobs(jobs, q, now), now)
  return report
}

/** Quote every cell (RFC 4180) and protect spreadsheet readers from formula execution. */
export function buildCsv(jobs: JobInfo[], q: StatsQuery, now: number) {
  const lines: string[] = []
  function append(fields: (string | number | undefined)[]) {
    lines.push(fields.map(value => {
      let text = String(value ?? '')
      if (typeof value === 'string' && /^\s*[=+@-]|^[\t\r\n]/.test(text)) text = "'" + text
      return '"' + text.replace(/"/g, '""') + '"'
    }).join(','))
  }
  append(['作业', '项目', '作业创建时间', '子任务', '尝试', '角色', '连接 ID', '模型', '开始时间', '结束时间', '耗时毫秒', '结果', '额度问题', '输入 token', '输出 token', '已知 API 费用 USD', '厂商', '连接名称', '计费方式', '缓存读取 token', '缓存写入 token'])
  const iso = (ts?: number) => ts === undefined ? undefined : new Date(ts).toISOString()
  for (const j of filteredJobs(jobs, q, now)) {
    for (const c of calls(j)) append([j.id, j.repoPath, iso(j.createdAt), c.subtask, c.attempt, c.role, c.ref.agent, c.ref.model,
      iso(c.startedAt), iso(c.finishedAt), duration(c.startedAt, c.finishedAt), c.result, c.quota ? '是' : '否',
      c.usage?.inputTokens, c.usage?.outputTokens, callCharge(c.ref,c.usage).usd, providerOf(j,c.ref), j.connectionSnapshot?.[c.ref.agent]?.name ?? c.ref.agent,
      callCharge(c.ref,c.usage).kind, c.usage?.cacheReadTokens, c.usage?.cacheWriteTokens])
  }
  return '\ufeff' + lines.join('\r\n') + '\r\n'
}

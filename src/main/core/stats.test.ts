import { describe, expect, it } from 'vitest'
import type { Attempt, JobInfo, ModelRef, ReviewRecord, SubtaskInfo } from '../../shared/types'
import { MODEL_OPTIONS } from './agents'
import { LEGACY_STRATEGIES } from './legacyStrategies'
import { buildCsv, buildStats, todayClaudeCost } from './stats'
import { recommend } from './recommend'

const strategy = LEGACY_STRATEGIES[0]
const [luna, sol, astra] = strategy.ladders.easy
const sonnet = strategy.altReviewers!.codex, opus = strategy.ladders.design[0]
const now = +new Date(2026, 9, 15, 12)
const hour = 3_600_000, day = 24 * hour
const attempt = (ref: ModelRef, result: Attempt['result'], extra: Partial<Attempt> = {}): Attempt =>
  ({ n: 1, ref, startedAt: now - 9000, finishedAt: now - 3000, result,
    ...((result === 'failed' || result === 'error') && {cause:'quality' as const}), ...extra })
const subtask = (attempts: Attempt[], extra: Partial<SubtaskInfo> = {}): SubtaskInfo => ({
  key: 'a', id: 'a', title: '任务', prompt: '修改', acceptance: '测试', type: 'feature', difficulty: 2,
  dependsOn: [], status: 'passed', ladder: attempts.map(a => a.ref), attempts, ...extra
})
const job = (subtasks: SubtaskInfo[], extra: Partial<JobInfo> = {}): JobInfo => ({
  id: 'job', repoPath: 'D:/demo', title: '作业', prompt: '执行', mode: 'auto', status: 'merged', createdAt: now - hour,
  worktreePath: 'work', branch: 'task', baseBranch: 'main', subtasks, ...extra
})
const review = (ref: ModelRef, pass: boolean, extra: Partial<ReviewRecord> = {}): ReviewRecord =>
  ({ ref, pass, feedback: '', ...extra })

describe('统计口径', () => {
  it('counts a selected model reply once as chat without creating dispatch quality samples', () => {
    const chat = job([], {mode:'manual', manual:sol, manualChat:true, status:'answered', planStartedAt:now-2000,
      planFinishedAt:now, planUsage:{inputTokens:15, outputTokens:4}})
    const stats = buildStats([chat], {}, now)
    expect(stats.byModel).toMatchObject([{ref:sol,role:'chat',calls:1}])
    expect(stats.totals.subtasks).toBe(0)
    expect(stats.byBandModel).toEqual([])
  })
  it('does not count an unstarted queued or cancelled follow-up as a model call', () => {
    const queued = job([], { id:'second', parentId:'first', conversationId:'first', status:'queued' })
    const cancelled = job([], { ...queued, id:'third', mode:'consensus', status:'cancelled', consensus:{
      opinions:[{ ref:sol, streamId:'third-p1', status:'error', error:'在开始前已取消' }]
    } })
    expect(buildStats([queued, cancelled], {}, now).byModel).toEqual([])
  })
  it('从作业快照恢复已删除连接的厂商与显示名，仅将同厂连接累计至对应厂商', () => {
    const a={agent:'model-a',model:'x'}, b={agent:'model-b',model:'same'}, unrelated={agent:'another',model:'x'}
    const j=job([subtask([
      attempt(a,'failed',{usage:{billing:'api',costUsd:.25,inputTokens:10}}),
      attempt(b,'passed',{usage:{billing:'api',costUsd:.75,inputTokens:3}}),
      attempt(unrelated,'passed',{usage:{outputTokens:4}})
    ])],{mode:'manual',connectionSnapshot:{
      'model-a':{name:'原显示名',provider:'acme',models:{x:'模型 X'}},
      'model-b':{name:'另一个账户',provider:'acme',models:{same:'模型 Y'}},
      another:{name:'未报价的 API',provider:'other',models:{x:'模型 Z'}}
    }})
    const r=buildStats([j],{},now)
    expect(r.byProvider).toEqual(expect.arrayContaining([
      {provider:'acme',calls:2,inputTokens:13,outputTokens:0,costUsd:1},
      {provider:'other',calls:1,inputTokens:0,outputTokens:4}
    ]))
    expect(r.byModel.find(m=>m.ref===a)).toMatchObject({connectionName:'原显示名',modelName:'模型 X',provider:'acme',reportedCostCalls:1})
    expect(r.totals.codexTokens).toEqual({input:0,output:0})
    expect(r.totals.claudeCostUsd).toBe(0)
    // A third-party provider's reported cost still counts in the overall total and the daily chart.
    expect(r.totals.reportedCostUsd).toBe(1)
    expect(r.daily.at(-1)).toMatchObject({ claudeCostUsd: 0, costUsd: 1 })
    expect(buildCsv([j],{},now)).toContain('原显示名')
  })
  it('排除未判定、取消、跳过和额度的质量样本，用相邻有效尝试和最终状态统计升级', () => {
    const j = job([
      subtask([attempt(sonnet, 'skipped', { quota: true }), attempt(sonnet, 'cancelled'), attempt(luna, 'failed'),
        attempt(sonnet, 'error', { quota: true, usage: { costUsd: 1.5 } }), attempt(sol, 'error'), attempt(astra, 'passed')]),
      subtask([attempt(luna, 'failed'), attempt(sol, 'failed')], { status: 'failed' }),
      subtask([attempt(luna, undefined)], { status: 'running' })
    ])
    const r = buildStats([j], {}, now)
    expect(r.totals).toMatchObject({ subtasks: 3, firstPass: { n: 2, pass: 0 }, avgAttempts: 2.5, quotaHits: 2, failedSubtasks: 1, claudeCostUsd: 1.5 })
    expect(r.byModel.find(s => s.ref === sonnet)).toMatchObject({ calls: 3, firstPass: { n: 0, pass: 0 }, quotaHits: 2 })
    expect(r.byBandModel.find(s => s.ref === sol)).toMatchObject({ firstPass: { n: 0, pass: 0 }, attemptPass: { n: 2, pass: 0 } })
    expect(r.byBandModel.find(s => s.ref === astra)).toMatchObject({ attemptPass: { n: 1, pass: 1 } })
    expect(r.escalations).toEqual([{ band: 'easy', from: luna, to: sol, count: 2, passedAfter: 0 },
      { band: 'easy', from: sol, to: astra, count: 1, passedAfter: 1 }])
    expect(r.byType).toMatchObject([{ type: 'feature', subtasks: 3, firstPass: { n: 2, pass: 0 }, escalated: 2, upgrades: 3, failed: 1, avgMs: 6000, costUsd: 1.5 }])
  })
  it('手动计入执行和总花费，难度档只使用自动；执行、整次尝试和审核分别计时', () => {
    const paid = attempt(sonnet, 'passed', { startedAt: now - 50, execFinishedAt: now - 40, finishedAt: now - 10, usage: { costUsd: .3, inputTokens: 10 } })
    const a = attempt(luna, 'passed', { startedAt: now - 100, execFinishedAt: now - 75, finishedAt: now,
      usage: { inputTokens: 13, outputTokens: 9 }, reviews: [review(sonnet, true, { startedAt: now - 50, finishedAt: now - 20, usage: { costUsd: .75 } })] })
    const r = buildStats([job([subtask([paid])], { mode: 'manual' }), job([subtask([a], { type: 'design', difficulty: 3 })])], {}, now)
    expect(r.byBandModel).toEqual([{ band: 'design', ref: luna, firstPass: { n: 1, pass: 1 }, retryPass: { n: 0, pass: 0 }, attemptPass: { n: 1, pass: 1 },
      avgMs: 100, avgTokens: 22, avgCostUsd: .75 }])
    expect(r.byModel.find(s => s.ref === sonnet && s.role === 'execute')?.avgMs).toBe(10)
    expect(r.byModel.find(s => s.ref === luna)?.avgMs).toBe(25)
    expect(r.byModel.find(s => s.role === 'review')?.avgMs).toBe(30)
    expect(r.totals).toMatchObject({ claudeCostUsd: 1.05, claudeTokens: { input: 10, output: 0 }, codexTokens: { input: 13, output: 9 } })
  })
  it('双审必须有两家各一份有效结论；终审只算有效判定', () => {
    const pairs = [
      [review(sonnet, true), review(astra, false)], [review(astra, true), review(sonnet, false)],
      [review(sonnet, true), review(astra, true)], [review(sonnet, false), review(astra, false)],
      [review(sonnet, false, { error: 'error' }), review(astra, true)], [review(astra, true), review(sol, true)]
    ]
    const j = job(pairs.map(reviews => subtask([attempt(luna, 'passed', { reviews })])))
    const final = { ref: astra, verdict: 'concerns' as const, issues: [], summary: '' }
    const r = buildStats([j, job([], { finalReview: final }), job([], { finalReview: final, status: 'review' }),
      job([], { finalReview: { ...final, verdict: 'error' } })], {}, now)
    expect(r.dualReview).toEqual({ attempts: 4, agree: 2, claudePassCodexFail: 1, codexPassClaudeFail: 1 })
    expect(r.finalReview).toEqual({ total: 2, concerns: 2, mergedWithConcerns: 1 })
    expect(r.byModel.find(s => s.ref === sonnet && s.role === 'review')).toMatchObject({ calls: 5, reviewPass: { n: 4, pass: 2 } })
  })
  it('不同角色正确归属，避免重复计入验收总量，跨午夜按实际完成时刻计价', () => {
    const yesterday = +new Date(2026, 9, 14, 23, 59)
    const j = job([subtask([attempt(astra, 'passed', { reviewUsage: { billing:'api', costUsd: 2 }, reviews: [review(sonnet, true, { usage: { billing:'api', costUsd: 2 } })] })])],
      { leader: astra, planRef: sonnet, planStartedAt: yesterday, planFinishedAt: now, planUsage: { billing:'api', costUsd: 1 },
        createdAt: yesterday, finalReview: { ref: sonnet, verdict: 'pass', summary: '好', issues: [], finishedAt: now, usage: { billing:'api', costUsd: 3 } } })
    const c = job([], { mode: 'consensus', leader: astra, consensus: {
      opinions: [{ ref: sonnet, streamId: 'p', status: 'done', startedAt: yesterday, finishedAt: yesterday, usage: { billing:'api', costUsd: 4 } }],
      synthRef: sonnet, synthStartedAt: now, synthFinishedAt: now, synthUsage: { billing:'api', costUsd: 5 } } })
    const r = buildStats([j, c], {}, now)
    expect(r.totals.claudeCostUsd).toBe(15)
    expect(r.daily).toHaveLength(30)
    expect(r.daily.at(-1)).toEqual({ date: '2026-10-15', jobs: 1, claudeCostUsd: 11, costUsd: 11 })
    expect(r.totals.reportedCostUsd).toBe(15)
    expect(todayClaudeCost([j, c], now)).toBe(11)
    expect(new Set(r.byModel.map(m => m.role)).size).toBe(6)
    expect(r.byModel.find(m => m.role === 'plan')?.ref).toEqual(sonnet)
    expect(r.byModel.find(m => m.role === 'synthesis')?.ref).toEqual(sonnet)
  })
  it('单人补答后，旧意见和两次汇总各计一次，按实际调用日累计费用', () => {
    const yesterday = now - day
    const discussion = job([], { mode: 'consensus', createdAt: yesterday, finishedAt: now, leader: astra, consensus: {
      opinions: [
        { ref: sol, streamId: 'p1', status: 'done', startedAt: yesterday, usage: { inputTokens: 13 } },
        { ref: sonnet, streamId: 'p2', status: 'done', startedAt: now, usage: { costUsd: .25, inputTokens: 17 } }
      ],
      previousCalls: [
        { role: 'opinion', ref: sonnet, startedAt: yesterday, usage: { costUsd: .125, inputTokens: 2 } },
        { role: 'synthesis', ref: astra, finishedAt: yesterday, usage: { outputTokens: 3 } }
      ],
      synthRef: astra, synthStartedAt: now, synthUsage: { outputTokens: 7 }
    } })
    const report = buildStats([discussion], {}, now)
    expect(report.byModel.find(m => m.role === 'opinion' && m.ref.agent === 'claude')).toMatchObject({ calls: 2, inputTokens: 19 })
    expect(report.byModel.find(m => m.role === 'synthesis')).toMatchObject({ calls: 2, outputTokens: 10 })
    expect(report.byModel.find(m => m.ref.model === sol.model)?.calls).toBe(1)
    expect(report.totals.claudeCostUsd).toBe(.375)
    expect(todayClaudeCost([discussion], now)).toBe(.25)
    expect(buildCsv([discussion], {}, now).trimEnd().split('\r\n')).toHaveLength(6)
  })
  it('兼容阶段 2/3、旧策略缺失和缺计时，只用创建时间与项目筛选', () => {
    const a = attempt(luna, 'passed', { finishedAt: undefined, reviewUsage: { costUsd: .12 } })
    const stage2 = job([subtask([a])], { strategyId: 'balanced', planUsage: { inputTokens: 4 } })
    const stage3 = job([], { strategyId: 'removed', leader: sonnet, planUsage: { costUsd: .25 }, finalReview: {
      ref: sonnet, verdict: 'pass', summary: '', issues: [] } })
    const jobs = [stage2, stage3, job([], { createdAt: now - 8 * day, finishedAt: now }), job([], { repoPath: 'other' })]
    const r = buildStats(jobs, { sinceDays: 7, repoPath: stage2.repoPath }, now)
    expect(r.totals.jobs).toBe(2)
    expect(r.totals.claudeCostUsd).toBe(.37)
    expect(r.byBandModel[0].avgMs).toBeUndefined()
    expect(r.byModel.every(m => m.avgMs === undefined)).toBe(true)
    expect(r.byModel.find(m => m.role === 'review')?.reviewPass).toEqual({ n: 0, pass: 0 })
    expect(recommend(jobs, strategy, 'time', MODEL_OPTIONS, now)).toHaveLength(4)
  })
  it('CSV 与统计使用同一组调用和筛选，包含 BOM、正确转义和公式防护', () => {
    const j = job([subtask([attempt(sol, 'cancelled'), attempt(astra, 'passed', { reviews: [review(sonnet, true)] })])],
      { id: '=危险', repoPath: 'D:/a,"b"' })
    const csv = buildCsv([j, job([])], { repoPath: j.repoPath }, now)
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv).toContain('"\'=危险","D:/a,""b"""')
    const calls = buildStats([j], {}, now).byModel.reduce((n, m) => n + m.calls, 0)
    expect(csv.trimEnd().split('\r\n')).toHaveLength(1 + calls)
  })
  it('2000 个三子任务作业在 1500ms 内生成报告', () => {
    const all = Array.from({ length: 2000 }, (_, i) => job(Array.from({ length: 3 }, (_, k) => subtask((i + k) % 2
      ? [attempt(luna, 'failed'), attempt(sol, 'passed')] : [attempt(luna, 'passed')]))))
    const start = performance.now()
    const r = buildStats(all, {}, now)
    expect(performance.now() - start).toBeLessThan(1500)
    expect(r.totals).toMatchObject({ jobs: 2000, subtasks: 6000, avgAttempts: 1.5 })
  })
})

describe('阶梯估算和推荐', () => {
  const measured = (ref: ModelRef, passed: boolean, ms: number, cost: number) => attempt(ref, passed ? 'passed' : 'failed',
    {startedAt:now-ms, finishedAt:now, reviews:[review(sonnet,true,{usage:{costUsd:cost}})]})
  const sample = (ref: ModelRef, win: number, n: number, ms: number, cost: number) =>
    Array.from({length:n}, (_,i) => subtask([measured(ref,i<win,ms,cost)]))
  const handoffs = (from: ModelRef, to: ModelRef, win: number, n: number) =>
    Array.from({length:n}, (_,i)=>subtask([measured(from,false,500,2), measured(to,i<win,2,1)]))
  const run = (tasks: SubtaskInfo[], easy: ModelRef[]) =>
    recommend([job(tasks)],{...strategy,ladders:{...strategy.ladders,easy}},'time',MODEL_OPTIONS,now)[0]

  it('同一模型首派 90/100 和定向接手 30/100 分别估算，跳过额度且不把已通过后的调用当成接手', () => {
    const tasks = [...sample(astra,90,100,20,1), ...handoffs(luna,astra,30,100),
      subtask([measured(sol,true,10,1),measured(astra,true,2,1)])]
    tasks.at(-2)!.attempts.splice(1,0,attempt(opus,'skipped',{quota:true}))
    const report = buildStats([job(tasks)],{},now)
    expect(report.byBandModel.find(r=>r.ref===astra)).toMatchObject({firstPass:{n:100,pass:90},retryPass:{n:100,pass:30}})
    expect(report.escalations).toEqual([{band:'easy',from:luna,to:astra,count:100,passedAfter:30}])
    expect(run(tasks,[astra]).current.pFailAll).toBeCloseTo(11/102,12)
    const e = run(tasks,[luna,astra]).current
    expect(e.pFailAll).toBeCloseTo(101/102 * 72/103,12)
    expect(e).toMatchObject({minFirstSamples:100,minRetrySamples:100,confidenceLevel:.9})
    const firstMean = 101/102, retryMean = 72/103
    const firstVar = firstMean*(1-firstMean)/103, retryVar = retryMean*(1-retryMean)/104
    const sd = Math.sqrt(firstVar*retryVar + firstVar*retryMean**2 + retryVar*firstMean**2)
    expect(e.pFailAllRange![0]).toBeCloseTo(e.pFailAll-Math.sqrt(10)*sd,12)
    expect(e.pFailAllRange![1]).toBeCloseTo(e.pFailAll+Math.sqrt(10)*sd,12)
  })

  it('连接和模型名中的分隔符不能把两条不同的定向接手记录合并', () => {
    const ref = (model: string): ModelRef => ({agent:'codex',model})
    const one = handoffs(ref('bar:codex:baz'),ref('foo'),1,3)
    const two = handoffs(ref('baz'),ref('foo:codex:bar'),2,7)
    expect(buildStats([job([...one,...two])],{},now).escalations).toEqual([
      {band:'easy',from:ref('bar:codex:baz'),to:ref('foo'),count:3,passedAfter:1},
      {band:'easy',from:ref('baz'),to:ref('foo:codex:bar'),count:7,passedAfter:2}
    ])
  })

  it('稀疏接手退回保守先验，其他来源只借少量证据且排除当前转移', () => {
    const first = sample(astra,100,100,4,1)
    const direct = handoffs(luna,astra,1,2)
    const firstFail = 3/4
    expect(run([...first,...direct],[luna,astra]).current.pFailAll).toBeCloseTo(firstFail*(1-2/5),12)
    // Nine other transfers are insufficient even though there are eleven total.
    expect(run([...first,...direct,...handoffs(sol,astra,9,9)],[luna,astra]).current.pFailAll).toBeCloseTo(firstFail*(1-2/5),12)
    const pooled = (n:number)=>run([...first,...direct,...handoffs(sol,astra,n*.9,n)],[luna,astra]).current
    const e = pooled(10)
    expect(e.pFailAll).toBeCloseTo(firstFail*(1-(2+1.6*.9)/(5+1.6)),12)
    expect(e.minRetrySamples).toBe(2)
    expect(pooled(100).pFailAllRange).toEqual(e.pFailAllRange)
    const noEdge = run([...sample(luna,0,10,10,1),...first],[luna,astra]).current
    expect(noEdge.pFailAll).toBeCloseTo(11/12 * 2/3,12)
    expect(noEdge.minRetrySamples).toBe(0)
  })

  it.each([5,9])('%i 次全过加上大量接手仍不足以担任首级', n => {
    const tasks = [...sample(astra,92,100,100,1),...sample(opus,n,n,1,1),...handoffs(luna,opus,20,20)]
    const insufficient = run(tasks,[opus])
    expect(insufficient.suggested).toBeUndefined()
    expect(insufficient.reason).toContain('首次尝试只有 ' + n + ' 次记录，至少需要 10 次')
    expect(run(tasks,[astra]).suggested).toBeUndefined()
  })

  it('10/10 的点估计能过而成对风险门禁拒绝，积累充分证据后接受更快的模型', () => {
    const reference = sample(astra,92,100,100,1)
    const few = [...reference,...sample(opus,10,10,1,1)]
    const before = run(few,[astra]), optimistic = run(few,[opus]).current
    expect(optimistic.pFailAll).toBeLessThan(before.current.pFailAll+.02)
    expect(optimistic.expMs).toBeLessThan(before.current.expMs!*.9)
    expect(optimistic.pFailAllRange![1]).toBeGreaterThan(.30)
    expect(before.suggested).toBeUndefined()
    expect(before.reason).toContain('点估计满足要求')
    const enough = [...reference,...sample(opus,100,100,1,1)]
    const after = run(enough,[astra])
    expect(after.suggested?.ladder).toEqual([opus])
    expect(after.reason).toContain('90% 保守区间')
    expect(after.reason).toContain('首级样本 100 次')
    expect(run(enough,[astra])).toEqual(after)
  })

  it('比较共用首级的两条阶梯时共用同一个后验，后段有充分证据可换更快的接手模型', () => {
    const tasks = sample(luna,5,10,1,1)
    // Luna was itself a takeover on these harder jobs. Its first-pass sample stays at ten.
    for (let i=0; i<500; i++) {
      for (const [ref,passes,ms] of [[astra,250,100],[opus,300,10]] as const) {
        tasks.push(subtask([measured(sol,false,1000,2),measured(luna,false,1,1),measured(ref,i<passes,ms,1)]))
      }
    }
    const r = run(tasks,[luna,astra])
    expect(r.suggested?.ladder).toEqual([luna,opus])
    expect(r.suggested).toMatchObject({minFirstSamples:10,minRetrySamples:500})
    expect(r.current.pFailAllRange![1]-r.current.pFailAllRange![0]).toBeGreaterThan(.4)
  })

  it.each([0,.5,1])('通过比例 %s 的失败区间包住点估计并随样本收窄', fraction => {
    let previous = 2
    for (const n of [0,10,40,200]) {
      const e = run(sample(astra,n*fraction,n,10,1),[astra]).current
      const [low,high] = e.pFailAllRange!
      expect(low).toBeGreaterThanOrEqual(0)
      expect(high).toBeLessThanOrEqual(1)
      expect(low).toBeLessThanOrEqual(e.pFailAll)
      expect(high).toBeGreaterThanOrEqual(e.pFailAll)
      expect(high-low).toBeLessThan(previous)
      previous = high-low
    }
  })

  it('依靠全部策略最近90天的有效样本；平滑、累计成本与耗时，两个优化目标给出不同阶梯', () => {
    // 80/200 first passes; 108/120 Sol takeovers; 11/12 Astra takeovers.
    const tasks = [...Array.from({length:200}, (_,i) => subtask([measured(luna,i<80,100,10),
      ...(i>=80 ? [measured(sol,i<188,80,.01)] : []), ...(i>=188 ? [measured(astra,i<199,200,1)] : [])])),
      ...sample(sol,95,100,80,.01), ...sample(astra,88,100,200,1), ...sample(opus,500,500,1,20)]
    const jobs = [job(tasks, { strategyId: 'different' }), job(sample(luna, 0, 50, 5000, 5), { mode: 'manual' }),
      job(sample(luna, 0, 50, 5000, 5), { createdAt: now - 91 * day })]
    const cheap = recommend(jobs, strategy, 'claude', MODEL_OPTIONS, now)[0]
    const fast = recommend(jobs, strategy, 'time', MODEL_OPTIONS, now)[0]
    expect(cheap.current.pFailAll).toBeCloseTo(121/202 * 14/123 * 3/15)
    expect(cheap.current.expMs).toBeCloseTo(100 + 121/202 * 80 + 121/202 * 14/123 * 200)
    expect(cheap.current.expClaudeUsd).toBeCloseTo(10 + 121/202 * .01 + 121/202 * 14/123)
    expect(cheap.suggested?.ladder[0]).toEqual(sol)
    expect(fast.suggested?.ladder[0]).toEqual(opus)
    for (const r of [cheap, fast]) {
      const e = r.suggested!, last = e.ladder.at(-1)!
      expect(MODEL_OPTIONS[last.agent].find(m => m.id === last.model)?.tier).toBe('strong')
      expect(e.pFailAll).toBeLessThanOrEqual(r.current.pFailAll + .02)
      expect(new Set(e.ladder.map(ref => ref.model)).size).toBe(e.ladder.length)
      expect(e.minSamples).toBeGreaterThanOrEqual(10)
    }
    // Astra alone is cheaper than the current chain but fails > 2pp more often.
    expect(cheap.suggested?.ladder).not.toEqual([astra])
  })
  it('样本不足、时间未知或低于10%改善均没有建议', () => {
    const few = recommend([job(sample(luna, 4, 4, 3, 1))], strategy, 'time', MODEL_OPTIONS, now)[0]
    expect(few.suggested).toBeUndefined()
    expect(few.reason).toMatch(/首次尝试只有 4 次记录，至少需要 10 次/)
    const one = { ...strategy, ladders: { ...strategy.ladders, easy: [astra] } }
    expect(recommend([job(sample(astra, 6, 10, 20, 1))], one, 'claude', MODEL_OPTIONS, now)[0].suggested).toBeUndefined()
    const old = job(Array.from({ length: 12 }, () => subtask([attempt(astra, 'passed', { finishedAt: undefined })])))
    const r = recommend([old], one, 'time', MODEL_OPTIONS, now)[0]
    expect(r.current.expMs).toBeUndefined()
    expect(r.suggested).toBeUndefined()
  })
})

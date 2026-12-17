// Routing and availability: custom connections, quota, reviewers and dual-review recovery.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { JobManager, SettingsStore, astra, auto, availability, backends, callsFor, db, dir, enableProtection, exec, git, jobs, rendezvous, reopenManager, repo, script, settings, settle, sonnet, sub, synthesis, testState, traceCheckpoints } from './jobManager.integration.kit'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import type { ConnectionLevel, JobInfo, ModelRef } from '../shared/types'
import { LegacyAvailabilityStore as AvailabilityStore } from './__fixtures__/legacyStorage'
import { ConnectionRegistry } from './connections'
import { FINAL_REVIEW_SCHEMA, OPINION_SCHEMA, PLAN_SCHEMA, REVIEW_SCHEMA, SYNTHESIS_SCHEMA } from './core/router'
import * as project from './core/projectMerge'
import { DATABASE_FILE } from './storage/database'
import { finalReviewPrompt, synthesisPrompt } from './prompts'
import * as agents from './core/agents'
import { routingHistory } from './core/routingHistory'

it('records a real missing CLI launch on an automatic job without a model quality sample', async () => {
  const actual = await vi.importActual<typeof agents>('./core/agents')
  const run = vi.spyOn(agents,'runAgent').mockImplementation(o=>actual.runAgent({...o, connection:{
    id:o.agent, name:'missing-codex', provider:'openai', protocol:'codex-cli', tierCount:1, models:[],
    executable:join(dir,'missing-codex.exe')
  }}))
  try {
    script.plan = {summary:'Synthetic local launch', subtasks:[sub('launch')]}
    const job = await settle((await auto()).id)
    expect(run).toHaveBeenCalled()
    expect(job.status).toBe('failed')
    for (const a of job.subtasks[0].attempts)
      expect(a).toMatchObject({cause:'environment',failureCode:'execution-failed',feedback:expect.stringContaining('missing-codex.exe')})
    const rows = routingHistory([job],Date.now())
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row.samples).toBe(0)
      expect(row.excluded.environment).toBeGreaterThan(0)
    }
  } finally { run.mockRestore() }
})

it('dispatches from a five-level third-party connection after removing the original providers, without saving a custom strategy', async () => {
  const data = join(dir,'data')
  const registry = new ConnectionRegistry(data,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
  const levels:ConnectionLevel[]=['low','lowerMid','mid','upperMid','high']
  registry.save({id:'third',name:'测试厂商',provider:'third-vendor',protocol:'codex-cli',executable:'fixture',tierCount:5,
    models:levels.map(level=>({id:level,label:'原名称'+level,level,enabled:true}))})
  testState.settings=new SettingsStore(data,registry)
  expect(settings.get().activeStrategyId).toBe('balanced')
  registry.delete('codex')
  registry.delete('claude')
  expect(settings.get().activeStrategyId).toBe('balanced')
  expect(settings.strategy().planner).toEqual({agent:'third',model:'high'})
  settings.save({...settings.get(),activeStrategyId:'connection-third'})
  expect(new SettingsStore(data,registry).get().activeStrategyId).toBe('connection-third')
  testState.jobs=new JobManager(data,settings,()=>{},()=>{},undefined,registry)
  script.plan={summary:'s',subtasks:[sub('test')]}
  let retries=0
  script.review=()=>({pass:retries++>0,feedback:'重做'})
  const ordinaryExec=script.exec
  const prompts:string[]=[]
  script.exec=(cwd,model,prompt)=>{ prompts.push(prompt);return ordinaryExec(cwd,model,prompt) }
  const completed=await settle((await auto()).id)
  expect(completed.status).toBe('review')
  expect(completed.subtasks[0].attempts.map(a=>a.ref.model)).toEqual(['low','lowerMid'])
  expect(completed.planRef?.model).toBe('high')
  expect(completed.subtasks[0].attempts[1].reviews?.[0].ref.model).toBe('mid')
  expect(prompts[1]).toContain('测试厂商 原名称low')
  const old=registry.get('third')!
  registry.save({...old,name:'新厂商名称',models:old.models.map(m=>({...m,enabled:m.level!=='low',label:'新名称'+m.level}))})
  const previous=jobs.list()[0]
  expect(previous.connectionSnapshot?.third).toMatchObject({name:'测试厂商',models:{low:'原名称low'}})
  expect(settings.strategy().ladders.easy[0].model).toBe('lowerMid')
  const opinions=[{ref:{agent:'third',model:'low'},streamId:'o',status:'error' as const,error:'未作答'}]
  expect(synthesisPrompt('问题',opinions,previous.connectionSnapshot)).toContain('测试厂商 原名称low')
  expect(synthesisPrompt('问题',opinions)).toContain('third low')
  const manual=await jobs.run({repoPath:repo,prompt:'write manual.txt',mode:'manual',manual:{agent:'third',model:'mid'}})
  expect((await settle(manual.id)).connectionSnapshot).toEqual({third:{name:'新厂商名称',provider:'third-vendor',models:{mid:'新名称mid'}}})
})

it('uses custom connections for every automatic role and skips a disabled or removed connection', async () => {
  const data = join(dir, 'data')
  const registry = new ConnectionRegistry(data, {isEncryptionAvailable:()=>true, encryptString:s=>Buffer.from(s), decryptString:b=>b.toString()})
  registry.delete('codex')
  registry.delete('claude')
  const register = (id:string, provider:string) => {
    registry.save({id,name:id,provider,protocol:'openai-api',baseUrl:'https://example.org/v1',tierCount:3,
      models:[{id:'main',label:'首选',level:'high',enabled:true}]},'fixture-key')
    return {agent:id,model:'main'}
  }
  const first=register('engine','vendor-a'), same=register('same-vendor','vendor-a'), other=register('other','vendor-b')
  const disabled=register('old','vendor-c')
  registry.save({...registry.get('old')!,models:[{id:'main',label:'已停用',level:'high',enabled:false}]})
  testState.settings=new SettingsStore(data,registry)
  settings.saveStrategy({id:'custom-extended',name:'跨厂',description:'',planner:first,reviewer:same,reviewers:[same,other],
    ladders:{easy:[first],medium:[first],hard:[first],design:[first]}})
  settings.save({...settings.get(),activeStrategyId:'custom-extended',reviewMode:'dual'})
  testState.jobs=new JobManager(data,settings,()=>{},()=>{},undefined,registry)
  await expect(auto(disabled)).rejects.toThrow(/主导模型无效/)
  await expect(auto(astra)).rejects.toThrow(/主导模型无效/)
  script.plan={summary:'s',subtasks:[sub('custom',[],4)]}
  const completed=await settle((await auto()).id)
  expect(completed).toMatchObject({status:'review',planRef:first,finalReview:{ref:first}})
  expect(completed.subtasks[0].attempts[0].reviews?.map(r=>r.ref)).toEqual([same,other])
  expect(script.reads.every(o=>o.connection?.id===o.agent && o.apiKey==='fixture-key')).toBe(true)
  expect(completed.connectionSnapshot?.engine).toEqual({name:'engine',provider:'vendor-a',models:{main:'首选'}})
  expect(readFileSync(join(data,'jobs.json'),'utf8')).not.toContain('fixture-key')
  registry.delete(other.agent)
  const reduced=await settle((await auto()).id)
  expect(reduced.status).toBe('review')
  const subtask=reduced.subtasks[0]
  expect(subtask.attempts[0].reviews?.map(r=>r.ref)).toEqual([same])
  expect(jobs.getEvents(subtask.id).map(e=>e.event)).toContainEqual({kind:'phase',text:expect.stringContaining('双审退化为单审')})
})

it('routes an annotated task to the measured specialist and keeps every role inside a supplier lock', async () => {
  const specialist = {agent:'codex',model:'gpt-6.2-astra@max'}
  const metric = {category:'system',model:specialist.model,provider:'openai',effort:'max',score:97,
    agent:'Codex',costCny:38,costTasks:13,suiteTasks:13,costBasis:'subscription',costPerTaskCny:38/13,costScope:'suite',costTaskIds:[],provisional:false,zeroReasons:[],sourceRow:'test',sourceVersion:'test',date:'2026-11-19',supported:true,ambiguous:false} satisfies import('../shared/octathlon').Measured
  settings.save({...settings.get(),activeStrategyId:'provider-first',preferredProvider:'openai',providerOnly:true,reviewMode:'dual'})
  testState.jobs = new JobManager(join(dir,'data'),settings,()=>{},()=>{},undefined,undefined,async () =>
    ({hard:{system:{ref:specialist,metric}}}))
  await expect(auto(sonnet)).rejects.toThrow(/仅允许/)
  await expect(jobs.run({repoPath:repo,prompt:'x',mode:'manual',manual:sonnet})).rejects.toThrow(/仅允许/)
  await expect(jobs.run({repoPath:repo,prompt:'x',mode:'consensus',participants:[specialist,sonnet]})).rejects.toThrow(/仅允许/)
  script.plan = {summary:'s',subtasks:[{...sub('api',[],4),capability:'system'}]}
  const done = await settle((await auto()).id)
  expect(done).toMatchObject({status:'review',strategy:{allowedProvider:'openai'},subtasks:[{capabilityPick:{ref:specialist},
    attempts:[{ref:specialist}]}]})
  expect(script.reads.length).toBeGreaterThanOrEqual(3)
  expect(script.reads.every(o=>o.agent==='codex')).toBe(true)
  expect(done.subtasks[0].ladder.every(ref=>ref.agent==='codex')).toBe(true)
})

it('attributes late quota from a model run to the CLI configuration that actually started it', async () => {
  const data = join(dir,'data')
  const registry = new ConnectionRegistry(data,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
  testState.settings = new SettingsStore(data,registry)
  testState.availability = new AvailabilityStore(data, () => settings.get(), now => jobs.todayAnthropicCost(now), undefined, Date.now, () => registry.quotaConnections())
  testState.jobs = new JobManager(data,settings,()=>{},()=>{},availability,registry)
  script.answer = async o => {
    expect(o.connection?.id).toBe('codex')
    registry.save({...registry.get('codex')!,args:['--profile','other']})
    o.onEvent({kind:'limit',agent:'codex',status:'rejected',windows:[{name:'daily',utilization:1}]})
    o.onEvent({kind:'error',message:'429 retry-after:300'})
    return {ok:false,error:'429 retry-after:300'}
  }
  const result = await settle((await auto(astra)).id)
  expect(result.status).toBe('failed')
  expect(result.planQuota).toBeUndefined()
  expect(availability!.unavailable('codex')).toBeUndefined()
  expect(availability!.list().find(row => row.agent === 'codex')?.windows).toBeUndefined()
})

it('skips blocked rungs, replaces the leader and reviewer, and reduces dual review to one provider', async () => {
  const quota = enableProtection()
  quota.observeError('claude', '429 insufficient_quota')
  settings.save({ ...settings.get(), activeStrategyId: 'provider-first', preferredProvider:'anthropic', reviewMode: 'dual' })
  script.plan = { summary: 's', subtasks: [sub('easy'), sub('hard', [], 4)] }
  const job = await settle((await auto(sonnet)).id)
  const high: ModelRef = { agent: 'codex', model: 'gpt-6.2-astra@high' }
  expect(job).toMatchObject({ status: 'review', leader: sonnet, planRef: high, finalReview: { ref: high } })
  expect(job.planFinishedAt!).toBeGreaterThanOrEqual(job.planStartedAt!)
  expect(job.finalReview!.finishedAt!).toBeGreaterThanOrEqual(job.finalReview!.startedAt!)
  const [easy, hard] = job.subtasks
  expect(easy.attempts.map(a => a.result)).toEqual(['passed'])
  expect(jobs.getEvents(easy.id).map(e=>e.event)).toContainEqual({kind:'phase',text:expect.stringMatching(/额度分流.*Claude.*\d\d:\d\d/)})
  expect(easy.attempts[0].ref).toEqual({ agent: 'codex', model: 'gpt-6-luna@low' })
  expect(easy.attempts[0].execFinishedAt!).toBeGreaterThanOrEqual(easy.attempts[0].startedAt)
  expect(hard.attempts.map(a => a.result)).toEqual(['passed'])
  for (const a of [easy.attempts[0], hard.attempts[0]]) {
    expect(a.reviews?.map(r => r.ref)).toEqual([{agent:'codex',model:'gpt-6.2-sol@medium'}])
    expect(a.reviews![0].finishedAt!).toBeGreaterThanOrEqual(a.reviews![0].startedAt!)
  }
  expect(jobs.getEvents(hard.id).map(e => e.event)).toContainEqual({ kind: 'phase', text: expect.stringContaining('双审退化为单审') })
  expect(script.reads.every(c => c.agent === 'codex')).toBe(true)
  expect(script.calls).not.toContain('exec:haiku')
})

it('keeps a daily-capped connection out of planning, execution, review, discussion and synthesis', async () => {
  const quota = enableProtection()
  settings.save({...settings.get(),activeStrategyId:'provider-first',preferredProvider:'anthropic',
    connectionBudgets:{claude:{dailyTokens:100}}})
  quota.budgetFor('claude').record({inputTokens:90,outputTokens:10})
  script.plan = {summary:'offline',subtasks:[sub('easy')]}
  const dispatched = await settle((await auto(sonnet)).id)
  expect(dispatched.status).toBe('review')
  expect(dispatched.planRef?.agent).toBe('codex')
  expect(dispatched.subtasks[0].attempts.map(a=>a.ref.agent)).toEqual(['codex'])
  const discussion = await settle((await jobs.run({repoPath:repo,prompt:'sample',mode:'consensus',
    leader:sonnet,participants:[sonnet,astra]})).id)
  expect(discussion.status).toBe('answered')
  expect(discussion.consensus?.opinions[0]).toMatchObject({status:'error',quota:true,error:expect.stringContaining('每日 Token 上限')})
  expect(discussion.consensus?.opinions[0].startedAt).toBeUndefined()
  expect(discussion.consensus?.synthRef?.agent).toBe('codex')
  expect(callsFor(OPINION_SCHEMA)).toHaveLength(1)
  expect(script.reads.every(call=>call.agent==='codex')).toBe(true)
})

it('gives a recovery time when all remaining rungs are unavailable', async () => {
  const quota = enableProtection()
  script.plan = { summary: 's', subtasks: [sub('easy')] }
  script.answer = async o => {
    if (o.schema === PLAN_SCHEMA) {
      quota.observeError('claude', 'usage limit')
      quota.observeError('codex', 'usage limit')
    }
  }
  const job = await settle((await auto()).id)
  expect(job).toMatchObject({ status: 'failed', error: expect.stringMatching(/所有模型暂不可用.*\d\d:\d\d/) })
  expect(job.subtasks[0].attempts.map(a => a.result)).toEqual(job.subtasks[0].ladder.map(() => 'skipped'))
  expect(script.calls.filter(c => c.startsWith('exec:'))).toEqual([])
  const task = job.subtasks[0], skipped = task.attempts.length
  expect(skipped).toBeGreaterThan(1)
  for (const agent of ['codex','claude']) quota.observe({kind:'limit',agent,status:'allowed',windows:[],overage:false})
  await jobs.run({retrySubtask:{jobId:job.id,subtaskId:task.id}})
  const resumed = await settle(job.id)
  expect(resumed.status).toBe('review')
  expect(resumed.subtasks[0].attempts.slice(skipped)).toMatchObject([{rung:0, ref:task.ladder[0], result:'passed'}])
  expect(script.calls.filter(c => c.startsWith('exec:'))).toEqual(['exec:' + task.ladder[0].model])
})

it('treats a rejected limit during execution as a quota error and retries the next provider', async () => {
  const quota = enableProtection()
  settings.save({ ...settings.get(), activeStrategyId:'provider-first', preferredProvider:'anthropic' })
  script.plan = { summary: 's', subtasks: [sub('easy')] }
  script.execEvent = model => model === 'haiku' ? {
    kind: 'limit', agent: 'claude', status: 'rejected', overage: false, windows: [], resetsAt: Date.now() + 3600000
  } : undefined
  const job = await settle((await auto()).id)
  expect(job.status).toBe('review')
  expect(job.subtasks[0].attempts).toMatchObject([
    { ref: { model: 'haiku' }, result: 'error', quota: true },
    { ref: { model: 'gpt-6-luna@low' }, result: 'passed' }
  ])
  expect(quota.unavailable('claude')?.state).toBe('blocked')
})

it('uses the complete strategy snapshot after the selected custom policy is deleted during planning', async () => {
  const strategy = { ...settings.strategy('codex-first'), id: 'custom-test', name: '自定义', custom: true, reviewer: sonnet }
  strategy.ladders = { ...strategy.ladders, easy: [astra] }
  settings.saveStrategy(strategy)
  script.plan = { summary: 's', subtasks: [sub('x')] }
  const gate = rendezvous()
  script.answer = async o => { if (o.schema === PLAN_SCHEMA) await gate.ready }
  const started = await jobs.run({ repoPath: repo, prompt: 'p', mode: 'auto', strategyId: strategy.id })
  settings.deleteStrategy(strategy.id)
  gate.release()
  const job = await settle(started.id)
  expect(job.status).toBe('review')
  expect(job.strategy).toEqual(strategy)
  expect(job.subtasks[0].ladder).toEqual([astra])
  expect(job.subtasks[0].attempts[0].reviews?.[0].ref).toEqual(sonnet)
})

it('skips unavailable discussion participants and substitutes the synthesis leader', async () => {
  const quota = enableProtection()
  quota.observeError('claude', 'rate limit')
  const req = { repoPath: repo, prompt: 'p', mode: 'consensus' as const, leader: sonnet, participants: [sonnet, astra] }
  const job = await settle((await jobs.run(req)).id)
  expect(job.status).toBe('answered')
  const c = job.consensus!
  expect(c.opinions[0]).toMatchObject({ status: 'error', error: expect.stringContaining('请求限流') })
  expect(c.opinions[0].quota).toBeUndefined()
  expect(c.opinions[0].startedAt).toBeUndefined()
  expect(c.opinions[1].finishedAt!).toBeGreaterThanOrEqual(c.opinions[1].startedAt!)
  expect(c.synthFinishedAt!).toBeGreaterThanOrEqual(c.synthStartedAt!)
  expect(c.synthRef).toEqual(settings.strategy().planner)
  expect(callsFor(OPINION_SCHEMA)).toHaveLength(1)
  quota.observeError('codex', '429')
  const blocked = await settle((await jobs.run(req)).id)
  expect(blocked.status).toBe('failed')
  expect(callsFor(OPINION_SCHEMA)).toHaveLength(1)
  expect(callsFor(SYNTHESIS_SCHEMA)).toHaveLength(1)
  expect(existsSync(blocked.worktreePath)).toBe(false)
})

it('routes hard and easy reviews independently, and uses the chosen leader for planning and one integrated final review', async () => {
  script.plan = { summary: 'two changes', subtasks: [sub('hard', [], 4), sub('easy')] }
  const job = await settle((await auto(sonnet)).id)
  expect(job.status).toBe('review')
  expect(job.leader).toEqual(sonnet)
  expect(callsFor(PLAN_SCHEMA)).toHaveLength(1)
  expect(callsFor(PLAN_SCHEMA)[0]).toMatchObject(sonnet)
  const [hard, easy] = job.subtasks
  expect(hard.attempts[0].ref).toEqual({agent:'codex',model:'gpt-6.2-astra@high'})
  expect(hard.attempts[0].reviews?.map(r => r.ref)).toEqual([sonnet])
  expect(easy.attempts[0].reviews?.map(r => r.ref.model)).toEqual(['gpt-6.2-sol@medium'])
  expect(callsFor(FINAL_REVIEW_SCHEMA)).toHaveLength(1)
  const final = callsFor(FINAL_REVIEW_SCHEMA)[0]
  expect(final).toMatchObject({ ...sonnet, cwd: job.worktreePath })
  for (const word of [job.prompt, 'two changes', 'hard.txt', 'easy.txt']) expect(final.prompt).toContain(word)
  expect(job.finalReview).toMatchObject({ verdict: 'pass', ref: sonnet, usage: { inputTokens: 5 } })
  const latency = (id: string) => jobs.getEvents(id).flatMap(({event}) => event.kind === 'timing' ? [event.timing] : [])
  const jobSpans = latency(job.id)
  expect(jobSpans.map(row => row.phase)).toEqual(expect.arrayContaining(['host-admission', 'planner-call', 'plan', 'final-review-call', 'final-review']))
  const plan = jobSpans.find(row => row.phase === 'plan')!
  expect(jobSpans.find(row => row.phase === 'planner-call')?.parent).toBe(plan.id)
  const taskSpans = latency(hard.id)
  expect(taskSpans.map(row => row.phase)).toEqual(expect.arrayContaining(['attempt-workspace', 'execute', 'review', 'review-seat', 'integrate']))
  expect(taskSpans.find(row => row.phase === 'review-seat')?.parent).toBe(taskSpans.find(row => row.phase === 'review')!.id)
  expect(finalReviewPrompt(job, 'X'.repeat(40001))).toContain('X'.repeat(40000) + '\n…（已截断')
})

it('runs both reviewers concurrently and escalates a rejected candidate with its feedback', async () => {
  settings.save({ ...settings.get(), reviewMode: 'dual' })
  script.plan = { summary: 'hard', subtasks: [sub('x', [], 4)] }
  const firstFiles: boolean[] = []
  const execute = script.exec
  script.exec = (cwd, model, prompt) => {
    firstFiles.push(existsSync(join(cwd, 'x.txt')))
    return execute(cwd, model, prompt)
  }
  let firstPair = 0
  const gate = rendezvous()
  script.answer = async o => {
    if (o.schema !== REVIEW_SCHEMA || firstPair >= 2) return
    firstPair++
    if (firstPair === 2) gate.release()
    await gate.ready
    if (o.agent === 'claude') {
      expect(o.prompt).toContain('不要调用 run_command')
      return { ok: true, value: { pass: false, feedback: '缺少过期处理' }, usage: { inputTokens: 2 } }
    }
    expect(o.prompt).toContain('按现有沙盒权限运行只读命令')
    expect(o.prompt).not.toContain('不要调用 run_command')
    return { ok: true, value: { pass: true, feedback: '' }, usage: { inputTokens: 3, outputTokens: 0 } }
  }
  const job = await settle((await auto()).id)
  const [first, second] = job.subtasks[0].attempts
  expect(job.status).toBe('review')
  expect(first.reviews?.map(r => [r.ref.agent, r.pass])).toEqual([['codex', true], ['claude', false]])
  expect(first.reviewUsage).toEqual({ inputTokens: 5, outputTokens: 0 })
  expect(first.feedback).toBe('【Claude Sonnet】缺少过期处理')
  expect(first.failureCode).toBe('review-rejected')
  expect(second.result).toBe('passed')
  expect(second.ref).toEqual(job.subtasks[0].ladder[1])
  expect(firstFiles).toEqual([false, true])
})

it.each(backends)('restarts on the same candidate, bills every review call and retries only the missing vote (%s)', async backend => {
  const trace = traceCheckpoints()
  reopenManager(backend)
  settings.save({ ...settings.get(), reviewMode: 'dual', finalReview: false })
  script.plan = { summary: 'hard', subtasks: [sub('x', [], 4), sub('dependent', ['x'])] }
  let failed = true
  const revisions: string[] = []
  script.answer = async o => {
    if (o.schema !== REVIEW_SCHEMA || !o.prompt.includes('x.txt') || o.prompt.includes('dependent.txt')) return
    revisions.push((await git(o.cwd, 'rev-parse', 'HEAD')).trim())
    if (o.agent === 'claude' && failed) return { ok: false, error: '连接中断', usage: { inputTokens: 2, costUsd:.125 } }
    return { ok: true, value: { pass: true, feedback: '' }, usage: { inputTokens: 3, costUsd:.25 } }
  }
  const first = await settle((await auto()).id)
  const task = first.subtasks[0]
  expect(first.status).toBe('failed')
  expect(first.subtasks[1].status).toBe('blocked')
  expect(task.attempts).toHaveLength(1)
  expect(task.attempts[0]).toMatchObject({ failureCode: 'review-call-failed', phase: 'reviewing', pinned: true })
  expect(task.attempts[0].reviews?.map(r => r.ref.agent)).toEqual(['codex', 'claude'])
  expect(script.calls.filter(c => c.startsWith('exec:'))).toHaveLength(1)
  failed = false
  reopenManager(backend)
  expect(jobs.todayAnthropicCost(Date.now())).toBe(.125)
  expect(jobs.list()[0].subtasks[0].attempts[0].reviews).toEqual(task.attempts[0].reviews)
  await jobs.run({ retrySubtask: { jobId: first.id, subtaskId: task.id } })
  const done = await settle(first.id)
  const [accepted] = done.subtasks[0].attempts
  expect(done.subtasks[0].attempts).toHaveLength(1)
  expect(new Set(revisions)).toEqual(new Set([accepted.candidateRevision]))
  expect(accepted.reviews?.map(r => r.ref.agent)).toEqual(['codex', 'claude', 'claude'])
  expect(accepted.reviewUsage?.inputTokens).toBe(8)
  expect(trace()).toMatchSnapshot()
  expect(jobs.todayAnthropicCost(Date.now())).toBe(.375)
  expect(done.subtasks.map(s => s.status)).toEqual(['passed', 'passed'])
  expect(script.calls.filter(c => c.startsWith('exec:'))).toHaveLength(2)
  expect(await git(repo, 'for-each-ref', 'refs/baton/drafts')).toBe('')
})

it('enforces planner spend immediately while route scoring is pending before the next checkpoint', async () => {
  const data=join(dir,'data'), entered=rendezvous(), waiting=rendezvous()
  settings.save({...settings.get(),claudeDailyBudgetUsd:1,finalReview:false})
  testState.availability=new AvailabilityStore(data,()=>settings.get(),now=>jobs.todayAnthropicCost(now))
  testState.jobs=new JobManager(data,settings,()=>{},()=>{},availability,undefined,async()=>{
    entered.release()
    await waiting.ready
    return {}
  })
  script.answer=async o=>o.schema===PLAN_SCHEMA ? {ok:true, value:{
    summary:'s',subtasks:[{...sub('x'),capability:'system'}]},usage:{costUsd:1}} : undefined
  const run=await auto(sonnet)
  try {
    await entered.ready
    expect(availability!.unavailable('claude')).toMatchObject({state:'budget',todayCostUsd:1})
    const manual=await jobs.run({repoPath:repo,mode:'manual',manualChat:true,manual:sonnet,prompt:'synthetic'})
    expect((await settle(manual.id)).error).toContain('预算已用完')
    expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual([])
  } finally { waiting.release(); await settle(run.id) }
})

it('charges the first durable dual-review vote and blocks the next manual send while the other seat is pending', async () => {
  const quota=enableProtection()
  settings.save({...settings.get(),reviewMode:'dual',finalReview:false,claudeDailyBudgetUsd:.5})
  script.plan={summary:'dual',subtasks:[sub('x',[],4)]}
  const peer=rendezvous()
  script.answer=async o=>{
    if (o.schema!==REVIEW_SCHEMA) return
    if (o.agent==='codex') { await peer.ready; return }
    return {ok:true,value:{pass:true,feedback:''},usage:{costUsd:.5}}
  }
  const fullHistory=vi.spyOn(jobs,'list')
  const started=await auto()
  try {
    await vi.waitFor(()=>{
      const [saved]:JobInfo[]=JSON.parse(readFileSync(join(dir,'data','jobs.json'),'utf8'))
      expect(saved.subtasks[0]?.attempts[0]?.reviews).toMatchObject([{ref:{agent:'claude'},pass:true}])
    },{timeout:25_000})
    expect(quota.unavailable('claude')).toMatchObject({state:'budget',todayCostUsd:.5})
    expect(fullHistory).not.toHaveBeenCalled()
    const sends=script.calls.filter(c=>c.startsWith('exec:')).length
    const chat=await jobs.run({repoPath:repo,mode:'manual',manualChat:true,manual:sonnet,prompt:'合成交接'})
    expect((await settle(chat.id)).error).toContain('预算已用完')
    expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(sends)
  } finally {
    peer.release()
    await settle(started.id)
    fullHistory.mockRestore()
  }
  expect(quota.unavailable('claude')?.todayCostUsd).toBe(.5)
})

it.each(backends)('recovers a saved vote from an interrupted dual review and unblocks its unstarted dependent on retry (%s)', async backend => {
  reopenManager(backend)
  settings.save({ ...settings.get(), reviewMode: 'dual', finalReview: false })
  script.plan = { summary:'two', subtasks:[sub('first', [], 4), sub('next', ['first'])] }
  const peer = rendezvous()
  let interrupt = true
  script.answer = async o => {
    if (o.schema === REVIEW_SCHEMA && o.agent === 'claude' && interrupt) {
      await peer.ready
      return { ok:false, error:'断开连接' }
    }
  }
  const started = await auto()
  const data = join(dir,'data')
  const restartDir = backend === 'SQLite' ? join(dir,'restarted') : data
  let checkpoint = ''
  try {
    await vi.waitFor(() => {
      const [snapshot]: JobInfo[] = db ? db.loadJobs() : JSON.parse(readFileSync(join(data,'jobs.json'),'utf8'))
      expect(snapshot.subtasks[0]?.attempts[0]?.reviews?.some(r => r.ref.agent === 'codex' && r.pass)).toBe(true)
      checkpoint = JSON.stringify([snapshot])
    }, { timeout:25_000 })
    if (db) {
      // Capture the committed WAL view while the second seat is still awaiting a reply.
      mkdirSync(restartDir)
      const reader = new DatabaseSync(join(data,DATABASE_FILE))
      try { reader.prepare('VACUUM INTO ?').run(join(restartDir,DATABASE_FILE)) }
      finally { reader.close() }
    }
  } finally { interrupt = false; peer.release() }
  await settle(started.id)
  if (!db) writeFileSync(join(data,'jobs.json'),checkpoint)
  reopenManager(backend,restartDir)
  const [recovered] = jobs.list()
  expect(recovered.subtasks.map(s => s.status)).toEqual(['failed','blocked'])
  const before = script.reads.length
  await jobs.run({retrySubtask:{jobId:started.id, subtaskId:recovered.subtasks[0].id}})
  const done = await settle(started.id)
  expect(done.status).toBe('review')
  expect(done.subtasks[0].attempts).toHaveLength(1)
  expect(script.reads.slice(before).filter(o => o.schema === REVIEW_SCHEMA && o.prompt.includes('first.txt') && !o.prompt.includes('next.txt')).map(o => o.agent)).toEqual(['claude'])
})

it.each(backends)('finishes a recorded project merge after restart without merging the revision twice (%s)', async backend => {
  const trace = traceCheckpoints()
  reopenManager(backend)
  settings.save({ ...settings.get(), finalReview:false })
  script.plan = { summary:'done', subtasks:[sub('x')] }
  const j = await settle((await auto()).id)
  const revision = (await git(repo, 'rev-parse', j.branch)).trim()
  j.mergeIntent = { revision, files:[{path:'x.txt', status:'A', additions:1, deletions:0}] }
  if (db) db.saveJobs([j])
  else writeFileSync(join(dir,'data','jobs.json'),JSON.stringify([j]))
  await git(repo, 'merge', '--no-ff', '--no-edit', revision)
  const head = await git(repo, 'rev-parse', 'HEAD')
  const calls = script.calls.length
  reopenManager(backend)
  expect(jobs.list()[0]).toMatchObject({status:'merged', changedFiles:j.mergeIntent.files})
  await vi.waitFor(() => expect(jobs.list()[0].mergeIntent).toBeUndefined(), {timeout:15_000})
  expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(trace()).toMatchSnapshot()
  expect(script.calls).toHaveLength(calls)
})

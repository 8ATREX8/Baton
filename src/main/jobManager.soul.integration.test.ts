import { auto, callsFor, captainFixture, db, git, inspect as investigationStep, jobs, repo, script, settle, settings, sub as writeStep } from './jobManager.integration.kit'
import { calls, todayClaudeCost } from './core/stats'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { RepoContextReader } from './core/repoContext'
import { CAPTAIN_PLAN_SCHEMA, FINAL_REVIEW_SCHEMA, FINDINGS_SCHEMA, REPORT_SCHEMA, OUTCOME_REVIEW_SCHEMA } from './core/router'
import { canMerge } from '../shared/jobs'
import { attemptOutcomes, manualApprovalCandidate, pendingManualChecks, workbenchWave } from '../shared/acceptance'
import * as wt from './core/worktree'
import * as verify from './core/verify'
import { schemaValue } from './core/agents/protocol'
import { conversationTurns } from './jobs/conversationContext'
import { assertJobInvariants } from './jobs/state'
import { NodeHealth } from './jobs/nodeHealth'
import { approvedFinalCheck } from './jobs/finalCheck'
type JobContext = Parameters<typeof approvedFinalCheck>[0]
type ProjectMergePlan = Parameters<typeof approvedFinalCheck>[2]

function sub(key:string,dependsOn:string[]=[], manual=false) {
  return {...writeStep(key,dependsOn),outcomes:[{
    key, title:key+' 功能', steps:'验证 '+key, rejectWhen:'缺少 '+key, protocols:['cli'],
    requiresHostCheck:true,sharedPaths:[],verifyBy:manual?'manual' as const:'auto' as const
  }]}
}
const inspect=(key:string,after:string[]=[])=>({...investigationStep(key,after),outcomes:[]})

it('sends a private handbook only to the captain, corrects bad assignments and reuses a real same-tree vote', async () => {
  const {worker,critic}=await captainFixture()
  script.plan={summary:'补界面',subtasks:[{...sub('ui'),assignedModel:{agent:worker.agent,model:'disabled'},
    fallbackModels:[worker],reviewers:[worker],skipReview:true,writePaths:['ui.txt']}]}
  script.execEvent=()=>({kind:'text',text:'{"s":"OK","a":"未在窄屏核对"}'})
  const job=await settle((await auto()).id)
  const [lead]=callsFor(CAPTAIN_PLAN_SCHEMA)
  expect(lead.systemPrompt).toContain('先查所需工具')
  expect(lead.prompt).toContain('界面开发')
  expect(lead.prompt).not.toMatch(/Octathlon|disabled/)
  expect(job.status,job.error ?? JSON.stringify(job.subtasks)).toBe('review')
  expect(job.subtasks[0]).toMatchObject({assignedModel:worker,reviewers:[critic],skipReview:false,assignReason:expect.stringContaining('补位')})
  expect(script.executions).toHaveLength(1)
  expect(script.executions[0].systemPrompt).not.toContain('先查所需工具')
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)[0]).toMatchObject({...critic,fastCliExit:true,systemPrompt:expect.stringContaining('只读验收')})
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)[0].prompt).toContain('未在窄屏核对')
  expect(callsFor(FINAL_REVIEW_SCHEMA)).toHaveLength(0)
  expect([...calls(job)].filter(c=>c.role==='final')).toEqual([])
  expect(job.dispatchReport?.[0]).toMatchObject({files:['ui.txt'],reviews:1,checked:true,pointer:expect.stringContaining('a:未在窄屏核对')})
  const attempt = job.subtasks[0].attempts[0]
  expect(attempt.scopeChecked).toBe(true)
  expect(attemptOutcomes(job.subtasks[0],attempt)[0]).toMatchObject({status:'passed',revision:attempt.candidateRevision})
  await jobs.workbenchWrite({jobId:job.id,target:'job'},'ui.txt','updated')
  expect(jobs.list().find(row=>row.id===job.id)?.finalReview).toMatchObject({stale:true,tree:attempt.checkedTree})
  assertJobInvariants(job)
})

it('runs a one-model project with host checks and a malformed receipt just once',async()=>{
  const {worker}=await captainFixture(true)
  settings.save({...settings.get(),finalReview:false})
  script.plan={summary:'单人',subtasks:[{...sub('one',[],true),assignedModel:worker,writePaths:['one.txt']}]}
  script.execEvent=()=>({kind:'text',text:'done'})
  const job=await settle((await auto()).id)
  expect(job.status,job.error ?? JSON.stringify(job.subtasks)).toBe('review')
  expect(job.subtasks[0]).toMatchObject({skipReview:true,mustDo:['one.txt exists']})
  expect(script.executions).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
  expect(job.dispatchReport?.[0].pointer).toContain('s:OK')
  expect((await jobs.merge(job.id)).ok).toBe(true)
  expect(existsSync(join(repo,'one.txt'))).toBe(true)
})

it('pins an unauthorized sibling and blocks before any host command, reviewer or integration',async()=>{
  const {worker}=await captainFixture()
  script.plan={summary:'限制目录',subtasks:[{...sub('safe'),assignedModel:worker,writePaths:['src']}]}
  script.exec=cwd=>{writeFileSync(join(cwd,'src-extra.txt'),'unexpected');return true}
  const job=await settle((await auto()).id)
  expect(job.status).toBe('failed')
  const task=job.subtasks[0]
  expect(task.attempts).toHaveLength(1)
  expect(task.attempts[0]).toMatchObject({phase:'rejected',pinned:true,failureCode:'outside-scope',feedback:expect.stringContaining('src-extra.txt')})
  expect(task.attempts[0].checkedRevision).toBeUndefined()
  expect(script.reads).toHaveLength(1)
  expect(existsSync(join(job.worktreePath,'src-extra.txt'))).toBe(false)
  expect(existsSync(join(repo,'src-extra.txt'))).toBe(false)
  assertJobInvariants(job)
})

it('answers one investigation without synthesis and repairs the wire once without replaying the assignment',async()=>{
  const {worker}=await captainFixture(true)
  const plan={summary:'单项',subtasks:[{...inspect('facts'),assignedModel:worker,prompt:'仅调查 README.md 的内容'}]}
  let called=0
  script.answer=async request=>{
    if (request.schema===CAPTAIN_PLAN_SCHEMA) return {ok:true,value:plan}
    if (request.schema!==FINDINGS_SCHEMA) throw Error('unexpected model call')
    if (!called++) return {ok:false,error:'格式',failure:{kind:'output',message:'格式'},invalidWire:'{"f":"事实"}',usage:{inputTokens:11}}
    return {ok:true,value:{findings:'核对说明',evidence:[{source:'README.md:1',observation:'首行记录项目名称'}],limitations:'未实机运行'},usage:{inputTokens:3}}
  }
  const job=await settle((await auto()).id)
  expect(job.status,job.error ?? JSON.stringify(job.subtasks)).toBe('answered')
  expect(job.answer).toContain('README.md:1')
  expect(job.answer).toContain('未实机运行')
  const calls=callsFor(FINDINGS_SCHEMA)
  expect(calls).toHaveLength(2)
  expect(calls[1].prompt).toContain('RETRY_WIRE_ONLY')
  expect(calls[1].prompt).not.toContain('仅调查')
  expect(calls[1].attachments).toBeUndefined()
  expect(job.subtasks[0].attempts[0].usage?.inputTokens).toBe(14)
  expect(callsFor(REPORT_SCHEMA)).toHaveLength(0)
})

it('preserves assignments on a read-only plan and only starts execution at approval',async()=>{
  const {worker,critic}=await captainFixture()
  script.plan={summary:'计划',subtasks:[{...sub('confirm'),assignedModel:worker,reviewers:[critic],writePaths:['confirm.txt']}]}
  const first=await settle((await jobs.run({mode:'auto',permissionMode:'plan',prompt:'先给计划',repoPath:repo})).id)
  expect(first.planProposal?.subtasks?.[0]).toMatchObject({assignedModel:worker,reviewers:[critic]})
  expect(script.executions).toHaveLength(0)
  const result=await jobs.applyPlan(first.id,'auto')
  if (!result.job) throw Error(JSON.stringify(result))
  const applied=await settle(result.job.id)
  expect(applied.status,applied.error ?? JSON.stringify(applied.subtasks)).toBe('review')
  expect(applied.subtasks[0].assignedModel).toEqual(worker)
  expect(script.executions).toHaveLength(1)
  expect(callsFor(CAPTAIN_PLAN_SCHEMA)).toHaveLength(1)
})

it('rejects a bad second step before even starting the valid first step',async()=>{
  const {worker,registry}=await captainFixture(true)
  registry.save({...registry.get(worker.agent)!,args:['--oss']})
  script.plan={summary:'先改后查',subtasks:[
    {...sub('first'),assignedModel:worker,writePaths:['first.txt']},
    {...inspect('web',['first']),assignedModel:worker,requiredTools:['external-read']}
  ]}
  const job=await settle((await auto()).id)
  expect(job.status,job.error).toBe('failed')
  expect(job.error).toContain('external-read')
  expect(script.executions).toHaveLength(0)
})

it('stops after a single repair and one authorized backup, retaining the failed draft and concrete check',async()=>{
  const {worker,critic}=await captainFixture()
  settings.save({...settings.get(),repos:{[repo]:{linkNodeModules:false,checkCommand:'node -e "console.error(\'assertion failed: file.js:20\');process.exit(1)"'}}})
  script.plan={summary:'重试',subtasks:[{...sub('retry'),assignedModel:worker,fallbackModels:[critic],writePaths:['retry.txt']}]}
  let revision=0
  script.exec=cwd=>{writeFileSync(join(cwd,'retry.txt'),String(++revision));return true}
  const job=await settle((await auto()).id)
  const task=job.subtasks[0]
  expect(task.attempts.map(attempt=>attempt.ref),task.stopReason).toEqual([worker,worker,critic])
  expect(job.status).toBe('failed')
  expect(task.attempts.at(-1)).toMatchObject({pinned:true,checkFailureSummary:expect.stringContaining('file.js:20')})
  expect(script.reads).toHaveLength(1)
  expect(existsSync(join(repo,'retry.txt'))).toBe(false)
})

it('folds only after approval and checks all steps in a goal against the actual combined tree',async()=>{
  const {worker}=await captainFixture(true)
  settings.save({...settings.get(),finalReview:false,repos:{[repo]:{linkNodeModules:false,
    checkCommand:'node --version',finalCheckCommand:'node -e "for(const f of [\'a.txt\',\'b.txt\']) require(\'fs\').readFileSync(f)"'}}})
  script.plan={summary:'两个文件',subtasks:[
    {...sub('a',[],true),assignedModel:worker,writePaths:['a.txt']},
    {...sub('b',['a'],true),assignedModel:worker,writePaths:['b.txt']}
  ]}
  script.exec=(cwd,_model,prompt)=>{
    for(const name of ['a.txt','b.txt']) {
      expect(prompt).toContain(name+' exists')
      writeFileSync(join(cwd,name),name)
    }
    return true
  }
  const first=await settle((await jobs.run({repoPath:repo,mode:'auto',permissionMode:'plan',prompt:'规划两个文件'})).id)
  expect(first.planProposal?.foldedStepCount).toBe(2)
  expect(first.planProposal?.subtasks).toHaveLength(2)
  const approved=await jobs.applyPlan(first.id,'auto')
  if (!approved.job) throw Error(JSON.stringify(approved))
  const applied=await settle(approved.job.id)
  expect(applied.status,applied.error ?? applied.subtasks[0]?.stopReason).toBe('review')
  expect(applied.subtasks).toHaveLength(1)
  expect(applied.subtasks[0]).toMatchObject({foldedStepCount:2,mustDo:['a · a.txt exists','b · b.txt exists']})
  expect(script.executions).toHaveLength(1)
  const goal=await settle((await jobs.run({repoPath:repo,mode:'auto',goal:true,prompt:'两个文件'})).id)
  expect(goal,goal.error ?? goal.subtasks[0]?.stopReason).toMatchObject({status:'review',goal:{status:'verified'}})
  assertJobInvariants(goal)
  await jobs.workbenchWrite({jobId:goal.id,target:'job'},'a.txt','editor update')
  const edited=jobs.list().find(j=>j.id===goal.id)!
  expect(edited.goal?.status).toBe('blocked')
  expect(canMerge(edited)).toBe(false)
  await jobs.controlGoal(goal.id,'resume')
  const checked=await settle(goal.id)
  expect(checked.goal?.status,checked.goal?.reason).toBe('verified')
  expect(workbenchWave(checked.subtasks[0],edited.workbench!.head!)?.checkNote).toContain('`node --version`、`node -e "for(const f of [\'a.txt\',\'b.txt\']) require(\'fs\').readFileSync(f)"`')
  expect(script.executions).toHaveLength(2)
},90000)

it('captures appointments for an executable prose plan and applies without replanning',async()=>{
  const {worker,critic}=await captainFixture()
  script.plan={summary:'write prose.txt',subtasks:[]}
  const first=await settle((await jobs.run({repoPath:repo,mode:'auto',permissionMode:'plan',prompt:'文字计划'})).id)
  expect(first.planProposal?.subtasks?.[0]).toMatchObject({assignedModel:worker,reviewers:[critic],writePaths:['prose.txt'],
    outcomes:[{requiresHostCheck:true}]})
  expect(first.planProposal?.markdown).toContain('prose.txt')
  expect(script.executions).toHaveLength(0)
  const applied=await jobs.applyPlan(first.id,'auto')
  if (!applied.job) throw Error(JSON.stringify(applied))
  expect((await settle(applied.job.id)).status).toBe('review')
  expect(callsFor(CAPTAIN_PLAN_SCHEMA)).toHaveLength(1)
  expect(script.executions).toHaveLength(1)
})

it('hands a goal repair only the accepted implementation and the original executor',async()=>{
  const {worker}=await captainFixture(true)
  writeFileSync(join(repo,'verify-goal.cjs'),"require('assert/strict').equal(require('fs').readFileSync('value.cjs','utf8'),'valid')")
  await git(repo,'add','verify-goal.cjs')
  await git(repo,'commit','-qm','goal test')
  settings.save({...settings.get(),finalReview:false,repos:{[repo]:{checkCommand:'node --version',finalCheckCommand:'node verify-goal.cjs',linkNodeModules:false}}})
  script.plan={summary:'value',subtasks:[{...sub('value',[],true),assignedModel:worker,prompt:'update value.cjs',writePaths:['value.cjs']}]}
  script.exec=(cwd,_model,prompt)=>{
    writeFileSync(join(cwd,'value.cjs'),prompt.includes('仅作为诊断数据')?'valid':'broken')
    return true
  }
  const checked=await settle((await jobs.run({repoPath:repo,mode:'auto',goal:true,prompt:'修复内容'})).id)
  expect(checked.goal,checked.error ?? checked.subtasks.at(-1)?.stopReason).toMatchObject({status:'verified',repairs:1})
  expect(checked.subtasks[1]).toMatchObject({assignedModel:worker,ladder:[worker],skipReview:true,writePaths:['value.cjs']})
  expect(script.executions).toHaveLength(2)
  expect(existsSync(join(repo,'value.cjs'))).toBe(false)
  assertJobInvariants(checked)
})

it.each(['single','dual'] as const)('never waives explicitly requested %s review for a solo roster', async reviewMode => {
  const {worker}=await captainFixture(true)
  settings.save({...settings.get(),reviewMode})
  script.plan={summary:'双审',subtasks:[{...sub('solo'),assignedModel:worker,skipReview:true}]}
  const job=await settle((await auto()).id)
  expect(job.status).toBe('failed')
  expect(job.error).toContain(reviewMode === 'single' ? '1 席' : '2 席')
  expect(script.executions).toHaveLength(0)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
})

it('keeps the full acceptance contract for both the executor and reviewer of folded tasks', async () => {
  const {worker,critic}=await captainFixture()
  const first='第一步验收'.repeat(40)+'单独确认无障碍操作'
  const last='确认第二步的兼容性'
  script.plan={summary:'保留完整验收条件',subtasks:[
    {...sub('first'),assignedModel:worker,reviewers:[critic],writePaths:['first.txt'],acceptance:first},
    {...sub('last',['first']),assignedModel:worker,reviewers:[critic],writePaths:['last.txt'],acceptance:last}
  ]}
  script.exec=cwd=>{
    for (const file of ['first.txt','last.txt']) writeFileSync(join(cwd,file),'change')
    return true
  }
  const job=await settle((await auto()).id)
  expect(job.status,job.error ?? job.subtasks[0]?.stopReason).toBe('review')
  expect(job.subtasks[0].foldedStepCount).toBe(2)
  expect(job.subtasks[0].mustDo).toHaveLength(2)
  expect(script.executions).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(1)
  for (const value of ['验证 first','缺少 first','验证 last','缺少 last','"protocols":["cli"]'])
    expect(script.executions[0].prompt).toContain(value)
  for (const criterion of [first,last]) {
    expect(job.subtasks[0].acceptance).toContain(criterion)
    expect(script.executions[0].prompt).toContain(criterion)
    expect(JSON.parse(callsFor(OUTCOME_REVIEW_SCHEMA)[0].prompt).acceptance).toContain(criterion)
  }
})

it.each(['off','local','remote'] as const)('uses only the requested %s repo context in SOUL worker input', async repoContext=>{
  const {worker}=await captainFixture(true)
  settings.save({...settings.get(),finalReview:false})
  const collect=vi.spyOn(RepoContextReader.prototype,'collect').mockImplementation(async request=>({
    repoRoot:repo,collectedAt:0,branch:'test',headSha:'abc123',headSubject:'local-context-sentinel',
    dirty:{staged:0,unstaged:0,untracked:0,unmerged:0,samplePaths:[]},warnings:[],recentCommits:[],
    ...(request.includeRemote && {remote:{fetched:true,commits:[]},pullRequests:{repo:'mock/project',items:[
      {number:1,title:'remote-pr-sentinel',headRef:'fix',baseRef:'main',draft:false,updatedAt:'',url:''}
    ]}})
  }))
  onTestFinished(()=>collect.mockRestore())
  const investigation=repoContext==='remote'
  script.plan={summary:'现场',subtasks:[{...(investigation ? inspect('context') : sub('context',[],true)),assignedModel:worker}]}
  if(investigation) script.answer=async request=>request.schema===CAPTAIN_PLAN_SCHEMA ? {ok:true,value:script.plan} :
    {ok:true,value:{findings:'核对说明',evidence:[{source:'README.md:1',observation:'已检查'}],limitations:'只读'}}
  const job=await settle((await jobs.run({mode:'auto',repoPath:repo,prompt:'核对现场',repoContext})).id)
  expect(job.status,job.error ?? job.subtasks[0]?.stopReason).toBe(investigation?'answered':'review')
  const call=investigation ? callsFor(FINDINGS_SCHEMA)[0] : script.executions[0]
  expect(collect).toHaveBeenCalledTimes(repoContext==='off'?0:1)
  expect(callsFor(CAPTAIN_PLAN_SCHEMA)[0].prompt.includes('local-context-sentinel')).toBe(repoContext!=='off')
  expect(call.prompt.includes('local-context-sentinel')).toBe(repoContext!=='off')
  expect(call.prompt.includes('remote-pr-sentinel')).toBe(investigation)
  expect(call.systemPrompt).not.toContain('local-context-sentinel')
})

it('holds a solo candidate without per-outcome evidence until explicit approval on its checked SHA',async()=>{
  const {worker}=await captainFixture(true)
  settings.save({...settings.get(),finalReview:false})
  script.plan={summary:'仅宿主',subtasks:[{...sub('solo'),assignedModel:worker,writePaths:['solo.txt']}]}
  expect(schemaValue(script.plan,CAPTAIN_PLAN_SCHEMA)).toBe(true)
  const job=await settle((await auto()).id)
  const task=job.subtasks[0], attempt=task.attempts[0]
  expect(attempt).toMatchObject({phase:'reviewing',pinned:true,failureCode:'review-evidence-pending',checkedRevision:attempt.candidateRevision})
  expect(canMerge(job)).toBe(false)
  expect(manualApprovalCandidate(job,task)?.pendingItems[0].key).toBe('solo')
  await expect(jobs.approveSubtask(job.id,task.id,'stale')).rejects.toThrow('已变化')
  await jobs.approveSubtask(job.id,task.id,attempt.candidateRevision!)
  const approved=await settle(job.id)
  expect(canMerge(approved),approved.subtasks[0]?.stopReason).toBe(true)
  expect(script.executions).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
})

it('retains the checked revision without a command and allows check-only recovery after configuration',async()=>{
  const {worker}=await captainFixture()
  const configure=(checkCommand:string)=>settings.save({...settings.get(),repos:{[repo]:{linkNodeModules:false,checkCommand}}})
  configure('')
  script.plan={summary:'补配置',subtasks:[{...sub('pending'),assignedModel:worker,writePaths:['pending.txt']}]}
  const job=await settle((await auto()).id)
  const task=job.subtasks[0], attempt=task.attempts[0]
  expect(attempt).toMatchObject({phase:'checking',failureCode:'check-unavailable',pinned:true})
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
  configure('node --version')
  await jobs.run({retrySubtask:{jobId:job.id,subtaskId:task.id,recheckRevision:attempt.candidateRevision}})
  const next=await settle(job.id)
  expect(next.status,next.subtasks[0]?.stopReason).toBe('review')
  expect(next.subtasks[0].attempts).toHaveLength(1)
  expect(next.subtasks[0].attempts[0].checkedRevision).toBe(attempt.candidateRevision)
  expect(script.executions).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(1)
})

it('checks a new HEAD committed by a failing quick check before any folded full check or repair',async()=>{
  const {worker}=await captainFixture()
  writeFileSync(join(repo,'transform.cjs'),[
    "const {execFileSync}=require('node:child_process')",
    "require('node:fs').writeFileSync('outside.txt','changed')",
    "execFileSync('git',['add','outside.txt'])",
    "execFileSync('git',['-c','user.name=fixture','-c','user.email=t@t','commit','-m','extra'])",
    "process.exit(1)"
  ].join('\n'))
  await git(repo,'add','transform.cjs')
  await git(repo,'commit','-m','transform')
  settings.save({...settings.get(),repos:{[repo]:{linkNodeModules:false,checkCommand:'node transform.cjs',finalCheckCommand:'node --version'}}})
  script.plan={summary:'两步',subtasks:[{...sub('first'),assignedModel:worker,writePaths:['first.txt']},
    {...sub('last',['first']),assignedModel:worker,writePaths:['last.txt']}]}
  const job=await settle((await auto()).id)
  expect(job.subtasks[0]?.foldedStepCount).toBe(2)
  expect(job.subtasks[0].attempts[0]).toMatchObject({pinned:true,failureCode:'outside-scope',feedback:expect.stringContaining('outside.txt')})
  expect(script.executions).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
})

it('does not discard unsaved checkout evidence on a second verification after snapshot failure',async()=>{
  const {worker}=await captainFixture()
  settings.save({...settings.get(),repos:{[repo]:{linkNodeModules:false,checkCommand:''}}})
  script.plan={summary:'保留现场',subtasks:[{...sub('preserve'),assignedModel:worker}]}
  const capture=vi.spyOn(wt,'snapshotAltarEvidence').mockRejectedValue(new Error('test disk failure'))
  onTestFinished(()=>capture.mockRestore())
  const job=await settle((await auto()).id)
  const task=job.subtasks[0], attempt=task.attempts[0]
  expect(attempt.retainedCheckout).toBe(true)
  const unsaved=join(attempt.worktreePath!,'keep.txt')
  writeFileSync(unsaved,'keep')
  await jobs.run({retrySubtask:{jobId:job.id,subtaskId:task.id,recheckRevision:attempt.candidateRevision}})
  const retry=await settle(job.id)
  expect(retry.status).toBe('failed')
  expect(existsSync(unsaved)).toBe(true)
  expect(script.executions).toHaveLength(1)
})

it('keeps first-wire usage when a changed target prevents the schema repair call',async()=>{
  const {worker,registry}=await captainFixture(true)
  script.answer=async()=>{
    registry.save({...registry.get(worker.agent)!,executable:'other-executable'})
    return {ok:false,invalidWire:'invalid',error:'bad wire',usage:{inputTokens:23,outputTokens:12,costUsd:0.02}}
  }
  const job=await settle((await auto()).id)
  expect(job.status).toBe('failed')
  expect(job.planUsage).toMatchObject({inputTokens:23,outputTokens:12,costUsd:0.02})
  expect(script.reads).toHaveLength(1)
})

it('blocks a previously approved reviewer connection that changes target before execution',async()=>{
  const {worker,critic,registry}=await captainFixture()
  script.plan={summary:'冻结审批',subtasks:[{...sub('frozen'),assignedModel:worker,reviewers:[critic],writePaths:['frozen.txt']}]}
  const first=await settle((await jobs.run({mode:'auto',permissionMode:'plan',prompt:'处理文件',repoPath:repo})).id)
  expect(first.planProposal?.subtasks?.[0].reviewers).toEqual([critic])
  registry.save({...registry.get(critic.agent)!,executable:'changed-critic'})
  const applied=await jobs.applyPlan(first.id,'auto')
  if (!applied.job) throw Error(JSON.stringify(applied))
  const next=await settle(applied.job.id)
  expect(next.status).toBe('failed')
  expect(script.executions).toHaveLength(0)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
})

it('does not pass a real rejected outcome even with successful host checks',async()=>{
  const {worker,critic}=await captainFixture()
  script.plan={summary:'分项否决',subtasks:[{...sub('denied'),assignedModel:worker,reviewers:[critic],writePaths:['denied.txt']}]}
  const original=script.answer!
  script.answer=async request=>{
    if(request.schema!==OUTCOME_REVIEW_SCHEMA) return original(request)
    const value={pass:false,feedback:'缺少窄屏入口',blockedByEnvironment:false,followUps:[],
      outcomes:[{key:'denied',status:'rejected',evidence:'窄屏无入口',protocols:['cli']}]}
    if(!schemaValue(value,OUTCOME_REVIEW_SCHEMA)) throw Error('Invalid rejection fixture')
    return {ok:true,value}
  }
  let version=0
  script.exec=cwd=>{writeFileSync(join(cwd,'denied.txt'),String(++version));return true}
  const job=await settle((await auto()).id)
  const task=job.subtasks[0], attempt=task.attempts[0]
  expect(attempt.checkedRevision).toBe(attempt.candidateRevision)
  expect(attemptOutcomes(task,attempt)[0]).toMatchObject({status:'rejected',revision:attempt.candidateRevision})
  expect(job.status).toBe('failed')
  expect(canMerge(job)).toBe(false)
})

it('retains an upgraded connection restriction for a new job, follow-up and missing connection',async()=>{
  const {worker,critic,registry}=await captainFixture()
  settings.save({...settings.get(),activeStrategyId:'connection-codex',captainRef:critic,finalReview:false})
  await expect(auto(critic)).rejects.toThrow(/队长|连接/)
  expect(script.reads).toHaveLength(0)
  script.plan={summary:'限定连接',subtasks:[{...sub('only',[],true),assignedModel:critic,reviewers:[critic]}]}
  const first=await settle((await auto()).id)
  expect(first.status,first.error ?? first.subtasks[0]?.stopReason).toBe('review')
  expect(first.roleAuthorization?.models.map(m=>m.identity.connection)).toEqual(['codex'])
  expect(first.subtasks[0]).toMatchObject({assignedModel:worker,reviewers:[],skipReview:true})
  expect(script.calls).toContain('exec:worker')
  expect(script.reads.map(c=>c.agent)).toEqual(['codex'])
  settings.save({...settings.get(),activeStrategyId:'balanced'})
  script.plan={summary:'追问',subtasks:[{...sub('next',[],true),assignedModel:critic,reviewers:[critic]}]}
  const next=await settle((await jobs.followUp(first.id,'再加下一步')).id)
  expect(next.status,next.error ?? next.subtasks[0]?.stopReason).toBe('review')
  expect(next.roleAuthorization?.models.map(m=>m.identity.connection)).toEqual(['codex'])
  expect(script.reads.map(c=>c.agent)).toEqual(['codex','codex'])
  settings.save({...settings.get(),activeStrategyId:'connection-codex'})
  registry.delete(worker.agent)
  settings.save({...settings.get(),maxParallel:2})
  await expect(auto()).rejects.toThrow(/队长|连接/)
  expect(script.reads).toHaveLength(2)
})

it('refuses a human substitute for the second required vote and resumes only the missing seat on the pinned revision',async()=>{
  const {worker,critic,registry}=await captainFixture()
  const second={...critic,model:'second'}
  const conn=registry.get(critic.agent)!
  registry.save({...conn,models:[...conn.models,{...conn.models[0],id:second.model,label:'second'}]})
  settings.save({...settings.get(),reviewMode:'dual',finalReview:false})
  script.plan={summary:'双审',subtasks:[{...sub('votes'),assignedModel:worker,reviewers:[critic,second],writePaths:['votes.txt']}]}
  const good=script.answer
  let blocked=true
  script.answer=async request=>{
    if (request.schema!==OUTCOME_REVIEW_SCHEMA || request.model!==second.model) return good(request)
    const value={pass:!blocked,blockedByEnvironment:blocked,feedback:blocked?'环境受限':'',followUps:[],
      outcomes:[{key:'votes',status:blocked?'unverified':'passed',protocols:['cli'],evidence:blocked?'待复验':'补验通过'}]}
    expect(schemaValue(value,OUTCOME_REVIEW_SCHEMA)).toBe(true)
    return {ok:true,value}
  }
  const job=await settle((await auto()).id)
  expect(job.status,job.error).toBe('failed')
  const task=job.subtasks[0], attempt=task.attempts[0]
  expect(attempt).toMatchObject({pinned:true,phase:'reviewing',reviewers:[critic,second]})
  expect(attempt.reviews?.filter(r=>r.pass).map(r=>r.ref)).toEqual([critic])
  const sha=attempt.candidateRevision!
  expect(manualApprovalCandidate(job,task)).toBeUndefined()
  await expect(jobs.approveSubtask(job.id,task.id,sha)).rejects.toThrow(/人工放行|验收/)
  expect(canMerge(job)).toBe(false)
  blocked=false
  await jobs.run({retrySubtask:{jobId:job.id,subtaskId:task.id}})
  const result=await settle(job.id)
  expect(canMerge(result),result.error ?? result.subtasks[0]?.stopReason).toBe(true)
  expect(result.subtasks[0].attempts).toHaveLength(1)
  expect(result.subtasks[0].attempts[0].candidateRevision).toBe(sha)
  expect(script.executions).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA).map(c=>c.model).sort()).toEqual(['critic','second','second'])
  assertJobInvariants(result)
})

it('retains a stranded checkout during merge and journals a recoverable copy before retrying cleanup',async()=>{
  const {worker,restart}=await captainFixture()
  settings.save({...settings.get(),finalReview:false,repos:{[repo]:{linkNodeModules:false,
    checkCommand:'node -e "if(require(\'fs\').readFileSync(\'draft.txt\',\'utf8\')===\'1\'){console.error(\'assertion failed: incorrect draft\');process.exit(1)}"'}}})
  script.plan={summary:'草稿保护',subtasks:[{...sub('draft'),assignedModel:worker,writePaths:['draft.txt']}]}
  let n=0
  script.exec=cwd=>{writeFileSync(join(cwd,'draft.txt'),String(++n));return true}
  const capture=vi.spyOn(wt,'snapshotAltarEvidence').mockRejectedValue(new Error('test disk failure'))
  onTestFinished(()=>capture.mockRestore())
  const job=await settle((await auto()).id)
  expect(job.status,job.error ?? job.subtasks[0]?.stopReason).toBe('review')
  const task=job.subtasks[0], first=task.attempts[0]
  expect(first.retainedCheckout).toBe(true)
  const unsaved=join(first.worktreePath!,'keep.txt')
  writeFileSync(unsaved,'unique draft')
  restart()
  const result=await jobs.merge(job.id)
  expect(result).toMatchObject({ok:true,cleanupWarning:expect.stringContaining('保留')})
  expect(readFileSync(unsaved,'utf8')).toBe('unique draft')
  expect(readFileSync(join(repo,'draft.txt'),'utf8')).toBe('2')
  const scope = { jobId:job.id, target:'job' } as const
  const head=await git(repo,'rev-parse','HEAD')
  // The merged notification precedes cleanup. During a disk failure this gap lasts until a later retry.
  expect(jobs.list().find(j=>j.id===job.id)).toMatchObject({status:'merged',mergeIntent:{revision:expect.any(String)}})
  writeFileSync(join(repo,'draft.txt'),'later local edit')
  expect((await jobs.workbenchRead(scope,'draft.txt')).text).toBe('2')
  expect((await jobs.workbenchChanges(scope)).files.map(file=>file.path)).toEqual(['draft.txt'])
  const beforeCleanup = await jobs.workbenchPatch(scope,'draft.txt')
  expect(beforeCleanup.text).toContain('+2')
  expect(beforeCleanup.text).not.toContain('later local edit')
  capture.mockRestore()
  expect(await jobs.merge(job.id)).toMatchObject({ok:true,alreadyMerged:true})
  expect(await git(repo,'rev-parse','HEAD')).toBe(head)
  expect((await jobs.workbenchPatch(scope,'draft.txt')).text).toBe(beforeCleanup.text)
  expect(readFileSync(join(repo,'draft.txt'),'utf8')).toBe('later local edit')
  const evidence='refs/baton/altar-evidence/'+task.id+'/1'
  expect((await git(repo,'show',evidence+':keep.txt')).trim()).toBe('unique draft')
  expect(existsSync(unsaved)).toBe(false)
  expect(existsSync(join(repo,'keep.txt'))).toBe(false)
  await jobs.deleteConversation(job.id)
  expect((await git(repo,'for-each-ref',evidence)).trim()).toBe('')
},60000)

it('attributes a live replacement seat to the provider that actually billed it, without an extra final call',async()=>{
  const {worker,critic,registry}=await captainFixture()
  const alt={agent:'review-backup',model:'alternate'}
  registry.save({id:alt.agent,name:'Backup',provider:'anthropic',protocol:'claude-cli',tierCount:1,models:[
    {id:alt.model,label:'Replacement',level:'single',enabled:true,dispatchable:true}
  ]})
  script.plan={summary:'换席',subtasks:[{...sub('backup'),assignedModel:worker,reviewers:[critic],writePaths:['backup.txt']}]}
  const good=script.answer
  script.answer=async request=>{
    if(request.schema!==OUTCOME_REVIEW_SCHEMA) return good(request)
    if(request.agent===critic.agent) return {ok:false,error:'quota',failure:{kind:'quota',message:'quota'}}
    return {...(await good(request))!,usage:{costUsd:0.24,inputTokens:12,outputTokens:1}}
  }
  const job=await settle((await auto()).id)
  expect(job.status,job.subtasks[0]?.stopReason ?? job.error).toBe('review')
  expect(callsFor(OUTCOME_REVIEW_SCHEMA).map(c=>c.agent)).toEqual([critic.agent,alt.agent])
  expect(job.connectionSnapshot?.[alt.agent]).toMatchObject({provider:'anthropic',models:{alternate:'Replacement'}})
  expect(todayClaudeCost([job],job.finishedAt!)).toBeCloseTo(0.24)
  expect([...calls(job)].filter(c=>c.role==='final')).toHaveLength(0)
},45000)

it('does not silently authorize a changed captain endpoint on the next message',async()=>{
  const {worker,registry}=await captainFixture()
  script.plan={summary:'直接答复',subtasks:[]}
  const first=await settle((await auto()).id)
  expect(first.status,first.error).toBe('answered')
  registry.save({...registry.get(worker.agent)!,executable:'other-executable'})
  expect(()=>jobs.followUp(first.id,'仍用队长')).toThrow(/连接|重新选择/)
  expect(script.reads).toHaveLength(1)
  jobs.updateConversationModel(first.id,worker)
  const next=await settle(jobs.followUp(first.id,'已重选').id)
  expect(next.status,next.error).toBe('answered')
  expect(script.reads).toHaveLength(2)
})

it('does not authorize arbitrary writes or let an empty checklist through in a text-only plan',async()=>{
  const {worker}=await captainFixture(true)
  script.plan={summary:'建议做一些改动，但尚不明确改动位置。',subtasks:[]}
  const prose=await settle((await jobs.run({repoPath:repo,mode:'auto',permissionMode:'plan',prompt:'先提建议'})).id)
  expect(prose.answer).toContain('建议做一些改动')
  expect(prose.planProposal).toBeUndefined()
  await expect(jobs.applyPlan(prose.id,'auto')).rejects.toThrow('没有可执行的完整计划')
  script.plan={summary:'write solo.txt',subtasks:[]}
  const proposal=await settle((await jobs.run({repoPath:repo,mode:'auto',permissionMode:'plan',prompt:'文字计划'})).id)
  expect(proposal.planProposal?.subtasks?.[0]).toMatchObject({assignedModel:worker,writePaths:['solo.txt']})
  const result=await jobs.applyPlan(proposal.id,'auto')
  const applied=await settle(result.job!.id)
  const task=applied.subtasks[0]
  expect(task.attempts[0]).toMatchObject({phase:'reviewing',failureCode:'review-evidence-pending',pinned:true})
  expect(manualApprovalCandidate(applied,task)?.pendingItems).toHaveLength(1)
  expect(canMerge(applied)).toBe(false)
  expect(script.executions).toHaveLength(1)
},60000)

it('forwards the requested context through plan approval without leaking it into the stable system kernel',async()=>{
  const {worker}=await captainFixture()
  const collect=vi.spyOn(RepoContextReader.prototype,'collect').mockImplementation(async request=>({
    repoRoot:repo,collectedAt:0,branch:'topic',headSha:'abc123',headSubject:'captain-context',
    dirty:{staged:0,unstaged:0,untracked:0,unmerged:0,samplePaths:[]},warnings:[],recentCommits:[],
    ...(request.includeRemote && {remote:{fetched:true,commits:[]},pullRequests:{repo:'mock/project',items:[
      {number:1,title:'approval-pr-sentinel',headRef:'fix',baseRef:'main',draft:false,updatedAt:'',url:''}
    ]}})
  }))
  onTestFinished(()=>collect.mockRestore())
  script.plan={summary:'计划',subtasks:[{...sub('view'),assignedModel:worker,writePaths:['view.txt']}]}
  const first=await settle((await jobs.run({repoPath:repo,mode:'auto',permissionMode:'plan',repoContext:'remote',prompt:'看 PR'})).id)
  expect(callsFor(CAPTAIN_PLAN_SCHEMA)[0].prompt).toContain('approval-pr-sentinel')
  const result=await jobs.applyPlan(first.id,'auto')
  const applied=await settle(result.job!.id)
  expect(applied.repoContext).toBe('remote')
  expect(script.executions[0].prompt).toContain('approval-pr-sentinel')
  expect(script.executions[0].systemPrompt).not.toContain('approval-pr-sentinel')
  expect(collect).toHaveBeenCalledTimes(2)
},45000)

it.each([0,1])('stops before full checks or delivery if a quick check leaves untracked residue (exit %i)',async code=>{
  const {worker}=await captainFixture()
  settings.save({...settings.get(),repos:{[repo]:{linkNodeModules:false,
    checkCommand:'node -e "require(\'fs\').writeFileSync(\'extra.txt\',\'x\');process.exit('+code+')"',
    finalCheckCommand:'node -e "require(\'fs\').writeFileSync(\'full-ran.txt\',\'bad\')"'}}})
  script.plan={summary:'边界',subtasks:[{...sub('first'),assignedModel:worker,writePaths:['first.txt']},
    {...sub('last',['first']),assignedModel:worker,writePaths:['last.txt']}]}
  const job=await settle((await auto()).id)
  const task=job.subtasks[0], attempt=task.attempts[0]
  expect(task.foldedStepCount).toBe(2)
  expect(attempt).toMatchObject({failureCode:'outside-scope',feedback:expect.stringContaining('extra.txt')})
  expect(attempt.feedback).not.toContain('full-ran.txt')
  expect(attempt.checkedRevision).toBeUndefined()
  expect(attempt.scopeChecked).not.toBe(true)
  expect(script.executions).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
})

it('replaces an unavailable folded quick check after reconfiguration and resumes the same SHA once',async()=>{
  const {worker}=await captainFixture()
  const configure=(checkCommand:string)=>settings.save({...settings.get(),repos:{[repo]:{linkNodeModules:false,checkCommand,finalCheckMode:'off'}}})
  configure('baton_missing_host_command_xyz --version')
  script.plan={summary:'配置修复',subtasks:[{...sub('first'),assignedModel:worker,writePaths:['first.txt']},
    {...sub('last',['first']),assignedModel:worker,writePaths:['last.txt']}]}
  const job=await settle((await auto()).id)
  const task=job.subtasks[0], attempt=task.attempts[0]
  expect(attempt).toMatchObject({failureCode:'check-unavailable',pinned:true})
  configure('node --version')
  await jobs.run({retrySubtask:{jobId:job.id,subtaskId:task.id,recheckRevision:attempt.candidateRevision}})
  const retry=await settle(job.id)
  expect(retry.status,retry.subtasks[0]?.stopReason).toBe('review')
  expect(retry.subtasks[0].attempts[0]).toMatchObject({checkedRevision:attempt.candidateRevision,checkCommand:'node --version'})
  expect(script.executions).toHaveLength(1)
},60000)

it('keeps the saved provider across a chat detour after the global restriction is lifted',async()=>{
  const {worker,critic,restart}=await captainFixture()
  settings.save({...settings.get(),activeStrategyId:'provider-first',providerOnly:true,preferredProvider:'openai',finalReview:false})
  script.plan={summary:'只需说明',subtasks:[]}
  const first=await settle((await auto(worker)).id)
  expect(first.strategy?.allowedProvider).toBe('openai')
  settings.save({...settings.get(),activeStrategyId:'balanced',providerOnly:false})
  const execute=script.exec
  script.exec=()=>true
  script.execEvent=()=>({kind:'text',text:'临时提问已答复'})
  const chat=await settle(jobs.followUp(first.id,'临时提问',undefined,'plan',true,{mode:'manual',manual:worker}).id)
  expect(chat.status,chat.error).toBe('answered')
  restart()
  script.exec=execute
  script.execEvent=()=>({kind:'text',text:'{"s":"OK"}'})
  script.plan={summary:'接回派单',subtasks:[{...sub('next',[],true),assignedModel:critic,reviewers:[critic],writePaths:['next.txt']}]}
  const next=await settle(jobs.followUp(first.id,'接回',undefined,'auto',false,{mode:'auto',leader:worker}).id)
  expect(next.status,next.error).toBe('review')
  expect(next.strategy?.allowedProvider).toBe('openai')
  expect(next.subtasks[0]).toMatchObject({assignedModel:worker,reviewers:[],skipReview:true})
  expect(script.reads.every(c=>c.agent===worker.agent)).toBe(true)
})

it('uses the saved connection preset when an older SQLite conversation only recorded its strategy ID',async()=>{
  const {worker,critic,restart}=await captainFixture()
  settings.save({...settings.get(),finalReview:false})
  script.plan={summary:'上一次',subtasks:[]}
  const first=await settle((await auto(worker)).id)
  jobs.flushStorage()
  const record=db!.loadJobs().find(j=>j.id===first.id)!
  delete record.strategy
  delete record.dispatchSoul
  delete record.conversationStrategyId
  record.strategyId='connection-codex'
  db!.saveJobs([record])
  restart()
  script.plan={summary:'旧派单追问',subtasks:[{...sub('next',[],true),assignedModel:critic,reviewers:[critic],writePaths:['next.txt']}]}
  const next=await settle(jobs.followUp(first.id,'继续').id)
  expect(next.status,next.error).toBe('review')
  expect(next.strategy?.allowedConnection).toBe('codex')
  expect(next.subtasks[0]).toMatchObject({assignedModel:worker,reviewers:[],skipReview:true})
  expect(script.reads.every(c=>c.agent===worker.agent)).toBe(true)
})

it('retains the dispatch connection through manual detours at selection and actual send after restart',async()=>{
  const {worker,critic,restart}=await captainFixture()
  settings.save({...settings.get(),activeStrategyId:'connection-codex',finalReview:false})
  script.plan={summary:'只需说明',subtasks:[]}
  const first=await settle((await auto(worker)).id)
  expect(first.strategy?.allowedConnection).toBe(worker.agent)
  settings.save({...settings.get(),activeStrategyId:'balanced'})
  script.exec=()=>true
  script.execEvent=()=>({kind:'text',text:'只读回复'})
  const chat=await settle(jobs.followUp(first.id,'只读',undefined,'plan',true,{mode:'manual',manual:worker}).id)
  expect(chat.status,chat.error).toBe('answered')
  restart()
  const saved=jobs.list().find(j=>j.id===chat.id)!
  expect(saved.strategy?.allowedConnection).toBe(worker.agent)
  expect.soft(()=>jobs.updateConversationModel(first.id,critic)).toThrow('仅允许连接')
  const stale={...saved,manual:critic,manualGrant:jobs['models'].manualGrant(critic)}
  await expect(jobs['models'].runOptions(critic,stale)).rejects.toThrow('仅允许连接')
  expect(script.reads.every(c=>c.agent===worker.agent)).toBe(true)
})

it('rechecks the entire captain plan if dispatch scope narrows while the captain is answering',async()=>{
  const {worker,critic}=await captainFixture()
  settings.save({...settings.get(),reviewMode:'off',finalReview:false})
  script.plan={summary:'两步',subtasks:[
    {...sub('early',[],true),assignedModel:worker,writePaths:['early.txt']},
    {...sub('late',['early'],true),assignedModel:critic,writePaths:['late.txt']}]}
  const reply=script.answer
  script.answer=async request=>{
    if(request.schema===CAPTAIN_PLAN_SCHEMA) settings.save({...settings.get(),activeStrategyId:'connection-codex'})
    return reply(request)
  }
  const job=await settle((await auto(worker)).id)
  expect(script.executions).toHaveLength(0)
  expect(job.status).toBe('failed')
  expect(job.error).toMatch(/授权|连接/)
  expect(callsFor(CAPTAIN_PLAN_SCHEMA)).toHaveLength(1)
})

it('reviews through the other live local model when the sole foreign provider is cooling',async()=>{
  const {worker,critic,registry}=await captainFixture()
  const second={...worker,model:'second'}
  const connection=registry.get(worker.agent)!
  registry.save({...connection,models:[...connection.models,{...connection.models[0],id:second.model,label:'Second'}]})
  const cooling=vi.spyOn(NodeHealth.prototype,'cooling').mockImplementation(ref=>ref.agent===critic.agent)
  onTestFinished(()=>{cooling.mockRestore()})
  script.plan={summary:'冷却',subtasks:[{...sub('live'),assignedModel:worker,reviewers:[critic],writePaths:['live.txt']}]}
  const job=await settle((await auto(worker)).id)
  expect(job.status,job.error ?? job.subtasks[0]?.stopReason).toBe('review')
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)[0]).toMatchObject(second)
  expect(script.executions).toHaveLength(1)
})

it('invalidates host checks and votes after a workbench edit even when project checks are disabled',async()=>{
  const {worker,critic,restart}=await captainFixture()
  settings.save({...settings.get(),repos:{[repo]:{linkNodeModules:false,checkCommand:'node --version',finalCheckMode:'off'}}})
  script.plan={summary:'补功能',subtasks:[{...sub('verified'),assignedModel:worker,reviewers:[critic],writePaths:['verified.txt']}]}
  const job=await settle((await auto(worker)).id)
  expect(job.status,job.error).toBe('review')
  expect(canMerge(job)).toBe(true)
  const original=await git(repo,'rev-parse','HEAD')
  await jobs.workbenchWrite({jobId:job.id,target:'job'},'verified.txt','edited')
  restart()
  const pending=jobs.list().find(j=>j.id===job.id)!
  expect(pending.finalReview?.stale).toBe(true)
  expect.soft(canMerge(pending)).toBe(false)
  expect.soft(approvedFinalCheck({settings} as JobContext,pending,{} as ProjectMergePlan)).toBe(false)
  await expect(jobs.merge(job.id)).rejects.toThrow('工作台已修改')
  expect(await git(repo,'rev-parse','HEAD')).toBe(original)
  expect(existsSync(join(repo,'verified.txt'))).toBe(false)
  const revision=pending.workbench!.head!
  await jobs.recheckWorkbench(job.id,revision)
  const checked=await settle(job.id)
  expect(checked.workbenchCheck,checked.workbenchCheck?.detail).toMatchObject({status:'passed',revision})
  expect(checked.finalReview).toMatchObject({reused:true,verdict:'pass'})
  expect(checked.finalReview?.tree).not.toBe(pending.finalReview?.tree)
  expect(checked.previousFinalReviews).toHaveLength(1)
  const attempt=checked.subtasks[0].attempts[0]
  expect(attempt.reviewHistory?.at(-1)).toMatchObject({revision,checkedRevision:revision,
    reviews:[{pass:true,outcomes:[{revision}]}]})
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(2)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA).at(-1)!.prompt).toContain('edited')
  expect(callsFor(FINAL_REVIEW_SCHEMA)).toHaveLength(0)
  expect(script.executions).toHaveLength(1)
  restart()
  const verified=jobs.list().find(j=>j.id===job.id)!
  expect(canMerge(verified)).toBe(true)
  expect((await jobs.merge(job.id)).ok).toBe(true)
  expect(readFileSync(join(repo,'verified.txt'),'utf8')).toBe('edited')
  assertJobInvariants(verified)
},60000)

it('keeps only the accepted workbench vote on same-version retry, with no replacement execution or stale dual approval',async()=>{
  const {worker,critic,registry,restart}=await captainFixture()
  const second={...critic,model:'again'}
  const connection=registry.get(critic.agent)!
  registry.save({...connection,models:[...connection.models,{...connection.models[0],id:second.model,label:'Again'}]})
  settings.save({...settings.get(),reviewMode:'dual',finalReview:false,
    repos:{[repo]:{linkNodeModules:false,checkCommand:'node --version',finalCheckMode:'off'}}})
  script.plan={summary:'双审',subtasks:[{...sub('twice'),assignedModel:worker,reviewers:[critic,second],writePaths:['twice.txt']}]}
  const job=await settle((await auto(worker)).id)
  expect(job.status,job.error).toBe('review')
  const previous=await jobs.workbenchWrite({jobId:job.id,target:'job'},'twice.txt','v2')
  const revision=(await jobs.workbenchWrite({jobId:job.id,target:'job'},'twice.txt','v3')).revision!
  await expect(jobs.recheckWorkbench(job.id,previous.revision!)).rejects.toThrow('候选已变化')
  const original=script.answer
  script.answer=async request=>request.schema===OUTCOME_REVIEW_SCHEMA && request.model===second.model ?
    {ok:false,error:'临时不可用',usage:{inputTokens:1}} : original(request)
  await jobs.recheckWorkbench(job.id,revision)
  const incomplete=await settle(job.id)
  expect(incomplete.workbenchCheck).toMatchObject({status:'pending',revision,detail:expect.stringContaining('临时不可用')})
  expect(incomplete.finalReview).toBeUndefined()
  expect(canMerge(incomplete)).toBe(false)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(4)
  await expect(jobs.approveWorkbench(job.id,revision)).rejects.toThrow('核对')
  // Recreate the on-disk state when the process exits while this same checkout is still open.
  jobs.flushStorage()
  const saved = db!.loadJobs().find(row=>row.id===job.id)!
  const checkout = await wt.prepareWorktree(repo,job.id+'-edit-check',jobs['trees'].root,job.baseBranch)
  await wt.addWorktree(repo,checkout,revision)
  saved.status = 'running'
  saved.workbenchCheck = {revision,status:'running'}
  delete saved.finishedAt
  db!.saveJobs([saved])
  restart()
  await jobs.recovered
  const resumed = jobs.list().find(row=>row.id===job.id)!
  expect(resumed).toMatchObject({status:'review',workbenchCheck:{revision,status:'pending',detail:expect.stringContaining('中断')}})
  expect(existsSync(checkout.worktreePath)).toBe(false)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(4)
  expect(canMerge(resumed)).toBe(false)
  assertJobInvariants(resumed)
  script.answer=original
  await jobs.recheckWorkbench(job.id,revision)
  const checked=await settle(job.id)
  expect(checked.workbenchCheck,checked.workbenchCheck?.detail).toMatchObject({status:'passed',revision})
  expect(canMerge(checked)).toBe(true)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA).map(r=>r.model).sort()).toEqual(['again','again','again','critic','critic'])
  expect([...calls(checked)].filter(c=>c.role==='review')).toHaveLength(5)
  expect([...calls(checked)].filter(c=>c.role==='execute')).toHaveLength(1)
  expect(script.executions).toHaveLength(1)
  const rejected=await jobs.workbenchWrite({jobId:job.id,target:'job'},'twice.txt','v4')
  expect(rejected.revision).not.toBe(revision)
  await expect(jobs.merge(job.id)).rejects.toThrow('工作台已修改')
  expect(existsSync(join(repo,'twice.txt'))).toBe(false)
  assertJobInvariants(checked)
},90000)

it('rejects a workbench host command that changes HEAD without updating the original candidate or draft',async()=>{
  const {worker}=await captainFixture(true)
  settings.save({...settings.get(),finalReview:false})
  script.plan={summary:'保护原版本',subtasks:[{...sub('held',[],true),assignedModel:worker,writePaths:['held.txt']}]}
  const job=await settle((await auto(worker)).id)
  const revision=(await jobs.workbenchWrite({jobId:job.id,target:'job'},'held.txt','user edit')).revision!
  const update=(checkCommand:string)=>settings.save({...settings.get(),repos:{[repo]:{linkNodeModules:false,checkCommand,finalCheckMode:'off'}}})
  update('git -c user.name=test -c user.email=t@t commit --allow-empty -m changed')
  await jobs.recheckWorkbench(job.id,revision)
  const pending=await settle(job.id)
  expect(pending.workbenchCheck).toMatchObject({status:'pending',revision,detail:expect.stringContaining('改变了工作台提交')})
  expect((await git(job.worktreePath,'rev-parse','HEAD')).trim()).toBe(revision)
  expect(readFileSync(join(job.worktreePath,'held.txt'),'utf8')).toBe('user edit')
  expect(canMerge(pending)).toBe(false)
  update('node --version')
  await jobs.recheckWorkbench(job.id,revision)
  const verified=await settle(job.id)
  expect(canMerge(verified),verified.workbenchCheck?.detail).toBe(true)
  expect(script.executions).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
  await git(job.worktreePath,'commit','--allow-empty','-m','another head')
  expect((await jobs.merge(job.id)).ok).toBe(false)
  expect(existsSync(join(repo,'held.txt'))).toBe(false)
},60000)

it('reconciles an interrupted second SOUL integration only at the exact merge, never a later commit',async()=>{
  const {worker,critic,restart}=await captainFixture()
  settings.save({...settings.get(),finalReview:false})
  script.plan={summary:'分步交付',subtasks:[
    {...sub('first'),difficulty:3,assignedModel:worker,reviewers:[critic],writePaths:['first.txt']},
    {...sub('last',['first']),assignedModel:worker,reviewers:[critic],writePaths:['last.txt']}
  ]}
  const job=await settle((await auto(worker)).id)
  expect(job.status,job.error).toBe('review')
  expect(job.subtasks).toHaveLength(2)
  jobs.flushStorage()
  const saved = db!.loadJobs().find(row=>row.id===job.id)!
  const integrated = saved.integratedRevision!
  const previous = (await git(repo,'rev-parse',integrated+'^1')).trim()
  saved.integratedRevision = previous
  saved.status = 'running'
  delete saved.finishedAt
  const last = saved.subtasks[1]
  last.status = 'verifying'
  const attempt = last.attempts.at(-1)!
  attempt.phase = 'integrating'
  delete attempt.result
  delete attempt.finishedAt
  db!.saveJobs([saved])
  restart()
  await jobs.recovered
  const recovered = jobs.list().find(row=>row.id===job.id)!
  expect(recovered).toMatchObject({status:'review',integratedRevision:integrated})
  expect(canMerge(recovered)).toBe(true)
  assertJobInvariants(recovered)
  await git(job.worktreePath,'-c','user.name=Baton','-c','user.email=baton@local','commit','--allow-empty','-m','later change')
  jobs.flushStorage()
  db!.saveJobs([saved])
  restart()
  await jobs.recovered
  const changed = jobs.list().find(row=>row.id===job.id)!
  expect(canMerge(changed)).toBe(false)
  await expect(jobs.merge(job.id)).rejects.toThrow()
  expect(existsSync(join(repo,'first.txt'))).toBe(false)
  expect(script.executions).toHaveLength(2)
},90000)

it('never reuses a positive vote from a modified verification checkout',async()=>{
  const {worker,critic,restart}=await captainFixture()
  settings.save({...settings.get(),finalReview:false})
  script.plan={summary:'保护验收副本',subtasks:[{...sub('safe'),assignedModel:worker,reviewers:[critic],writePaths:['safe.txt']}]}
  const job=await settle((await auto(worker)).id)
  const revision=(await jobs.workbenchWrite({jobId:job.id,target:'job'},'safe.txt','user edit')).revision!
  const answer=script.answer
  script.answer=async request=>{
    if (request.schema===OUTCOME_REVIEW_SCHEMA) writeFileSync(join(request.cwd,'safe.txt'),'spoiled')
    return answer(request)
  }
  await jobs.recheckWorkbench(job.id,revision)
  const pending=await settle(job.id)
  expect(pending.workbenchCheck).toMatchObject({revision,status:'pending',detail:expect.stringContaining('核验副本被修改')})
  expect(canMerge(pending)).toBe(false)
  expect(readFileSync(join(job.worktreePath,'safe.txt'),'utf8')).toBe('user edit')
  restart()
  script.answer=answer
  await jobs.recheckWorkbench(job.id,revision)
  const verified=await settle(job.id)
  expect(canMerge(verified),verified.workbenchCheck?.detail).toBe(true)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(3)
  expect([...calls(verified)].filter(c=>c.role==='review')).toHaveLength(3)
  expect(script.executions).toHaveLength(1)
},90000)

it('keeps the backup draft without a same-provider vote, resumes the foreign seat after restart',async()=>{
  const {worker,critic,registry,restart}=await captainFixture()
  const second={agent:critic.agent,model:'alternate'}
  const connection=registry.get(critic.agent)!
  registry.save({...connection,models:[...connection.models,{...connection.models[0],id:second.model,label:'Alternate'}]})
  script.plan={summary:'跨厂换人',subtasks:[{...sub('move'),assignedModel:worker,reviewers:[critic],
    fallbackModels:[second],writePaths:['move.txt']}]}
  let unavailable=false
  const cooling=vi.spyOn(NodeHealth.prototype,'cooling').mockImplementation(ref=>unavailable && ref.agent===worker.agent)
  onTestFinished(()=>{cooling.mockRestore()})
  settings.save({...settings.get(),repos:{[repo]:{linkNodeModules:false,
    checkCommand:'node -e "if(require(\'fs\').readFileSync(\'move.txt\',\'utf8\')!==\'replacement\'){console.error(\'assertion failed: move.txt:1\');process.exit(1)}"'}}})
  script.exec=(cwd,model)=>{
    unavailable=model===second.model
    writeFileSync(join(cwd,'move.txt'),unavailable ? 'replacement' : 'incorrect')
    return true
  }
  const job=await settle((await auto(worker)).id)
  const task=job.subtasks[0]
  expect(task.attempts.at(-1)?.ref,task.stopReason).toEqual(second)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA).map(call=>call.model)).toEqual([])
  expect(task.attempts.at(-1)).toMatchObject({phase:'reviewing',pinned:true})
  expect(task.attempts.at(-1)?.feedback).toContain('验收')
  expect(canMerge(job)).toBe(false)
  const ran=script.executions.length
  restart()
  await jobs.recovered
  const options=jobs.getSubtaskFallbacks(job.id,task.id)
  expect(options.reselect?.reason).toContain('独立性')
  expect(options.reselect?.choices).toEqual([])
  await expect(jobs.run({retrySubtask:{jobId:job.id,subtaskId:task.id}})).rejects.toThrow('验收')
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
  unavailable=false
  await jobs.run({retrySubtask:{jobId:job.id,subtaskId:task.id}})
  const completed=await settle(job.id)
  expect(completed.status,completed.subtasks[0].stopReason).toBe('review')
  expect(callsFor(OUTCOME_REVIEW_SCHEMA).map(call=>call.model)).toEqual([worker.model])
  expect(script.executions).toHaveLength(ran)
  expect(canMerge(completed)).toBe(true)
},45000)

it.each(['cross','off'] as const)('binds a fresh manual checklist to the host-checked edited solo version (%s)',async reviewMode=>{
  const {worker,restart}=await captainFixture(true)
  const configure=(checkCommand:string)=>settings.save({...settings.get(),reviewMode,finalReview:false,
    repos:{[repo]:{checkCommand,linkNodeModules:false,finalCheckMode:'off'}}})
  configure('node --version')
  script.plan={summary:'单机',subtasks:[{...sub('solo'),assignedModel:worker,writePaths:['solo.txt']}]}
  const job=await settle((await auto(worker)).id)
  const task=job.subtasks[0]
  const first=task.attempts[0].candidateRevision!
  await jobs.approveSubtask(job.id,task.id,first)
  expect(canMerge(await settle(job.id))).toBe(true)
  const edit=async(value:string)=>(await jobs.workbenchWrite({jobId:job.id,target:'job'},'solo.txt',value)).revision!
  const revision=await edit('second')
  const verify=async(sha:string)=>{
    await jobs.recheckWorkbench(job.id,sha)
    return settle(job.id)
  }
  const check=await verify(revision)
  expect(check.workbenchCheck).toMatchObject({status:'awaiting-approval',revision})
  expect(canMerge(check)).toBe(false)
  await expect(jobs.approveWorkbench(job.id,first)).rejects.toThrow('版本')
  configure('node -e "process.exit(1)"')
  await expect(jobs.approveWorkbench(job.id,revision)).rejects.toThrow('检查设置')
  expect((await verify(revision)).workbenchCheck?.status).toBe('pending')
  await expect(jobs.approveWorkbench(job.id,revision)).rejects.toThrow('核对')
  configure('node --version')
  expect((await verify(revision)).workbenchCheck?.status).toBe('awaiting-approval')
  const current=await edit('third')
  await expect(jobs.approveWorkbench(job.id,revision)).rejects.toThrow()
  await expect(jobs.approveWorkbench(job.id,current)).rejects.toThrow()
  expect(canMerge(await verify(current))).toBe(false)
  restart()
  await jobs.recovered
  const reopen=jobs.list().find(row=>row.id===job.id)!
  expect(reopen.workbenchCheck).toMatchObject({status:'awaiting-approval',revision:current})
  const file=join(reopen.worktreePath,'solo.txt')
  writeFileSync(file,'dirty')
  await expect(jobs.approveWorkbench(job.id,current)).rejects.toThrow('变化')
  writeFileSync(file,'third')
  await jobs.approveWorkbench(job.id,current)
  const approved=await settle(job.id)
  expect(approved.workbenchCheck).toMatchObject({status:'passed',revision:current})
  const attempt=approved.subtasks[0].attempts[0]
  expect(attempt.manualApproval?.revision).toBe(first)
  expect(workbenchWave(approved.subtasks[0],revision)?.manualApproval).toBeUndefined()
  expect(workbenchWave(approved.subtasks[0],current)?.manualApproval).toMatchObject({revision:current,pendingItems:[{key:'solo'}]})
  expect(pendingManualChecks(approved)).toMatchObject([{title:'solo 功能',source:'manual-override'}])
  expect(canMerge(approved)).toBe(true)
  assertJobInvariants(approved)
  await expect(jobs.approveWorkbench(job.id,current)).rejects.toThrow()
  expect(script.executions).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
  expect((await jobs.merge(job.id)).ok).toBe(true)
  expect(readFileSync(join(repo,'solo.txt'),'utf8')).toBe('third')
},60000)

it.each(['manual','voted','before-intent','after-intent'] as const)('expires a verified edit when project checks change (%s)',async scenario=>{
  const manual=scenario==='manual'
  const {worker,critic,restart}=await captainFixture(manual)
  const configure=(checkCommand:string)=>settings.save({...settings.get(),finalReview:false,
    repos:{[repo]:{checkCommand,linkNodeModules:false,finalCheckMode:'off'}}})
  const deny=()=>configure('node -e "process.exit(1)"')
  configure('node --version')
  script.plan={summary:'文件',subtasks:[{...sub('late'),assignedModel:worker,
    reviewers:manual ? [] : [critic],writePaths:['late.txt']}]}
  const job=await settle((await auto(worker)).id)
  const task=job.subtasks[0]
  if (manual) {
    await jobs.approveSubtask(job.id,task.id,task.attempts[0].candidateRevision!)
    await settle(job.id)
  }
  const base=await git(repo,'rev-parse','HEAD')
  const revision=(await jobs.workbenchWrite({jobId:job.id,target:'job'},'late.txt','edited')).revision!
  const verify=async()=>{
    await jobs.recheckWorkbench(job.id,revision)
    return settle(job.id)
  }
  const check=async()=>{
    const checked=await verify()
    if (!manual) return checked
    expect(checked.workbenchCheck?.status).toBe('awaiting-approval')
    await jobs.approveWorkbench(job.id,revision)
    return settle(job.id)
  }
  const current=()=>jobs.list().find(record=>record.id===job.id)!
  const approved=await check()
  const plan={revision,topLevel:repo} as ProjectMergePlan
  expect(canMerge(approved)).toBe(true)
  expect(approvedFinalCheck({settings} as JobContext,approved,plan)).toBe(true)
  if (scenario==='after-intent') {
    const save=db!.saveJobs.bind(db!)
    let injected=false
    const spy=vi.spyOn(db!,'saveJobs').mockImplementation(rows=>{
      save(rows)
      if (!injected && rows.some(row=>row.id===job.id && row.mergeIntent?.revision===revision)) {
        injected=true
        deny()
      }
    })
    try {
      const result=await jobs.merge(job.id)
      expect(injected).toBe(true)
      expect.soft(result.ok).toBe(false)
    } finally { spy.mockRestore() }
  } else if (scenario==='before-intent') {
    const changed=wt.changedFilesBetween
    const spy=vi.spyOn(wt,'changedFilesBetween').mockImplementationOnce(async(...args)=>{
      const files=await changed(...args)
      deny()
      return files
    })
    try {
      const result=await jobs.merge(job.id)
      expect(spy).toHaveBeenCalled()
      expect.soft(result.ok).toBe(false)
    } finally { spy.mockRestore() }
  } else {
    deny()
    if (manual) {
      restart()
      await jobs.recovered
    } else jobs.refreshProjectChecks()
    expect.soft(approvedFinalCheck({settings} as JobContext,approved,plan)).toBe(false)
    expect.soft(canMerge(current())).toBe(false)
    const outcome=await jobs.merge(job.id).then(result=>result.ok?'merged':result.summary,
      (error:Error)=>error.message)
    expect.soft(outcome).toContain('重新验证')
  }
  expect.soft(current().mergeIntent).toBeUndefined()
  expect.soft(existsSync(join(repo,'late.txt'))).toBe(false)
  expect(await git(repo,'rev-parse','HEAD')).toBe(base)
  expect(current().workbenchCheck).toMatchObject({revision,status:'pending',detail:expect.stringContaining('设置')})
  expect((await verify()).workbenchCheck).toMatchObject({
    status:'pending',revision,detail:expect.stringContaining('请核对「设置 → 当前项目」中的检查命令')
  })
  configure('node -e "process.exit(0)"')
  const renewed=await check()
  expect(canMerge(renewed)).toBe(true)
  expect(renewed.workbenchCheck!.settingsHash).not.toBe(approved.workbenchCheck!.settingsHash)
  if (manual) {
    const history=renewed.subtasks[0].attempts[0].reviewHistory!
    const confirmations=history.filter(wave=>'manualApproval' in wave && wave.manualApproval?.revision===revision)
    expect(confirmations).toHaveLength(2)
  }
  expect(script.executions).toHaveLength(1)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(manual ? 0 : 2)
  expect((await jobs.merge(job.id)).ok).toBe(true)
  expect(readFileSync(join(repo,'late.txt'),'utf8')).toBe('edited')
},60000)

it('keeps a late final verdict historical when the edit check changes during final review',async()=>{
  const {worker,restart}=await captainFixture(true)
  script.plan={summary:'单机',subtasks:[{...sub('late'),assignedModel:worker,writePaths:['late.txt']}]}
  const job=await settle((await auto(worker)).id)
  const task=job.subtasks[0]
  await jobs.approveSubtask(job.id,task.id,task.attempts[0].candidateRevision!)
  expect(canMerge(await settle(job.id))).toBe(true)
  const revision=(await jobs.workbenchWrite({jobId:job.id,target:'job'},'late.txt','edited')).revision!
  await jobs.recheckWorkbench(job.id,revision)
  expect((await settle(job.id)).workbenchCheck?.status).toBe('awaiting-approval')
  const original=script.answer
  let changed=false
  script.answer=async request=>{
    if (request.schema!==FINAL_REVIEW_SCHEMA) return original(request)
    settings.save({...settings.get(),repos:{[repo]:{checkCommand:'node -e "process.exit(1)"',linkNodeModules:false}}})
    jobs.refreshProjectChecks()
    changed=true
    return {ok:true,value:{verdict:'pass',summary:'旧配置终审通过',issues:[]},usage:{inputTokens:17}}
  }
  await jobs.approveWorkbench(job.id,revision)
  const checked=await settle(job.id)
  expect(changed).toBe(true)
  expect(checked.workbenchCheck).toMatchObject({status:'pending',revision})
  expect(canMerge(checked)).toBe(false)
  expect(checked.finalReview).toMatchObject({verdict:'pass',stale:true,usage:{inputTokens:17}})
  restart()
  await jobs.recovered
  const reopened=jobs.list().find(row=>row.id===job.id)!
  expect(reopened.finalReview?.stale).toBe(true)
  expect(conversationTurns([{job:reopened}])[0].reply ?? '').not.toContain('旧配置终审通过')
  expect(canMerge(reopened)).toBe(false)
  expect(script.executions).toHaveLength(1)
},60000)

it.each(['after-intent','reopen','enable-full','disable-checks'] as const)(
  'rechecks the effective final command for a related-mode edit (%s)', async scenario=>{
    writeFileSync(join(repo,'vitest.config.cjs'),'module.exports = {}')
    await git(repo,'add','vitest.config.cjs')
    await git(repo,'commit','-qm','Vitest project')
    const {worker,critic,restart}=await captainFixture()
    const configure=(finalCheckCommand:string,finalCheckMode:'related'|'full'|'off'='related')=>{
      settings.save({...settings.get(),finalReview:false,repos:{[repo]:{
        checkCommand:'node --version',linkNodeModules:false,finalCheckMode,finalCheckCommand
      }}})
      jobs.refreshProjectChecks()
    }
    const fail='node -e "process.exit(1)"'
    const pass='node -e "process.exit(0)"'
    const enabled=scenario!=='enable-full'
    configure(enabled ? 'node --version' : '')
    script.plan={summary:'改配置',subtasks:[{...sub('config'),assignedModel:worker,
      reviewers:[critic],writePaths:['tsconfig.json']}]}
    script.exec=cwd=>{writeFileSync(join(cwd,'tsconfig.json'),'{}');return true}
    const job=await settle((await auto(worker)).id)
    expect(job.status).toBe('review')
    const target=await git(repo,'rev-parse','HEAD')
    const content='{"compilerOptions":{"strict":true}}'
    const revision=(await jobs.workbenchWrite({jobId:job.id,target:'job'},'tsconfig.json',content)).revision!
    await jobs.recheckWorkbench(job.id,revision)
    expect(canMerge(await settle(job.id))).toBe(true)
    const current=()=>jobs.list().find(row=>row.id===job.id)!
    const checks=vi.spyOn(verify,'runCheck')
    onTestFinished(()=>{ checks.mockRestore() })
    if (scenario==='after-intent' || scenario==='disable-checks') {
      // Persist the proposed merge, then replace the command or disable checks before Git can write.
      const save=db!.saveJobs.bind(db!)
      let changed=false
      const spy=vi.spyOn(db!,'saveJobs').mockImplementation(rows=>{
        save(rows)
        if (!changed && rows.some(row=>row.id===job.id && row.mergeIntent?.revision===revision)) {
          changed=true
          configure(fail,scenario==='disable-checks'?'off':'related')
        }
      })
      try {
        const result=await jobs.merge(job.id)
        expect(changed).toBe(true)
        expect.soft(result).toMatchObject({
          ok:false,untouched:true,summary:expect.stringContaining('版本或检查设置已变化')
        })
      } finally { spy.mockRestore() }
    } else {
      // Leave a durable, passed receipt without changing either Git SHA.
      const spy=vi.spyOn(wt,'changedFilesBetween').mockRejectedValueOnce(new Error('stop before journaling'))
      try {
        expect((await jobs.merge(job.id)).ok).toBe(false)
        expect(spy).toHaveBeenCalled()
      } finally { spy.mockRestore() }
      configure(fail)
    }
    expect.soft(current().mergeIntent).toBeUndefined()
    expect(await git(repo,'rev-parse','HEAD')).toBe(target)
    restart()
    await jobs.recovered
    expect(current().finalCheck).toMatchObject({
      revision,status:'passed',mode:enabled?'full':'related',command:enabled?'node --version':'related-no-tests'
    })
    expect(current().workbenchCheck).toMatchObject({revision,status:'passed'})
    if (scenario==='disable-checks') {
      // Only a new, explicit merge action may use the now disabled policy.
      expect(settings.repo(repo).finalCheckMode).toBe('off')
      expect((await jobs.merge(job.id)).ok).toBe(true)
      expect(checks.mock.calls.map(([,command])=>command)).toEqual(['node --version'])
      expect(readFileSync(join(repo,'tsconfig.json'),'utf8')).toBe(content)
      expect(script.executions).toHaveLength(1)
      expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(2)
      return
    }
    const blocked=await jobs.merge(job.id)
    expect.soft(blocked.ok).toBe(false)
    expect.soft(current().finalCheck).toMatchObject({revision,status:'failed',mode:'full',command:fail})
    expect.soft(checks.mock.calls.map(([,command])=>command)).toEqual(enabled?['node --version',fail]:[fail])
    expect(await git(repo,'rev-parse','HEAD')).toBe(target)
    expect(existsSync(join(repo,'tsconfig.json'))).toBe(false)
    if (scenario==='reopen') {
      configure('','full')
      expect(await jobs.merge(job.id)).toMatchObject({
        ok:false,untouched:true,summary:expect.stringContaining('未配置全量检查命令')
      })
      expect(await git(repo,'rev-parse','HEAD')).toBe(target)
    }
    configure(pass)
    expect((await jobs.merge(job.id)).ok).toBe(true)
    expect(readFileSync(join(repo,'tsconfig.json'),'utf8')).toBe(content)
    expect(checks.mock.calls.at(-1)?.[1]).toBe(pass)
    expect(script.executions).toHaveLength(1)
    expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(2)
  },60000
)

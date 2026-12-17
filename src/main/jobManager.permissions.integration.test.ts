// Permission modes (P0): approvals, batch authorization, audits and plan handling.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { JobManager, SettingsStore, ask, astra, auto, callsFor, dir, exec, git, inspect, jobs, pendingPermission, permissionTask, preparePermissionTask, reopenManager, repo, script, settings, settle, sub, testState } from './jobManager.integration.kit'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ConnectionRegistry } from './connections'
import { FINDINGS_SCHEMA, PLAN_SCHEMA, REPORT_SCHEMA, REVIEW_SCHEMA } from './core/router'
import * as project from './core/projectMerge'
import * as wt from './core/worktree'
import { canMerge } from '../shared/jobs'

it('permission P0 ask waits for a read-only proposal and denial leaves both worktrees intact', async () => {
  await preparePermissionTask()
  const run = await jobs.run({repoPath:repo,mode:'auto',strategyId:'codex-first',prompt:permissionTask,permissionMode:'ask'})
  const proposal = await pendingPermission('plan_apply')
  expect(proposal.detail).toContain('README.md — 甲改乙')
  expect(script.reads[0].permissionMode).toBe('plan')
  expect(readFileSync(join(proposal.cwd!,'README.md'),'utf8').trim()).toBe('甲')
  jobs.approvals.resolve(proposal.id,'deny')
  const job = await settle(run.id)
  expect(job.status).toBe('failed')
  expect(job.subtasks[0].ladder.length).toBeGreaterThan(1)
  expect(job.subtasks[0].attempts).toHaveLength(1)
  expect(job.subtasks[0].attempts[0]).toMatchObject({cause:'permission',failureCode:'permission-denied'})
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual([])
  expect(existsSync(join(dir,'host-runs.txt'))).toBe(false)
  expect(readFileSync(join(repo,'README.md'),'utf8').trim()).toBe('甲')
})

it('permission P0 rejects stale batch authorization before launching an executor', async () => {
  await preparePermissionTask()
  const run = await jobs.run({repoPath:repo,mode:'manual',manual:astra,prompt:permissionTask,permissionMode:'ask'})
  const proposal = await pendingPermission('plan_apply')
  writeFileSync(join(proposal.cwd!,'README.md'),'独立改动\n')
  jobs.approvals.resolve(proposal.id,'allow_once')
  const job = await settle(run.id)
  expect(job.subtasks[0].stopReason).toContain('等待授权期间方案文件已变化')
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual([])
  expect(existsSync(join(dir,'host-runs.txt'))).toBe(false)
})

it('permission P0 records files outside the approved list including both sides of a rename', async () => {
  await preparePermissionTask()
  writeFileSync(join(repo,'before.txt'),'original')
  await git(repo,'add','before.txt')
  await git(repo,'commit','-qm','rename fixture')
  script.exec = async (cwd,_model,prompt) => {
    expect(prompt).toContain('甲改乙')
    writeFileSync(join(cwd,'README.md'),'乙\n')
    await rename(join(cwd,'before.txt'),join(cwd,'after.txt'))
    return true
  }
  const run = await jobs.run({repoPath:repo,mode:'manual',manual:astra,prompt:permissionTask,permissionMode:'ask'})
  jobs.approvals.resolve((await pendingPermission('plan_apply')).id,'allow_once')
  const check = await pendingPermission('host_check')
  expect(existsSync(join(dir,'host-runs.txt'))).toBe(false)
  jobs.approvals.resolve(check.id,'allow_once')
  const job = await settle(run.id)
  expect(job.status).toBe('review')
  expect(job.subtasks[0].attempts[0].outOfPlanFiles?.sort()).toEqual(['after.txt','before.txt'])
})

it('permission P0 stops an interrupted batch even when the command side effect has no Git diff', async () => {
  await preparePermissionTask()
  const commandMarker = join(dir,'command-side-effect')
  script.exec = () => { appendFileSync(commandMarker,'1'); return false }
  const run = await jobs.run({repoPath:repo,mode:'auto',strategyId:'codex-first',prompt:permissionTask,permissionMode:'ask'})
  jobs.approvals.resolve((await pendingPermission('plan_apply')).id,'allow_once')
  const job = await settle(run.id)
  expect(job.status).toBe('failed')
  expect(job.subtasks[0].stopReason).toContain('整批执行中断')
  expect(job.subtasks[0].ladder.length).toBeGreaterThan(1)
  expect(job.subtasks[0].attempts).toHaveLength(1)
  expect(readFileSync(commandMarker,'utf8')).toBe('1')
  expect(jobs.approvals.list()).toEqual([])
  expect(existsSync(join(dir,'host-runs.txt'))).toBe(false)
})

it('permission P0 audits the final host-authored candidate after a batch and after recovering a changed checkout', async () => {
  await preparePermissionTask()
  appendFileSync(join(repo,'host-check.cjs'), [
    '',
    "if (!fs.existsSync('new.txt')) {",
    "  fs.writeFileSync('new.txt','host addition')",
    "  const git = (...args) => require('node:child_process').execFileSync('git',['-c','user.name=t','-c','user.email=t@t',...args])",
    "  git('add','new.txt'); git('commit','-qm','host creates new.txt')",
    '}'
  ].join('\n'))
  await git(repo,'add','host-check.cjs')
  await git(repo,'commit','-qm','allow the host to update its candidate')
  const run = await jobs.run({repoPath:repo,mode:'auto',strategyId:'codex-first',permissionMode:'ask',prompt:permissionTask})
  const grant = await pendingPermission('plan_apply')
  expect(grant.detail).not.toContain('new.txt')
  jobs.approvals.resolve(grant.id,'allow_once')
  const first = await pendingPermission('host_check')
  jobs.approvals.resolve(first.id,'allow_once')
  const changed = await pendingPermission('host_check')
  expect(changed.detail).not.toBe(first.detail)
  expect(jobs.list()[0].subtasks[0].attempts[0].outOfPlanFiles).toEqual(['new.txt'])
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  jobs.approvals.resolve(changed.id,'deny')
  const paused = await settle(run.id), task = paused.subtasks[0]
  // Simulate the durable boundary between a host's Git commit and Baton's next checkpoint.
  // The original manager has settled, so it cannot observe or replay this recovered host result.
  writeFileSync(join(changed.cwd!,'recovered.txt'),'committed during host check')
  await git(changed.cwd!,'add','recovered.txt')
  await git(changed.cwd!,'commit','-qm','host last commit before restart')
  const tip = (await git(changed.cwd!,'rev-parse','HEAD')).trim()
  testState.jobs = new JobManager(join(dir,'data'),settings,()=>{},()=>{})
  await jobs.run({retrySubtask:{jobId:run.id,subtaskId:task.id}})
  const resumed = await pendingPermission('host_check')
  expect(resumed.detail).toContain(tip)
  expect(jobs.list()[0].subtasks[0].attempts[0].outOfPlanFiles).toEqual(['new.txt','recovered.txt'])
  jobs.approvals.resolve(resumed.id,'allow_once')
  const ready = await settle(run.id)
  expect(ready.status).toBe('review')
  expect(ready.subtasks[0].attempts[0]).toMatchObject({outOfPlanFiles:['new.txt','recovered.txt'],checkedRevision:tip})
  expect(callsFor(REVIEW_SCHEMA)[0].prompt).toContain(tip)
  expect((await git(repo,'show',ready.branch + ':new.txt')).trim()).toBe('host addition')
  expect(await git(repo,'for-each-ref','refs/baton/batch-trees')).toBe('')
})

it('permission P0 acceptEdits keeps the exact pinned SHA on denial and rechecks it only after explicit approval', async () => {
  await preparePermissionTask()
  const run = await jobs.run({repoPath:repo,mode:'auto',prompt:permissionTask,permissionMode:'acceptEdits'})
  const check = await pendingPermission('host_check')
  const sha = (await git(check.cwd!,'rev-parse','HEAD')).trim()
  expect(check).toMatchObject({command:'node host-check.cjs',detail:'候选提交 ' + sha})
  expect(readFileSync(join(check.cwd!,'README.md'),'utf8').trim()).toBe('乙')
  expect(existsSync(join(dir,'host-runs.txt'))).toBe(false)
  jobs.approvals.resolve(check.id,'deny')
  const job = await settle(run.id), task = job.subtasks[0]
  expect(job.status).toBe('failed')
  expect(task.stopReason).toBe('验收命令未获授权')
  expect(jobs.getEvents(task.id).some(e=>e.event.kind==='phase' && e.event.text.startsWith('验收命令未获授权'))).toBe(false)
  expect(task.attempts).toHaveLength(1)
  expect(task.attempts[0]).toMatchObject({phase:'checking',cause:'permission',pinned:true,candidateRevision:sha})
  expect(task.attempts[0].checkedRevision).toBeUndefined()
  expect(wt.matchesDraftRef(repo,task.id,1,sha)).toBe(true)
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  expect(existsSync(join(dir,'host-runs.txt'))).toBe(false)
  testState.jobs = new JobManager(join(dir,'data'),settings,()=>{},()=>{})
  expect(jobs.approvals.list()).toEqual([])
  expect(()=>jobs.approvals.resolve(check.id,'allow_once')).toThrow()
  await jobs.run({retrySubtask:{jobId:job.id,subtaskId:task.id}})
  const retry = await pendingPermission('host_check')
  expect(retry.detail).toContain(sha)
  jobs.approvals.resolve(retry.id,'allow_once')
  const ready = await settle(job.id)
  expect(ready.status).toBe('review')
  expect(ready.subtasks[0].attempts[0].checkedRevision).toBe(sha)
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1)
  expect(readFileSync(join(dir,'host-runs.txt'),'utf8')).toBe('1')
  expect(callsFor(REVIEW_SCHEMA)[0].prompt).toContain(sha)
  settings.save({...settings.get(),repos:{[repo]:{...settings.repo(repo),finalCheckCommand:'node host-check.cjs'}}})
  const merge = jobs.merge(job.id)
  const finalCheck = await pendingPermission('host_check')
  expect(finalCheck.title).toBe('合并前全量检查')
  jobs.approvals.resolve(finalCheck.id,'deny')
  expect(await merge).toMatchObject({ok:false,untouched:true})
  expect(readFileSync(join(dir,'host-runs.txt'),'utf8')).toBe('1')
  expect(readFileSync(join(repo,'README.md'),'utf8').trim()).toBe('甲')
})

it('permission P0 auto runs the host check once and needs a user merge to update the main checkout', async () => {
  await preparePermissionTask()
  const run = await jobs.run({repoPath:repo,mode:'auto',prompt:permissionTask,permissionMode:'auto'})
  const ready = await settle(run.id)
  expect(ready.status).toBe('review')
  expect(readFileSync(join(dir,'host-runs.txt'),'utf8')).toBe('1')
  expect(callsFor(REVIEW_SCHEMA)[0].prompt).toContain(ready.subtasks[0].attempts[0].candidateRevision!)
  expect(readFileSync(join(repo,'README.md'),'utf8').trim()).toBe('甲')
  await jobs.merge(ready.id)
  expect(readFileSync(join(repo,'README.md'),'utf8').trim()).toBe('乙')
})

it('permission P0 compares the four modes in one repository at the same README commit', async () => {
  await preparePermissionTask()
  const base = (await git(repo,'rev-parse','HEAD')).trim(), marker = join(dir,'host-runs.txt')
  const checkedOut = () => readFileSync(join(repo,'README.md'),'utf8').trim()
  const calls = () => script.calls.filter(c=>c.startsWith('exec:')).length
  const send = (permissionMode:'ask'|'acceptEdits'|'plan'|'auto') =>
    jobs.run({repoPath:repo,mode:'auto',strategyId:'codex-first',prompt:permissionTask,permissionMode})

  const ask = await send('ask')
  jobs.approvals.resolve((await pendingPermission('plan_apply')).id,'deny')
  expect((await settle(ask.id)).status).toBe('failed')
  expect([checkedOut(),calls(),existsSync(marker)]).toEqual(['甲',0,false])

  const edits = await send('acceptEdits')
  const pending = await pendingPermission('host_check')
  expect(readFileSync(join(pending.cwd!,'README.md'),'utf8').trim()).toBe('乙')
  jobs.approvals.resolve(pending.id,'deny')
  const denied = (await settle(edits.id)).subtasks[0].attempts[0]
  expect((await git(repo,'show',denied.candidateRevision + ':README.md')).trim()).toBe('乙')
  expect([checkedOut(),calls(),existsSync(marker),callsFor(REVIEW_SCHEMA).length]).toEqual(['甲',1,false,0])

  const plan = await settle((await send('plan')).id)
  expect(plan.planProposal?.baseCommit).toBe(base)
  expect([plan.worktreePath,canMerge(plan),checkedOut(),calls(),existsSync(marker)]).toEqual(['',false,'甲',1,false])

  const ready = await settle((await send('auto')).id)
  expect(ready.status).toBe('review')
  expect(ready.subtasks[0].attempts[0].baseRevision).toBe(base)
  expect([checkedOut(),calls(),readFileSync(marker,'utf8')]).toEqual(['甲',2,'1'])
  expect((await jobs.merge(ready.id)).ok).toBe(true)
  expect(checkedOut()).toBe('乙')
})

it('permission P0 manual plan persists full text and its commit, then handles a changed baseline and duplicate execution', async () => {
  await preparePermissionTask()
  const longStep = '执行详情。'.repeat(600) + '最后的验收断言'
  script.plan!.subtasks[0].prompt = longStep
  const base = (await git(repo,'rev-parse','HEAD')).trim()
  const run = await jobs.run({repoPath:repo,mode:'manual',manual:astra,prompt:permissionTask,permissionMode:'plan'})
  const plan = await settle(run.id)
  expect(plan.status).toBe('answered')
  expect(plan.planProposal).toMatchObject({baseCommit:base,subtasks:[{prompt:longStep}]})
  expect(plan.answer).toContain(longStep)
  expect(plan.worktreePath).toBe('')
  expect(canMerge(plan)).toBe(false)
  expect(callsFor(PLAN_SCHEMA)[0]).toMatchObject({...astra,permissionMode:'plan'})
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual([])
  expect(existsSync(join(dir,'host-runs.txt'))).toBe(false)
  await git(repo,'commit','--allow-empty','-qm','project advanced')
  const head = (await git(repo,'rev-parse','HEAD')).trim()
  expect(await jobs.applyPlan(plan.id,'auto')).toEqual({changedHead:head})
  expect(jobs.list()).toHaveLength(1)
  const [first,again] = await Promise.all([jobs.applyPlan(plan.id,'auto',head),jobs.applyPlan(plan.id,'auto',head)])
  expect(first.job!.id).toBe(again.job!.id)
  expect(first.job!.prompt).toContain(longStep)
  expect((await settle(first.job!.id)).status).toBe('review')
  expect(jobs.list()).toHaveLength(2)
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1)
})

it('permission P0 auto plan runs only independent investigations and attaches findings to the saved implementation steps', async () => {
  await preparePermissionTask()
  script.plan = {summary:permissionTask,subtasks:[inspect('read'),sub('edit',['read']),inspect('future',['edit'])]}
  script.answer = async o => o.schema === FINDINGS_SCHEMA ? {ok:true,value:{
    findings:'README.md 内容是甲',limitations:'',evidence:[{source:'README.md',observation:'首行是甲'}]}} :
    o.schema === REPORT_SCHEMA ? {ok:true,value:{answer:'依据 README.md 首行，把甲改为乙'}} : undefined
  const run = await jobs.run({repoPath:repo,mode:'auto',prompt:permissionTask,permissionMode:'plan'})
  const plan = await settle(run.id)
  expect(plan.status).toBe('answered')
  expect(plan.planProposal?.subtasks?.map(s=>s.key)).toEqual(['read','edit','future'])
  expect(plan.subtasks.map(s=>s.key)).toEqual(['read'])
  expect(plan.answer).toContain('依据 README.md 首行')
  expect(plan.worktreePath).toBe('')
  expect(script.reads.every(o=>o.permissionMode==='plan')).toBe(true)
  expect(callsFor(FINDINGS_SCHEMA)).toHaveLength(1)
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual([])
  expect(existsSync(join(dir,'host-runs.txt'))).toBe(false)
})

it('permission P0 auto dispatches the approved steps verbatim without a second planner call', async () => {
  reopenManager('SQLite')
  await preparePermissionTask()
  script.plan!.subtasks[0].writePaths = ['./README.md']
  script.plan!.subtasks[0].mustDo = ['保留文件名']
  script.plan!.subtasks[0].mustNotDo = ['修改检查脚本']
  script.plan!.subtasks[0].contextPaths = ['./host-check.cjs']
  const plan = await settle((await jobs.run({repoPath:repo,mode:'auto',prompt:permissionTask,permissionMode:'plan'})).id)
  expect(plan.status).toBe('answered')
  const approved = plan.planProposal!.subtasks!
  expect(approved[0].writePaths).toEqual(['README.md'])
  reopenManager('SQLite')
  script.plan = {summary:'另一份规划',subtasks:[sub('unapproved')]}
  script.exec = (cwd,_ref,prompt) => {
    expect(prompt).toContain(plan.planProposal!.markdown)
    expect(prompt).toContain('必须完成：["保留文件名"]')
    expect(prompt).toContain('禁止事项：["修改检查脚本"]')
    expect(prompt).toContain('仅作阅读线索，仍按本轮权限访问）：["host-check.cjs"]')
    writeFileSync(join(cwd,'README.md'),'乙\n')
    return true
  }
  const ready = await settle((await jobs.applyPlan(plan.id,'auto')).job!.id)
  expect(ready.status).toBe('review')
  expect(ready.subtasks.map(s=>s.key)).toEqual(approved.map(s=>s.key))
  expect(ready.subtasks[0].writePaths).toEqual(['README.md'])
  expect(callsFor(PLAN_SCHEMA)).toHaveLength(1)
  expect(readFileSync(join(dir,'host-runs.txt'),'utf8')).toBe('1')
})

it('permission P0 refuses an unverifiable JSONL planner and inspector even in auto, preserving ordinary executor calls', async () => {
  const data = join(dir,'data')
  const registry = new ConnectionRegistry(data,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
  const opaque = {agent:'third',model:'local'}
  registry.save({id:opaque.agent,name:'第三方 CLI',provider:'third',protocol:'jsonl-cli',executable:'fixture',tierCount:3,
    models:[{id:opaque.model,label:'本机模型',level:'high',enabled:true}]})
  testState.settings = new SettingsStore(data,registry)
  const base = settings.strategy(), trusted = base.planner
  const strategy = {...base,id:'custom-inspect',name:'只读回归',custom:true,planner:trusted,
    ladders:{easy:[opaque],medium:[opaque],hard:[opaque],design:[opaque]}}
  settings.saveStrategy(strategy)
  testState.jobs = new JobManager(data,settings,()=>{},()=>{},undefined,registry)
  const planner = await settle((await jobs.run({repoPath:repo,mode:'auto',leader:opaque,strategyId:strategy.id,prompt:'调研'})).id)
  expect(planner).toMatchObject({status:'failed',failureCode:'permission-denied'})
  expect(script.reads).toHaveLength(0)
  script.plan = {summary:'检查文件',subtasks:[inspect('read')]}
  const inspected = await settle((await jobs.run({repoPath:repo,mode:'auto',strategyId:strategy.id,prompt:'调研'})).id)
  expect(inspected.status).toBe('failed')
  expect(inspected.subtasks[0]).toMatchObject({status:'failed',attempts:[],stopReason:expect.stringContaining('本地工作区只读')})
  expect(callsFor(FINDINGS_SCHEMA)).toHaveLength(0)
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual([])
  const writer = await settle((await jobs.run({repoPath:repo,mode:'manual',permissionMode:'auto',manual:opaque,prompt:'write manual.txt'})).id)
  expect(writer.status).toBe('review')
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual(['exec:local'])
})

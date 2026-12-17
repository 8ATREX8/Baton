// Per-outcome acceptance: shared-path rechecks, parallel candidates and evidence on the same commit.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { JobManager, auto, dir, exec, git, inspect, jobs, repo, script, settings, settle, sub, testState } from './jobManager.integration.kit'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { canMerge } from '../shared/jobs'
import { attemptOutcomes, pendingManualChecks } from '../shared/acceptance'
import { OUTCOME_REVIEW_SCHEMA } from './core/router'

it('merges checked code depending on a completed read-only investigation after reopening',async()=>{
  const spec = {key:'probe',title:'查明来源',steps:'读取 README',rejectWhen:'没有来源',protocols:[]}
  const evidence = {key:spec.key,status:'passed',protocols:[],evidence:'README.md contains the project title'}
  script.plan = {summary:'先调查再修复',subtasks:[{...inspect('probe'),outcomes:[spec]},sub('fix',['probe'])]}
  script.answer = async o => {
    if (o.prompt.startsWith('只读调查')) return {ok:true,value:{findings:'title found',limitations:'',
      evidence:[{source:'README.md',observation:'title found'}],outcomes:[evidence]}}
  }
  const done = await settle((await auto()).id)
  testState.jobs = new JobManager(join(dir,'data'),settings,()=>{},()=>{})
  const saved = jobs.list().find(j=>j.id===done.id)!
  expect(saved.subtasks.map(s=>s.status)).toEqual(['passed','passed'])
  expect(saved.subtasks[0].attempts[0].candidateRevision).toBeUndefined()
  expect(canMerge(saved)).toBe(true)
  // Reopen the pre-fix format: it saved one report but never recorded explicit protocol coverage.
  const old = saved.subtasks[0], snapshot = old.attempts[0].baseRevision!
  delete old.attempts[0].inspectionOutcomes
  old.outcomes![0].protocols = ['local']
  writeFileSync(join(dir,'data','jobs.json'),JSON.stringify([saved]))
  testState.jobs = new JobManager(join(dir,'data'),settings,()=>{},()=>{})
  expect(canMerge(jobs.list().find(j=>j.id===done.id)!)).toBe(false)
  script.answer = async o => {
    if (!o.prompt.startsWith('只读调查')) return
    expect((await git(o.cwd,'rev-parse','HEAD')).trim()).toBe(snapshot)
    return {ok:true,value:{findings:'title found',limitations:'',evidence:[{source:'README.md',observation:'title found'}],
      outcomes:[{...evidence,protocols:['local']}]}}
  }
  await jobs.run({retrySubtask:{jobId:saved.id,subtaskId:old.id,recheckRevision:snapshot}})
  const supplemented = await settle(saved.id)
  expect(canMerge(supplemented)).toBe(true)
  expect(supplemented.subtasks[0].attempts).toHaveLength(2)
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1)
  expect(await jobs.merge(saved.id)).toMatchObject({ok:true,job:{status:'merged'}})
  expect(readFileSync(join(repo,'fix.txt'),'utf8')).toBe('fix')
})

it('blocks dependent code when an investigation has findings but cannot verify a required protocol',async()=>{
  const spec = {key:'compare',title:'协议对照',steps:'核对两个协议',rejectWhen:'不一致',protocols:['one','two']}
  script.plan = {summary:'调查后修复',subtasks:[{...inspect('probe'),outcomes:[spec]},sub('fix',['probe'])]}
  script.answer = async o => o.prompt.startsWith('只读调查') ? {ok:true,value:{findings:'checked one',limitations:'two unavailable',
    evidence:[{source:'README.md',observation:'one found'}],outcomes:[{key:spec.key,status:'passed',evidence:'one found',protocols:['one']}]}} : undefined
  const done = await settle((await auto()).id)
  expect(done.subtasks.map(s=>s.status)).toEqual(['failed','blocked'])
  expect(done.subtasks[0].attempts).toMatchObject([{cause:'environment',inspectionOutcomes:[{status:'unverified'}]}])
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(0)
  expect(canMerge(done)).toBe(false)
})

it('rechecks a host-pending vote with updated project checks even if the same SHA passed a shorter check',async()=>{
  const spec = {key:'runtime',title:'真实运行',steps:'运行专项检查',rejectWhen:'输出不符',protocols:[],requiresHostCheck:true}
  const configure = (command:string)=>settings.save({...settings.get(),repos:{[repo]:{checkCommand:command,linkNodeModules:false}}})
  configure('echo QUICK_PASS')
  script.plan = {summary:'修复',subtasks:[{...sub('fix'),outcomes:[spec]}]}
  script.answer = async o => {
    if (o.schema !== OUTCOME_REVIEW_SCHEMA) return
    const pass = o.prompt.includes('RUNTIME_VERIFIED')
    return {ok:true,value:{pass,feedback:'',outcomes:[{key:spec.key,status:pass?'passed':'host-pending',
      protocols:[],evidence:pass?'运行已核对':'缺专项检查输出'}]}}
  }
  const stopped = await settle((await auto()).id)
  expect(canMerge(stopped)).toBe(false)
  const task = stopped.subtasks[0], sha = task.attempts[0].candidateRevision
  expect(task.attempts[0].checkedRevision).toBe(sha)
  configure('echo RUNTIME_VERIFIED')
  await expect(jobs.run({retrySubtask:{jobId:stopped.id,subtaskId:task.id,recheckRevision:'obsolete'}})).rejects.toThrow('原候选已变化')
  await jobs.run({retrySubtask:{jobId:stopped.id,subtaskId:task.id,recheckRevision:sha}})
  const done = await settle(stopped.id)
  expect(done.subtasks[0].attempts).toMatchObject([{result:'passed',candidateRevision:sha,checkedRevision:sha}])
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1)
  expect(canMerge(done)).toBe(true)
})

it.each([true,false])('rechecks an earlier green result on the SHA that changes its shared parser (declared: %s)',async declared=>{
  const spec = {key:'retention',title:'重开后保留勾选',steps:'关窗后重开',rejectWhen:'勾选被清空',protocols:['local'],sharedPaths:declared ? ['parser.txt'] : []}
  script.plan = {summary:'设置和共享解析',subtasks:[
    {...sub('settings'),outcomes:[spec]},
    {...sub('parser',['settings']),outcomes:[{...spec,key:'dispatch',title:'按授权派单',sharedPaths:[]}]}
  ]}
  script.exec = (cwd,_model,prompt) => {
    if (prompt.includes('write settings.txt')) {
      writeFileSync(join(cwd,'settings.txt'),'visible')
      writeFileSync(join(cwd,'parser.txt'),'original parser')
    } else writeFileSync(join(cwd,'parser.txt'),'changed shared parser')
    return true
  }
  script.answer = async o => {
    if (o.schema !== OUTCOME_REVIEW_SCHEMA) return
    const checkingParser = o.prompt.includes('"key":"settings/retention"')
    const outcome = (key:string,status:string,evidence:string) => ({key,status,evidence,protocols:['local']})
    const outcomes = checkingParser ? [outcome('dispatch','passed','只派 beta 一次'),
      outcome('settings/retention','rejected','关窗重开后 low 变成未勾选')] :
      o.prompt.includes('"key":"dispatch"') ? [outcome('dispatch','passed','只派 beta 一次')] : [outcome('retention','passed','重开后 low 仍勾选')]
    return {ok:true,value:{pass:!checkingParser,feedback:'',blockedByEnvironment:false,outcomes}}
  }
  const run = await jobs.run({repoPath:repo,mode:'auto',strategyId:'codex-first',prompt:'保存设置后调整共享解析'})
  const done = await settle(run.id), [first,second] = done.subtasks
  expect(first.status).toBe('passed')
  expect(second.status).toBe('failed')
  const both = second.attempts.find(a=>a.failureCode==='review-rejected')!
  expect(attemptOutcomes(first,first.attempts[0])).toMatchObject([{status:'passed'}])
  expect(attemptOutcomes(second,both)).toMatchObject([{status:'passed',revision:both.candidateRevision},{status:'rejected',revision:both.candidateRevision}])
  expect(first.attempts[0].candidateRevision).not.toBe(both.candidateRevision)
})

it('integrates a prerequisite before reviewing its dependent and rechecks its shared outcome afterwards',async()=>{
  const spec = (key:string) => ({key,title:key,steps:'核对共享源码',rejectWhen:'功能不完整',protocols:[],sharedPaths:['parser.txt']})
  script.plan = {summary:'依赖顺序与共享复验',subtasks:[
    {...sub('normalize'),outcomes:[spec('parse')]},
    {...sub('render',['normalize']),outcomes:[spec('display')]}
  ]}
  script.exec = (cwd,_model,prompt) => {
    const upstream = prompt.includes('write normalize.txt')
    writeFileSync(join(cwd,'parser.txt'),upstream ? 'normalize' : 'normalize + render')
    return true
  }
  script.answer = async o => {
    if (o.schema !== OUTCOME_REVIEW_SCHEMA) return
    const downstream = readFileSync(join(o.cwd,'parser.txt'),'utf8') === 'normalize + render'
    // Simulate the reviewer correctly marking a requested but unimplemented downstream feature unverified.
    const keys = downstream ? ['display','normalize/parse'] :
      o.prompt.includes('"key":"render/display"') ? ['parse','render/display'] : ['parse']
    return {ok:true,value:{pass:true,feedback:'',outcomes:keys.map(key=>({
      key,protocols:[],status:key === 'render/display' ? 'unverified' : 'passed',evidence:'核对 parser.txt'
    }))}}
  }
  const done = await settle((await auto()).id)
  const [first, second] = done.subtasks
  expect(first).toMatchObject({status:'passed',attempts:[{impactChecks:[]}]})
  expect(second).toMatchObject({status:'passed',attempts:[{impactChecks:[{key:'normalize/parse'}]}]})
  expect(canMerge(done)).toBe(true)
})

it.each([false,true])('keeps a real source defect blocking despite a green host check and file-only review (defect: %s)',async defect=>{
  settings.save({...settings.get(),reviewMode:'dual',finalReview:false,repos:{[repo]:{checkCommand:'node check.cjs',linkNodeModules:false}}})
  writeFileSync(join(repo,'check.cjs'), "require('node:assert/strict').equal(require('./normalize.cjs')(' abc '),'abc')\n")
  await git(repo,'add','check.cjs')
  await git(repo,'commit','-qm','lowercase-only host coverage')
  const spec = {key:'preserve_case',title:'保留原大小写',steps:'读 normalize.cjs 核对大小写',rejectWhen:'大小写改变',protocols:[],requiresHostCheck:true}
  script.plan = {summary:'去外围空白',subtasks:[{...sub('normalize',[],4),outcomes:[spec]}]}
  script.exec = cwd => {
    writeFileSync(join(cwd,'normalize.cjs'), 'module.exports = s => s.trim()' + (defect ? '.toLowerCase()' : '') + '\n')
    return true
  }
  script.answer = async o => {
    if (o.schema !== OUTCOME_REVIEW_SCHEMA) return
    if (o.agent === 'claude') {
      expect(o.prompt).toContain('不要调用 run_command')
      expect(o.prompt).toContain('源码中发现的真实缺陷必须标 rejected')
    }
    const changesCase = readFileSync(join(o.cwd,'normalize.cjs'),'utf8').includes('.toLowerCase()')
    const reject = o.agent === 'claude' && changesCase
    return {ok:true,value:{pass:!reject,feedback:'',outcomes:[{key:spec.key,protocols:[],
      status:reject ? 'rejected' : 'passed',evidence:reject ? 'toLowerCase() changes AbC' : 'trim preserves case in reviewed scope'}]}}
  }
  const done = await settle((await auto()).id)
  const final = done.subtasks[0].attempts[0]
  expect(final.checkedRevision).toBe(final.candidateRevision)
  expect(final.checkedRevision).toBeTruthy()
  expect(final.reviews?.find(r=>r.ref.agent==='claude')?.outcomes).toMatchObject([{status:defect?'rejected':'passed'}])
  expect(canMerge(done)).toBe(!defect)
})

it('retains independent parallel candidates that changed the same file until their combination is reviewed',async()=>{
  const original = 'left original\nkeep\nanother\nline\nright original\n'
  writeFileSync(join(repo,'parser.txt'),original)
  await git(repo,'add','parser.txt')
  await git(repo,'commit','-qm','shared parser')
  settings.save({...settings.get(),maxParallel:2})
  const outcome = {key:'visible',title:'设置生效',steps:'重开设置',rejectWhen:'设置丢失',protocols:['local']}
  script.plan = {summary:'并行验证同一文件',subtasks:['left','right'].map(key=>({...sub(key),outcomes:[outcome]}))}
  let started = 0
  let release!: () => void
  const bothStarted = new Promise<void>(resolve=>{release=resolve})
  script.exec = async (cwd,_model,prompt)=>{
    const side = prompt.includes('write left.txt') ? 'left' : 'right'
    if (++started === 2) release()
    await bothStarted
    writeFileSync(join(cwd,'parser.txt'),original.replace(side+' original',side+' reviewed'))
    return true
  }
  script.answer = async o=>o.schema !== OUTCOME_REVIEW_SCHEMA ? undefined : {ok:true,value:{
    pass:true,feedback:'',outcomes:[{key:'visible',status:'passed',evidence:'重开设置已核对',protocols:['local']}]}}
  const run = await jobs.run({repoPath:repo,mode:'auto',strategyId:'codex-first',prompt:'并行更新设置'})
  const done = await settle(run.id)
  expect(done.subtasks.filter(s=>s.status==='passed')).toHaveLength(1)
  const blocked = done.subtasks.find(s=>s.status==='failed')!
  expect(blocked.attempts.at(-1)).toMatchObject({failureCode:'integration-failed',pinned:true,feedback:expect.stringContaining('并行交付修改了同一文件')})
  await expect(jobs.merge(run.id)).rejects.toThrow('拆分交付')
  expect(readFileSync(join(repo,'parser.txt'),'utf8')).toBe(original)
})

it('reopens per-outcome evidence and runs a missing required host check on the same commit without executing again',async()=>{
  const outcomes = ['display','dispatch'].map(key=>({key,title:key,steps:'重开后调用一次',rejectWhen:'调用数错误',protocols:['local'],requiresHostCheck:key==='dispatch'}))
  script.plan = {summary:'两项独立验收',subtasks:[{...sub('feature'),outcomes}]}
  script.answer = async o => o.schema !== OUTCOME_REVIEW_SCHEMA ? undefined : {ok:true,value:{pass:true,feedback:'',blockedByEnvironment:false,
    outcomes:outcomes.map(s=>({key:s.key,status:'passed',protocols:['local'],evidence:s.key + ' 核对调用数 1'}))}}
  const first = await jobs.run({repoPath:repo,mode:'auto',strategyId:'codex-first',prompt:'核对两个用户结果'})
  const stopped = await settle(first.id)
  const task = stopped.subtasks[0], a = task.attempts[0]
  expect(a.pinned).toBe(true)
  expect(attemptOutcomes(task,a).map(r=>r.status)).toEqual(['passed','host-pending'])
  expect(canMerge(stopped)).toBe(false)
  const sha = a.candidateRevision
  testState.jobs = new JobManager(join(dir,'data'),settings,()=>{},()=>{})
  const saved = jobs.list().find(j=>j.id===first.id)!.subtasks[0]
  expect(attemptOutcomes(saved,saved.attempts[0])).toEqual(attemptOutcomes(task,a))
  settings.save({...settings.get(),repos:{[repo]:{checkCommand:'git diff --exit-code',linkNodeModules:false}}})
  await jobs.run({retrySubtask:{jobId:first.id,subtaskId:task.id}})
  const done = await settle(first.id), approved = done.subtasks[0]
  expect(approved.attempts).toHaveLength(1)
  expect(approved.attempts[0]).toMatchObject({checkedRevision:sha,candidateRevision:sha})
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1)
  expect(attemptOutcomes(approved,approved.attempts[0]).map(r=>[r.status,r.revision])).toEqual([['passed',sha],['passed',sha]])
  expect(canMerge(done)).toBe(true)
})

it('integrates subtasks when only verifyBy: manual outcomes remain unverified, while still rejecting manual-outcome code defects',async()=>{
  const autoSpec = {key:'logic',title:'逻辑正确',steps:'运行单测',rejectWhen:'断言失败',protocols:[],verifyBy:'auto' as const}
  const manualSpec = {key:'desktop',title:'真机窗口目检',steps:'打开真实 Electron 窗口查看',rejectWhen:'事件未绑定',protocols:[],verifyBy:'manual' as const}
  script.plan = {summary:'自动+实机拆分验收',subtasks:[{...sub('ui'),outcomes:[autoSpec,manualSpec]}]}
  script.answer = async o => o.schema !== OUTCOME_REVIEW_SCHEMA ? undefined : {ok:true,value:{
    pass:false,feedback:'仅剩真机目检未在沙盒运行',blockedByEnvironment:true,
    outcomes:[
      {key:'logic',status:'passed',protocols:[],evidence:'逻辑与单测已核对'},
      {key:'desktop',status:'unverified',protocols:[],evidence:'离线无界面沙盒无法实机目检'}
    ]
  }}
  const ready = await settle((await auto()).id)
  expect(ready.status).toBe('review')
  expect(ready.subtasks[0].status).toBe('passed')
  expect(canMerge(ready)).toBe(true)
  expect(pendingManualChecks(ready,{passedOnly:true})).toMatchObject([{title:'真机窗口目检',source:'manual-outcome'}])
  expect(await jobs.merge(ready.id)).toMatchObject({ok:true,job:{status:'merged'}})

  // Explicit defect (rejected) on a manual outcome must still block integration.
  script.plan = {summary:'人工核对项存在代码缺陷',subtasks:[{...sub('ui2'),outcomes:[autoSpec,manualSpec]}]}
  script.answer = async o => o.schema !== OUTCOME_REVIEW_SCHEMA ? undefined : {ok:true,value:{
    pass:false,feedback:'关闭按钮未绑定',blockedByEnvironment:false,
    outcomes:[
      {key:'logic',status:'passed',protocols:[],evidence:'ok'},
      {key:'desktop',status:'rejected',protocols:[],evidence:'弹窗关闭按钮未绑定事件'}
    ]
  }}
  const rejected = await settle((await auto()).id)
  expect(rejected.status).toBe('failed')
  expect(rejected.subtasks[0].attempts.some(a => a.failureCode === 'review-rejected')).toBe(true)
  expect(canMerge(rejected)).toBe(false)
})

it('approves only matching-SHA zero-defect candidates to integrate, preserves original reviews, and still enforces pre-merge finalCheckCommand',async()=>{
  const spec = {key:'live',title:'真实账号外网联调',steps:'连接真实服务',rejectWhen:'协议错误',protocols:[]}
  const configure = (finalCheckCommand:string)=>settings.save({...settings.get(),repos:{[repo]:{checkCommand:'node -e "console.log(\'QUICK_OK\')"',finalCheckCommand,linkNodeModules:false}}})
  configure('node -e "process.exit(5)"')
  script.plan = {summary:'人工放行集成验证',subtasks:[{...sub('feature'),outcomes:[spec]}]}
  script.answer = async o => o.schema !== OUTCOME_REVIEW_SCHEMA ? undefined : {ok:true,value:{
    pass:false,feedback:'断网沙盒无法联调',blockedByEnvironment:true,
    outcomes:[{key:'live',status:'unverified',protocols:[],evidence:'断网沙盒无法联调真实账号'}]
  }}
  const stopped = await settle((await auto()).id)
  expect(stopped.status).toBe('failed')
  const task = stopped.subtasks[0], sha = task.attempts[0].candidateRevision!
  expect(task.attempts[0]).toMatchObject({phase:'reviewing',pinned:true,failureCode:'review-evidence-pending'})
  expect(canMerge(stopped)).toBe(false)

  // Stale SHA must be rejected.
  await expect(jobs.approveSubtask(stopped.id,task.id,'0'.repeat(40))).rejects.toThrow('原候选已变化')

  // Matching SHA with 0 rejected defects integrates directly without re-running executor or reviewer.
  const reviewCallsBefore = script.reads.filter(r => r.schema === OUTCOME_REVIEW_SCHEMA).length
  await jobs.approveSubtask(stopped.id,task.id,sha)
  const ready = await settle(stopped.id)
  expect(ready.status).toBe('review')
  expect(ready.subtasks[0].status).toBe('passed')
  expect(ready.subtasks[0].attempts).toHaveLength(1)
  expect(ready.subtasks[0].attempts[0]).toMatchObject({
    phase:'integrated', result:'passed', candidateRevision:sha,
    manualApproval:{revision:sha, pendingItems:[{key:'live',title:'真实账号外网联调',status:'unverified'}]}
  })
  // Original review record is preserved; neither executor nor reviewer ran a second time.
  expect(ready.subtasks[0].attempts[0].reviews).toHaveLength(1)
  expect(ready.subtasks[0].attempts[0].reviews![0].outcomes![0].status).toBe('unverified')
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1)
  expect(script.reads.filter(r => r.schema === OUTCOME_REVIEW_SCHEMA)).toHaveLength(reviewCallsBefore)

  // Reopen from disk and verify manualApproval & pendingManualChecks survive and merge STILL runs finalCheckCommand.
  testState.jobs = new JobManager(join(dir,'data'),settings,()=>{},()=>{})
  const reopened = jobs.list().find(j=>j.id===stopped.id)!
  expect(canMerge(reopened)).toBe(true)
  expect(pendingManualChecks(reopened,{passedOnly:true})).toMatchObject([{title:'真实账号外网联调',source:'manual-override'}])
  // Failing finalCheckCommand must still block project merge even after manual subtask approval.
  expect(await jobs.merge(reopened.id)).toMatchObject({ok:false,untouched:true})
  expect(jobs.list().find(j=>j.id===stopped.id)?.finalCheck?.status).toBe('failed')
  // Once finalCheckCommand passes, merge writes to main.
  configure('node -e "console.log(\'FINAL_FULL_PASS\')"')
  expect(await jobs.merge(reopened.id)).toMatchObject({ok:true,job:{status:'merged'}})
  expect(readFileSync(join(repo,'feature.txt'),'utf8')).toBe('feature')

  // Manual approval must NEVER be allowed on a review-rejected candidate.
  script.plan = {summary:'有缺陷的候选禁止人工放行',subtasks:[{...sub('feature2'),outcomes:[spec]}]}
  script.answer = async o => o.schema !== OUTCOME_REVIEW_SCHEMA ? undefined : {ok:true,value:{
    pass:false,feedback:'存在明显缺陷',blockedByEnvironment:false,
    outcomes:[{key:'live',status:'rejected',protocols:[],evidence:'请求未处理错误码'}]
  }}
  const bad = await settle((await auto()).id)
  const badTask = bad.subtasks[0]
  const rejectedAttempt = badTask.attempts.find(a => a.failureCode === 'review-rejected')!
  expect(rejectedAttempt.candidateRevision).toBeTruthy()
  await expect(jobs.approveSubtask(bad.id,badTask.id,rejectedAttempt.candidateRevision!)).rejects.toThrow(/待验收状态|代码缺陷退回/)
// Two dispatch runs, a restart and two pre-merge checks: about 22 s alone on Windows and close to the kit's 60 s while
// other integration files run, so it gets more room.
},120_000)

import { auto, callsFor, db, git, inspect, jobs, rendezvous, reopenManager, repo, script, settings, settle, sub, systemRetryFixture } from './jobManager.integration.kit'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { FINDINGS_SCHEMA, REPORT_SCHEMA } from './core/router'
import { INSPECTION_KEEP_NOTE, REASSESS_LIMIT_MS, REASSESS_SCHEMA } from './jobs/reassessment'

const findings=(source:string) => ({ok:true,value:{findings:source,evidence:[{source:'README.md',observation:source}],limitations:''}})

it.each([
  {retainPlan:true, limitations:'', writePaths:['edit.txt'], skip:true},
  {retainPlan:false, limitations:'', writePaths:['edit.txt'], skip:false},
  {retainPlan:true, limitations:'有未核对路径', writePaths:['edit.txt'], skip:false},
  {retainPlan:true, limitations:'', writePaths:['.'], skip:false}
])('keeps the original checks with bounded inspection (retain=$retainPlan, limits=$limitations, expectedSkip=$skip)',async ({retainPlan,limitations,writePaths,skip})=>{
  const {refs}=systemRetryFixture()
  const strong=refs[1]
  settings.saveStrategy({...settings.strategy(),id:'custom-fixed-single',name:'固定单席位',replacementPolicy:'fixed',
    planner:strong,reviewer:refs[2],ladders:{easy:[strong],medium:[strong],hard:[strong],design:[strong]}})
  writeFileSync(join(repo,'edit.txt'),'before')
  writeFileSync(join(repo,'assert-edit.cjs'), "require('node:assert/strict').equal(require('node:fs').readFileSync('edit.txt','utf8').trim(),'edit')")
  await git(repo,'add','.')
  await git(repo,'commit','-qm','seed bounded work and host assertions')
  const initial=await git(repo,'rev-parse','HEAD')
  settings.save({...settings.get(),activeStrategyId:'custom-fixed-single',reviewMode:'single',finalReview:true,
    repos:{[repo]:{checkCommand:'node assert-edit.cjs',linkNodeModules:false}}})
  const task={...sub('edit',['look'],1),type:'simple_edit' as const,writePaths}
  script.plan={summary:'只读确认后改一处',subtasks:[inspect('look'),task]}
  let askedForHint=false
  script.answer=async o=>{
    const hint=Object.hasOwn((o.schema as {properties?:object}).properties??{},'retainPlan')
    if (hint || o.schema===FINDINGS_SCHEMA) {
      askedForHint=hint
      return {ok:true,value:{...findings('当前文件已核对，按原需求修改').value,retainPlan,limitations}}
    }
    if (o.schema===REASSESS_SCHEMA) return {ok:true,value:{difficulty:1,instruction:'',writePaths:[]}}
  }
  const job=await settle((await auto(strong)).id)
  expect(askedForHint).toBe(writePaths[0]==='edit.txt')
  expect(callsFor(REASSESS_SCHEMA)).toHaveLength(skip?0:1)
  const result=job.subtasks[1]
  expect(result).toMatchObject({...task,ladder:[strong],reassessment:{status:'kept'}})
  if(skip) expect(result.reassessment).toMatchObject({note:INSPECTION_KEEP_NOTE})
  else expect(result.reassessment?.ref).toEqual(strong)
  expect(result.attempts[0].checkedRevision).toBeTruthy()
  expect(result.attempts[0].checkedRevision).toBe(result.attempts[0].candidateRevision)
  expect(result.attempts[0].reviews?.some(v=>v.pass&&!v.error)).toBe(true)
  expect(job.finalReview?.verdict).toBe('pass')
  expect(await git(repo,'rev-parse','HEAD')).toBe(initial)
})

it('uses all completed investigations once, routes the harder task and sends its original requirements with the addition',async()=>{
  const {refs,restart}=systemRetryFixture()
  const planned={...sub('impl',['first','second'],2),capability:'system' as const,writePaths:['src'],mustNotDo:['保留旧格式']}
  script.plan={summary:'调查再实现',subtasks:[inspect('first'),inspect('second'),planned]}
  const prompts:string[]=[]
  const exec=script.exec
  script.exec=(cwd,model,prompt)=>{prompts.push(prompt);return exec(cwd,model,prompt)}
  script.answer=async o=>{
    if (o.schema===FINDINGS_SCHEMA) return findings(o.prompt.includes('调查 first')?'调查证据甲':'调查证据乙')
    if (o.schema===REASSESS_SCHEMA) return {ok:true,value:{difficulty:5,instruction:'补充核对序列化',writePaths:['./fixtures/item']},
      usage:{inputTokens:27,outputTokens:4,costUsd:0.02}}
  }
  const job=await settle((await auto(refs[1])).id)
  expect(job.status).toBe('review')
  const task=job.subtasks[2]
  const calls=callsFor(REASSESS_SCHEMA)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({permissionMode:'plan',requiredInspectTools:['workspace-read']})
  expect(calls[0].prompt).toContain('调查证据甲')
  expect(calls[0].prompt).toContain('调查证据乙')
  expect(task).toMatchObject({key:'impl',dependsOn:['first','second'],type:'feature',difficulty:5,acceptance:planned.acceptance,
    writePaths:['src','fixtures/item'],mustNotDo:planned.mustNotDo,reassessment:{status:'applied',ref:refs[1],
      usage:{inputTokens:27,costUsd:0.02},previous:{difficulty:2,writePaths:['src']}}})
  expect(task.ladder[0]).toEqual(refs[1])
  expect(task.ladder[0]).not.toEqual(task.reassessment!.previous!.ladder[0])
  expect(task.attempts[0].ref).toEqual(refs[1])
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain(planned.prompt)
  expect(prompts[0]).toContain('补充核对序列化')
  restart()
  expect(jobs.list().find(j=>j.id===job.id)!.subtasks[2].reassessment).toEqual(task.reassessment)
})

it('reserves newly shared paths before starting either writer',async()=>{
  settings.save({...settings.get(),maxParallel:3})
  script.plan={summary:'调查后发现共用目录',subtasks:[inspect('look'),...['a','b'].map(k=>({...sub(k,['look']),writePaths:[k]}))]}
  const first=rendezvous()
  let active=0, peak=0
  const exec=script.exec
  script.exec=async(cwd,model,prompt)=>{
    peak=Math.max(peak,++active)
    await first.ready
    try {return await exec(cwd,model,prompt)} finally {active--}
  }
  script.answer=async o=>o.schema===FINDINGS_SCHEMA ? findings('都要更新共享目录') :
    o.schema===REASSESS_SCHEMA ? {ok:true,value:{difficulty:2,instruction:'',writePaths:['shared']}} : undefined
  const {id}=await auto()
  try {
    await vi.waitFor(()=>expect(callsFor(REASSESS_SCHEMA)).toHaveLength(2),{timeout:15_000})
    await vi.waitFor(()=>expect(active).toBe(1),{timeout:15_000})
  } finally {first.release()}
  const done=await settle(id)
  expect(done.status).toBe('review')
  expect(peak).toBe(1)
  expect(done.subtasks.slice(1).map(s=>s.writePaths)).toEqual([['a','shared'],['b','shared']])
})

it('keeps the original task on invalid suggestions and does not reassess independent code',async()=>{
  script.plan={summary:'按原计划交付',subtasks:[inspect('look'),sub('dependent',['look']),sub('independent')]}
  script.answer=async o=>o.schema===FINDINGS_SCHEMA ? findings('原要求适用') :
    o.schema===REASSESS_SCHEMA ? {ok:true,value:{difficulty:5,instruction:'替换原任务',writePaths:['wrong'],dependsOn:[]}} : undefined
  const job=await settle((await auto()).id)
  expect(job.status).toBe('review')
  expect(callsFor(REASSESS_SCHEMA)).toHaveLength(1)
  expect(job.subtasks[1]).toMatchObject({...sub('dependent',['look']),reassessment:{status:'kept'}})
  expect(job.subtasks[1].writePaths).toBeUndefined()
  expect(job.subtasks[2].reassessment).toBeUndefined()
})

it('limits only advisory reassessment, ignores a late response and runs the original Git candidate checks and reviews', async () => {
  reopenManager('SQLite')
  writeFileSync(join(repo, 'assert-edit.cjs'),
    "if (require('node:fs').readFileSync('edit.txt', 'utf8') !== 'edit') process.exit(1)")
  await git(repo, 'add', 'assert-edit.cjs')
  await git(repo, 'commit', '-qm', 'seed host check')
  const base = await git(repo, 'rev-parse', 'HEAD')
  settings.save({...settings.get(),reviewMode:'single',finalReview:true,
    repos:{[repo]:{checkCommand:'node assert-edit.cjs',linkNodeModules:false}}})
  const unchanged={...sub('edit',['look']),writePaths:['edit.txt']}
  script.plan={summary:'调查后改一处',subtasks:[inspect('look'),unchanged]}
  const timer=new AbortController()
  const real=AbortSignal.timeout.bind(AbortSignal)
  const timeout=vi.spyOn(AbortSignal,'timeout').mockImplementation(ms => ms===REASSESS_LIMIT_MS ? timer.signal : real(ms))
  const release=rendezvous()
  script.answer=async o=>{
    if (o.schema===FINDINGS_SCHEMA) return findings('只需要修改 edit.txt')
    if (o.schema===REASSESS_SCHEMA) {
      await release.ready
      // Some clients may return a result while handling cancellation; those edits must not be applied.
      return {ok:true,value:{difficulty:5,instruction:'不应采纳',writePaths:['late.txt']}}
    }
  }
  try {
    const {id}=await auto()
    await vi.waitFor(()=>expect(callsFor(REASSESS_SCHEMA)).toHaveLength(1),{timeout:15_000})
    expect(timeout).toHaveBeenCalledWith(120_000)
    timer.abort(new DOMException('phase budget expired','TimeoutError'))
    expect(callsFor(REASSESS_SCHEMA)[0].signal.reason?.name).toBe('TimeoutError')
    release.release()
    const result=await settle(id)
    expect(result.status).toBe('review')
    expect(result.finalReview?.verdict).toBe('pass')
    const task=result.subtasks[1]
    expect(task).toMatchObject({...unchanged,reassessment:{status:'kept',note:'重估达到 120 秒时限，保留原计划继续派单'}})
    expect(task.attempts).toHaveLength(1)
    const attempt=task.attempts[0]
    expect(attempt.checkedRevision).toBeTruthy()
    expect(attempt.checkedRevision).toBe(attempt.candidateRevision)
    expect(attempt.reviews?.some(review=>review.pass&&!review.error)).toBe(true)
    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(base)
    expect(callsFor(REASSESS_SCHEMA)).toHaveLength(1)
  } finally {
    release.release()
    timeout.mockRestore()
  }
})

it('cannot move a fixed custom roster to a different executor even if the suggested band specifies it',async()=>{
  const {refs}=systemRetryFixture()
  settings.saveStrategy({...settings.strategy(),id:'custom-fixed',name:'固定范围',replacementPolicy:'fixed',
    ladders:{easy:[refs[1]],medium:[refs[1]],hard:[refs[0],refs[1]],design:[refs[1]]}})
  settings.save({...settings.get(),activeStrategyId:'custom-fixed'})
  script.plan={summary:'固定名单',subtasks:[inspect('look'),sub('edit',['look'])]}
  script.answer=async o=>o.schema===FINDINGS_SCHEMA ? findings('任务更难') :
    o.schema===REASSESS_SCHEMA ? {ok:true,value:{difficulty:5,instruction:'',writePaths:[]}} : undefined
  const job=await settle((await auto()).id)
  expect(job.status).toBe('review')
  expect(job.subtasks[1]).toMatchObject({difficulty:5,ladder:[refs[1]],reassessment:{status:'applied'}})
  expect(job.subtasks[1].attempts.map(a=>a.ref)).toEqual([refs[1]])
})

it('executes a user-approved plan verbatim including its downstream implementation',async()=>{
  script.plan={summary:'人工确认的方案',subtasks:[inspect('look'),sub('edit',['look'])]}
  script.answer=async o=>o.schema===FINDINGS_SCHEMA ? findings('实测有潜在附加工作') :
    o.schema===REPORT_SCHEMA ? {ok:true,value:{answer:'沿用指定工作项'}} : undefined
  const proposal=await settle((await jobs.run({repoPath:repo,mode:'auto',prompt:'先出方案',permissionMode:'plan'})).id)
  expect(proposal.status).toBe('answered')
  const job=await settle((await jobs.applyPlan(proposal.id,'auto')).job!.id)
  expect(job.status).toBe('review')
  expect(callsFor(REASSESS_SCHEMA)).toHaveLength(0)
  expect(job.subtasks[1]).toMatchObject(sub('edit',['look']))
  expect(job.subtasks[1].reassessment).toBeUndefined()
})

it.each(['cancelled','interrupted'])('resumes an untouched task from a %s SQLite checkpoint without a second call',async(kind)=>{
  reopenManager('SQLite')
  script.plan={summary:'中断调查重估',subtasks:[inspect('look'),sub('edit',['look'])]}
  const pending=rendezvous()
  script.answer=async o=>{
    if (o.schema===FINDINGS_SCHEMA) return findings('发现修复点')
    if (o.schema===REASSESS_SCHEMA) {
      await pending.ready
      return {ok:true,value:{difficulty:5,instruction:'忽略迟来的答复',writePaths:['new.txt']}}
    }
  }
  const {id}=await auto()
  let checkpoint
  try {
    await vi.waitFor(()=>expect(callsFor(REASSESS_SCHEMA)).toHaveLength(1),{timeout:15_000})
    checkpoint=db!.loadJobs().find(job=>job.id===id)!
    expect(checkpoint.subtasks[1].reassessment).toMatchObject({status:'started',ref:checkpoint.leader})
    jobs.cancel(id)
  } finally {pending.release()}
  await vi.waitFor(()=>expect(jobs.list().find(j=>j.id===id)?.subtasks[1].reassessment?.status).toBe('kept'),{timeout:15_000})
  const before=await settle(id)
  expect(before.subtasks[1].attempts).toHaveLength(0)
  expect(before.subtasks[1].prompt).toBe('write edit.txt')
  // Replay the actual pre-response SQLite checkpoint to cover a host exit before the model returned.
  if (kind==='interrupted') db!.saveJobs([checkpoint])
  reopenManager('SQLite')
  if (kind==='interrupted') expect(jobs.list().find(j=>j.id===id)!.subtasks[1].reassessment?.note).toContain('Baton 关闭')
  await jobs.run({repoPath:repo,prompt:'',mode:'auto',retrySubtask:{jobId:id,subtaskId:before.subtasks[1].id}})
  const after=await settle(id)
  expect(after.status).toBe('review')
  expect(after.subtasks[1]).toMatchObject({difficulty:2,reassessment:{status:'kept'}})
  expect(after.subtasks[1].attempts).toHaveLength(1)
  expect(callsFor(REASSESS_SCHEMA)).toHaveLength(1)
})

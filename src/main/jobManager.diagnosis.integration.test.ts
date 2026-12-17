import { auto, callsFor, git, jobs, rendezvous, repo, script, settings, settle, sub, systemRetryFixture } from './jobManager.integration.kit'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { FINDINGS_SCHEMA, REPORT_SCHEMA } from './core/router'

it('diagnoses the exact second rejected candidate read-only once and hands the findings to Astra', async () => {
  const {refs:[sol,astra]} = systemRetryFixture()
  const prompts: string[] = []
  const marker = 'EXPERT-DIAGNOSIS-MINIMAL-FIX'
  script.exec = (cwd,_model,prompt) => {
    prompts.push(prompt)
    writeFileSync(join(cwd,'system.txt'),prompt.includes(marker) ? 'repaired' : 'candidate-'+prompts.length)
    return true
  }
  script.review = cwd => ({pass:readFileSync(join(cwd,'system.txt'),'utf8') === 'repaired',feedback:'FIX-THE-CANDIDATE'})
  let head = '', candidate = ''
  script.answer = async call => {
    if (call.schema !== FINDINGS_SCHEMA) return
    head = (await git(call.cwd,'rev-parse','HEAD')).trim()
    candidate = readFileSync(join(call.cwd,'system.txt'),'utf8')
    return {ok:true,value:{findings:marker,evidence:[{source:'system.txt',observation:candidate}],limitations:''},usage:{inputTokens:26,costUsd:0.02}}
  }
  const done = await settle((await auto(astra)).id)
  expect(done.status).toBe('review')
  const attempts = done.subtasks[0].attempts
  expect(attempts.map(a=>a.ref)).toEqual([sol,astra,astra])
  const calls = callsFor(FINDINGS_SCHEMA)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({...astra,permissionMode:'plan',requiredInspectTools:['workspace-read']})
  expect(calls[0].prompt).toContain('FIX-THE-CANDIDATE')
  expect(head).toBe(attempts[1].candidateRevision)
  expect(candidate).toBe('candidate-2')
  expect(existsSync(calls[0].cwd)).toBe(false)
  expect(attempts[1].expertDiagnosis).toMatchObject({ref:astra,revision:head,usage:{inputTokens:26,costUsd:0.02}})
  expect(prompts.map(p=>p.includes(marker))).toEqual([false,false,true])
})

it('diagnoses two quality failures without a remaining rung or draft, and stops without another executor', async () => {
  const {refs:[sol,astra]} = systemRetryFixture()
  script.exec = () => true
  script.execEvent = model => ({kind:'text',text:'NO-OUTPUT-'+model})
  script.answer = async call => call.schema === FINDINGS_SCHEMA ? {ok:true,value:{
    findings:'缺少输出；补上目标文件。',evidence:[{source:'system.txt',observation:'当前提交中没有此文件'}],limitations:''
  }} : undefined
  const job = await settle((await auto(astra)).id)
  const attempts = job.subtasks[0].attempts
  expect(job.status).toBe('failed')
  expect(attempts.map(a=>a.failureCode)).toEqual(['no-changes','no-changes'])
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual(['exec:'+sol.model,'exec:'+astra.model])
  expect(script.calls).not.toContain('review')
  expect(attempts.every(a=>!a.candidateRevision)).toBe(true)
  const calls = callsFor(FINDINGS_SCHEMA)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({...astra,permissionMode:'plan'})
  for (const ref of [sol,astra]) expect(calls[0].prompt).toContain('NO-OUTPUT-'+ref.model)
  expect(attempts[1].expertDiagnosis).toMatchObject({
    advice:expect.stringContaining('补上目标文件'),revision:(await git(repo,'rev-parse',job.branch)).trim()
  })
})

it.each([true,false])('diagnoses two incomplete external investigations only with the required read tools (available: %s)', async capable => {
  const {refs:[,astra],registry} = systemRetryFixture()
  Object.assign(script.plan!.subtasks[0],{type:'inspect',requiredTools:['external-read']})
  let investigations = 0
  script.answer = async call => {
    if (call.schema === REPORT_SCHEMA) return {ok:true,value:{answer:'未取得原调查所需的证据'}}
    if (call.schema !== FINDINGS_SCHEMA) return
    if (call.prompt.startsWith('只读专家诊断')) return {ok:true,value:{findings:'补充双侧来源',limitations:'',evidence:[
      {source:'README.md',observation:'本地来源'}, {source:'https://example.org/doc',observation:'外部来源'}
    ]}}
    if (++investigations === 2 && !capable) registry.save({...registry.get(astra.agent)!,args:['--oss']})
    return {ok:true,value:{findings:'缺少证据',evidence:[],limitations:''}}
  }
  const done = await settle((await auto(astra)).id)
  expect(done.status).toBe('failed')
  const attempts = done.subtasks[0].attempts
  expect(attempts.map(a=>a.cause)).toEqual(['quality','quality'])
  expect(investigations).toBe(2)
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(0)
  const calls = callsFor(FINDINGS_SCHEMA).filter(c=>c.prompt.startsWith('只读专家诊断'))
  if (capable) {
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({...astra,permissionMode:'plan',requiredInspectTools:['workspace-read','external-read']})
    expect(attempts[1].expertDiagnosis?.advice).toContain('双侧来源')
  } else {
    expect(calls).toHaveLength(0)
    expect(attempts[1].expertDiagnosis?.error).toContain('外部资料读取')
  }
})

it('tries a diagnosis before the first top-tier self-repair and continues that repair if diagnosis yields no evidence', async () => {
  const {refs:[,astra]} = systemRetryFixture()
  script.plan!.subtasks[0].difficulty = 5
  let writes = 0
  script.exec = cwd => { writeFileSync(join(cwd,'system.txt'),'draft-'+ ++writes); return true }
  script.review = () => ({pass:false,feedback:'STILL-FAILS-CHECK'})
  script.answer = async call => call.schema === FINDINGS_SCHEMA
    ? {ok:true,value:{findings:'uncertain',evidence:[],limitations:''}} : undefined
  const done = await settle((await auto(astra)).id)
  expect(done.status).toBe('failed')
  expect(callsFor(FINDINGS_SCHEMA)).toHaveLength(1)
  const attempts = done.subtasks[0].attempts
  expect(attempts.map(a=>a.ref)).toEqual([astra,astra])
  expect(attempts[0].expertDiagnosis?.error).toContain('来源')
  expect(attempts[0].cause).toBe('quality')
  expect(attempts[1].selection).toMatchObject({auto:true,transition:'self-retry'})
})

it('sends zero diagnostic requests when the lead is outside the current connection lock', async () => {
  const {refs:[sol,astra]} = systemRetryFixture(true)
  let writes = 0
  script.exec = cwd => { writeFileSync(join(cwd,'system.txt'),'draft-'+ ++writes); return true }
  script.review = () => {
    if (writes === 2) settings.save({...settings.get(),activeStrategyId:'connection-'+astra.agent})
    return {pass:writes === 3,feedback:'QUALITY-ISSUE'}
  }
  const done = await settle((await auto(sol)).id)
  expect(done.status).toBe('review')
  const attempts = done.subtasks[0].attempts
  expect(attempts.map(a=>a.ref)).toEqual([sol,astra,astra])
  expect(callsFor(FINDINGS_SCHEMA)).toHaveLength(0)
  expect(attempts[1].expertDiagnosis?.ref).toBeUndefined()
  expect(attempts[1].expertDiagnosis?.error).toContain('连接')
})

it('cancels only the read-only diagnosis, preserves the source and resumes without a duplicate diagnosis', async () => {
  const {refs:[,astra],restart} = systemRetryFixture()
  settings.save({...settings.get(),maxParallel:2})
  script.plan!.subtasks[0].writePaths = ['system.txt']
  const started = rendezvous()
  let writes = 0
  let peerWrote = false
  script.exec = (cwd,_model,prompt) => {
    if (prompt.includes('write peer.txt')) {
      peerWrote = true
      writeFileSync(join(cwd,'system.txt'),'peer')
    } else writeFileSync(join(cwd,'system.txt'),'draft-'+ ++writes)
    return true
  }
  script.review = cwd => ({pass:readFileSync(join(cwd,'system.txt'),'utf8') === 'peer',feedback:'NEEDS-FIX'})
  script.answer = async call => {
    if (call.schema !== FINDINGS_SCHEMA) return
    started.release()
    await new Promise<void>(resolve=>call.signal.aborted ? resolve() : call.signal.addEventListener('abort',()=>resolve(),{once:true}))
    return {ok:false,error:'cancelled'}
  }
  const id = (await auto(astra)).id
  await started.ready
  // A read-only expert holds connection capacity, but never the rejected writer's declared paths.
  script.plan = {summary:'peer',subtasks:[{...sub('peer'),writePaths:['system.txt']}]}
  const peer = (await auto(astra)).id
  try {
    await vi.waitFor(()=>expect(peerWrote).toBe(true),{timeout:10000})
  } finally {
    jobs.cancel(id)
  }
  expect((await settle(peer)).status).toBe('review')
  const stopped = await settle(id)
  const task = stopped.subtasks[0]
  expect(task.attempts).toHaveLength(2)
  const source = task.attempts[1]
  expect(source.expertDiagnosis?.error).toContain('已取消')
  expect(source.pinned).toBe(true)
  expect(await git(repo,'show',source.candidateRevision+':system.txt')).toBe('draft-2')
  restart()
  script.review = () => ({pass:true,feedback:''})
  await jobs.run({retrySubtask:{jobId:id,subtaskId:task.id}})
  const resumed = await settle(id)
  expect(resumed.status).toBe('review')
  expect(writes).toBe(3)
  expect(callsFor(FINDINGS_SCHEMA)).toHaveLength(1)
})

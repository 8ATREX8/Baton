import { auto, dir, git, inspect, jobs, reopenManager, repo, script, settings, SettingsStore, settle, sub, testState } from './jobManager.integration.kit'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, expect, it, vi } from 'vitest'
import { ConnectionRegistry } from './connections'
import * as agents from './core/agents'
import { FINDINGS_SCHEMA, PLAN_SCHEMA, REVIEW_SCHEMA } from './core/router'
import { calls } from './core/stats'
import type { JobInfo, PlannedSubtask } from '../shared/types'

// Copy this file unchanged to the baseline and run with BATON_P1_REPLAY=base.
// Only the expectations depend on the version. Neither the plan, model behavior nor prices do.
const baseline = process.env.BATON_P1_REPLAY === 'base'
const cases = ['handoff','diagnosis','inspection','contention'] as const
type Case = typeof cases[number]
const fees = {plan:1, inspect:1, reassess:1, diagnose:2, mid:2, high:4, review:1} // fixture USD cents per call
type Role = keyof typeof fees
const results: {name:Case; firstPass:number; dispatched:number; passed:number; toolRetries:number; conflictRetries:number;
  starts:number; waits:number[]; fees:Record<Role,number>}[] = []

function configure() {
  const data = join(dir,'data')
  const registry = new ConnectionRegistry(data,{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()})
  registry.delete('codex')
  registry.delete('claude')
  registry.save({id:'local',name:'Fixture API',provider:'fixture',protocol:'openai-api',baseUrl:'https://example.invalid/v1',
    tierCount:3,canFallback:true,maxParallel:2,models:[
      {id:'mid',label:'Medium',level:'mid',enabled:true},{id:'high',label:'High',level:'high',enabled:true}
    ]},'fixture')
  testState.settings = new SettingsStore(data,registry)
  settings.save({...settings.get(),activeStrategyId:'balanced',reviewMode:'single',maxParallel:2,finalReview:false})
  reopenManager('SQLite',data,registry)
}

function plan(name:Case): PlannedSubtask[] {
  if (name === 'handoff') return [sub('producer'),sub('consumer',['producer'])]
  if (name === 'diagnosis') return [sub('converter',[],3)]
  if (name === 'inspection') return [inspect('contract'),{...sub('serializer',['contract']),writePaths:['serializer.txt']}]
  return [
    {...inspect('upstream'),requiredTools:['external-read']},
    ...['left','right'].map(key=>({...sub(key),writePaths:['.']}))
  ]
}

const expected = {consumer:'receipt-v47',converter:'offset-m12',serializer:'ms=250'}
type VerifiedFile = keyof typeof expected
function keyIn(prompt:string) {
  const key = /write (\w+)\.txt/.exec(prompt)?.[1]
  if (!key) throw new Error('Fixture task key missing from executor or review prompt')
  return key
}

function measure(name:Case, job:JobInfo, charged:Record<Role,number>) {
  let firstPass=0, dispatched=0, passed=0, toolRetries=0, conflictRetries=0, starts=0
  const waits:number[] = []
  const billed=[...calls(job)].map(c=>c.usage?.costUsd)
  expect(billed.every(value=>typeof value==='number')).toBe(true)
  expect(billed.reduce<number>((sum,value)=>sum+Math.round(value!*100),0)).toBe(Object.values(charged).reduce((a,b)=>a+b,0))
  for (const task of job.subtasks) {
    const sent=task.attempts.filter(a=>a.result!=='skipped')
    dispatched += Number(sent.length>0)
    passed += Number(task.status==='passed')
    firstPass += Number(sent[0]?.result==='passed')
    for (const previous of sent.slice(0,-1)) {
      if (previous.failureCode==='merge-conflict' || previous.failureCode==='integration-failed' && /冲突/.test(previous.feedback ?? '')) conflictRetries++
      if (previous.cause==='environment' && /缺少.*工具|外部资料读取|工具不支持/.test(previous.feedback ?? '')) toolRetries++
    }
    let queued:number|undefined
    for (const {ts,event} of jobs.getEvents(task.id)) {
      if (event.kind!=='phase') continue
      if (event.text.startsWith('等待派单 · ')) queued ??= ts
      if (/^第 \d+ 次尝试/.test(event.text)) {
        starts++
        if (queued!==undefined) waits.push(ts-queued)
        queued=undefined
      }
    }
    expect(queued).toBeUndefined()
  }
  results.push({name,firstPass,dispatched,passed,toolRetries,conflictRetries,starts,waits,fees:charged})
}

it.each(cases)('replays dispatch learning under fixed model responses and prices (%s)', async name=>{
  configure()
  writeFileSync(join(repo,'contract.md'),'Store integer milliseconds, 0.25 seconds = 250 milliseconds.')
  await git(repo,'add','contract.md')
  await git(repo,'commit','-qm','representative inputs')
  script.plan={summary:'Implement the requested fixture tasks.',subtasks:plan(name)}
  const charged:Record<Role,number>={plan:0,inspect:0,reassess:0,diagnose:0,mid:0,high:0,review:0}
  const charge=(role:Role)=>{charged[role]+=fees[role]; return {costUsd:fees[role]/100}}
  const original=agents.runAgent
  const spy=vi.spyOn(agents,'runAgent').mockImplementation(async opts=>{
    const usage=charge(opts.model==='high'?'high':'mid')
    return {...await original(opts),usage}
  })
  script.execEvent=(_model,prompt)=>keyIn(prompt)==='producer'?{kind:'text',text:'Downstream receipt identifier is '+expected.consumer}:undefined
  let conversions=0
  script.exec=(cwd,model,prompt)=>{
    const key=keyIn(prompt)
    let content=key
    if (key==='consumer') content=prompt.includes(expected.consumer)?expected.consumer:'receipt-unknown'
    if (key==='converter') content=prompt.includes(expected.converter)?expected.converter:'uncalibrated-'+ ++conversions
    if (key==='serializer') content=model==='high' || prompt.includes('integer-ms encoder')?expected.serializer:'ms=0.25'
    writeFileSync(join(cwd,key+'.txt'),content)
    return true
  }
  script.answer=async call=>{
    if (call.schema===PLAN_SCHEMA) return {ok:true,value:script.plan,usage:charge('plan')}
    if (call.schema===FINDINGS_SCHEMA) {
      const expert=name==='diagnosis'
      const source=expert?'converter.txt':'contract.md'
      const observed=readFileSync(join(call.cwd,source),'utf8')
      return {ok:true,value:{findings:expert?'Root cause is a missing calibration; use '+expected.converter:observed,
        limitations:'',evidence:[{source,observation:observed}]},usage:charge(expert?'diagnose':'inspect')}
    }
    if (call.schema===REVIEW_SCHEMA) {
      const key=keyIn(call.prompt), content=readFileSync(join(call.cwd,key+'.txt'),'utf8')
      const target=Object.hasOwn(expected,key)?expected[key as VerifiedFile]:key
      return {ok:true,value:{pass:content===target,feedback:content===target?'OK':key==='consumer'?'Expected '+target:'Incorrect fixture output'},
        usage:charge('review')}
    }
    if ('properties' in call.schema && call.schema.properties && typeof call.schema.properties==='object' && 'instruction' in call.schema.properties)
      return {ok:true,value:{difficulty:4,instruction:'Use the integer-ms encoder.',writePaths:['serializer.txt']},usage:charge('reassess')}
    throw new Error('Unexpected structured call in dispatch replay')
  }
  try {
    const job=await settle((await auto()).id)
    measure(name,job,charged)
    const tasks=Object.fromEntries(job.subtasks.map(task=>[task.key,task]))
    expect(job.subtasks).toHaveLength(script.plan.subtasks.length)
    if (name==='handoff') {
      expect(tasks.consumer.status).toBe('passed')
      expect(tasks.consumer.attempts).toHaveLength(baseline?2:1)
    } else if (name==='diagnosis') {
      expect(tasks.converter.attempts.map(a=>a.ref.model)).toEqual(['mid','high','high'])
      expect(tasks.converter.status).toBe(baseline?'failed':'passed')
      expect(charged.diagnose).toBe(baseline?0:fees.diagnose)
    } else if (name==='inspection') {
      expect(tasks.contract.status).toBe('passed')
      expect(tasks.serializer.status).toBe('passed')
      expect(tasks.serializer.attempts[0].ref.model).toBe(baseline?'mid':'high')
      expect(charged.reassess).toBe(baseline?0:fees.reassess)
    } else {
      expect(tasks.upstream.attempts).toHaveLength(0)
      expect(tasks.upstream.stopReason).toContain('外部资料读取')
      for (const task of [tasks.left,tasks.right]) {
        expect(task.status).toBe('passed')
        expect(task.attempts).toHaveLength(1)
      }
      expect(results.at(-1)?.waits.length).toBeGreaterThan(0)
    }
  } finally { spy.mockRestore() }
})

afterAll(()=>{
  if (!process.env.BATON_P1_REPLAY) return
  const total=(measure:(r:typeof results[number])=>number)=>results.reduce((sum,r)=>sum+measure(r),0)
  const cents=total(r=>Object.values(r.fees).reduce((a,b)=>a+b,0)), waits=results.flatMap(r=>r.waits)
  const summary={firstPass:total(r=>r.firstPass),dispatched:total(r=>r.dispatched),passed:total(r=>r.passed),
    toolRetries:total(r=>r.toolRetries),conflictRetries:total(r=>r.conflictRetries),starts:total(r=>r.starts),
    waits,meanWaitMs:waits.reduce((a,b)=>a+b,0)/total(r=>r.starts),usd:cents/100,usdPerPass:cents/100/total(r=>r.passed)}
  console.info('BATON_P1_DISPATCH_REPLAY '+JSON.stringify({results,summary}))
})

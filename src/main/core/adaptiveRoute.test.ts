import { describe, expect, it } from 'vitest'
import type { Attempt, JobInfo, ModelOption, ModelRef, PlannedSubtask, SubtaskInfo } from '../../shared/types'
import { dispatchPresets } from '../../shared/dispatchPresets'
import { refKey } from '../../shared/retryLadder'
import { adaptiveRoute } from './adaptiveRoute'
import { localWeight, outcome, routingHistory } from './routingHistory'
import { cascadeEstimate, quotaPressure, selectRoute } from './routeEconomics'
import { callCharge } from '../../shared/dispatchCost'
import { explorationSchedule } from './exploration'
import { checkInspection } from './inspection'

const now = 100 * 86400_000
const a = {agent:'one',model:'alpha'}, b = {agent:'two',model:'beta'}, c = {agent:'three',model:'gamma'}
const option = (ref:ModelRef): ModelOption => ({id:ref.model,label:ref.model,tier:'strong',level:'high',provider:ref.agent})
const catalog = Object.fromEntries([a,b,c].map(ref => [ref.agent,[option(ref)]]))
const strategy = dispatchPresets(catalog)[0]
const task: PlannedSubtask = {type:'feature',difficulty:4,capability:'system',key:'test',title:'test',prompt:'x',acceptance:'x',dependsOn:[]}
function attempt(ref:ModelRef,result:Attempt['result'],extra:Partial<Attempt>={}): Attempt {
  return {ref,result,n:1,startedAt:now-2000,finishedAt:now-1000,...extra}
}
function job(attempts:Attempt[], plan:PlannedSubtask=task): JobInfo {
  const s:SubtaskInfo = {...plan,id:'s',status:'passed',attempts,ladder:[a,b]}
  return {id:'j',title:'',prompt:'',repoPath:'',mode:'auto',status:'merged',createdAt:now-3000,worktreePath:'',branch:'',baseBranch:'',subtasks:[s]}
}
const rejected = (ref:ModelRef) => attempt(ref,'failed',{failureCode:'review-rejected',cause:'quality'})

describe('bounded exploration and lightweight acceptance', () => {
  const easy = {...task,type:'inspect' as const,difficulty:2 as const}
  it('keeps incapable connections out of cached routes, local ranking, exploration and quota diversion', () => {
    const routes={easy:{system:{ref:a,ladder:[a,b],priors:[{ref:a,score:99},{ref:b,score:70}]}}}
    const history=routingHistory(Array.from({length:8},()=>job([attempt(a,'passed')],easy)),now)
    const signals={now,probeCount:()=>0,inspectAgents:new Set([b.agent])}
    expect(adaptiveRoute(easy,strategy,routes,catalog,history,signals).ladder).toEqual([b])
    expect(adaptiveRoute(easy,strategy,routes,catalog,history,{...signals,availability:[{agent:b.agent,state:'blocked'}]}).ladder).toEqual([b])
    expect(adaptiveRoute(easy,{...strategy,id:'connection-one'},routes,catalog,history,signals).ladder).toEqual([])
    expect(adaptiveRoute(easy,strategy,routes,catalog,history,{...signals,inspectAgents:new Set()}).ladder).toEqual([])
    const narrow={...strategy,ladders:{...strategy.ladders,easy:[a]}}
    expect(adaptiveRoute(easy,narrow,undefined,catalog,[],signals).ladder).toEqual([b])
    expect(adaptiveRoute(easy,{...narrow,replacementPolicy:'fixed'},undefined,catalog,[],signals).ladder).toEqual([])
  })
  it('asks for the missing source when only one half of a combined investigation has evidence', () => {
    const local = {source:'src/baton.ts',observation:'local result'}
    const remote = {source:'https://example.test/omo',observation:'remote result'}
    const required = ['workspace-read','external-read'] as const
    const response = {findings:'results',limitations:'',evidence:[local,remote]}
    expect(checkInspection(response,required).kind).toBe('passed')
    expect(checkInspection({...response,evidence:[local],limitations:'上游暂时不可访问'},required).kind).toBe('limited')
    expect(checkInspection({...response,evidence:[remote]},required).kind).toBe('incomplete')
  })
  it('allows at most one in twelve across restarts and excludes hard, code and custom tasks', () => {
    const jobs:JobInfo[]=[]
    const routes={easy:{system:{ref:a,ladder:[a,b],version:'v1'}}}
    const probes:number[]=[]
    for (let i=1; i<=36; i++) {
      const schedule=explorationSchedule(jobs)
      expect(schedule.slot(task,strategy)).toBe(false)
      expect(schedule.slot(easy,{...strategy,custom:true})).toBe(false)
      const probeCount=schedule.slot(easy,strategy) ? (r:ModelRef,v:string)=>schedule.seen(easy,r,v) : undefined
      const decision=adaptiveRoute(easy,strategy,routes,catalog,[],{now,probeCount})
      if (decision.routing?.source==='explore') {
        probes.push(i)
        expect(decision.ladder[1]).toEqual(a)
        expect(decision.routing.version).toBe('v1')
      }
      const j=job([],easy)
      Object.assign(j.subtasks[0],decision)
      jobs.push(j)
    }
    expect(probes).toEqual([12,24,36])
    const seen=explorationSchedule(jobs)
    expect(seen.seen(easy,b,'v1')+seen.seen(easy,c,'v1')).toBe(3)
    expect(seen.seen(easy,b,'v2')).toBe(0)
    expect(adaptiveRoute(easy,strategy,routes,catalog,[],{now,probeCount:()=>5}).routing?.source).toBe('benchmark')
    expect(adaptiveRoute({...easy,difficulty:4},strategy,routes,catalog,[],{now,probeCount:()=>0}).routing?.source).not.toBe('explore')
  })
  it('accepts documented zero matches, rejects empty evidence and stops on inaccessible scope', () => {
    expect(checkInspection({findings:'0 matches',limitations:'',evidence:[{source:'config search',observation:'0 hits'}]}).kind).toBe('passed')
    expect(checkInspection({findings:'all good',limitations:'',evidence:[{source:' ',observation:'ok'}]}).kind).toBe('incomplete')
    expect(checkInspection({findings:'',limitations:'access denied',evidence:[]}).kind).toBe('limited')
  })
})

describe('cost and quota routing', () => {
  it('keeps published CNY out of observed USD and isolates historical capability keys', () => {
    const metric = {category:'system',model:a.model,provider:'one',effort:'high',agent:'Codex',score:84,
      costCny:38,costTasks:13,suiteTasks:13,costBasis:'subscription',costPerTaskCny:38/13,costScope:'suite',
      costTaskIds:[],provisional:false,zeroReasons:[],sourceRow:'test',sourceVersion:'test',date:'2026-11-19',supported:true,ambiguous:false} satisfies import('../../shared/octathlon').Measured
    const routes = {hard:{system:{ref:a,metric,ladder:[a,b]}}}
    const saved = Array.from({length:5},() => job([attempt(a,'passed',{usage:{billing:'subscription'}})]))
    saved.forEach(j => { j.subtasks[0].capabilityPick = {ref:a,metric} })
    const previous: JobInfo = JSON.parse(JSON.stringify(saved[0]).replaceAll('"system"','"backend_engineering"'))
    const history = routingHistory([...saved,previous],now)
    expect(history.find(m => m.dimension === 'system')?.samples).toBe(5)
    expect(history.find(m => m.dimension === 'feature')?.samples).toBe(6)
    expect(history.every(m => m.meanAttemptUsd === undefined && m.usdPerPass === undefined)).toBe(true)
    expect(adaptiveRoute(task,strategy,routes,catalog,history,{now}).routing?.expectedUsdPerPass).toBeUndefined()
  })
  it('snapshots separate local counts for every selected rung at dispatch',()=>{
    const history=routingHistory([job([attempt(a,'passed')]),job([attempt(a,'passed')]),job([attempt(b,'passed')])],now)
    const routes={hard:{system:{ref:a,ladder:[a,b]}}}
    const decision=adaptiveRoute(task,strategy,routes,catalog,history)
    expect(decision.routing).toMatchObject({samples:2,samplesByModel:{[refKey(a)]:2,[refKey(b)]:1}})
    expect(Object.keys(decision.routing!.samplesByModel!)).toHaveLength(2)
  })
  it('charges all paid reviews and retries once to the starting cohort; requires complete USD coverage', () => {
    const first = rejected(a)
    first.usage = {billing:'api',costUsd:.2}
    first.reviews = [{ref:c,pass:false,feedback:'fix',usage:{billing:'api',costUsd:.1}}]
    first.reviewUsage = {costUsd:.1}
    const final = attempt(b,'passed',{usage:{billing:'api',costUsd:.4}})
    const rows = routingHistory([job([first,final])],now)
    expect(rows.find(m=>m.ref===a)?.usdPerPass).toBeCloseTo(.7)
    expect(rows.find(m=>m.ref===b)?.meanAttemptUsd).toBe(.4)
    expect(rows.find(m=>m.ref===b)?.usdPerPass).toBeUndefined()
    final.usage = {billing:'subscription',costUsd:100}
    expect(routingHistory([job([first,final])],now)[0].usdPerPass).toBeUndefined()
    expect(callCharge(b,{billing:'api',costUsd:0})).toEqual({kind:'api',usd:0})
    expect(callCharge(b,{billing:'api',costUsd:1,incompleteCost:true}).usd).toBeUndefined()
    expect(callCharge(a,{billing:'local',costUsd:42})).toEqual({kind:'local'})
  })
  it('allocates planning and final verification once across worked subtasks', () => {
    const j=job([attempt(a,'passed',{usage:{billing:'api',costUsd:1}})])
    j.subtasks.push({...j.subtasks[0],key:'second',id:'second'})
    j.planUsage={billing:'api',costUsd:.6}
    j.finalReview={ref:c,verdict:'pass',summary:'',issues:[],finishedAt:now,usage:{billing:'api',costUsd:.4}}
    expect(routingHistory([j],now)[0].usdPerPass).toBe(1.5)
  })
  it('charges read-only diagnosis and reassessment to their task once without adding dispatch quality samples', () => {
    const first = rejected(a)
    first.usage = {billing:'api',costUsd:.2}
    first.expertDiagnosis = {ref:c,startedAt:now-800,finishedAt:now-500,usage:{billing:'api',costUsd:.05}}
    const saved = job([first,attempt(b,'passed',{startedAt:now-400,finishedAt:now,usage:{billing:'api',costUsd:.3}})])
    saved.subtasks[0].reassessment = {ref:c,status:'applied',startedAt:now-3000,finishedAt:now-2500,usage:{billing:'api',costUsd:.04}}
    const atFailure = routingHistory([saved],now-900).find(m=>m.dimension==='feature' && m.ref===a)
    expect(atFailure?.meanAttemptUsd).toBeCloseTo(.24)
    const history = routingHistory([saved],now).filter(m=>m.dimension==='feature')
    expect(history.map(m=>m.ref)).toEqual([a,b])
    expect(history[0].usdPerPass).toBeCloseTo(.59)
    expect(history[0].samples).toBe(1)
  })
  it('prices an infrequent escalation from its actual bill while keeping its cold-start quality prior', () => {
    const routes = {hard:{system:{ref:a,ladder:[a,b]}}}
    const paid = (ref:ModelRef, usd:number) => job([attempt(ref,'passed',{usage:{billing:'api',costUsd:usd}})])
    const usual = Array.from({length:8},() => paid(a,.10))
    const choose = (extra:JobInfo) => adaptiveRoute(task,strategy,routes,catalog,routingHistory([...usual,extra],now))
    const decision = choose(paid(b,.50))
    expect(decision.ladder[0]).toEqual(a)
    expect(decision.routing?.expectedUsdPerPass).toBeGreaterThan(.10)
    expect(choose(job([attempt(b,'passed')])).routing?.expectedUsdPerPass).toBeUndefined()
  })
  it('evaluates conditional spend divided by eventual success; missing prices stay incomparable', () => {
    const estimate=cascadeEstimate([{first:.5,retry:.9,usd:1},{first:.1,retry:.8,usd:3}])
    expect(estimate.expectedSpend).toBe(2.5)
    expect(estimate.usdPerPass).toBeCloseTo(2.5/.9)
    const best={index:0,first:.92,success:.96,pressure:0,usdPerPass:3}
    const cheap={index:1,first:.82,success:.94,pressure:0,usdPerPass:.3}
    expect(selectRoute([best,cheap],'quality')).toBe(best)
    expect(selectRoute([best,cheap],'economy')).toBe(cheap)
    expect(selectRoute([best,{...cheap,first:.4}],'economy')).toBe(best)
    expect(selectRoute([best,{...cheap,usdPerPass:undefined}],'economy')).toBe(best)
    expect(selectRoute([best,{...best,index:1,usdPerPass:4}],'balanced')).toBe(best)
  })
  it('diverts pressure before a hard block, respecting scoped/expired readings and connection locks', () => {
    const row={agent:a.agent,state:'ok' as const,windows:[{name:'week',utilization:.95,resetsAt:now+1}]}
    const routes={hard:{system:{ref:a,ladder:[a,b]}}}
    const decision=adaptiveRoute(task,strategy,routes,catalog,[],{now,availability:[row]})
    expect(decision.ladder[0]).toEqual(b)
    expect(decision.routing?.source).toBe('quota')
    expect(adaptiveRoute(task,{...strategy,id:'connection-one'},undefined,catalog,[],{now,availability:[row]}).ladder.every(r=>r.agent===a.agent)).toBe(true)
    expect(quotaPressure(a,row,now+1)).toBe(0)
    const scope={...row,windows:[{name:'week',scope:'Claude and GPT models',utilization:.9}]}
    expect(quotaPressure({agent:'x',model:'gemini-4'},scope,now)).toBe(0)
    expect(quotaPressure({agent:'x',model:'gpt-6.2'},scope,now)).toBeCloseTo(.5)
    expect(adaptiveRoute(task,strategy,routes,catalog,[],{now,availability:[{...row,state:'blocked'}]}).ladder).not.toContainEqual(a)
  })
})

describe('local dispatch evidence', () => {
  it('excludes refused permission from model quality, retries and cost per pass', () => {
    const paid = (costUsd: number) => ({billing:'api' as const,costUsd})
    const denied = job([attempt(a,'failed',{cause:'permission',failureCode:'permission-denied',usage:paid(2)})])
    const pass = job([attempt(a,'passed',{usage:paid(.25)})])
    const metric = routingHistory([denied,pass],now).find(row => row.dimension === task.capability)
    expect(metric).toMatchObject({samples:1,passed:1,retried:0,first:{n:1,pass:1},
      excluded:{permission:1},usdPerPass:.25,meanAttemptUsd:.25})
  })
  it('credits only the passing rung, counts actual retries and isolates operational failures', () => {
    const j=job([rejected(a),attempt(a,'error',{quota:true}),attempt(a,'failed',{cause:'environment'}),
      attempt(a,'failed',{failureCode:'merge-conflict'}),attempt(a,'error'),attempt(b,'passed')])
    const rows=routingHistory([j],now).filter(m=>m.dimension===task.capability)
    expect(rows[0]).toMatchObject({ref:a,samples:1,passed:0,retried:1,first:{n:1,pass:0},p95Ms:1000,
      excluded:{quota:1,environment:1,'merge-conflict':1,unknown:1}})
    expect(rows[1]).toMatchObject({ref:b,samples:1,passed:1,retried:0,first:{n:0,pass:0}})
    expect(outcome(attempt(a,'failed',{failureCode:'review-call-failed',reviews:[{ref:b,quota:true,pass:false,error:'error',feedback:''}]}))).toBe('quota')
    expect(outcome(attempt(a,'failed',{failureCode:'review-rejected'}))).toBe('unknown')
    expect(routingHistory([{...j,mode:'manual'}],now)).toEqual([])
  })
  it('uses only the most recent 50 records in 90 days and computes nearest-rank P95', () => {
    const calls=Array.from({length:54},(_,i)=>job([attempt(a,'passed',{startedAt:now-60_000,finishedAt:now-60_000+i})]))
    calls.push(job([attempt(a,'failed',{finishedAt:now-91*86400_000})]),job([attempt(a,'passed',{finishedAt:now+1})]))
    expect(routingHistory(calls,now)[0]).toMatchObject({samples:50,p95Ms:51})
  })
  it('preserves the published first choice below five, then blends observations without editing the strategy', () => {
    const routes={hard:{system:{ref:a,ladder:[a,b]}}}
    const jobs=Array.from({length:20},()=>job([rejected(a),attempt(b,'passed')]))
    const route=(n:number)=>adaptiveRoute(task,strategy,routes,catalog,routingHistory(jobs.slice(0,n),now))
    expect(route(4)).toMatchObject({ladder:[a,b],routing:{source:'benchmark',samples:4}})
    expect(route(20)).toMatchObject({ladder:[b,a],routing:{source:'local',samples:20}})
    expect(localWeight(4)).toBe(0)
    expect(localWeight(5)).toBeLessThan(localWeight(20))
    expect(adaptiveRoute(task,{...strategy,custom:true},routes,catalog,routingHistory(jobs,now)).ladder).toEqual([a,b])
    expect(adaptiveRoute({...task,capability:undefined,type:'debug'},strategy,undefined,catalog,routingHistory(jobs,now)).routing?.source).toBe('strategy')
  })
})

describe('adaptive retry tier boundaries', () => {
  const cheap={agent:'cheap',model:'luna'}, mid={agent:'cli',model:'sol'}, high={agent:'cli',model:'astra'}
  const task3={...task,difficulty:3 as const}
  const options={cheap:[{...option(cheap),level:'low' as const}],cli:[
    {...option(mid),level:'mid' as const},option(high)]}
  const s={...strategy,ladders:{...strategy.ladders,medium:[mid,high]}}
  const stale={medium:{system:{ref:cheap,ladder:[cheap,mid,high],priors:[{ref:cheap,score:100},{ref:mid,score:78.6},{ref:high,score:75.8}]}}}
  it('filters old picks and falls back to the original ladder if the entire pick was below the floor',() => {
    expect(adaptiveRoute(task3,s,stale,options,[]).ladder).toEqual([mid,high])
    expect(adaptiveRoute(task3,s,{medium:{system:{ref:cheap,ladder:[cheap]}}},options,[])).toMatchObject({
      ladder:[mid,high],routing:{source:'strategy'}})
    expect(adaptiveRoute(task3,s,{medium:{system:{ref:cheap}}},options,[])).toMatchObject({
      ladder:[mid,high],routing:{source:'strategy'}})
    expect(adaptiveRoute(task3,{...s,custom:true},stale,options,[]).ladder).toEqual([cheap,mid,high])
  })
  it('never promotes a successful low-tier model and drops lower retries after a local escalation',() => {
    const lowWins=Array.from({length:30},()=>job([attempt(cheap,'passed')],task3))
    const highWins=Array.from({length:30},()=>job([rejected(mid),attempt(high,'passed')],task3))
    const choose=(jobs:JobInfo[])=>adaptiveRoute(task3,s,stale,options,routingHistory(jobs,now))
    expect(choose(lowWins)).toMatchObject({ladder:[mid,high],routing:{source:'benchmark',samples:0}})
    expect(choose([...lowWins,...highWins])).toMatchObject({ladder:[high],routing:{source:'local',samples:30}})
  })
  it('uses an unpressured higher model for quota diversion, preserving connection, provider and effort locks',() => {
    const strict={...s,id:'connection-cli',allowedProvider:'cli'}
    const pinned={...options.cli[0],id:'sol@high',reasoning:{model:'sol',effort:'high'}}
    const alternate={...pinned,id:'sol@low',reasoning:{model:'sol',effort:'low'}}
    const pin={...mid,model:pinned.id}, otherPin={...mid,model:alternate.id}
    const outsider={...high,agent:'other'}, wrongProvider={...high,model:'wrong'}
    strict.ladders={...s.ladders,medium:[pin,high]}
    const stale={medium:{system:{ref:pin,ladder:[pin,otherPin,outsider,wrongProvider,cheap,high]}}}
    const all={...options,other:[{...option(outsider),provider:'cli'}],cli:[pinned,alternate,option(high),{...option(wrongProvider),provider:'other'}]}
    expect(adaptiveRoute(task3,strict,stale,all,[]).ladder).toEqual([pin,high])
    expect(adaptiveRoute(task3,strict,stale,all,[],{now,availability:[{agent:'cli',state:'ok',
      windows:[{name:'hour',scope:'sol',utilization:1}]}]})).toMatchObject({ladder:[high],routing:{source:'quota',from:pin}})
  })
})

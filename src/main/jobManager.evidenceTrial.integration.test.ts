import { dir, git, JobManager, repo, script, SettingsStore } from './jobManager.integration.kit'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ConnectionRegistry } from './connections'
import { createEvidenceRouter } from './core/evidenceRoute'
import { PLAN_SCHEMA, REVIEW_SCHEMA } from './core/router'
import { BatonDatabase } from './storage/database'
import type { OctathlonRow, OctathlonSnapshot } from '../shared/octathlonData'
import type { ConnectionLevel } from '../shared/types'

it('routes actual planner subtasks in the isolated B arm using evidence ranks, including a cross-provider review',async () => {
  const fast={agent:'fast-trial',model:'fast@high'}, specialist={agent:'infra-trial',model:'infra@high'}
  const state=join(dir,'evidence-trial'), check=join(repo,'check.cjs')
  writeFileSync(check, `const fs=require('node:fs'), assert=require('node:assert/strict')
for (const k of ['one','two']) if(fs.existsSync(k+'.txt')) assert.equal(fs.readFileSync(k+'.txt','utf8'),k)
`)
  await git(repo,'add','check.cjs')
  await git(repo,'commit','-qm','synthetic host gate')
  mkdirSync(state)
  const registry=new ConnectionRegistry(state,async()=>{throw new Error('fixture must not unlock credentials')})
  for (const c of registry.list()) registry.delete(c.id)
  for (const [r,provider,level] of [[fast,'fixture-a','high'],[specialist,'fixture-b','low']] as const) {
    registry.save({id:r.agent,name:r.agent,provider,protocol:'codex-cli',tierCount:3,canFallback:true,maxParallel:1,
      models:[{id:r.model,label:r.model,enabled:true,level:level as ConnectionLevel,dispatchable:true,
        reasoning:{model:r.model.split('@')[0],effort:'high'}}]})
  }
  const row=(r:typeof fast,provider:string,total:number,system:number):OctathlonRow=>({
    id:r.agent,label:r.agent,model:r.model.split('@')[0],provider,agent:'Codex',effort:'high',total,
    categories:{system},provisional:false,zeroReasons:[]
  })
  const snapshot:OctathlonSnapshot={sha:'trial',publishedAt:'2026-11-01',offline:false,suiteTasks:2,taskIds:['a','b'],
    rows:[row(fast,'fixture-a',85,70),row(specialist,'fixture-b',79,96)]}
  const settings=new SettingsStore(state,registry)
  settings.save({...settings.get(),reviewMode:'cross',finalReview:true,maxParallel:1,
    repos:{[repo]:{checkCommand:'node check.cjs',linkNodeModules:false,injectProjectRules:false}}})
  const baseline=settings.strategy('balanced')
  expect(baseline.ladders.hard[0]).toEqual(fast)
  script.plan={summary:'mixed difficulty from real planner response',subtasks:[
    {key:'one',title:'write one.txt',prompt:'write one.txt',type:'simple_edit',difficulty:2,dependsOn:[],acceptance:'one.txt is correct'},
    {key:'two',title:'write two.txt',prompt:'write two.txt',type:'refactor',difficulty:4,capability:'system',dependsOn:['one'],acceptance:'two.txt is correct'}
  ]}
  const db=new BatonDatabase(state)
  const manager=new JobManager(state,settings,()=>{},()=>{},undefined,registry,undefined,undefined,
    db,undefined,false,undefined,(strategy,catalog,history,at)=>createEvidenceRouter(strategy,catalog,snapshot,history,at))
  try {
    const {id}=await manager.run({mode:'auto',repoPath:repo,prompt:'provider-free evidence comparison',strategyId:'balanced',permissionMode:'auto'})
    await vi.waitFor(()=>expect(manager.list().find(j=>j.id===id)?.status).toBe('review'),{timeout:45_000})
    const job=manager.list().find(j=>j.id===id)!
    expect(job.strategy).toMatchObject({id:'balanced',ladders:baseline.ladders})
    expect(job.strategy?.custom).toBeFalsy()
    expect(job.planRef).toEqual(fast)
    expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual(['exec:fast@high','exec:infra@high'])
    expect(job.subtasks[0]).toMatchObject({key:'one',status:'passed',attempts:[{ref:fast,checkedRevision:expect.any(String)}]})
    expect(job.subtasks[1]).toMatchObject({key:'two',status:'passed',ladder:[specialist],
      attempts:[{ref:specialist,reviewers:[fast],checkedRevision:expect.any(String),selection:{rank:5,floorRank:4}}]})
    expect(script.reads.filter(o=>o.schema===REVIEW_SCHEMA)).toHaveLength(2)
    expect(readFileSync(join(job.worktreePath,'two.txt'),'utf8')).toBe('two')
  } finally {manager.flushStorage();db.close()}
},55_000)

it.each(['unscored planner','ordinary reviewer'] as const)('uses stage-scoped evidence for %s without real provider calls',async scenario => {
  const lead={agent:'fixture-reader',model:'fixture@high'}
  const state=join(dir,'stage-evidence')
  mkdirSync(state)
  const registry=new ConnectionRegistry(state,async()=>{throw new Error('fixture must not unlock credentials')})
  for (const c of registry.list()) registry.delete(c.id)
  registry.save({id:lead.agent,name:lead.agent,provider:'fixture-provider',protocol:'codex-cli',tierCount:3,canFallback:true,maxParallel:1,
    models:[{id:lead.model,label:lead.model,enabled:true,level:'high',dispatchable:true,
      reasoning:{model:'fixture',effort:'high'}}]})
  const settings=new SettingsStore(state,registry)
  settings.save({...settings.get(),reviewMode:'single',finalReview:false,maxParallel:1})
  const snapshot:OctathlonSnapshot|undefined=scenario==='unscored planner' ? undefined : {
    sha:'total-only',publishedAt:'2026-11-01',offline:false,suiteTasks:1,taskIds:['a'],
    rows:[{id:'fixture',label:'fixture',model:'fixture',provider:'fixture-provider',agent:'Codex',effort:'high',
      total:85,categories:{},provisional:false,zeroReasons:[]}]
  }
  script.plan={summary:'fixture',subtasks:scenario==='unscored planner' ? [] : [
    {key:'one',title:'write one.txt',prompt:'write one.txt',type:'simple_edit',difficulty:1,capability:'system',
      dependsOn:[],acceptance:'one.txt is correct'}
  ]}
  const db=new BatonDatabase(state)
  const manager=new JobManager(state,settings,()=>{},()=>{},undefined,registry,undefined,undefined,
    db,undefined,false,undefined,(strategy,catalog,history,at)=>createEvidenceRouter(strategy,catalog,snapshot,history,at))
  try {
    const {id}=await manager.run({mode:'auto',repoPath:repo,prompt:scenario,strategyId:'balanced',permissionMode:'auto'})
    await vi.waitFor(()=>expect(manager.list().find(j=>j.id===id)?.status)
      .toBe(scenario==='unscored planner' ? 'answered' : 'review'),{timeout:30_000})
    expect(manager.list().find(j=>j.id===id)).toMatchObject({permissionMode:'auto',planRef:lead})
    expect(script.reads.find(r=>r.schema===PLAN_SCHEMA)).toMatchObject({...lead,permissionMode:'plan'})
    if (scenario==='unscored planner') expect(script.calls).toEqual(['plan'])
    else expect(script.reads.find(r=>r.schema===REVIEW_SCHEMA)).toMatchObject({...lead,permissionMode:'plan'})
  } finally {manager.flushStorage();db.close()}
},40_000)

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { Attempt, JobInfo, ModelRef, SubtaskInfo } from '../../shared/types'
import { ConnectionRegistry } from '../connections'
import { LegacyJobManager as JobManager, LegacyJobStore as JobStore, LegacyAvailabilityStore as AvailabilityStore } from '../__fixtures__/legacyStorage'
import { SettingsStore } from '../settings'
import { todayClaudeCost } from '../core/stats'
import { LEGACY_STRATEGIES } from '../core/legacyStrategies'
import * as agents from '../core/agents'
import { JobModels } from './models'
import { UsageLedger } from './usageLedger'

const day = +new Date(2026,9,4)
const nextDay = +new Date(2026,9,5)
const claude: ModelRef = {agent:'claude',model:'sonnet'}
const codex: ModelRef = {agent:'codex',model:'gpt-6.2-astra@high'}
const alias: ModelRef = {agent:'anthropic-http',model:'model-1'}
const job = (id: string, extra: Partial<JobInfo> = {}): JobInfo => ({
  id,title:id,prompt:id,repoPath:'.',worktreePath:'',branch:'task',baseBranch:'main',
  mode:'auto',status:'review',createdAt:day,subtasks:[],planRef:claude,...extra
})
const task = (attempts: Attempt[]): SubtaskInfo => ({
  id:'t',key:'t',title:'t',prompt:'t',acceptance:'t',type:'feature',difficulty:4,
  dependsOn:[],status:'passed',ladder:[claude],attempts
})

it('matches the historical meter for every role, old and new votes, legacy providers, deletion and local midnight', () => {
  const jobs = new Map<string,JobInfo>()
  const ledger = new UsageLedger(jobs)
  const compare = (at: number) => expect(ledger.today(at)).toBe(todayClaudeCost([...jobs.values()],at))
  const vote = (ref: ModelRef, costUsd: number) => ({ref, pass:true, feedback:'ok', usage:{costUsd}})
  const strategy = {...LEGACY_STRATEGIES[0],reviewer:claude}
  const snapshot = {'anthropic-http':{name:'alias',provider:'anthropic',models:{}}}
  compare(day)
  for (let i=0; i<75; i++) {
    const cost = (i % 19 + 1) / 8
    const j = job(String(i),{strategy,connectionSnapshot:snapshot,planStartedAt:day-1,planFinishedAt:day,planUsage:{costUsd:cost},
      deletedAt:i%4===0 ? day : undefined,
      subtasks:[task([{n:1,ref:alias,startedAt:day-1,execFinishedAt:day,usage:{costUsd:cost},
        reviewHistory:[{revision:'old',reviewers:[alias],reviews:[{...vote(alias,cost),finishedAt:day}]}],
        reviews:[{...vote(claude,cost),startedAt:nextDay}], reviewUsage:{costUsd:10000}},
        {n:2,ref:codex,startedAt:day,usage:{costUsd:10000},reviewUsage:{costUsd:cost}}])],
      reportSynthesis:{ref:alias,startedAt:day,usage:{costUsd:cost}},
      finalReview:{ref:claude,verdict:'pass',summary:'ok',issues:[],usage:{costUsd:cost}}})
    if (i%3===1) Object.assign(j,{mode:'manual',manual:claude,manualChat:true})
    if (i%3===2) Object.assign(j,{mode:'consensus',consensus:{
      previousCalls:[{role:'opinion',ref:alias,finishedAt:day,usage:{costUsd:cost}},
        {role:'synthesis',ref:claude,finishedAt:day-1,usage:{costUsd:cost}}],
      opinions:[{ref:alias,streamId:'a',status:'done',startedAt:day,usage:{costUsd:cost}}],
      synthRef:claude,synthStartedAt:day,synthFinishedAt:nextDay,synthUsage:{costUsd:cost}}})
    jobs.set(j.id,j)
    ledger.update(j)
    compare(day)
    j.planUsage = {costUsd:cost/2}
    if (i%7===0) j.finishedAt=day-1 // Even a newer recorded role is excluded by the legacy job cutoff.
    ledger.update(j)
    ledger.update(j)
    compare(day)
  }
  compare(nextDay-1)
  compare(nextDay)
  compare(day-1)
})

it('preserves decimal addition order from the actual legacy list across equal timestamps and exact budget edges', () => {
  const dir=mkdtempSync(join(tmpdir(),'ledger-order-'))
  const store=new JobStore(dir,()=>{},()=>{}),settings=new SettingsStore(dir)
  const quota=new AvailabilityStore(dir,()=>settings.get(),at=>store.usage.today(at),undefined,()=>day)
  try {
    const first=job('a',{planUsage:{costUsd:.1}})
    const second=job('b',{createdAt:day+1,planUsage:{costUsd:.2},
      reportSynthesis:{ref:claude,startedAt:day,usage:{costUsd:.3}},
      finalReview:{ref:codex,verdict:'pass',summary:'ok',issues:[],usage:{costUsd:10}}})
    // Keep insertion order even if this job receives its first priced call later than its peer.
    store.add({...first,planUsage:undefined},[])
    store.add(second,[])
    expect(store.usage.today(day)).toBe(.5)
    store.must(first.id).planUsage=first.planUsage
    store.save(store.must(first.id))
    const registry=new ConnectionRegistry(dir,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
    const oldRows=new JobManager(dir,settings,()=>{},()=>{},undefined,registry).list()
    expect(oldRows.map(j=>j.id)).toEqual(['b','a'])
    expect(oldRows[0].connectionSnapshot).toMatchObject({claude:{provider:'anthropic'},codex:{provider:'openai'}})
    const cap=.1+.2+.3
    settings.save({...settings.get(),claudeDailyBudgetUsd:cap})
    expect(todayClaudeCost(oldRows,day)).toBe(.6)
    expect(store.usage.today(day)).toBe(.6)
    expect(quota.unavailable('claude')).toBeUndefined()
    second.createdAt=day
    store.save(second)
    expect(store.usage.today(day)).toBe(cap)
    expect(quota.unavailable('claude')).toMatchObject({state:'budget',todayCostUsd:cap})
  } finally { quota.dispose(); rmSync(dir,{recursive:true,force:true}) }
})

it('updates ordinary and direct checkpoints once, retains rollback, rebuilds after restart and combines analyst spending', () => {
  const dir=mkdtempSync(join(tmpdir(),'ledger-store-'))
  const open=()=>new JobStore(dir,()=>{},()=>{})
  const store=open(), settings=new SettingsStore(dir)
  let now=day
  const quota=new AvailabilityStore(dir,()=>settings.get(),at=>store.usage.today(at),undefined,()=>now)
  try {
    settings.save({...settings.get(),claudeDailyBudgetUsd:1})
    const justUnder=1-Number.EPSILON/2
    expect(store.usage.today(now)).toBe(0)
    const j=job('synthetic',{planUsage:{costUsd:justUnder}})
    store.add(j,[])
    expect(quota.unavailable('claude')).toBeUndefined()
    store.touch(j)
    store.save(j)
    expect(store.usage.today(now)).toBe(justUnder)
    const prev=j.planUsage
    j.planUsage={costUsd:1}
    const badTemp=join(dir,'jobs.json.tmp')
    mkdirSync(badTemp)
    expect(()=>store.touch(j,()=>{j.planUsage=prev})).toThrow(/jobs.json/)
    expect(store.usage.today(now)).toBe(justUnder)
    rmSync(badTemp,{recursive:true})
    j.planUsage={costUsd:.75}
    store.save(j)
    quota.recordAnalystCost('anthropic',.25)
    expect(quota.unavailable('claude')).toMatchObject({state:'budget',todayCostUsd:1})
    expect(open().usage.today(now)).toBe(.75)
    now=nextDay
    expect(quota.unavailable('claude')).toBeUndefined()
    expect(store.usage.today(now)).toBe(0)
  } finally { quota.dispose(); rmSync(dir,{recursive:true,force:true}) }
})

it('reads the latest budget after waiting for attachments and never sends the unaffordable request', async () => {
  const dir=mkdtempSync(join(tmpdir(),'ledger-send-'))
  const store=new JobStore(dir,()=>{},()=>{}),settings=new SettingsStore(dir)
  const quota=new AvailabilityStore(dir,()=>settings.get(),at=>store.usage.today(at),undefined,()=>day)
  const adapter=vi.spyOn(agents,'runStructured').mockRejectedValue(new Error('unexpected dispatch'))
  try {
    settings.save({...settings.get(),claudeDailyBudgetUsd:.5})
    const models=new JobModels(settings,store,quota)
    const j=job('a',{mode:'consensus'})
    let release!: () => void
    const gate=new Promise<void>(resolve=>{release=resolve})
    vi.spyOn(store.attachments,'readAll').mockImplementation(async()=>{await gate; return []})
    expect(quota.unavailable('claude')).toBeUndefined()
    const pending=models.readModel(j,claude,'synthetic',{},dir,j.id,new AbortController().signal)
    quota.recordAnalystCost('anthropic',.5)
    release()
    await expect(pending).rejects.toThrow('预算已用完')
    expect(adapter).not.toHaveBeenCalled()
  } finally { adapter.mockRestore(); quota.dispose(); rmSync(dir,{recursive:true,force:true}) }
})

it('preserves a small charge after replacements and uses one fresh availability snapshot per leader selection', () => {
  const dir=mkdtempSync(join(tmpdir(),'ledger-selection-'))
  const store=new JobStore(dir,()=>{},()=>{}),settings=new SettingsStore(dir)
  const quota=new AvailabilityStore(dir,()=>settings.get(),at=>store.usage.today(at),undefined,()=>day)
  try {
    const j=job('small',{planUsage:{costUsd:.25}})
    const large=job('large',{planUsage:{costUsd:1e16}})
    store.add(large,[])
    store.add(j,[])
    expect(store.usage.today(day)).toBe(1e16)
    large.planUsage={costUsd:0}
    store.save(large)
    expect(store.usage.today(day)).toBe(.25)
    const models=new JobModels(settings,store,quota)
    const strategy={...LEGACY_STRATEGIES[0],planner:claude,reviewers:[claude,codex]}
    j.leader=claude
    j.strategy=strategy
    settings.save({...settings.get(),claudeDailyBudgetUsd:.25})
    const check=vi.spyOn(quota,'availabilitySnapshot')
    const checkOne=vi.spyOn(models,'unavailability')
    const fullScan=vi.spyOn(store.jobs,'values')
    expect(models.leaderFor(j).agent).toBe('codex')
    expect(checkOne.mock.calls.length).toBeGreaterThan(1)
    expect(check).toHaveBeenCalledTimes(1)
    expect(fullScan).not.toHaveBeenCalled()
    settings.save({...settings.get(),claudeDailyBudgetUsd:1})
    expect(models.leaderFor(j).agent).toBe('claude')
    expect(check).toHaveBeenCalledTimes(2)
  } finally { quota.dispose(); rmSync(dir,{recursive:true,force:true}) }
})

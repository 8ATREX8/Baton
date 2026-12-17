import { describe, expect, it } from 'vitest'
import type { Attempt, SubtaskInfo, JobInfo, ModelOption, ModelRef, PlannedSubtask, Settings } from '../../shared/types'
import { DEFAULT_DISPATCH_SOUL, effectiveDispatchSoul, modelNote } from '../../shared/dispatchSoul'
import { captureRoles, matchesRoleTarget, roleChoice } from './roleAuthorization'
import { NodeHealth } from './nodeHealth'
import { captainReviewers, captainStrategy, preflight, LEAD_KERNEL } from './captain'
import { JobModels } from './models'

const writer={agent:'codex',model:'builder'}
const backup={agent:'codex',model:'alternate'}
const critic={agent:'claude',model:'verify'}
const paid={agent:'metered',model:'paid'}
const edit:PlannedSubtask={key:'ui',title:'UI',type:'feature',difficulty:2,prompt:'加入口',acceptance:'可以打开',dependsOn:[],
  writePaths:['ui'],assignedModel:writer,fallbackModels:[backup],reviewers:[critic]}
function fixture(refs:ModelRef[]) {
  const catalog:Record<string,ModelOption[]>={}
  for(const ref of refs) {
    const protocol=ref.agent==='codex' ? 'codex-cli' : ref.agent==='claude' ? 'claude-cli' : 'openai-api'
    const option:ModelOption={id:ref.model,label:ref.model,provider:ref.agent,protocol,tier:'strong'}
    ;(catalog[ref.agent]??=[]).push(option)
  }
  const blocked=new Set<string>()
  const health=new NodeHealth()
  const models={
    dispatchOptions:()=>catalog,options:()=>catalog,protocol:(r:ModelRef)=>catalog[r.agent]?.[0]?.protocol,
    cooling:(r:ModelRef)=>health.cooling(r), availabilityForDecision:()=> (agent:string)=>blocked.has(agent),
    hasInspectTools:(_agent:string,tools:string[])=>!tools.includes('external-read'),
    inspectBlockReason:(task:PlannedSubtask)=>task.requiredTools?.includes('external-read') ? '无外部工具' : undefined,
    unavailability:(r:ModelRef)=>blocked.has(r.agent)?'不可用':undefined
  } as unknown as JobModels
  const strategy=captainStrategy(models,{captainRef:writer} as Settings)
  const job={mode:'auto',reviewMode:'cross',strategy,roleAuthorization:captureRoles(models,strategy),dispatchSoul:DEFAULT_DISPATCH_SOUL} as JobInfo
  return {job,models,catalog,health,blocked}
}
describe('SOUL admission',()=>{
  it('defaults empty handbooks and sanitizes a one-line note',()=>{
    expect(LEAD_KERNEL.length).toBeLessThanOrEqual(350)
    expect(effectiveDispatchSoul({dispatchSoul:'  '})).toBe(DEFAULT_DISPATCH_SOUL)
    expect(modelNote('  x\u0000\ny  ')).toBe('x y')
    expect(modelNote('特'.repeat(121))).toHaveLength(120)
  })
  it('promotes declared backups on cooldown, rejects an invented reviewer and ignores old rank changes',()=>{
    const {job,models,health,catalog}=fixture([writer,backup,critic])
    health.observe(writer,{kind:'transport',message:'timeout'})
    catalog.codex[1].tier='cheap'
    const [plan]=preflight(models,job,[{...edit,reviewers:[writer],skipReview:true}])
    expect(plan).toMatchObject({assignedModel:backup,reviewers:[critic],skipReview:false})
    expect(roleChoice(models,{} as never,job,{...plan,ladder:[backup]} as never,backup,'executor',false).ref).toEqual(backup)
  })
  it('rejects the whole plan before an unsupported investigation and a disabled worker never receives work',()=>{
    const {job,models,catalog}=fixture([writer,backup])
    catalog.codex[0].dispatchable=false
    expect(preflight(models,job,[edit])[0].assignedModel).toEqual(backup)
    expect(()=>preflight(models,job,[edit,{...edit,type:'inspect',requiredTools:['external-read']}])).toThrow('external-read')
  })
  it('does not spend metered credit to rescue a subscription, even if the subscription disappeared',()=>{
    const {job,models,catalog}=fixture([writer,paid])
    delete catalog.codex
    expect(()=>preflight(models,job,[{...edit,fallbackModels:[paid]}])).toThrow('缺少可用执行模型')
  })
  it('never accepts a metered reviewer or a metered substitute for a missing subscription captain',()=>{
    const {job,models,catalog}=fixture([writer,critic,paid])
    expect(preflight(models,job,[{...edit,reviewers:[paid]}])[0].reviewers).toEqual([critic])
    delete catalog.codex
    delete catalog.claude
    expect(()=>captainStrategy(models,{captainRef:writer} as Settings)).toThrow('SOUL 队长不可用')
  })
  it('uses another model of a sole provider, never a second effort of the same model',()=>{
    const {job,models}=fixture([writer,backup])
    expect(preflight(models,job,[edit])[0].reviewers).toEqual([backup])
    const solo=fixture([writer])
    expect(preflight(solo.models,solo.job,[edit])[0]).toMatchObject({reviewers:[],skipReview:true,mustDo:['可以打开']})
  })
  it('does not expand an approved roster or lower dual review to one vote',()=>{
    const {job,models,health}=fixture([writer,backup,critic])
    job.reviewMode='dual'
    expect(()=>preflight(models,job,[edit])).toThrow('2 席')
    const solo=fixture([writer])
    solo.job.reviewMode='dual'
    expect(()=>preflight(solo.models,solo.job,[{...edit,skipReview:true}])).toThrow('2 席')
    job.reviewMode='cross'
    job.appliedPlan={sourceId:'approved',baseCommit:'abc',baseBranch:'main'}
    health.observe(writer,{kind:'deadline',message:'expired'})
    expect(()=>preflight(models,job,[{...edit,fallbackModels:[]}])).toThrow('缺少可用执行模型')
  })
  it('expires connection/model cooling at exactly 180 seconds and ignores output and cancellation',()=>{
    let now=1
    const health=new NodeHealth(()=>now)
    for (const kind of ['output','cancelled','permission','quota'] as const) health.observe(writer,{kind,message:'other'})
    expect(health.cooling(writer)).toBe(false)
    health.observe(writer,{kind:'transport',status:503,message:'busy'})
    expect(health.cooling(backup)).toBe(false)
    expect(health.cooling({...writer,agent:'other'})).toBe(false)
    now+=179999
    expect(health.cooling(writer)).toBe(true)
    now++
    expect(health.cooling(writer)).toBe(false)
  })
})

it('keeps a subscription seat free of metered failover even for a metered worker',()=>{
  const {models,job,health}=fixture([writer,paid,{agent:'metered2',model:'other'}])
  const [plan]=preflight(models,job,[{...edit,assignedModel:paid,reviewers:[writer],fallbackModels:[]}])
  expect(plan.reviewers).toEqual([writer])
  health.observe(writer,{kind:'transport',message:'offline'})
  expect(()=>captainReviewers(models,job,plan,paid)).toThrow('验收员')
})

it('honours the active custom provider restriction before captain selection and admission',()=>{
  const {job,models}=fixture([writer,backup,critic])
  const saved = {activeStrategyId:'locked',maxParallel:1,repos:{},
    customStrategies:[{...job.strategy!,id:'locked',allowedProvider:'codex'}]}
  expect(()=>captainStrategy(models,saved,critic)).toThrow('SOUL 队长不可用')
  job.strategy=captainStrategy(models,saved,writer)
  expect(job.strategy.allowedProvider).toBe('codex')
  expect(preflight(models,job,[edit])[0].reviewers).toEqual([backup])
})

it('rechecks model identity and metered terms before sending even for a stable connection ID',()=>{
  const {models,job,catalog}=fixture([writer,paid])
  const grant=job.roleAuthorization!.models.find(row=>row.identity.connection===paid.agent)!
  expect(matchesRoleTarget(models,grant,paid)).toBe(true)
  const original=catalog.metered[0]
  catalog.metered[0]={...original,reasoning:{model:'changed',effort:'high'}}
  expect(matchesRoleTarget(models,grant,paid)).toBe(false)
  catalog.metered[0]=original
  expect(matchesRoleTarget(models,{...grant,billing:'subscription'},paid)).toBe(false)
})

describe('SOUL admission and seat boundaries across upgrades', () => {
  it('scopes the captain, roster, execution and last wire check to the saved connection ID', () => {
    const {models,job,catalog} = fixture([writer,backup,critic,paid])
    catalog.claude[0].provider = 'codex' // even the same vendor is a different connection
    const settings = {activeStrategyId:'connection-codex'} as Settings
    Object.setPrototypeOf(models, JobModels.prototype)
    Object.assign(models, {settings:{get:()=>settings}})
    expect(() => captainStrategy(models,settings,paid)).toThrow()
    job.strategy = captainStrategy(models,settings)
    job.roleAuthorization = captureRoles(models,job.strategy)
    expect(job.roleAuthorization.models.map(m=>m.identity.connection)).toEqual(['codex','codex'])
    const [task] = preflight(models,job,[{...edit,assignedModel:paid,fallbackModels:[critic,writer],reviewers:[critic]}])
    expect(task.assignedModel).toEqual(writer)
    expect(task.reviewers).toEqual([backup])
    expect(task.fallbackModels).toEqual([])
    settings.activeStrategyId = 'balanced'
    expect(() => models.checkRetryModel(job,critic)).toThrow('连接')
    expect(() => models.checkRetryModel(job,paid)).toThrow('连接')
    settings.activeStrategyId = 'connection-claude'
    expect(() => models.checkRetryModel(job,writer)).toThrow('连接')
    expect(() => models.checkRetryModel(job,critic)).toThrow('连接')
  })

  it('does not reinstate a metered review budget after a subscription seat took over', () => {
    const metered = {agent:'metered2', model:'paid-review'}
    const {models,job,health} = fixture([writer,critic,paid,metered])
    Object.setPrototypeOf(models, JobModels.prototype)
    Object.assign(models,{settings:{get:()=>({activeStrategyId:'balanced'})}})
    const [plan] = preflight(models,job,[{...edit,assignedModel:paid,fallbackModels:[writer],reviewers:[metered]}])
    expect(plan.reviewers).toEqual([metered])
    expect(plan.fallbackModels).toEqual([writer])
    const task = {...plan,ladder:[paid,writer]} as SubtaskInfo
    const attempt:Attempt = {n:2,startedAt:1,ref:writer}
    attempt.reviewers = models.availableReviewers(attempt,task,job.strategy!,job)
    expect(attempt.reviewers).toEqual([critic])
    health.observe(critic,{kind:'transport',message:'offline'})
    expect(models.resolveReviewerSeat(attempt,task,job,0,[critic])).toBeUndefined()
    expect(()=>models.availableReviewers(attempt,task,job.strategy!,job)).toThrow('候补验收员')
    // A metered executor also cannot raise a seat's lower cost ceiling without confirmation.
    attempt.ref = paid
    expect(models.resolveReviewerSeat(attempt,task,job,0,[critic])).toEqual(writer)
    health.observe(writer,{kind:'transport',message:'offline'})
    expect(models.resolveReviewerSeat(attempt,task,job,0,[critic])).toBeUndefined()
  })

  it('requires one independent seat in explicit single mode even if the planner sets skipReview', () => {
    const {models,job} = fixture([writer])
    job.reviewMode = 'single'
    expect(()=>preflight(models,job,[{...edit,skipReview:true}])).toThrow('需要 1 席')
    job.reviewMode = 'dual'
    expect(()=>preflight(models,job,[edit])).toThrow('需要 2 席')
    for (const mode of ['cross','off'] as const) {
      job.reviewMode = mode
      expect(preflight(models,job,[edit])[0]).toMatchObject({skipReview:true,reviewers:[]})
    }
  })
})

it('compares actual metered prices for nominated seats, automatic workers and reserves',()=>{
  const cheap={agent:'m2',model:'second'}
  const costly={agent:'m3',model:'expensive'}
  const {models,job,health}=fixture([writer,paid,cheap,costly])
  const price=(id:string)=>id===costly.agent?30:1
  Object.assign(models,{registry:{get:(id:string)=>({
    protocol:id===writer.agent?'codex-cli':'openai-api',
    prices:Object.fromEntries([paid,cheap,costly].filter(r=>r.agent===id).map(r=>[r.model,{input:price(id),output:price(id)}]))
  })}})
  job.roleAuthorization=captureRoles(models,job.strategy!)
  const primary={...edit,assignedModel:paid,reviewers:[cheap],fallbackModels:[costly]}
  const [planned]=preflight(models,job,[primary])
  expect(planned.reviewers).toEqual([cheap])
  expect(planned.fallbackModels).toEqual([])
  expect(captainReviewers(models,job,planned,paid)).toEqual([cheap])
  health.observe(paid,{kind:'transport',message:'busy'})
  health.observe(cheap,{kind:'transport',message:'busy'})
  health.observe(writer,{kind:'transport',message:'busy'})
  job.reviewMode='off'
  expect(()=>preflight(models,job,[{...primary,fallbackModels:[]}])).toThrow('缺少可用执行模型')
})

it('checks the frozen identity of a completed reviewer even after its connection rotates',()=>{
  const clone={agent:'alias',model:critic.model}
  const other={agent:'other',model:'other'}
  const {job,models,catalog}=fixture([paid,critic,other,clone])
  catalog.alias[0].provider=critic.agent
  const revisions:Record<string,string>={}
  Object.assign(models,{registry:{get:()=>undefined,authorizationRevision:(id:string)=>revisions[id]},
    settings:{get:()=>({activeStrategyId:'balanced'})}})
  Object.setPrototypeOf(models,JobModels.prototype)
  job.reviewMode='dual'
  job.roleAuthorization=captureRoles(models,job.strategy!)
  const attempt:Attempt={n:1,startedAt:1,ref:paid,reviewers:[critic,other],reviews:[{ref:critic,pass:true,feedback:'ok'}]}
  const task={...edit,reviewers:[critic,other]} as SubtaskInfo
  revisions[critic.agent]='new'
  const excluded = new Set([other.agent+'\0'+other.model])
  expect(models.resolveReviewerSeat(attempt,task,job,1,[critic,other],undefined,excluded)).toBeUndefined()
  const frozen=job.roleAuthorization.models.find(m=>m.identity.connection===critic.agent)!
  job.roleAuthorization.models=job.roleAuthorization.models.filter(m=>m!==frozen)
  attempt.reviewerOverrides={0:frozen}
  expect(models.resolveReviewerSeat(attempt,task,job,1,[critic,other],undefined,excluded)).toBeUndefined()
})

it('allows a one-live-model cold start without waiving an existing cross-check after a quota outage', () => {
  const {job,models,blocked} = fixture([writer,critic])
  const [planned] = preflight(models,job,[edit])
  expect(planned.reviewers).toEqual([critic])
  blocked.add(critic.agent)
  expect(preflight(models,job,[edit])[0]).toMatchObject({skipReview:true,reviewers:[],mustDo:[edit.acceptance]})
  expect(() => captainReviewers(models,job,planned,writer)).toThrow('独立验收席位')
  job.appliedPlan = {sourceId:'approved',baseCommit:'abc',baseBranch:'main'}
  expect(() => preflight(models,job,[planned])).toThrow('验收员')
  for (const reviewMode of ['single','dual'] as const) {
    expect(() => preflight(models,{...job,appliedPlan:undefined,reviewMode},[edit])).toThrow('验收员')
  }
})

it('preflights reserves under the price of the actual reviewer selected for the primary',()=>{
  const low={agent:'eight',model:'eight'}
  const mid={agent:'nine',model:'nine'}
  const {models,job,blocked}=fixture([paid,low,mid,writer])
  blocked.add(writer.agent)
  const prices:Record<string,number>={metered:10,eight:8,nine:9}
  Object.assign(models,{registry:{get:(id:string)=>({
    protocol:'openai-api',
    prices:Object.fromEntries([paid,low,mid].filter(r=>r.agent===id).map(r=>[r.model,{input:prices[id],output:prices[id]}]))
  })}})
  job.roleAuthorization=captureRoles(models,job.strategy!)
  const [planned]=preflight(models,job,[{...edit,assignedModel:paid,reviewers:[],fallbackModels:[low,mid]}])
  expect(planned.reviewers).toEqual([low])
  expect(planned.fallbackModels).toEqual([mid])
  expect(captainReviewers(models,job,planned,mid)).toEqual([low])
  prices.nine=8
  job.roleAuthorization=captureRoles(models,job.strategy!)
  const [equal]=preflight(models,job,[{...edit,assignedModel:paid,reviewers:[],fallbackModels:[low,mid]}])
  expect(equal.fallbackModels).toEqual([low,mid])
  expect(captainReviewers(models,job,equal,low)).toEqual([mid])
})

it.each(['quota','cooldown'])('chooses independent live seats on admission without weakening a frozen cross-provider seat (%s)',kind=>{
  const {models,job,health,blocked}=fixture([writer,backup,critic])
  Object.assign(models,{settings:{get:()=>({activeStrategyId:'balanced'})}})
  Object.setPrototypeOf(models,JobModels.prototype)
  const [frozen]=preflight(models,job,[{...edit,reviewers:[backup]}])
  expect(frozen.reviewers).toEqual([critic])
  if (kind==='quota') blocked.add(critic.agent)
  else health.observe(critic,{kind:'transport',message:'timeout'})
  const [planned]=preflight(models,job,[edit])
  expect(planned.reviewers).toEqual([backup])
  expect(captainReviewers(models,job,planned,writer)).toEqual([backup])
  expect(()=>captainReviewers(models,job,frozen,writer)).toThrow('验收')
  const attempt:Attempt={n:1,startedAt:1,ref:writer,reviewers:[critic]}
  expect(models.resolveReviewerSeat(attempt,frozen as SubtaskInfo,job,0,[critic])).toBeUndefined()
  expect(models.resolveReviewerSeat({...attempt,reviewers:[backup]},planned as SubtaskInfo,job,0,[backup])).toEqual(backup)
})

it('rechecks authority for an entire returned plan before admitting earlier steps',()=>{
  const {job,models}=fixture([writer,backup,critic])
  Object.assign(models,{settings:{get:()=>({activeStrategyId:'provider-first',providerOnly:true,preferredProvider:writer.agent})}})
  Object.setPrototypeOf(models,JobModels.prototype)
  expect(()=>preflight(models,job,[edit,{...edit,key:'next',assignedModel:critic}])).toThrow(/授权已收紧/)
  const [current]=preflight(models,job,[edit])
  expect(current.reviewers).toEqual([backup])
  expect(current.fallbackModels).not.toContainEqual(critic)
})

it('keeps a frozen cross-provider seat when the backup executor belongs to the original reviewer provider',()=>{
  const other={agent:'claude',model:'other'}
  const {models,job,health,blocked}=fixture([writer,critic,other])
  Object.assign(models,{settings:{get:()=>({activeStrategyId:'balanced'})}})
  Object.setPrototypeOf(models,JobModels.prototype)
  const [planned]=preflight(models,job,[{...edit,fallbackModels:[other]}])
  expect(planned).toMatchObject({assignedModel:writer,reviewers:[critic],fallbackModels:[other]})
  expect(captainReviewers(models,job,planned,other)).toEqual([writer])
  const attempt:Attempt={n:2,startedAt:1,ref:other,reviewerOrigins:[critic],reviewers:[writer]}
  const task={...planned,attempts:[attempt]} as SubtaskInfo
  health.observe(writer,{kind:'transport',message:'timeout'})
  expect.soft(()=>captainReviewers(models,job,planned,other)).toThrow('验收')
  expect.soft(models.resolveReviewerSeat(attempt,task,job,0,[undefined])).toBeUndefined()
  blocked.add(writer.agent)
  job.appliedPlan={sourceId:'approved',baseCommit:'abc',baseBranch:'main'}
  expect.soft(()=>preflight(models,job,[planned])).toThrow('验收')
})

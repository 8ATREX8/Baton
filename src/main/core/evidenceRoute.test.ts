import { describe, expect, it } from 'vitest'
import { refKey } from '../../shared/retryLadder'
import type { Catalog } from '../../shared/octathlonRouting'
import type { OctathlonRow, OctathlonSnapshot } from '../../shared/octathlonData'
import type { JobInfo, ModelOption, ModelRef, PlannedSubtask, RoutingMetric, Strategy } from '../../shared/types'
import { createEvidenceRouter } from './evidenceRoute'
import { replayEvidence } from './evidenceReplay'

const ref = (agent:string, model:string):ModelRef => ({agent,model})
const quick = ref('a','quick@low'), mid = ref('b','steady@high'), high = ref('c','expert@high')
const opt = (r:ModelRef, extra:Partial<ModelOption> = {}):ModelOption => ({
  id:r.model,label:r.model,provider:r.agent,protocol:'codex-cli',tier:'mid',familyDefault:true,...extra
})
const strategy = (id='balanced',refs:ModelRef[]=[quick,mid,high]):Strategy => ({
  id,name:id,description:'',planner:refs.at(-1)!,reviewer:refs.at(-1)!,reviewers:refs,
  familyEfforts:true,ladders:{easy:refs,medium:refs,hard:refs,design:refs}
})
const code = (difficulty:PlannedSubtask['difficulty']=2):PlannedSubtask => ({
  key:'one',title:'one',prompt:'',acceptance:'',dependsOn:[],type:'feature',difficulty
})
const row = (r:ModelRef, score:number, more:Partial<OctathlonRow>={}):OctathlonRow => ({
  id:refKey(r), model:r.model.split('@')[0], label:'fixture', provider:r.agent, agent:'Codex',
  effort:r.model.split('@')[1] ?? 'default', total:score, categories:{system:score}, costCny:2,
  costTasks:2,costBasis:'metered',provisional:false,zeroReasons:[],...more
})
const data = (rows:OctathlonRow[], offline=false):OctathlonSnapshot => ({
  sha:'fixture-pinned',publishedAt:'2026-11-01',offline,suiteTasks:2,taskIds:['q1','q2'],rows
})
const catalog:Catalog={a:[opt(quick,{tier:'cheap'})],b:[opt(mid)],c:[opt(high,{tier:'strong'})]}
const local = (r:ModelRef,n=5,pass=n):RoutingMetric => ({
  ref:r,band:'hard',dimension:'system',samples:n,passed:pass,retried:0,first:{n,pass},
  excluded:{quota:15,unknown:17,'merge-conflict':1,environment:2}
})
const at=Date.parse('2026-11-05T07:00:00Z')

describe('evidence routing before a live rollout',() => {
  it('pins compatible benchmark slugs and an exact effort; ignores a different harness, provisional and disabled options',() => {
    const stable=ref('a','engine-2.0@high'), lower=ref('a','engine-2.0@low'), dis=ref('b','disabled@high')
    const c={a:[opt(stable),opt(lower)],b:[opt(dis,{dispatchable:false})],c:[opt(high)]}
    const current=data([row(stable,79,{model:'engine-2-0'}),row(lower,99,{model:'engine-2-0',agent:'Other CLI'}),
      row(dis,100),row(high,99,{provisional:true})],true)
    const r=createEvidenceRouter(strategy('balanced',[stable,dis,high]),c,current,[],at)
    expect(r.route({role:'planner'}).ladder).toEqual([stable])
    expect(r.route({role:'executor',task:code(4)})).toMatchObject({ladder:[stable],floor:4,eligible:[{rank:4,evidence:'public'}]})
    expect(r.route({role:'reviewer',excludeProviders:new Set(['a'])}).reason).toBe('no-qualified-model')
    const collision=opt(ref('a','engine-2-0@high'),{dispatchable:false})
    expect(createEvidenceRouter(strategy(),{...c,a:[...c.a,collision]},current,[],at).route({role:'planner'}))
      .toMatchObject({reason:'unverified',eligible:[{rank:null,evidence:'unverified'}]})
  })

  it('uses the evidence floor instead of a legacy tier fallback, without changing quality or fixed policies',() => {
    const s=strategy()
    s.ladders.hard=[high,mid]
    const snapshot=data([row(quick,50),row(mid,79),row(high,82,{provisional:true})])
    const hard=createEvidenceRouter(s,catalog,snapshot,[],at)
    expect(hard.route({role:'executor',task:code(4)})).toMatchObject({ladder:[mid],floor:4,legacyStaticTier:5})
    expect(createEvidenceRouter({...s,id:'quality'},catalog,snapshot,[],at).route({role:'executor',task:code(4)}))
      .toMatchObject({ladder:[],floor:5,reason:'no-qualified-model'})
    expect(hard.route({role:'planner',explicit:quick})).toMatchObject({ladder:[quick],floor:null,reason:'user-order'})
    expect(createEvidenceRouter({...s,custom:true},catalog,snapshot,[],at).route({role:'executor',task:code(4)}).ladder).toEqual([high,mid])
    expect(createEvidenceRouter({...s,custom:true},catalog,snapshot,[],at)
      .route({role:'executor',task:code(4)},{allowed:r=>r.agent==='b'}).ladder).toEqual([mid])
  })

  it('does not raise easy and medium evidence floors just because the enabled preset fell back to high tier', () => {
    const onlyHigh={c:[opt(high,{tier:'strong'})]}, s=strategy('balanced',[high])
    const easy={...code(),type:'simple_edit' as const}
    const medium={...code(3),capability:'system' as const}
    const unscored=createEvidenceRouter(s,onlyHigh,undefined,[],at)
    expect(unscored.route({role:'executor',task:easy})).toMatchObject({ladder:[high],floor:1,legacyStaticTier:5,reason:'unverified'})
    expect(unscored.route({role:'executor',task:medium})).toMatchObject({ladder:[],floor:3,legacyStaticTier:5})
    const measured=createEvidenceRouter(s,onlyHigh,undefined,[{...local(high),band:'medium'}],at)
    expect(measured.route({role:'executor',task:medium})).toMatchObject({ladder:[high],floor:3,eligible:[{rank:4,evidence:'local'}]})
    expect(unscored.route({role:'reviewer',task:easy})).toMatchObject({ladder:[],floor:4})
  })

  it('leaves unscored models unverified; offers one bounded low-risk attempt but never critical review or quiet downgrades',() => {
    const r=createEvidenceRouter(strategy(),catalog,undefined,[],at)
    expect(r.route({role:'planner'})).toMatchObject({ladder:[high],reason:'unverified',eligible:[{rank:null}]})
    const noReadOnly={c:[opt(high,{protocol:'jsonl-cli'})]}
    expect(createEvidenceRouter(strategy(),noReadOnly,undefined,[],at).route({role:'planner'}))
      .toMatchObject({ladder:[],pause:'no-eligible-model'})
    expect(r.route({role:'executor',task:{...code(),type:'simple_edit'}})).toMatchObject({ladder:[quick],reason:'unverified'})
    expect(r.route({role:'executor',task:code(4)}).ladder).toEqual([])
    expect(r.route({role:'reviewer'}).ladder).toEqual([])
    const quality=createEvidenceRouter(strategy('quality'),catalog,undefined,[],at)
    expect(quality.route({role:'executor',task:{...code(),type:'docs'}}).ladder).toEqual([])
  })

  it('uses verified local evidence in the same band/type or capability and never recycles execution as reviewer evidence',() => {
    const task={...code(4),capability:'system'} as const
    const r=createEvidenceRouter(strategy(),catalog,undefined,[local(quick,4),local(mid),{...local(high),dimension:'feature'}],at)
    expect(r.route({role:'executor',task})).toMatchObject({ladder:[mid],eligible:[{rank:4,evidence:'local'}]})
    expect(r.route({role:'reviewer',task}).ladder).toEqual([])
    expect(r.route({role:'executor',task:{...task,type:'design'}}).ladder).toEqual([])
    expect(createEvidenceRouter(strategy(),catalog,undefined,[local(mid,6,0)],at).route({role:'executor',task}).ladder).toEqual([])
  })

  it('uses verified total only as second-line evidence for a low-risk single review, never as a category or cost score',() => {
    const task={...code(),type:'simple_edit',capability:'system'} as const
    const req={role:'reviewer',task,reviewMode:'single'} as const
    const total=row(high,95,{categories:{},costCny:0.01})
    const choose=(rows:OctathlonRow[],s=strategy())=>createEvidenceRouter(s,catalog,data(rows),[],at)
    expect(choose([total,row(mid,65)]).route(req)).toMatchObject({ladder:[mid],eligible:[{evidence:'public'}]})
    expect(choose([total,row(mid,64)]).route(req)).toMatchObject({ladder:[high],floor:4,eligible:[{evidence:'public-total-fallback'}]})
    expect(choose([total,row(mid,94,{categories:{},costCny:0})]).route(req).ladder).toEqual([high])
    expect(choose([row(high,95,{categories:{system:64}})]).route(req)).toMatchObject({ladder:[],pause:'below-floor'})
    expect(choose([row(high,64,{categories:{}})]).route(req)).toMatchObject({ladder:[],pause:'below-floor'})
    expect(choose([{...total,effort:'low'}]).route(req)).toMatchObject({ladder:[],pause:'no-matching-evidence'})
    expect(choose([{...total,provisional:true}]).route(req)).toMatchObject({ladder:[],pause:'no-matching-evidence'})
    for (const reviewMode of [undefined,'cross','dual'] as const)
      expect(choose([total]).route({...req,reviewMode})).toMatchObject({ladder:[],pause:'missing-dimension'})
    expect(choose([total]).route({...req,excludeProviders:new Set(['a'])}).ladder).toEqual([])
    expect(choose([total]).route({...req,task:{...task,difficulty:4}})).toMatchObject({ladder:[],pause:'missing-dimension'})
    expect(choose([total],strategy('quality')).route(req).ladder).toEqual([])
    expect(choose([total]).route({role:'executor',task:{...task,difficulty:4}}).ladder).toEqual([])
    expect(choose([total]).route(req,{allowed:r=>r.agent!=='c'}).ladder).toEqual([])
  })

  it('keeps budget/availability, allowed provider, connection, inspection tools and seat restrictions ahead of scoring',() => {
    const snapshot=data([row(quick,93),row(mid,91),row(high,90)])
    const r=createEvidenceRouter(strategy(),catalog,snapshot,[],at)
    expect(r.route({role:'executor',task:code()},{allowed:r=>r.agent!=='a',inspectAgents:new Set(['b','c']),
      availability:[{agent:'b',state:'budget'}]}).ladder).toEqual([high])
    expect(r.route({role:'reviewer',excludeProviders:new Set(['a','b'])},
      {availability:[{agent:'c',state:'overage'}]}).ladder).toEqual([])
    expect(r.route({role:'reviewer',excludeProviders:new Set(['a','b'])},
      {availability:[{agent:'c',state:'overage'}],allowOverage:true}).ladder).toEqual([high])
    const locked=createEvidenceRouter({...strategy('provider-first'),allowedProvider:'b'},catalog,snapshot,[],at)
    expect(locked.route({role:'executor',task:code()}).ladder).toEqual([mid])
    expect(createEvidenceRouter(strategy('connection-b'),catalog,snapshot,[],at).route({role:'planner'}).ladder).toEqual([mid])
  })

  it('does not treat subscription vs API, unknown cost, or suite cost as comparable category spend',() => {
    const s=strategy('economy')
    const measured=[row(quick,71,{costCny:30}),row(mid,70,{costCny:1})]
    const top=(rows:OctathlonRow[],task=code())=>createEvidenceRouter(s,catalog,data(rows),[],at).route({role:'executor',task}).ladder[0]
    expect(top(measured)).toEqual(mid)
    expect(top(measured,{...code(),capability:'system'})).toEqual(quick)
    expect(top([measured[0],{...measured[1],costBasis:'subscription'}])).toEqual(quick)
    expect(top([measured[0],{...measured[1],costCny:undefined}])).toEqual(quick)
    expect(createEvidenceRouter(strategy('quality'),catalog,data(measured),[],at).route({role:'executor',task:code()}).ladder[0]).toEqual(quick)
  })

  it('is permutation invariant in mixed cost cohorts and local-only evidence pools', () => {
    const permutations=[[quick,mid,high],[quick,high,mid],[mid,quick,high],[mid,high,quick],[high,quick,mid],[high,mid,quick]]
    const api=[row(quick,80,{costCny:30}),row(mid,78,{costCny:1})]
    const subscription=row(high,79,{costCny:0.1,costBasis:'subscription'})
    const localOnly={...local(high,12,10),band:'easy' as const,dimension:'feature' as const}
    for (const refs of permutations) {
      const ordered=Object.fromEntries(refs.map(r => [r.agent,catalog[r.agent]]))
      const s=strategy('balanced',refs)
      const head=(rows:OctathlonRow[],history:RoutingMetric[]=[]) =>
        createEvidenceRouter(s,ordered,data(rows),history,at).route({role:'executor',task:code()}).ladder[0]
      expect(head([...api,subscription])).toEqual(quick)
      expect(head(api,[localOnly])).toEqual(quick)
      expect(head([...api,{...subscription,costBasis:'metered',costCny:40}])).toEqual(mid)
    }
  })

  it('pins one data version and never counts two efforts as separate retry families',() => {
    const next=ref('a','quick@high')
    const c={...catalog,a:[catalog.a[0],opt(next,{familyDefault:undefined})]}
    const s=strategy(), snapshot=data([row(quick,68),row(next,70),row(mid,68),row(high,68)])
    const r=createEvidenceRouter(s,c,snapshot,[],at)
    const decision=r.route({role:'executor',task:code()})
    expect(decision.ladder[0]).toEqual(next)
    expect(decision.ladder).not.toContainEqual(quick)
    snapshot.rows[1].total=0
    c.a.splice(1)
    expect(r.route({role:'executor',task:code()})).toEqual(decision)
    expect(createEvidenceRouter(s,c,snapshot,[],at).version).not.toBe(r.version)
  })

  it('does not create a new exploration allowance when just the clock or local history changes',() => {
    const snap=data([row(mid,71)])
    const one=createEvidenceRouter(strategy(),catalog,snap,[],at)
    const two=createEvidenceRouter(strategy(),catalog,snap,[local(mid)],at+1000)
    const task={...code(),type:'docs' as const}
    expect(one.catalogVersion).toBe(two.catalogVersion)
    expect(one.route({role:'executor',task,probeAllowed:()=>false}).ladder).toEqual([mid])
    expect(two.route({role:'executor',task,probeAllowed:r=>r.agent==='a'})).toMatchObject({ladder:[quick],reason:'unverified'})
    expect(two.route({role:'executor',task:code(4),probeAllowed:()=>true}).ladder).toEqual([mid])
  })
})

it('replays without inventing old catalogs, scores before a pinned timestamp, or counterfactual outcomes', () => {
  const auth={policy:'current-pool' as const,models:[quick,mid,high].map(r=>({
    billing:'subscription' as const,rank:3,identity:{connection:r.agent,provider:r.agent,protocol:'codex-cli' as const,
      optionId:r.model,modelId:r.model.split('@')[0],effort:r.model.split('@')[1]}
  }))}
  const job = (id:string, t:number) => ({
    id,mode:'auto',permissionMode:'auto',strategy:strategy(),createdAt:t,finishedAt:t+1,roleAuthorization:auth,planRef:high,
    subtasks:[{...code(),ladder:[quick],status:'passed',attempts:[]}]
  }) as unknown as JobInfo
  const older={...job('hidden-file.txt',at-100),roleAuthorization:undefined}
  const target=job('another-private-title',at)
  const report=replayEvidence([target,older],data([row(mid,90)]),at+1,true)
  expect(report).toMatchObject({automaticJobs:2,eligibleJobs:1,benchmarkJobs:0,
    counts:{planner:{paused:0,unverified:1},executor:{paused:1,pauses:{'no-benchmark-snapshot':1}}},skipped:{noStrategyOrAuthority:1}})
  expect(JSON.stringify(report)).not.toMatch(/hidden-file|another-private-title/)
  const past=replayEvidence([target,older],data([row(mid,90)]),at-1,true)
  expect(past).toMatchObject({benchmarkJobs:1,counts:{executor:{changed:1}},rows:[expect.anything(),{proposed:{ladder:[mid]}}]})
})

it('counts total-score fallback separately from a paused cross-provider seat in replay', () => {
  const task={...code(),type:'simple_edit',capability:'system',ladder:[quick],
    attempts:[{ref:quick,reviews:[{ref:high,pass:true}]}]}
  const job={id:'fixture',mode:'auto',permissionMode:'auto',reviewMode:'single',strategy:strategy(),createdAt:at,subtasks:[task],
    roleAuthorization:{policy:'current-pool',models:[quick,mid,high].map(r=>({billing:'subscription',rank:3,identity:{
      connection:r.agent,provider:r.agent,protocol:'codex-cli',optionId:r.model,modelId:r.model.split('@')[0],effort:r.model.split('@')[1]
    }}))}} as unknown as JobInfo
  const snap=data([row(high,92,{categories:{}})])
  expect(replayEvidence([job],snap,at-1)).toMatchObject({counts:{reviewer:{same:1,paused:0,totalFallback:1}}})
  expect(replayEvidence([{...job,reviewMode:'cross'}],snap,at-1)).toMatchObject({
    counts:{reviewer:{same:0,paused:1,totalFallback:0,pauses:{'missing-dimension':1}}}
  })
})

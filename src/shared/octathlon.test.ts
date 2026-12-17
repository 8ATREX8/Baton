import { describe, expect, it } from 'vitest'
import { adaptiveRoute } from '../main/core/adaptiveRoute'
import { CONNECTION_LEVELS, type ModelOption, type ModelRef, type Strategy } from './types'
import {
  capabilityLabel, capabilityRoutes, claudeBenchmarkModel, costLabel, metricSourceLabel, modelMeasurements, octathlonFrontier,
  rankPublicEvidence, recommendOctathlonTiers, scoreFor, scoreVersions, selectOctathlonPoints,
  type OctathlonRow, type OctathlonSnapshot
} from './octathlon'

const row = (id:string, score=84, cost:number | undefined=38, extra:Partial<OctathlonRow>={}):OctathlonRow => ({
  id,model:id,label:id,provider:'OpenAI',effort:'xhigh',agent:'Codex',total:score,categories:{reason:score,algo:score,battle:score},
  costCny:cost,costTasks:13,costBasis:'subscription',provisional:false,zeroReasons:[],...extra
})
const snapshot = (rows:OctathlonRow[]):OctathlonSnapshot => ({
  sha:'d41b2897b26059c5598c7db24e0b46cb0460736c',publishedAt:'2026-11-19',suiteTasks:13,
  taskIds:Array.from({length:13},(_,i) => 'task-'+i),rows,offline:false
})
function option(id:string, effort='xhigh'): ModelOption {
  return {id:id+'@'+effort,reasoning:{model:id,effort},label:'用户自定义名称',provider:'openai',tier:'mid',protocol:'codex-cli'}
}
const ref = (model:string,agent='cli'):ModelRef => ({agent,model})
const strategy = (r:ModelRef, id='balanced'):Strategy => ({id,name:id,description:'',planner:r,reviewer:r,
  ladders:{easy:[r],medium:[r],hard:[r],design:[r]}})
const selection = (id:string) => ({id,provider:'openai',reasoning:{model:id,effort:'xhigh'},protocol:'codex-cli' as const})

describe('Octathlon model identity',() => {
  it('matches stable IDs with explicit provider, effort and native agent, independent of labels',() => {
    const code=row('code',84,38,{model:'gpt-6-2-astra'}), other=row('opencode',79,12,{model:code.model,agent:'OpenCode'})
    const data=snapshot([code,other]), o=option('gpt-6.2-astra')
    const match=modelMeasurements(o,data).filter(m=>m.category==='total')
    expect(match).toMatchObject([{sourceRow:'code',score:84,supported:true,ambiguous:false}])
    expect(modelMeasurements({...o,protocol:'jsonl-cli'},data).filter(m=>m.category==='total')).toMatchObject([
      {sourceRow:'code',supported:false,ambiguous:true},{sourceRow:'opencode',supported:false,ambiguous:true}])
    expect(modelMeasurements({...o,provider:'google'},data)).toEqual([])
    const namespaced={...o,reasoning:{model:'openai/gpt-6.2-astra',effort:'xhigh'}}
    expect(modelMeasurements({...namespaced,provider:'google'},data)).toEqual([])
    expect(modelMeasurements({...namespaced,provider:'openrouter'},data)[0]?.supported).toBe(true)
    expect(modelMeasurements({...o,reasoning:{model:'custom/deployment/gpt-6-2-astra',effort:'xhigh'}},data)).toEqual([])
    expect(modelMeasurements({...o,reasoning:{model:'other',effort:'xhigh'},label:'GPT 6.2 Astra'},data)).toEqual([])
  })
  it('prefers literal IDs and refuses collisions introduced by punctuation normalization',() => {
    const data=snapshot([row('gpt-6-2'),row('gpt.6.2')])
    expect(modelMeasurements(option('gpt.6.2'),data)[0]).toMatchObject({sourceRow:'gpt.6.2',ambiguous:false})
    const ambiguous=modelMeasurements(option('gpt_6_2'),data)
    expect(ambiguous.length).toBeGreaterThan(0)
    expect(ambiguous.every(m=>m.ambiguous && !m.supported)).toBe(true)
  })
  it('shows unpublished efforts as ambiguous and resolves Claude rolling aliases only from the native catalog',() => {
    const model=claudeBenchmarkModel('sonnet','Claude Sonnet 5.5')!
    expect(model).toBe('claude-sonnet-5-5')
    const data=snapshot([row('r',90,15,{model,provider:'Anthropic',agent:'Claude Code'}),
      row('unknown',90,0,{model:'other',effort:undefined})])
    data.versions={native:{sonnet:model}}
    const alias={...option('sonnet'),provider:'anthropic',protocol:'claude-cli' as const}
    expect(modelMeasurements(alias,data,'native')[0]).toMatchObject({sourceRow:'r',supported:true})
    const stale={...alias,benchmarkModel:'claude-sonnet-5-4'}
    const updated={...data,rows:[...data.rows,{...data.rows[0],id:'previous',model:stale.benchmarkModel}]}
    expect(modelMeasurements(stale,updated,'native')[0]?.sourceRow).toBe('r')
    expect(selectOctathlonPoints(updated,[{...stale,provider:'anthropic',connection:'native'}]).points.map(p=>p.id)).toEqual(['r'])
    expect(modelMeasurements({...alias,protocol:'anthropic-api'},data,'native')).toEqual([])
    expect(modelMeasurements({...alias,label:'Claude Sonnet 5.5'},data,'unresolved')).toEqual([])
    expect(selectOctathlonPoints(data,[selection('other')]).points[0]).toMatchObject({ambiguous:true,matchReason:'榜单未注明推理档'})
  })
})

describe('Octathlon frontier and per-suite currency',() => {
  it('uses a fixed-denominator group mean and keeps category changes on the same cost coordinate',() => {
    const data=snapshot([row('gpt-6-2-astra',84,38,{categories:{reason:100,battle:99}})])
    const input=[selection('gpt-6.2-astra')]
    for(const [dimension,y] of [['total',84],['reasoning',99.5],['reason',100]] as const) {
      const p=selectOctathlonPoints(data,input,dimension).points[0]
      expect(p.score).toBe(y);expect(p.costPerTaskCny?.toFixed(2)).toBe('2.92')
    }
    expect(scoreFor({...data.rows[0],categories:{reason:100}},'reasoning')).toBeNull()
  })
  it('keeps missing prices, incomplete suites, provisional and unreported rows visible but off the frontier',() => {
    const data=snapshot([row('free',0,0),row('partial',97,9,{costTasks:12}),row('unpriced',92,0,{costCny:undefined}),
      row('nopricedtasks',93,0,{costTasks:0}),row('pending',0,0,{provisional:true,zeroReasons:['待评']}),
      row('testing',96,7,{testing:true,provisional:true,provisionalCategories:['battle']})])
    const selections=data.rows.map(r=>selection(r.id)), points=selectOctathlonPoints(data,selections,'reason').points
    expect(points).toHaveLength(6)
    expect(points.find(p=>p.id==='free')).toMatchObject({score:0,costPerTaskCny:0,provisional:false})
    expect(points.find(p=>p.id==='partial')?.costPerTaskCny).toBe(.75)
    expect(points.find(p=>p.id==='unpriced')?.costPerTaskCny).toBeNull()
    expect(points.find(p=>p.id==='nopricedtasks')?.costPerTaskCny).toBeNull()
    expect(octathlonFrontier(points).map(p=>p.id)).toEqual(['free'])
    expect([...recommendOctathlonTiers(data,selections,3).keys()]).toEqual(['free'])
    const r=ref(option('free').id)
    const route=capabilityRoutes(strategy(r),{cli:data.rows.map(r=>option(r.id))},data)
    expect(route.easy?.reason?.priors?.some(p=>p.ref.model===option('testing').id)).toBe(false)
  })
  it.each([1,3,5] as const)('assigns %i tiers on the enabled frontier; extra spending cannot improve the level',count => {
    const rows=[row('a',10,0),row('b',30,3),row('c',50,8),row('d',70,15),row('e',90,25),row('worse',29,25),row('off',100,99)]
    const advice=recommendOctathlonTiers(snapshot(rows),rows.map(r=>({...selection(r.id),selected:r.id!=='off'})),count)
    expect(advice.has('off')).toBe(false)
    expect([...new Set([...advice.values()].map(v=>v.level))]).toEqual(CONNECTION_LEVELS[count])
    expect(advice.get('worse')).toMatchObject({level:advice.get('b')?.level,alternative:{id:'b'}})
  })
})

describe('Octathlon public dispatch',() => {
  const a=option('alpha'), b=option('beta'), c=option('gamma')
  const rows=[row('alpha',88,100),row('beta',85,9),row('gamma',84.9,1)]
  const data=snapshot(rows)
  const opts={cli:[a,b,c],mirror:[b]}
  it('requires two comparable source rows and prices only within three points of the best',() => {
    const picks=capabilityRoutes(strategy(ref(a.id)),opts,data).easy!
    expect(picks.total?.ref).toEqual(ref(b.id))
    expect(picks.total?.priors).toHaveLength(3)
    expect(picks.reason?.ref).toEqual(ref(a.id)) // The source charges the suite, not the category.
    expect(capabilityRoutes(strategy(ref(b.id),'quality'),opts,data).easy?.total?.ref).toEqual(ref(a.id))
    const metrics=[a,b].map(o=>({ref:ref(o.id),metric:modelMeasurements(o,data).find(m=>m.category==='reason')!}))
    const priced=metrics.map(m=>({...m,metric:{...m.metric,costScope:'category' as const,
      costTasks:2,costTaskIds:['one','two']}}))
    expect(rankPublicEvidence(priced,false)[0].ref).toEqual(ref(b.id))
    for(const difference of [{sourceVersion:'elsewhere'}, {costTaskIds:['one','three']}, {costScope:'task' as const},
      {sourceRow:priced[0].metric.sourceRow}, {costPerTaskCny:null}]) {
      expect(rankPublicEvidence([priced[0],{...priced[1],metric:{...priced[1].metric,...difference}}],false)[0].ref).toEqual(ref(a.id))
    }
    expect(capabilityRoutes(strategy(ref(b.id)),{cli:[b],mirror:[b]},data).easy?.total?.priors).toHaveLength(1)
  })
  it('keeps custom connection and effort locks and never chooses an unsupported effort',() => {
    const s={...strategy(ref(c.id),'custom'),custom:true}
    const r=capabilityRoutes(s,opts,data).easy!
    expect(r.reason?.ladder).toEqual([ref(c.id)])
    expect(capabilityRoutes(strategy(ref(a.id),'connection-cli'),{cli:[a],mirror:[b]},data).easy?.total?.ref).toEqual(ref(a.id))
    expect(capabilityRoutes(strategy(ref(a.id)),{cli:[a,option('beta','medium')]},data).easy?.total?.priors).toEqual([{ref:ref(a.id),score:88}])
  })
  it('filters tool support before public-row deduplication, ranking and unscored strategy fallback', () => {
    const unmeasured = {...option('unmeasured'),tier:'strong' as const}
    const catalog = {cli:[a,b,c,unmeasured],mirror:[b]}
    const s = strategy(ref(a.id),'quality')
    s.ladders.easy.push(ref(unmeasured.id))
    const full = capabilityRoutes(s,catalog,data).easy!.reason!
    expect(full.ref).toEqual(ref(a.id))
    expect(full.priors?.filter(p=>p.ref.model===b.id)).toEqual([{ref:ref(b.id),score:85}])
    expect(full.ladder).toContainEqual(ref(unmeasured.id))
    const qualified = capabilityRoutes(s,catalog,data,new Set(['mirror'])).easy!.reason!
    const target = ref(b.id,'mirror')
    expect(qualified).toMatchObject({ref:target,metric:{sourceRow:'beta'},ladder:[target],priors:[{ref:target,score:85}]})
    expect(capabilityRoutes(s,catalog,data,new Set())).toEqual({})
  })
  it('retains the original floor, provider, connection and custom effort constraints for inspections', () => {
    const allowed = new Set(['mirror','other'])
    const strong = {...a,tier:'strong' as const}
    const other = {...strong,provider:'google'}
    const easierEffort = option('beta','medium')
    const catalog = {cli:[strong],mirror:[b,easierEffort],other:[other]}
    const scores = snapshot([...rows,row('easier',99,1,{model:'beta',effort:'medium'}),row('g',100,1,{model:'alpha',provider:'google'})])
    const original = {...strategy(ref(a.id)),allowedProvider:'openai'}
    original.ladders.easy.push(ref(b.id,'mirror'))
    // The original strong connection has no tool. Its tier and provider still constrain any substitute.
    expect(capabilityRoutes(original,catalog,scores,allowed).easy?.reason).toBeUndefined()
    const custom = {...original,custom:true}
    expect(capabilityRoutes(custom,catalog,scores,allowed).easy?.reason?.ladder).toEqual([ref(b.id,'mirror')])
    expect(capabilityRoutes({...custom,id:'connection-cli'},catalog,scores,allowed).easy?.reason).toBeUndefined()
    expect(capabilityRoutes({...original,id:'connection-cli'},catalog,scores,allowed).easy?.reason).toBeUndefined()
  })
  it('versions evidence independent of ordering and refresh state but tracks source version and effective scores',() => {
    const v=scoreVersions(data).get('reason')
    expect(scoreVersions({...data,offline:true,rows:[...rows].reverse(),taskIds:[...data.taskIds].reverse()}).get('reason')).toBe(v)
    for(const next of [{...data,sha:'new'}, {...data,publishedAt:'2026-11-20'},
      {...data,rows:[{...rows[0],categories:{reason:80}},...rows.slice(1)]}]) expect(scoreVersions(next).get('reason')).not.toBe(v)
  })
  it('does not reopen exploration when only ambiguous or disabled evidence changes within one version',() => {
    const d1=row('d1',86,6,{model:'dupe'}), d2={...d1,id:'d2'}
    const opts={cli:[a,option('dupe')]}
    const data=snapshot([rows[0],d1,d2,rows[1]])
    const route=(d:OctathlonSnapshot)=>capabilityRoutes(strategy(ref(a.id)),opts,d).easy!.reason!
    const before=route(data)
    expect(before.priors).toEqual([{ref:ref(a.id),score:88}])
    expect(route({...data,rows:[rows[0],{...d1,costCny:1234},d2,{...rows[1],costCny:300}]})).toEqual(before)
    expect(route({...data,sha:'new-release'}).version).not.toBe(before.version)
  })
  it('uses the starting tier and preferred supplier without category pricing, keeping other reviewed rungs for retry',() => {
    const strong={...c,tier:'strong' as const}, other={...b,provider:'google'}
    const opts={cli:[a,strong],other:[other]}
    const data=snapshot([row('alpha',88),row('beta',91,20,{provider:'google'}),row('gamma',99)])
    const auto=strategy(ref(a.id))
    auto.ladders.hard=[ref(c.id)]
    const easy=capabilityRoutes(auto,opts,data).easy!.reason!
    expect(easy.ref).toEqual(ref(b.id,'other'))
    expect(easy.ladder).toContainEqual(ref(c.id))
    expect(capabilityRoutes(auto,opts,data).hard?.reason?.ref).toEqual(ref(c.id))
    expect(capabilityRoutes({...auto,id:'provider-first'},opts,data).easy?.reason?.ref).toEqual(ref(a.id))
    expect(capabilityRoutes({...auto,id:'quality'},opts,data).easy?.reason?.ref).toEqual(ref(c.id))
    expect(capabilityRoutes(auto,opts,snapshot([data.rows[2]])).easy?.reason?.ref).toEqual(ref(c.id))
  })
  it.each(['balanced','connection-codex'])('enforces the medium floor before scoring, pricing and versioning in %s',id => {
    const sol=option('gpt-6.2-sol'), astra={...option('gpt-6.2-astra'),tier:'strong' as const}
    const luna={...option('gpt-6.2-luna'),tier:'cheap' as const}
    const r=(o:ModelOption)=>ref(o.id,'codex')
    const s=strategy(r(sol),id)
    s.ladders.medium=[r(option('retired')),r(sol),r(astra)]
    const data=snapshot([row('gpt-6-2-sol',78.6,10,{categories:{system:78.6}}),
      row('gpt-6-2-astra',75.8,20,{categories:{system:75.8}}),row('gpt-6-2-luna',79,1,{categories:{system:26}})])
    const route=(d:OctathlonSnapshot)=>capabilityRoutes(s,{codex:[sol,luna,astra]},d).medium!
    const before=route(data)
    expect(before.system?.ladder).toEqual([r(sol),r(astra)])
    expect(before.system?.priors).toEqual([{ref:r(sol),score:78.6},{ref:r(astra),score:75.8}])
    expect(before.system?.belowFloor).toEqual([{ref:r(luna),rank:1,score:26}])
    expect(before.total?.ref).toEqual(r(sol))
    const onlyLow=capabilityRoutes(s,{codex:[sol,luna,astra]},snapshot([data.rows[2]]))
    expect(onlyLow.medium?.system).toEqual({ref:r(sol),ladder:[],belowFloor:[{ref:r(luna),rank:1,score:26}]})
    const task={type:'feature' as const,difficulty:3 as const,capability:'system' as const,key:'system',title:'',prompt:'',acceptance:'',dependsOn:[]}
    const dispatch=(input?:typeof onlyLow)=>adaptiveRoute(task,s,input,{codex:[sol,luna,astra]},[])
    expect(dispatch(onlyLow)).toEqual(dispatch())
    expect(route({...data,rows:[...data.rows.slice(0,2),{...data.rows[2],costCny:0,categories:{system:100}}]}))
      .toEqual({...before,system:{...before.system,belowFloor:[{ref:r(luna),rank:1,score:100}]}})
  })
  it('records below-floor scores within the selected provider, connection and explicitly locked effort',() => {
    const first=option('base'),low={...option('low'),tier:'cheap' as const}, otherEffort={...option('low','medium'),tier:'cheap' as const}
    const otherProvider={...option('other'),tier:'cheap' as const,provider:'google'}
    const s={...strategy(ref(first.id),'connection-cli'),allowedProvider:'openai'}
    s.ladders.medium=[ref(first.id),ref(low.id)]
    const data=snapshot([row('base',80),row('low-a',75,10,{model:'low'}),row('low-b',99,0,{model:'low',effort:'medium'}),
      row('outside',98,0,{model:'other',provider:'google'})])
    const route=capabilityRoutes(s,{cli:[first,low,otherEffort,otherProvider],mirror:[low]},data).medium!.reason!
    expect(route.belowFloor).toEqual([{ref:ref(low.id),rank:1,score:75}])
    expect(route.priors).toEqual([{ref:ref(first.id),score:80}])
    expect(route.ladder).toEqual([ref(first.id)])
  })
  it('orders retries by tier, skips weak peers and reserves the final unscored strategy escalation',() => {
    const start=option('start'), weak=option('weak'), peer=option('peer'), peer2=option('peer2')
    const upper={...option('upper'),level:'upperMid' as const}, high={...option('high'),level:'high' as const}
    const last={...option('unscored'),level:'high' as const}
    const s=strategy(ref(start.id))
    s.ladders.medium=[ref(start.id),ref(upper.id),ref(last.id)]
    const scores=[row('start',90),row('weak',79),row('peer',85),row('peer2',83),row('upper',88),row('high',82)]
    const route=(models:ModelOption[])=>capabilityRoutes(s,{cli:models},snapshot(scores)).medium!.reason!.ladder
    expect(route([start,weak,upper])).toEqual([ref(start.id),ref(upper.id)])
    expect(route([start,peer,peer2,upper])).toEqual([ref(start.id),ref(peer.id),ref(upper.id)])
    expect(route([start,weak,peer,peer2,upper,high,last])).toEqual([ref(start.id),ref(peer.id),ref(upper.id),ref(last.id)])
    const highOnly=strategy(ref(high.id))
    highOnly.ladders.medium=[ref(high.id),ref(last.id)]
    expect(capabilityRoutes(highOnly,{cli:[high,last]},snapshot([row('high',82)])).medium!.reason!.ladder)
      .toEqual([ref(high.id),ref(last.id)])
  })
  it('renders stored labels, unknown historical keys and historical zero-dollar charges',() => {
    expect(capabilityLabel('frontend_interaction')).toContain('前端交互')
    expect(metricSourceLabel({benchmark:'terminal'})).toContain('终端')
    expect(metricSourceLabel({benchmark:'unrecognized'})).toBe('unrecognized')
    expect(costLabel({usd:0,unit:'task'})).toBe('$0 / 题')
    expect(costLabel(modelMeasurements(a,data)[0])).toContain('¥')
  })
})

import { afterEach, beforeEach, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectionRegistry } from './connections'
import { catalogOptions, confirmRetired, defaultModels, groupModels, keepAsManual, mergeModelCatalog,
  refreshModelCatalog, removeModel, resolveFamilyModel, setDefault, updateFamilySelection } from '../shared/modelReasoning'
import { connectionOctathlonChoices, selectOctathlonPoints, capabilityRoutes, type OctathlonSnapshot } from '../shared/octathlon'
import { adaptiveRoute } from './core/adaptiveRoute'
import { modelArguments } from './core/agents/protocol'
import { connectionStrategies } from './core/router'
import { dispatchPresets } from '../shared/dispatchPresets'
import type { ModelConnection, PlannedSubtask, RoutingMetric } from '../shared/types'

let dir: string

const encryption = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(s.split('').reverse().join('')),
  decryptString: (v: Buffer) => v.toString().split('').reverse().join('')
}
const api = (): ModelConnection => ({
  id:'third', name:'我的模型', provider:'vendor-c', protocol:'openai-api', baseUrl:'https://api.example.org/v1/',
  tierCount:5, models:[{id:'a',label:'A',level:'high',enabled:true},{id:'b',label:'B',level:'upperMid',enabled:false}]
})
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'baton-connections-'))})
afterEach(()=>rmSync(dir,{recursive:true,force:true}))

it('persists and clears a connection limit independently, rejecting invalid edits before saving', () => {
  const registry = new ConnectionRegistry(dir,encryption)
  const c = api()
  expect(registry.get('codex')?.maxParallel).toBeUndefined()
  registry.save({...c,maxParallel:2})
  for (const invalid of [null,'2',0,-1,1.5,Number.MAX_SAFE_INTEGER+1]) {
    expect(() => registry.save({...c,maxParallel:invalid as number})).toThrow('正整数')
  }
  const reopened = new ConnectionRegistry(dir,encryption)
  expect(reopened.get(c.id)?.maxParallel).toBe(2)
  expect(reopened.get('codex')?.maxParallel).toBeUndefined()
  reopened.save({...reopened.get(c.id)!,maxParallel:undefined})
  expect(new ConnectionRegistry(dir,encryption).get(c.id)).not.toHaveProperty('maxParallel')
})

it('keeps checked IDs and the preferred default through five registry refresh/save/reopens', () => {
  const c = api()
  const catalog = (efforts?: string[]) => catalogOptions([{id:'nova',label:'Nova',efforts}])
  const original = refreshModelCatalog({...c,models:[]},catalog(['low','high']))
  const low = updateFamilySelection(original,'nova',{model:'nova@low',enabled:true})
  const both = updateFamilySelection(low,'nova',{model:'nova@high',enabled:true})
  const chosen = updateFamilySelection(both,'nova',{defaultModel:'nova@high'})
  new ConnectionRegistry(dir,encryption).save(chosen)
  const steps = [
    {efforts:undefined,allowed:['nova@low','nova@high'],effective:'nova@high'},
    {efforts:['low'],allowed:['nova@low'],effective:'nova@low'},
    {efforts:[],allowed:[],effective:undefined},
    {efforts:undefined,allowed:[],effective:undefined},
    {efforts:['high','low','ultra'],allowed:['nova@low','nova@high'],effective:'nova@high'}
  ]
  for (const {efforts,allowed,effective} of steps) {
    const previous = new ConnectionRegistry(dir,encryption)
    previous.save(refreshModelCatalog(previous.get(c.id)!,catalog(efforts)))
    const next = new ConnectionRegistry(dir,encryption), saved = next.get(c.id)!
    expect(saved.defaultReasoning).toEqual({nova:'nova@high'})
    expect(saved.models.filter(m => m.enabled).map(m => m.id)).toEqual(['nova@low','nova@high'])
    expect(saved.models.find(m => m.id === 'nova')?.enabled).toBe(false)
    expect(next.options()[c.id].map(m => m.id)).toEqual(allowed)
    expect(resolveFamilyModel(saved,'nova')?.model).toBe(effective)
    if (efforts?.length === 0) expect(saved.models.find(m => m.id === 'nova')?.noReasoningEfforts).toBe(true)
  }
  expect(existsSync(join(dir,'connections.before-model-selection.json'))).toBe(false)
})

it('keeps an enrolled legacy model in dispatch after an entire unclassified family disappears', () => {
  const c = api()
  writeFileSync(join(dir,'connections.json'),JSON.stringify([{connection:c}]))
  const first = new ConnectionRegistry(dir,encryption)
  first.save(refreshModelCatalog(first.get(c.id)!,[{id:'other',label:'Other'}]))
  const after = new ConnectionRegistry(dir,encryption)
  expect(after.options()[c.id].map(m => m.id)).toEqual(['a'])
  expect(after.get(c.id)?.models.find(m => m.id === 'a')).toMatchObject({enabled:true,unlisted:true})
  after.save(keepAsManual(after.get(c.id)!,'a'))
  const manual = new ConnectionRegistry(dir,encryption)
  expect(manual.get(c.id)?.models.find(m => m.id === 'a')?.source).toBe('manual')
  expect(manual.options()[c.id].map(m => m.id)).toEqual(['a'])
  manual.save(confirmRetired(manual.get(c.id)!,'a'))
  const retired = new ConnectionRegistry(dir,encryption)
  expect(retired.options()[c.id]).toEqual([])
  expect(retired.get(c.id)?.models.find(m => m.id === 'a')).toMatchObject({enabled:true,source:'catalog',unlisted:true})
})

it('round-trips explicit billing and per-model prices, retaining zero and missing rates',()=>{
  const registry=new ConnectionRegistry(dir,encryption), original=api()
  registry.save({...original,billing:'api',prices:{a:{input:1,output:4,cacheRead:0}}},'secret')
  const saved=new ConnectionRegistry(dir,encryption).get(original.id)!
  expect(saved).toMatchObject({billing:'api',prices:{a:{input:1,output:4,cacheRead:0}}})
  expect(saved.prices?.a.cacheWrite).toBeUndefined()
  expect(()=>registry.save({...saved,prices:{a:{input:-1}}})).toThrow('非负')
  registry.save({...saved,billing:'local'})
  expect(registry.key(original.id)).toBe('secret')
})
it('preserves legacy model keys and remembers an intentionally empty registry',()=>{
  const r=new ConnectionRegistry(dir,encryption)
  expect(r.options().codex.some(m=>m.id==='gpt-6.2-astra@max'&&m.tier==='strong')).toBe(true)
  expect(r.get('claude')?.provider).toBe('anthropic')
  r.delete('claude'); r.delete('codex')
  expect(new ConnectionRegistry(dir,encryption).list()).toEqual([])
})

it('reads legacy partial selections with one dispatch tier and no synthetic default option',()=>{
  const c=api()
  c.models=[
    {id:'x@low',label:'X · low',enabled:false,level:'low',reasoning:{model:'x',effort:'low'}},
    {id:'x@high',label:'X · high',enabled:true,level:'high',reasoning:{model:'x',effort:'high'}},
    {id:'x@max',label:'X · max',enabled:true,level:'mid',reasoning:{model:'x',effort:'max'}},
    {id:'y',label:'Y',enabled:false,level:'mid'}]
  writeFileSync(join(dir,'connections.json'),JSON.stringify([{connection:c}]))
  const registry=new ConnectionRegistry(dir,encryption), migrated=registry.get(c.id)!
  expect(migrated.models.map(m=>[m.id,m.enabled,m.level])).toEqual([
    ['x@low',false,'high'],['x@high',true,'high'],['x@max',true,'high'],['y',false,'mid']])
  expect(migrated.defaultReasoning).toBeUndefined()
  expect(resolveFamilyModel(migrated,'x')).toEqual({agent:c.id,model:'x@high'})
  const backup=join(dir,'connections.before-model-selection.json')
  expect(existsSync(backup)).toBe(false)
  const original=readFileSync(join(dir,'connections.json'))
  registry.save(migrated)
  expect(readFileSync(backup)).toEqual(original)
  registry.save({...migrated,name:'Second save'})
  expect(readFileSync(backup)).toEqual(original)
  expect(new ConnectionRegistry(dir,encryption).get(c.id)?.models).toEqual(migrated.models)
  const fresh=catalogOptions([{id:'x',label:'New label',efforts:['high','new']},{id:'z',label:'Z'}])
  const refreshed=mergeModelCatalog(migrated,fresh)
  expect(refreshed.map(m=>[m.id,m.enabled])).toEqual([['x',false],['x@high',true],['x@new',false],['x@max',true],['z',false]])
  expect(refreshed.find(m => m.id === 'x@max')?.unlisted).toBe(true)
  expect(refreshed[2]).toMatchObject({label:'X · new',level:'high'})
  expect(mergeModelCatalog(migrated,[{id:'x',label:'X'}]).map(m=>[m.id,m.enabled])).toEqual([
    ['x',false],['x@low',false],['x@high',true],['x@max',true]])
  const noEfforts=catalogOptions([{id:'x',label:'X',efforts:[]}])
  expect(mergeModelCatalog(migrated,noEfforts).map(m=>[m.id,m.unlisted])).toEqual([
    ['x',undefined],['x@low',true],['x@high',true],['x@max',true]])
  const literal={id:'q@deep',label:'Literal',enabled:true as const,level:'high' as const}
  const collision=mergeModelCatalog({...c,models:[literal]},catalogOptions([{id:'q',label:'Q',efforts:['deep']}]))
  expect(collision.map(m=>m.id)).toEqual(['q@deep','q','q@deep@'])
  expect(collision[2].reasoning).toEqual({model:'q',effort:'deep'})
})

it('saves an optional Gemini CLI connection and retains existing model selections',()=>{
  const registry = new ConnectionRegistry(dir,encryption)
  const original = registry.list()
  const c: ModelConnection = { id:'my-gemini', name:'Gemini', provider:'google', protocol:'gemini-cli', tierCount:1,
    models:[{id:'auto',label:'Auto',enabled:false,level:'single'},{id:'gemini-example',label:'Gemini 示例',enabled:true,level:'single'}] }
  expect(registry.discovery(c).apiKey).toBeUndefined()
  expect(()=>registry.save(c,'unexpected-key')).toThrow('CLI 自己的认证')
  registry.save(c)
  const next = new ConnectionRegistry(dir,encryption)
  expect(next.list().filter(row=>row.id!==c.id)).toEqual(original)
  expect(next.get(c.id)).toMatchObject({protocol:'gemini-cli',provider:'google',hasApiKey:false})
  expect(next.options()[c.id].map(m=>m.id)).toEqual(['gemini-example'])
  const migrated: ModelConnection = { ...c, id:'my-antigravity', name:'Antigravity', protocol:'antigravity-cli',
    models:[{id:'gemini-3.8-flash-low',label:'Gemini 3.8 Flash (Low)',enabled:true,level:'single'}] }
  next.save(migrated)
  const again = new ConnectionRegistry(dir,encryption)
  expect(again.get(c.id)).toEqual(next.get(c.id))
  expect(again.get(migrated.id)).toMatchObject({protocol:'antigravity-cli',hasApiKey:false})
  expect(again.options()[migrated.id].map(m=>m.id)).toEqual(['gemini-3.8-flash-low'])
})

it('round-trips explicit third-party reasoning separately from the dispatch tier and plain @ model IDs',()=>{
  const registry = new ConnectionRegistry(dir,encryption), c=api()
  c.models=[{id:'x@deep',label:'Nova',level:'low',enabled:true,reasoning:{model:'x',effort:'deep'}},
    {id:'x@v2',label:'Other',level:'high',enabled:true}]
  registry.save(c)
  const next=new ConnectionRegistry(dir,encryption)
  expect(next.get(c.id)?.models).toEqual(c.models)
  expect(next.options()[c.id][0]).toMatchObject({level:'low',reasoning:{model:'x',effort:'deep'}})
  expect(next.options()[c.id][1].reasoning).toBeUndefined()
  expect(modelArguments(next.get(c.id),'x@deep')).toEqual({model:'x',effort:'deep'})
})

function reasoningSnapshot(model: string, provider: string, agent: string): OctathlonSnapshot {
  return {sha:'test',publishedAt:'2026-11-19',offline:false,suiteTasks:13,
    taskIds:Array.from({length:13},(_,i) => String(i)), rows:['low','medium','high','max'].map((effort,i) => ({
      id:'source-'+effort,model,label:'Model',provider,agent,effort,
      total:[50,80,81,100][i],categories:{reason:[50,80,81,100][i]},costCny:[13,26,52,1][i],costTasks:13,
      costBasis:'subscription',provisional:false,zeroReasons:[] })) }
}

it('keeps API effort enrollment and the default across saves and refreshes, and routes only allowed options',()=>{
  const registry = new ConnectionRegistry(dir,encryption), c = api()
  const catalog = (efforts: string[]) => catalogOptions([{id:'x',label:'X',efforts}])
  c.defaultReasoning = {x:'x@high'}
  c.models = catalog(['low','medium','high','max']).map(m => ({
    ...m, enabled:['x@medium','x@high'].includes(m.id), level:'high'
  }))
  registry.save(c)
  const reloaded = new ConnectionRegistry(dir,encryption), before = reloaded.get(c.id)!
  expect(before.defaultReasoning).toEqual(c.defaultReasoning)
  expect(resolveFamilyModel(before,'x')).toEqual({agent:c.id,model:'x@high'})
  const options = {[c.id]:reloaded.options()[c.id]}
  expect(options[c.id].map(m => m.id)).toEqual(['x@medium','x@high'])
  const snapshot = reasoningSnapshot('x',c.provider,'OpenAI API')
  const easy: PlannedSubtask = {type:'feature',difficulty:2,capability:'reason',key:'x',title:'',prompt:'',acceptance:'',dependsOn:[]}
  for (const strategy of [...dispatchPresets(options), ...connectionStrategies(options)]) {
    expect(strategy.planner.model).toBe('x@high')
    const routes = capabilityRoutes(strategy,options,snapshot)
    const reason = routes.easy?.reason
    expect(reason?.ref.model).toBe('x@high')
    expect(reason?.priors?.map(p => p.ref.model)).toEqual(['x@high','x@medium'])
    expect(adaptiveRoute(easy,strategy,routes,options,[]).ladder[0]?.model).toBe('x@high')
    expect(routes.easy?.total?.ref.model).toBe(strategy.id === 'quality' ? 'x@high' : 'x@medium')
  }
  const base = dispatchPresets(options)[0]
  const disabled = {agent:c.id,model:'x@max'}, pinned = {agent:c.id,model:'x@medium'}
  const custom = {...base,id:'custom-pinned',custom:true,ladders:{...base.ladders,easy:[disabled,pinned]}}
  expect(capabilityRoutes(custom,options,snapshot).easy?.reason?.ladder).toEqual([pinned])
  const stale = {easy:{reason:{ref:disabled,ladder:[disabled,pinned]}}}
  expect(adaptiveRoute(easy,custom,stale,options,[]).ladder).toEqual([pinned])
  const sample = (model: string, passed: number): RoutingMetric => ({
    band:'easy',dimension:'reason',ref:{agent:c.id,model},samples:30,passed,retried:0,
    first:{n:30,pass:passed},excluded:{quota:0,environment:0,'merge-conflict':0,unknown:0}
  })
  const recent = [sample('x@medium',5),sample('x@high',25),sample('x@max',30)]
  expect(adaptiveRoute(easy,base,undefined,options,recent)).toMatchObject({
    ladder:[{agent:c.id,model:'x@high'}],routing:{source:'local'}
  })

  const unchanged = refreshModelCatalog(before,catalog(['low','medium','high','max','ultra']))
  expect(unchanged.defaultReasoning).toEqual({x:'x@high'})
  expect(unchanged.models.filter(m => m.enabled).map(m => m.id)).toEqual(['x@medium','x@high'])
  const withoutBase = catalogOptions([{id:'x',label:'X',efforts:['medium','high']}],false)
  const variantOnly = refreshModelCatalog({...before,defaultReasoning:{x:'x'},
    models:before.models.map(m => m.id === 'x' ? {...m,enabled:true} : m)},withoutBase)
  expect(variantOnly.models.map(m => m.id)).toEqual(['x@medium','x@high','x'])
  expect(variantOnly.defaultReasoning).toEqual({x:'x'})
  expect(resolveFamilyModel(variantOnly,'x')?.model).toBe('x@medium')
  // Use the existing IPC workflow as well: discovery rows are merged before the draft is saved.
  const models = mergeModelCatalog(before,catalog(['low','medium','max','ultra']))
  expect(reloaded.discovery({...before,models}).connection.defaultReasoning).toEqual({x:'x@high'})
  reloaded.save({...before,models})
  const after = new ConnectionRegistry(dir,encryption)
  expect(after.get(c.id)?.defaultReasoning).toEqual({x:'x@high'})
  expect(resolveFamilyModel(after.get(c.id)!,'x')?.model).toBe('x@medium')
  expect(after.options()[c.id].map(m => m.id)).toEqual(['x@medium'])
})

it('groups the Antigravity catalog using published names and IDs, preserving exact legacy selections and independent models',()=>{
  const c: ModelConnection = {id:'agy', name:'Antigravity', provider:'google', protocol:'antigravity-cli', tierCount:3, models:[]}
  const flash = 'gemini-3.8-flash'
  const catalog = [
    [flash + '-high','Gemini 3.8 Flash (High)'], [flash + '-low','Gemini 3.8 Flash (Low)'],
    ['gemini-pro-orchestrator-neon','Orchestrator (Neon)'], ['gemini-pro-orchestrator-g1-pro','Orchestrator (Argon)'],
    ['gpt-oss-120b-medium','GPT-OSS 120B (Medium)'], ['unrelated-low','Unrelated'], ['other-high','Other (Low)']
  ].map(([id,label]) => ({id,label}))
  c.models = catalog.map(m => ({...m, enabled:m.id === flash + '-low', level:'high'}))
  writeFileSync(join(dir,'connections.json'),JSON.stringify([{connection:c}]))
  const registry = new ConnectionRegistry(dir,encryption)
  const saved = registry.get(c.id)!
  expect(groupModels(saved.models,c.protocol).map(g => [g.label,g.options.length])).toEqual([
    ['Gemini 3.8 Flash',2],['Orchestrator (Neon)',1],['Orchestrator (Argon)',1],['GPT-OSS 120B',1],['Unrelated',1],['Other (Low)',1]])
  expect(registry.options().agy.map(m => m.id)).toEqual([flash + '-low'])
  const refreshed = mergeModelCatalog(saved,[...catalog,{id:flash + '-medium',label:'Gemini 3.8 Flash (Medium)'}])
  expect(refreshed.filter(m => m.enabled).map(m => m.id)).toEqual([flash + '-low'])
  expect(refreshed).not.toContainEqual(expect.objectContaining({id:flash}))
  const changed = mergeModelCatalog(saved,[{id:flash + '-low',label:'Standalone'}])
  const wireLow = flash + '-low'
  expect(changed.find(m => m.id === wireLow)).toMatchObject({label:'Standalone',enabled:false})
  const withdrawn = changed.find(m => m.withdrawnId === wireLow)!
  expect(withdrawn).toMatchObject({enabled:true, unlisted:true, reasoning:{model:flash,effort:'low',effortInId:true}})
  registry.save({...saved,models:changed,defaultReasoning:{[flash]:withdrawn.id}})
  const reopened = new ConnectionRegistry(dir,encryption)
  expect(reopened.options().agy).toEqual([])
  reopened.save(updateFamilySelection(reopened.get(c.id)!,wireLow,{model:wireLow,enabled:true}))
  expect(reopened.options().agy).toMatchObject([{id:wireLow,reasoning:undefined}])
  const restored = refreshModelCatalog(reopened.get(c.id)!,catalog)
  expect(restored.defaultReasoning).toMatchObject({[flash]:wireLow})
  reopened.save(restored)
  expect(reopened.options().agy.map(m => m.id)).toEqual([wireLow])
  expect(reopened.options().agy[0].reasoning).toEqual({model:flash,effort:'low',effortInId:true})
  expect(restored.models.find(m=>m.withdrawnId === wireLow)).toMatchObject({enabled:true,unlisted:true})
  reopened.save(refreshModelCatalog(restored,[{id:wireLow,label:'Standalone'}]))
  expect(reopened.options().agy).toMatchObject([{id:wireLow,reasoning:undefined}])
  const snapshot = reasoningSnapshot(flash,'google','Antigravity CLI')
  const matching = selectOctathlonPoints(snapshot,connectionOctathlonChoices(saved).filter(m => m.selected))
  expect(matching.points.map(p => p.id)).toEqual(['source-low'])

  saved.models = refreshed.map(m => ({...m,enabled:m.reasoning?.model === flash}))
  saved.defaultReasoning = {[flash]:flash + '-high'}
  registry.save(saved)
  const reloaded = new ConnectionRegistry(dir,encryption), selected = reloaded.get(c.id)!
  const options = reloaded.options()
  expect(selected.defaultReasoning).toEqual({[flash]:flash + '-high'})
  expect(resolveFamilyModel(selected,flash)).toEqual({agent:c.id,model:flash + '-high'})
  expect(modelArguments(selected,flash + '-high')).toEqual({model:flash + '-high'})
  expect(defaultModels(options.agy).map(m => m.id)).toEqual([flash + '-high'])
  expect(groupModels(options.agy)[0].options.map(m => [m.reasoning?.effort,m.id])).toEqual([
    ['low',flash + '-low'], ['medium',flash + '-medium'], ['high',flash + '-high']])
  const routes = capabilityRoutes(connectionStrategies(options)[0],options,snapshot)
  expect(routes.easy?.reason?.ref).toEqual({agent:'agy',model:flash + '-high'})
  expect(routes.easy?.total?.ref).toEqual({agent:'agy',model:flash + '-medium'})

  const current = catalog.filter(m => m.id !== flash + '-high')
  current.push({id:flash + '-medium',label:'Gemini 3.8 Flash (Medium)'},{id:flash + '-max',label:'Gemini 3.8 Flash (Max)'})
  const updated = refreshModelCatalog(selected,current)
  reloaded.save(updated)
  const again = new ConnectionRegistry(dir,encryption)
  expect(again.get(c.id)?.defaultReasoning).toEqual({[flash]:flash + '-high'})
  expect(resolveFamilyModel(again.get(c.id)!,flash)?.model).toBe(flash + '-low')
  expect(again.options().agy.map(m => m.id)).toEqual([flash + '-low',flash + '-medium'])
})

it('enrolls an old Gemini effort only after the directory confirms its exact callable tier', () => {
  const rows = catalogOptions([{id:'nova',label:'Nova',efforts:['low','high']}])
  const registry = new ConnectionRegistry(dir,encryption)
  const c: ModelConnection = {id:'google',provider:'google',name:'Gemini',protocol:'gemini-cli',tierCount:1,
    models:rows.map(m => ({...m,enabled:!!m.reasoning,level:'single'})),defaultReasoning:{nova:'nova@low'}}
  registry.save(c)
  expect(registry.options()[c.id]).toEqual([])
  const updated = refreshModelCatalog(c,[{id:'nova-low',label:'Nova (Low)'}])
  registry.save(updated)
  const reopened = new ConnectionRegistry(dir,encryption)
  expect(reopened.get(c.id)?.defaultReasoning).toEqual({nova:'nova-low'})
  expect(reopened.options()[c.id].map(o=>o.id)).toEqual(['nova-low'])
  expect(reopened.get(c.id)?.models.find(m => m.id === 'nova@high')).toMatchObject({enabled:true,unlisted:true})
})

it('removes a retired catalog family from defaults, planners and task ladders while preserving manual models', () => {
  const c = api(), registry = new ConnectionRegistry(dir,encryption)
  const manual = {id:'manual',label:'Manual',level:'low',enabled:true,source:'manual'} as const
  const catalog = catalogOptions([{id:'x',label:'X',efforts:['high']},{id:'y',label:'Y'}])
  const listed = refreshModelCatalog({...c,models:[manual]},catalog)
  const configured = {...listed, defaultReasoning:{x:'x@high'}, models:listed.models.map(m => ({
    ...m, enabled:m.id !== 'x', level:m.id === 'x@high' ? 'high' as const : 'low' as const
  }))}
  configured.models.push({id:'x@custom',label:'X · custom',reasoning:{model:'x',effort:'custom'},
    source:'manual',enabled:true,level:'high'})
  registry.save(configured)
  const loaded = new ConnectionRegistry(dir,encryption).get(c.id)!
  const before = {[c.id]:registry.options()[c.id]}
  expect(dispatchPresets(before).find(s => s.id === 'quality')?.planner.model).toBe('x@high')
  registry.save(refreshModelCatalog(loaded,[{id:'y',label:'Y'}]))
  const after = new ConnectionRegistry(dir,encryption), updated = after.get(c.id)!
  expect(updated.models.map(m => [m.id,m.enabled])).toEqual([['manual',true],['x@high',true],['x@custom',true],['y',true]])
  expect(updated.defaultReasoning).toEqual({x:'x@high'})
  expect(resolveFamilyModel(updated,'x')?.model).toBe('x@custom')
  expect(modelArguments(updated,'x@high')).toEqual({model:'x',effort:'high'})
  const options = {[c.id]:after.options()[c.id]}
  expect(options[c.id].map(m => m.id)).toEqual(['manual','x@custom','y'])
  for (const s of [...dispatchPresets(options), ...connectionStrategies(options)]) {
    expect([s.planner,s.reviewer,...Object.values(s.ladders).flat()].every(r => ['manual','x@custom','y'].includes(r.model))).toBe(true)
  }
  const empty = refreshModelCatalog(updated,[])
  expect(empty).toBe(updated)
  // Older files cannot distinguish a manual declaration from a retired listing.
  const legacy = refreshModelCatalog(c,[])
  expect(legacy.models.map(m => [m.id,m.enabled])).toEqual([['a',true],['b',false]])
})

it('round-trips exact default IDs and independent enrollment for aliases reporting the same effort', () => {
  const c = api(), registry = new ConnectionRegistry(dir,encryption)
  const rows = ['x@low','x-alias-low'].map(id => ({id,label:'X · low',reasoning:{model:'x',effort:'low'}}))
  const first = refreshModelCatalog({...c,models:[]},rows)
  const enabled = {...first,models:first.models.map(m => ({...m,enabled:true}))}
  registry.save(updateFamilySelection(enabled,'x',{defaultModel:'x-alias-low'}))
  const saved = new ConnectionRegistry(dir,encryption).get(c.id)!
  const refreshed = refreshModelCatalog(saved,[...rows].reverse())
  expect(refreshed.defaultReasoning).toEqual({x:'x-alias-low'})
  expect(resolveFamilyModel(refreshed,'x')).toEqual({agent:c.id,model:'x-alias-low'})
  const one = updateFamilySelection(refreshed,'x',{model:'x@low',enabled:false})
  const replacement = {...rows[1],id:'second-alias'}
  registry.save(refreshModelCatalog(one,[rows[0],replacement]))
  const after = new ConnectionRegistry(dir,encryption)
  expect(after.get(c.id)?.models.map(m => m.id).sort()).toEqual(['second-alias','x-alias-low','x@low'])
  expect(after.options()[c.id]).toEqual([])
  expect(after.get(c.id)?.defaultReasoning).toEqual({x:'x-alias-low'})
  const replaced = refreshModelCatalog({...saved,models:saved.models.filter(m => m.id === 'x-alias-low')},[replacement])
  expect(replaced.models).toMatchObject([{id:'second-alias',enabled:false},{id:'x-alias-low',enabled:true,unlisted:true}])
})

it('requires confirmation for a withdrawn legacy effort in a listed family and preserves explicit manual ownership', () => {
  const c = api(), id = 'nova@private'
  const rows = (efforts?: string[]) => catalogOptions([{id:'nova',label:'Nova',efforts}])
  const saved: ModelConnection = {...c, defaultReasoning:{nova:id}, models:[
    ...rows(['low','private']).map(m => ({...m, level:'mid' as const,enabled:!!m.reasoning})),
    {id:'extra',label:'Extra',enabled:true,level:'low',source:'manual'}
  ]}
  new ConnectionRegistry(dir,encryption).save(saved)
  function refresh(rows: ReturnType<typeof catalogOptions>) {
    const registry = new ConnectionRegistry(dir,encryption)
    registry.save(refreshModelCatalog(registry.get(c.id)!,rows))
    return new ConnectionRegistry(dir,encryption)
  }
  let registry = refresh(rows(['low']))
  let state = registry.get(c.id)!
  expect(state.models.find(m => m.id === 'nova@low')?.source).toBe('catalog')
  expect(state.models.find(m => m.id === id)).toMatchObject({enabled:true,unlisted:true})
  expect(state.models.find(m => m.id === id)?.source).toBeUndefined()
  expect(registry.options()[c.id].map(m => m.id)).toEqual(['nova@low','extra'])
  expect(setDefault(state,'nova',id)).toBe(state)
  registry.save(keepAsManual(state,id))
  registry = new ConnectionRegistry(dir,encryption)
  expect(resolveFamilyModel(registry.get(c.id)!,'nova')?.model).toBe(id)
  for (const listing of [[...rows(['private','low']),{id:'extra',label:'Extra'}], [{id:'other',label:'Other'}]]) {
    registry = refresh(listing)
    state = registry.get(c.id)!
    for (const manual of [id,'extra']) {
      expect(state.models.find(m => m.id === manual)?.source).toBe('manual')
      expect(registry.options()[c.id].some(m => m.id === manual)).toBe(true)
    }
  }
  registry.save(removeModel(state,id))
  const reopened = new ConnectionRegistry(dir,encryption).get(c.id)!
  expect(reopened.defaultReasoning).toEqual({})
  expect(reopened.models.some(m => m.id === id)).toBe(false)
})

it('restores a returned catalog preference unless a later user action superseded it', () => {
  const c = api(), rows = catalogOptions([{id:'q',label:'Q',efforts:['deep','low']}])
  const first = refreshModelCatalog({...c,models:[]},rows)
  const checked = {...first, models:first.models.map(m=>({...m,enabled:!!m.reasoning}))}
  const selected = setDefault(checked,'q','q@deep')
  const registry = new ConnectionRegistry(dir,encryption)
  registry.save(selected)
  const collision = [...catalogOptions([{id:'q',label:'Q',efforts:['low','deep']},{id:'q@deep',label:'Literal'}])]
  registry.save(refreshModelCatalog(registry.get(c.id)!,collision))
  let reopened = new ConnectionRegistry(dir,encryption)
  expect(reopened.get(c.id)?.defaultReasoning).toEqual({q:'q@deep@'})
  expect(modelArguments(reopened.get(c.id),'q@deep@')).toEqual({model:'q',effort:'deep'})
  expect(modelArguments(reopened.get(c.id),'q@deep')).toEqual({model:'q@deep'})
  reopened.save(refreshModelCatalog(reopened.get(c.id)!,[{id:'other',label:'Other'}]))
  reopened = new ConnectionRegistry(dir,encryption)
  expect(reopened.options()[c.id]).toEqual([])
  expect(reopened.get(c.id)?.models.map(m => m.id)).toEqual(['q@low','q@deep@','other'])
  const returned = refreshModelCatalog(reopened.get(c.id)!,collision)
  reopened.save(returned)
  reopened = new ConnectionRegistry(dir,encryption)
  expect(defaultModels(reopened.options()[c.id]).map(m => m.id)).toEqual(['q@deep@'])
  const onlyLow = refreshModelCatalog(reopened.get(c.id)!,catalogOptions([{id:'q',label:'Q',efforts:['low']}]))
  const changed = setDefault(onlyLow,'q','q@low')
  reopened.save(updateFamilySelection(changed,'q',{model:'q@deep@',enabled:false}))
  reopened = new ConnectionRegistry(dir,encryption)
  reopened.save(refreshModelCatalog(reopened.get(c.id)!,collision))
  reopened = new ConnectionRegistry(dir,encryption)
  expect(reopened.options()[c.id].map(m => m.id)).toEqual(['q@low'])
  expect(reopened.get(c.id)?.defaultReasoning).toEqual({q:'q@low'})
})

it('drops malformed and cross-family default IDs on save/reload, without inventing replacements', () => {
  const registry = new ConnectionRegistry(dir,encryption), c = api()
  expect(() => registry.save({...c,models:[{...c.models[0],source:'invalid' as 'manual'}]})).toThrow('模型来源无效')
  registry.save({...c,defaultReasoning:{a:'b',b:'missing'}})
  expect(new ConnectionRegistry(dir,encryption).get(c.id)?.defaultReasoning).toEqual({})
  const saved = new ConnectionRegistry(dir,encryption).get(c.id)!
  const invalid = catalogOptions([{id:'other',label:'Other'},{id:'a',label:'A',efforts:[null,'??']}])
  expect(invalid).toEqual([])
  registry.save(refreshModelCatalog(saved,invalid))
  expect(new ConnectionRegistry(dir,encryption).get(c.id)).toEqual(saved)
})

it('persists the chosen models, ordered levels and protected key without echoing it',()=>{
  const r=new ConnectionRegistry(dir,encryption), c=api(), secret='test-hidden'
  expect(JSON.stringify(r.save(c,secret))).not.toContain(secret)
  expect(readFileSync(join(dir,'connections.json'),'utf8')).not.toContain(secret)
  const next=new ConnectionRegistry(dir,encryption)
  expect(next.key(c.id)).toBe(secret)
  expect(next.get(c.id)).toMatchObject({hasApiKey:true,tierCount:5,baseUrl:'https://api.example.org/v1'})
  expect(next.options().third.map(m=>[m.id,m.tier])).toEqual([['a','strong']])
  const different={...c,baseUrl:'https://other.example.org/v1'}
  expect(()=>next.discovery(different)).toThrow(/密钥/)
  expect(()=>next.save(different)).toThrow(/密钥/)
  expect(next.discovery({...c,name:'其他显示名称'}).apiKey).toBe(secret)
  expect(next.discovery(different,'replacement').apiKey).toBe('replacement')
  next.save(different,'')
  expect(next.key(c.id)).toBeUndefined()
  next.save(different,'replacement')
  next.delete(c.id)
  expect(next.key(c.id)).toBeUndefined()
})

it('accepts one model without declaring it a strong fallback and validates the selected level scale',()=>{
  const r=new ConnectionRegistry(dir,encryption), c=api()
  c.tierCount=1;c.models=[{id:'only',label:'唯一',level:'single',enabled:true}]
  r.save(c);expect(r.options().third[0].tier).toBe('mid')
  r.save({...c,canFallback:true});expect(r.options().third[0].tier).toBe('strong')
  expect(()=>r.save({...c,tierCount:3})).toThrow(/档位/)
  expect(()=>r.save({...c,models:[...c.models,...c.models]})).toThrow(/重复/)
  expect(()=>r.save({...c,provider:'another-vendor'})).toThrow(/厂商/)
  expect(()=>r.save({...c,baseUrl:'http://remote.example/v1'})).toThrow(/HTTPS/)
  expect(()=>r.save({...c,baseUrl:'https://u:secret@remote.example/v1'})).toThrow(/凭据/)
  expect(()=>r.save({...c,baseUrl:'http://127.0.0.1:8000/v1'})).not.toThrow()
})

it('fails closed if operating system encryption is unavailable',()=>{
  const r=new ConnectionRegistry(dir,{...encryption,isEncryptionAvailable:()=>false})
  expect(()=>r.save(api(),'secret')).toThrow(/加密/)
  expect(r.get('third')).toBeUndefined()
  expect(()=>r.save(api())).not.toThrow()
})

it('opens the credential captured with an endpoint when connection edits race a worker request', async () => {
  const live = new ConnectionRegistry(dir,encryption), model = api()
  live.save(model,'original-key')
  let resume!: () => void
  const wait = new Promise<void>(resolve => { resume = resolve })
  const mirror = new ConnectionRegistry(dir,async sealed => {
    await wait
    return encryption.decryptString(Buffer.from(sealed,'base64'))
  })
  const firstEndpoint = mirror.get(model.id)?.baseUrl
  const firstKey = mirror.executionKey(model.id)
  live.save({...model,baseUrl:'https://second.example/v1'},'replacement-key')
  mirror.reload()
  const nextKey = mirror.executionKey(model.id)
  resume()
  expect([firstEndpoint,await firstKey]).toEqual(['https://api.example.org/v1','original-key'])
  expect([mirror.get(model.id)?.baseUrl,await nextKey]).toEqual(['https://second.example/v1','replacement-key'])
  live.delete(model.id)
  mirror.reload()
  expect(mirror.executionKey(model.id)).toBeUndefined()
})

it('allows model discovery on unsaved API drafts without name or provider while keeping save validation and existing-key guards strict', () => {
  const registry = new ConnectionRegistry(dir, encryption)
  const unsaved: ModelConnection = {
    id: 'conn-unsaved',
    name: '',
    provider: '',
    protocol: 'openai-api',
    baseUrl: 'https://api.example.org/v1/',
    tierCount: 1,
    models: []
  }

  // Unsaved draft can discover models immediately with only protocol, baseUrl, and in-memory API key.
  expect(registry.discovery(unsaved, '  sk-fresh  ')).toMatchObject({
    apiKey: 'sk-fresh',
    connection: { id: 'conn-unsaved', name: '', provider: '', protocol: 'openai-api', baseUrl: 'https://api.example.org/v1' }
  })

  // Still validates baseUrl, control characters, prototype keys, and strict save requirements.
  expect(() => registry.discovery({ ...unsaved, baseUrl: '' }, 'sk-fresh')).toThrow(/API 地址/)
  expect(() => registry.discovery({ ...unsaved, baseUrl: 'http://remote.example/v1' }, 'sk-fresh')).toThrow(/HTTPS/)
  expect(() => registry.discovery({ ...unsaved, name: 'bad\nname' }, 'sk-fresh')).toThrow(/控制字符/)
  expect(() => registry.discovery({ ...unsaved, provider: 'constructor' }, 'sk-fresh')).toThrow(/厂商标识无效/)
  expect(() => registry.save(unsaved, 'sk-fresh')).toThrow(/厂商/)
  expect(() => registry.save({ ...unsaved, provider: 'vendor-x' }, 'sk-fresh')).toThrow(/连接名称/)

  // Existing saved connections still forbid changing/clearing provider or reusing a saved key on a changed endpoint/protocol.
  const saved = api()
  registry.save(saved, 'saved-secret')
  expect(() => registry.discovery({ ...saved, provider: '' })).toThrow(/厂商标识固定/)
  expect(() => registry.discovery({ ...saved, protocol: 'anthropic-api' })).toThrow(/密钥/)
  expect(registry.discovery({ ...saved, protocol: 'anthropic-api' }, 'new-secret').apiKey).toBe('new-secret')
})

it('binds dispatch authorization to the endpoint and credential revision without exposing keys',()=>{
  const registry=new ConnectionRegistry(dir,encryption)
  const original=api()
  registry.save(original,'test-secret-1')
  const revision=()=>registry.authorizationRevision(original.id)
  const before=revision()
  expect(before).toMatch(/^[a-f0-9]{64}$/)
  registry.save({...original,name:'renamed'})
  expect(revision()).toBe(before)
  registry.save({...original,baseUrl:'https://other.example.org/v1/'},'test-secret-1')
  expect(revision()).not.toBe(before)
  registry.save(original,'test-secret-2')
  expect(revision()).not.toBe(before)
  expect(new ConnectionRegistry(dir,encryption).authorizationRevision(original.id)).toBe(revision())
})

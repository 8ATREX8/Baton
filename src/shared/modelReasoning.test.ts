import { expect, it } from 'vitest'
import { catalogOptions, groupConnectionModels, refreshModelCatalog, resolveFamilyModel, updateFamilySelection } from './modelReasoning'
import type { ModelConnection } from './types'

function connection(id = 'vendor'): ModelConnection {
  const rows = catalogOptions([{id:'nova',label:'Nova',efforts:['high','low','default']},{id:'other',label:'Other'}])
  return {id,name:id,provider:'vendor',protocol:'openai-api',tierCount:3,
    models:rows.map(m => ({...m,enabled:m.id !== 'other' && m.id !== 'nova@default',level:'mid'}))}
}

it('groups the full catalog or only the enabled options, keeping the connection identity',() => {
  const a = connection(), b = connection('mirror')
  const all = groupConnectionModels(a)
  expect(all.map(group => [group.agent,group.id])).toEqual([['vendor','nova'],['vendor','other']])
  expect(all[0].connectionDefault?.id).toBe('nova')
  expect(all[0].options.map(m => m.id)).toEqual(['nova','nova@low','nova@high','nova@default'])
  expect(groupConnectionModels(a,true).map(g => g.options.map(m => m.id))).toEqual([['nova','nova@low','nova@high']])
  expect(resolveFamilyModel(a,'other')).toBeUndefined()
  expect(resolveFamilyModel(b,'nova')).toEqual({agent:'mirror',model:'nova'})
})

it('resolves an enabled configured effort, then the real base option, then the first enabled effort',() => {
  const a = connection()
  expect(resolveFamilyModel({...a,defaultReasoning:{nova:'nova@high'}},'nova')?.model).toBe('nova@high')
  expect(resolveFamilyModel({...a,defaultReasoning:{nova:'nova@default'}},'nova')?.model).toBe('nova')
  const variants = {...a,models:a.models.filter(m => m.id !== 'nova' && m.id !== 'nova@default')}
  expect(groupConnectionModels(variants)[0].connectionDefault).toBeUndefined()
  expect(resolveFamilyModel({...variants,defaultReasoning:{nova:'nova'}},'nova')?.model).toBe('nova@low')
  expect(resolveFamilyModel({...variants,models:[...variants.models].reverse()},'nova')?.model).toBe('nova@low')
})

it('normalizes option and family switches without widening the whitelist',() => {
  const a = connection()
  const chosen = updateFamilySelection(a,'nova',{defaultModel:'nova@high'})
  expect(chosen.defaultReasoning).toEqual({nova:'nova@high'})
  expect(updateFamilySelection(chosen,'nova',{defaultModel:'nova@default'})).toBe(chosen)
  const noHigh = updateFamilySelection(chosen,'nova',{model:'nova@high',enabled:false})
  expect(noHigh.defaultReasoning).toEqual({nova:'nova'})
  const noBase = updateFamilySelection(noHigh,'nova',{model:'nova',enabled:false})
  expect(noBase.defaultReasoning).toEqual({nova:'nova@low'})
  expect(groupConnectionModels(noBase,true)[0].connectionDefault).toBeUndefined()
  expect(updateFamilySelection(noBase,'nova',{enabled:true}).models).toEqual(noBase.models)
  const off = updateFamilySelection(noBase,'nova',{enabled:false})
  expect(off.defaultReasoning).toEqual({})
  expect(resolveFamilyModel(off,'nova')).toBeUndefined()
  const on = updateFamilySelection(off,'nova',{enabled:true})
  expect(on.defaultReasoning).toEqual({nova:'nova'})
  expect(groupConnectionModels(on,true)[0].options.map(m => m.id)).toEqual(['nova'])
  const literalDefault = updateFamilySelection(on,'nova',{model:'nova@default',enabled:true})
  expect(updateFamilySelection(literalDefault,'nova',{defaultModel:'nova@default'}).defaultReasoning).toEqual({nova:'nova@default'})
  expect(resolveFamilyModel(chosen,'nova')?.model).toBe('nova@high')
})

it('falls back identically after a refresh regardless of the order of known and custom efforts', () => {
  const a = connection()
  const rows = catalogOptions([{id:'nova',label:'Nova',efforts:['high','low','DeepMode','quick']}],false)
  const previous: ModelConnection = {...a, defaultReasoning:{nova:'nova@high'},
    models:rows.map(m => ({...m,enabled:true,level:'mid'}))}
  for (const efforts of [['quick','DeepMode','low'],['DeepMode','low','quick'],['low','quick','DeepMode'],['quick','DeepMode']]) {
    const updated = refreshModelCatalog(previous,catalogOptions([{id:'nova',label:'Nova',efforts}],false))
    const fallback = efforts.includes('low') ? 'nova@low' : 'nova@DeepMode'
    expect(updated.defaultReasoning).toEqual({nova:'nova@high'})
    expect(resolveFamilyModel(updated,'nova')).toEqual({agent:a.id,model:fallback})
  }
})

it('preserves an enrolled generated option when a provider adds and removes a colliding literal ID', () => {
  const a = connection(), family = {id:'x',label:'X',efforts:['low','high']}
  let saved = refreshModelCatalog({...a,models:[]},catalogOptions([family]))
  saved = updateFamilySelection(saved,'x',{model:'x',enabled:true})
  saved = updateFamilySelection(saved,'x',{model:'x@low',enabled:true})
  saved = updateFamilySelection(saved,'x',{defaultModel:'x@low'})
  const collision = refreshModelCatalog(saved,catalogOptions([family,{id:'x@low',label:'Separate model'}]))
  expect(collision.models.find(m => m.id === 'x@low')).toMatchObject({label:'Separate model',enabled:false})
  expect(collision.models.find(m => m.id === 'x@low@')).toMatchObject({enabled:true,reasoning:{model:'x',effort:'low'}})
  expect(resolveFamilyModel(collision,'x')?.model).toBe('x@low@')
  const again = refreshModelCatalog(collision,catalogOptions([family]))
  expect(again.models.filter(m => m.enabled).map(m => m.id)).toEqual(['x','x@low@'])
  expect(again.defaultReasoning).toEqual({x:'x@low@'})
})

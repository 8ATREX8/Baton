import {expect,it} from 'vitest'
import type {ModelConnection, ModelOption} from './types'
import {captureManualGrant, resolveManualGrant} from './manualGrant'

const row = (effort:string):ModelOption => ({id:'nova@'+effort,label:effort,reasoning:{model:'nova',effort},
  protocol:'openai-api',provider:'vendor',tier:'mid',tierCount:3,level:'mid'})
const high=row('high'), low=row('low')
const ref = {agent:'conn',model:high.id}
const conn:ModelConnection={id:'conn',name:'Test',provider:'vendor',protocol:'openai-api',tierCount:3,prices:{nova:{input:2}},
  models:[low,high].map(m=>({...m,enabled:true,level:'mid'}))}

it('waits on a still-selected absent effort even when sibling adjustment was authorized',()=>{
  const grant=captureManualGrant(ref,[low,high],conn,true)
  const missing={...conn,models:conn.models.map(m=>m.id===high.id ? {...m,unlisted:true as const} : m)}
  expect(()=>resolveManualGrant(grant,[low],missing)).toThrow('等待恢复')
  expect(resolveManualGrant(grant,[high,low],conn)).toEqual(ref)
})

it('only spends previously granted effort, provider, tier and price limits',()=>{
  const grant=captureManualGrant(ref,[low,high],conn,true)
  const disabled={...conn,models:conn.models.map(m=>({...m,enabled:m.id!==high.id}))}
  expect(resolveManualGrant(grant,[low],disabled)).toEqual({agent:'conn',model:low.id})
  for (const candidate of [row('xhigh'),{...low,provider:'new-vendor'}])
    expect(()=>resolveManualGrant(grant,[candidate],disabled)).toThrow('重新选择')
  expect(()=>resolveManualGrant(grant,[{...low,level:'high'}],disabled)).toThrow('派单档位已变更')
  expect(()=>resolveManualGrant(grant,[low],{...disabled,prices:{nova:{input:3}}})).toThrow('计费')
  expect(()=>resolveManualGrant(grant,[low],{...disabled,billing:'local'})).toThrow('计费')
})

it('tracks a generated selector moved by a collision but never substitutes an independent provider alias',()=>{
  const grant=captureManualGrant(ref,[high],conn)
  const moved={...high,id:'nova@high@'}
  expect(resolveManualGrant(grant,[moved],conn)).toEqual({...ref,model:moved.id})
  expect(()=>resolveManualGrant(grant,[{...high,id:'special-alias'}],conn)).toThrow('重新选择')
  expect(()=>resolveManualGrant(grant,[{...high,reasoning:undefined}],conn)).toThrow('重新选择')
})

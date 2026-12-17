import { msg } from './locale'
import type { ModelConnection, ModelOption, ModelRef } from './types'
import { identifyModel, matchesModelIdentity, modelTerms, withinBillingLimit, type ManualGrant } from './modelIdentity'

export function captureManualGrant(ref:ModelRef, options:ModelOption[], connection?:ModelConnection, flexible=false):ManualGrant {
  const row = options.find(m=>m.id === ref.model)
  if (!row) throw new Error(msg('请选择已启用的模型及推理档位'))
  const identity = (m:ModelOption) => ({...identifyModel({agent:ref.agent,model:m.id},m,m.provider ?? ref.agent,m.protocol),
    ...modelTerms(m,connection)})
  const selected = identity(row)
  const alternatives = flexible ? options.filter(m=>m.reasoning?.model === selected.modelId && m.reasoning.effort !== selected.effort).map(identity) : undefined
  return {selected,alternatives}
}

export function manualChoice(grant:ManualGrant, options:ModelOption[], connection?:ModelConnection):{ref?:ModelRef; note?:string} {
  const saved = grant.selected
  const id = (m:ModelOption) => identifyModel({agent:saved.connection,model:m.id},m,m.provider ?? saved.connection,m.protocol)
  const within = (m:ModelOption, allowed:ManualGrant['selected']) => {
    const terms = modelTerms(m,connection)
    return terms.rank === allowed.rank && withinBillingLimit(allowed,terms)
  }
  const exact = options.find(m=>matchesModelIdentity(saved,id(m)))
  if (exact && within(exact,saved)) return {ref:{agent:saved.connection,model:exact.id}}
  const missing = connection?.models.find(m=>matchesModelIdentity(saved,identifyModel({agent:saved.connection,model:m.id},m,connection.provider,connection.protocol)))
  const original = saved.connection+' / '+saved.modelId+(saved.effort ? ' · '+saved.effort : '')
  if (!exact && missing?.enabled && missing.unlisted) return {note:msg('原选择 ')+original+msg(' 暂未列入目录。已保留原记录，等待恢复，或在追问栏主动重选。')}
  let changedTerms = ''
  if (!exact) for (const row of options) {
    const sibling = grant.alternatives?.find(a=>matchesModelIdentity(a,id(row)))
    if (!sibling) continue
    if (within(row,sibling)) return {ref:{agent:saved.connection,model:row.id},
      note:msg('原选择 ')+original+msg(' 已停用，本次追问按原授权改用 ')+row.label+msg("。")}
    changedTerms = row.label+(modelTerms(row,connection).rank !== sibling.rank ? msg(' 的派单档位已变更') : msg(' 的计费超出原授权'))
  }
  const reused = options.find(m=>m.id === saved.optionId)
  const reason = exact ? (modelTerms(exact,connection).rank !== saved.rank ? msg('派单档位已变更') : msg('计费超出原授权')) :
    changedTerms || (reused ? msg('同名选项的模型身份已变更') : msg('已停用'))
  return {note:msg('原选择 ')+original+' '+reason+msg('。请在追问栏重新选择已启用的模型后发送。')}
}

export function resolveManualGrant(grant:ManualGrant, options:ModelOption[], connection?:ModelConnection):ModelRef {
  const chosen = manualChoice(grant,options,connection)
  if (!chosen.ref) throw new Error(chosen.note)
  return chosen.ref
}

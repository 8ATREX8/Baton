import { canTakeSeat } from './captain'
import { effortOrder } from '../../shared/modelReasoning'
import { identifyModel, matchesModelIdentity, modelTerms, withinBillingLimit } from '../../shared/modelIdentity'
import type { RoleAuthorization, RoleModel, RoleReselection } from '../../shared/roleAuthorization'
import type { Attempt, JobInfo, ModelOption, ModelRef, Strategy, SubtaskInfo } from '../../shared/types'
import { initialModelOptions } from '../connections'
import { routeLadder } from '../core/router'
import type { SettingsStore } from '../settings'
import type { JobModels } from './models'

const refOf = (r:RoleModel):ModelRef => ({agent:r.identity.connection,model:r.identity.optionId})
const same = (a:ModelRef,b:ModelRef) => a.agent === b.agent && a.model === b.model

function meetsEffort(wanted:string|undefined, next:string|undefined) {
  if (!wanted || wanted === next) return true
  const floor = effortOrder.indexOf(wanted)
  return floor >= 0 && !!next && effortOrder.indexOf(next) >= floor
}

function describe(models:JobModels, agent:string, m:ModelOption):RoleModel {
  const c=models.registry?.get(agent)
  const ref={agent,model:m.id}
  const identity=identifyModel(ref,m,m.provider ?? c?.provider ?? agent,m.protocol ?? models.protocol(ref))
  return {identity,connectionRevision:models.registry?.authorizationRevision?.(agent),...modelTerms(m,c)}
}

/** Re-read the catalogue at the last wire boundary, including the optional format-only retry. */
export function matchesRoleTarget(models: JobModels, grant: RoleModel, ref: ModelRef) {
  const option = models.dispatchOptions()[ref.agent]?.find(m=>m.id===ref.model)
  if (!option) return false
  const current = describe(models,ref.agent,option)
  return grant.connectionRevision===current.connectionRevision &&
    matchesModelIdentity(grant.identity,current.identity) && withinBillingLimit(grant,current)
}

export function captureRoles(models:JobModels,strategy:Strategy):RoleAuthorization {
  return {policy:strategy.replacementPolicy ?? (strategy.custom ? 'fixed' : 'current-pool'),
    models:Object.entries(models.dispatchOptions()).flatMap(([id,options]) => options.map(m=>describe(models,id,m)))
      .filter(m=>strategy.id!=='soul' ||
        ((!strategy.allowedProvider || m.identity.provider===strategy.allowedProvider) &&
         (!strategy.allowedConnection || m.identity.connection===strategy.allowedConnection)))}
}

function savedRole(models:JobModels,job:JobInfo,ref:ModelRef) {
  if (job.roleAuthorization) return job.roleAuthorization.models.find(r=>same(refOf(r),ref))
  // Shipped built-ins have a versioned identity independent of the refreshed catalog.
  const builtin=!models.registry && initialModelOptions[ref.agent]?.find(o=>o.id===ref.model)
  return builtin ? {identity:identifyModel(ref,builtin,builtin.provider ?? ref.agent,builtin.protocol),...modelTerms(builtin)} : undefined
}

export function reviewPool(s:Strategy) {
  return [s.reviewer,...s.reviewers ?? [],...Object.values(s.altReviewers ?? {})]
}

function providerOf(models:JobModels,job:JobInfo,ref:ModelRef) {
  return savedRole(models,job,ref)?.identity.provider ?? job.connectionSnapshot?.[ref.agent]?.provider ??
    models.registry?.get(ref.agent)?.provider ?? models.options()[ref.agent]?.[0]?.provider ?? ref.agent
}

export function roleChoice(models:JobModels,settings:SettingsStore,job:JobInfo,task:SubtaskInfo,
  ref:ModelRef,role:'executor'|'reviewer',continuation:boolean,override?:RoleModel,eligible:(r:ModelRef)=>boolean=()=>true,
  lookup=models.availabilityForDecision(),executor?:ModelRef):{ref?:ModelRef;reason?:string;waitUntil?:number;autoReplaced?:boolean} {
  const old=override ?? savedRole(models,job,ref)
  const toolReason=role === 'executor' && models.inspectBlockReason(task,old?.identity.connection ?? ref.agent)
  if (toolReason) return {reason:toolReason}
  const catalog=override && !job.dispatchSoul ? models.options() : models.dispatchOptions()
  const options=(catalog[old?.identity.connection ?? ref.agent] ?? []).map(m=>describe(models,old?.identity.connection ?? ref.agent,m))
  const exact=old && options.find(m=>matchesModelIdentity(old.identity,m.identity) && withinBillingLimit(old,m) &&
    (job.dispatchSoul ? old.connectionRevision===m.connectionRevision : old.rank===m.rank))
  if (job.dispatchSoul && exact && models.cooling(refOf(exact))) return {reason:'节点故障冷却中'}
  const blocked=exact && models.unavailability(refOf(exact),lookup)
  if (exact && eligible(refOf(exact)) && (!continuation || !blocked)) return {ref:refOf(exact)}
  const unavailable=lookup(ref.agent)
  const recover=unavailable?.until
  const waitDecision=continuation && exact && blocked && recover && recover>Date.now() && (!job.deadlineAt || recover<=job.deadlineAt)
    ? {waitUntil:recover,reason:'原模型预计 '+new Date(recover).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})+' 恢复，已保留草稿，可等待或主动重选'} : undefined
  if (role==='executor' && waitDecision) return waitDecision
  if (!continuation && !job.roleAuthorization && !models.registry) return {ref}
  if (old && !override && job.roleAuthorization?.policy === 'current-pool') {
    const id=job.strategy?.id ?? job.strategyId
    const current=settings.strategies().find(s=>s.id===id) ?? job.strategy
    if (current && (!current.allowedProvider || current.allowedProvider === old.identity.provider)) {
      const pool=role==='reviewer' ? reviewPool(current) : routeLadder(task.type,task.difficulty,current)
      for (const candidate of pool) {
        const next=options.find(m=>same(refOf(m),candidate))
        if (!next || !eligible(candidate) || next.identity.provider!==old.identity.provider || next.identity.protocol!==old.identity.protocol ||
          !withinBillingLimit(old,next) || old.billing==='unknown' || old.rank!==next.rank ||
          !meetsEffort(old.identity.effort,next.identity.effort) || models.unavailability(candidate,lookup)) continue
        // A newly listed literal whose ID occupied the old selector must never impersonate that selector.
        if (candidate.model===old.identity.optionId && !matchesModelIdentity(old.identity,next.identity)) continue
        try { models.checkRetryModel(job,candidate,false) } catch { continue }
        return {ref:candidate}
      }
    }
    // Tiered auto-failover for subscription reviewers: switch to another available cross-provider subscription
    // reviewer in the strategy's review pool, never silently upgrading billing or degrading to same-provider self-review.
    if (role==='reviewer' && continuation && current && old.billing==='subscription') {
      const executorProvider=executor ? providerOf(models,job,executor) : undefined
      for (const candidate of reviewPool(current)) {
        if (same(candidate,ref) || !eligible(candidate) || models.unavailability(candidate,lookup)) continue
        const option=(catalog[candidate.agent] ?? []).find(m=>m.id===candidate.model)
        if (!option) continue
        const next=describe(models,candidate.agent,option)
        if (next.billing!=='subscription') continue
        if (executorProvider && next.identity.provider===executorProvider) continue
        try { models.checkRetryModel(job,candidate,false) } catch { continue }
        return {ref:candidate,autoReplaced:true}
      }
    }
  }
  if (waitDecision) return waitDecision
  if (exact && blocked && !continuation) return {ref:refOf(exact)}
  return {reason:(job.roleAuthorization ? '原模型停用、暂不可用或已超出授权范围' : '历史模型授权不明')+'，已保留草稿，请重新选择模型'}
}

export function replacementChoices(models:JobModels,settings:SettingsStore,job:JobInfo,attempt:Attempt|undefined,
  original:ModelRef,role:'executor'|'reviewer',seat:number,lookup=models.availabilityForDecision(),current?:ModelRef):RoleReselection[] {
  const old=savedRole(models,job,original)
  const id=job.strategy?.id ?? job.strategyId
  const strategy=settings.strategies().find(s=>s.id===id) ?? job.strategy
  const reviewers=strategy ? reviewPool(strategy) : []
  const executorProvider=attempt ? providerOf(models,job,attempt.ref) : undefined
  const task=attempt && job.subtasks?.find(s=>s.attempts.includes(attempt))
  const otherSeats=(attempt?.reviewers ?? []).flatMap((other,i)=>{
    if (i===seat) return []
    const over=attempt?.reviewerOverrides?.[i]
    const ref=over ? refOf(over) : other
    return [{ref,grant:over,provider:over?.identity.provider ?? providerOf(models,job,other)}]
  })
  const fullLabel=(m:RoleModel)=>[m.identity.connection,m.identity.provider,m.identity.modelId,m.identity.effort ?? '默认推理','派单档 '+m.rank,
    m.billing, ...(m.prices ? ['USD/百万 token '+JSON.stringify(m.prices)] : [])].join(' · ')
  const billingTag=(b:RoleModel['billing'])=>b==='subscription'?'订阅':b==='api'?'按量 API':'计费未知'
  const entries: { bucket: number; isPool: boolean; billingChanged: boolean; choice: RoleReselection }[] = []
  for (const [connId, options] of Object.entries(job.dispatchSoul ? models.dispatchOptions() : models.options())) {
    for (const option of options) {
      const target = describe(models, connId, option), ref = refOf(target)
      if (models.unavailability(ref, lookup) || (job.dispatchSoul && models.cooling(ref))) continue
      if (role === 'executor' && job.strategy?.id.startsWith('connection-') && job.strategy.id !== 'connection-' + connId) continue
      try { models.checkRetryModel(job, ref, false) } catch { continue }
      if (role === 'reviewer') {
        if (current && same(ref, current)) continue
        if (job.dispatchSoul && attempt && !canTakeSeat(models,job,attempt.ref,ref,otherSeats,lookup,task,target,original)) continue
        if (otherSeats.some(other => same(ref, other.ref) || !job.dispatchSoul && job.reviewMode === 'dual' && other.provider === target.identity.provider)) continue
        const isPool = reviewers.some(r => same(r, ref))
        const crossProvider = !executorProvider || target.identity.provider !== executorProvider
        const billingChanged = !!old && !withinBillingLimit(old, target)
        const bucket = crossProvider ? (isPool ? 0 : 1) : 2
        const group = bucket === 0 ? '跨厂商推荐' : bucket === 1 ? '跨厂商可用模型' : '同厂商模型（同厂审查）'
        const tags = [billingTag(target.billing), ...(crossProvider ? [] : ['同厂审查']), ...(billingChanged ? ['计费变更'] : [])]
        const notes = [...(crossProvider ? [] : ['同厂审查']), ...(billingChanged ? ['计费方式或单价与原授权不同'] : [])]
        entries.push({
          bucket, isPool, billingChanged,
          choice: {
            role, seat, original, target, revision: attempt?.candidateRevision,
            group, label: models.modelLabel(ref) + ' · ' + tags.join(' · '),
            description: (old ? fullLabel(old) : original.agent + ' / ' + original.model + '（历史授权不明）') + ' → ' + fullLabel(target) +
              (notes.length ? '（' + notes.join('；') + '）' : '') + '。仅本子任务未完成的第 ' + (seat + 1) + ' 个评审席位生效。'
          }
        })
      } else {
        entries.push({
          bucket: 0, isPool: false, billingChanged: false,
          choice: {
            role, seat, original, target, revision: attempt?.candidateRevision,
            description: (old ? fullLabel(old) : original.agent + ' / ' + original.model + '（历史授权不明）') + ' → ' + fullLabel(target) +
              '。仅本子任务未完成的执行步骤生效。'
          }
        })
      }
    }
  }
  if (role === 'reviewer') {
    entries.sort((a, b) => a.bucket - b.bucket || Number(b.isPool) - Number(a.isPool) || Number(a.billingChanged) - Number(b.billingChanged))
  }
  return entries.map(e => e.choice)
}

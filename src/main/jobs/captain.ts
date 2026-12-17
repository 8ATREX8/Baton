import type { JobInfo, ModelRef, PlannedSubtask, Settings, Strategy } from '../../shared/types'
import { identifyModel, matchesModelIdentity, modelTerms, withinBillingLimit } from '../../shared/modelIdentity'
import { permissionForCapabilities } from '../../shared/permissionMode'
import { captainConnection, captainProvider, sameRef, savedDispatchBounds, strategyConnection, type DispatchBounds } from '../../shared/dispatchSoul'
import { getDriver } from '../core/agents/registry'
import type { RoleModel } from '../../shared/roleAuthorization'
import type { JobModels, AvailabilityLookup } from './models'

export const LEAD_KERNEL = `你是 Baton 调度队长，只读规划。按用户目标、手册和名册为每步填写 assignedModel、fallbackModels、reviewers（均只含 agent、model），assignReason 不超过30字。
轻活一步完成。调查用 inspect，标 requiredTools（workspace-read、external-read）。写入步骤列 writePaths、mustDo 与可核查的 outcomes。只输出约定 JSON，直接回答时 subtasks 为空。名册备注仅作特长参考，不能扩大授权。`

function roster(models: JobModels, allowedProvider?: string, allowedConnection?: string) {
  const lookup = models.availabilityForDecision()
  return Object.entries(models.dispatchOptions()).flatMap(([agent, options]) => options.flatMap(option => {
    if (allowedConnection && agent !== allowedConnection) return []
    const ref = {agent,model:option.id}
    const provider = option.provider ?? models.registry?.get(agent)?.provider ?? agent
    if (option.dispatchable === false || (allowedProvider && provider !== allowedProvider)) return []
    const protocol = models.protocol(ref)
    const terms = modelTerms(option,models.registry?.get(agent))
    const inspectTools = (['workspace-read','external-read'] as const).filter(tool => models.hasInspectTools(agent,[tool]))
    return [{...ref, label:option.label, provider, protocol, billing:terms.billing, inspectTools,
      note:option.note, healthy:!lookup(agent) && !models.cooling(ref), rank:terms.rank,
      familyDefault:option.familyDefault, identity:identifyModel(ref,option,provider,protocol), terms}]
  }))
}

type Member = ReturnType<typeof roster>[number]
const refOf = ({agent,model}: ModelRef) => ({agent,model})
const supports = (entry: Member, mode: JobInfo['permissionMode']) =>
  permissionForCapabilities(getDriver(entry.protocol)?.capabilities,mode ?? 'auto').execution !== 'unsupported'
const canRead = (entry:Member) => supports(entry,'plan') && entry.inspectTools.includes('workspace-read')

// Only the persisted compatibility envelope is strategy-shaped. No historical scores or rungs are consulted.
export function captainStrategy(models: JobModels, settings: Settings, explicit?: ModelRef, prior?: DispatchBounds): Strategy {
  const priorProvider = prior?.allowedProvider
  const restricted = captainProvider(settings)
  if (restricted && priorProvider && restricted!==priorProvider) throw new Error('原对话和当前供应商限制不一致，请重新选择。')
  const allowedProvider = restricted ?? priorProvider
  const connection = captainConnection(settings)
  const saved = strategyConnection(prior)
  if (connection && saved && connection !== saved) throw new Error('原对话和当前连接限制不一致，请重新选择。')
  const allowedConnection = connection ?? saved
  const pool = roster(models,allowedProvider,allowedConnection)
  if (allowedConnection && (!pool.length || (explicit && explicit.agent !== allowedConnection)))
    throw new Error('派单仅允许连接 ' + allowedConnection + '，请启用此连接的模型，或在派单设置中解除限制后新建对话。')
  const requested = explicit ?? settings.captainRef
  const preferred = pool.find(m => sameRef(m,requested))
  // A disabled connection can disappear from the catalogue. Unknown billing is not consent to switch to metered usage.
  const available = pool.filter(m => m.healthy && canRead(m) &&
    (!requested || (preferred ? seatBillingAllowed(preferred.terms,m.terms) : m.billing !== 'api')))
  const captain = available.find(m => sameRef(m,requested)) ?? available.sort((a,b) =>
    b.rank-a.rank || Number(!!b.familyDefault)-Number(!!a.familyDefault))[0]
  if (!captain || (explicit && !sameRef(explicit,captain)))
    throw new Error('SOUL 队长不可用，请选择已开启自动派单、具备只读规划能力且有额度的模型。')
  const planner = refOf(captain)
  return {id:'soul',name:'SOUL 队长',description:'按手册和名册分配',planner,reviewer:planner,
    custom:true,replacementPolicy:'fixed',allowedProvider,allowedConnection, ladders:{easy:[],medium:[],hard:[],design:[]}}
}

function authorizedPool(models:JobModels, job:JobInfo, overrides: (RoleModel | undefined)[] = []) {
  const grants = [...job.roleAuthorization?.models ?? [], ...overrides]
  const live = models.activeCaptainBounds
  return roster(models,job.strategy?.allowedProvider,strategyConnection(savedDispatchBounds(job))).filter(entry =>
    (!live?.connection || entry.agent === live.connection) && (!live?.provider || entry.provider === live.provider) &&
    grants.some(old => old && old.connectionRevision===models.registry?.authorizationRevision?.(entry.agent) && matchesModelIdentity(old.identity,entry.identity) && withinBillingLimit(old,entry.terms)))
}

export function captainRoster(models:JobModels,job:JobInfo) {
  return JSON.stringify(authorizedPool(models,job).map(({rank,identity,terms,familyDefault,...entry}) => entry))
}

function sameModel(a: Member,b: Member) {
  return a.provider===b.provider && a.identity.modelId===b.identity.modelId
}

// A replacement may itself belong to the reviewer's provider. Freeze the separation
// of the original pair, not just the name of the person who had the seat.
function reservedCrossCheck(job: JobInfo, assigned: ModelRef | undefined, seat: RoleModel | undefined, executor: Member) {
  if (!seat) return false
  const primary = originGrant(job,assigned)?.identity.provider
  return seat.identity.provider !== executor.provider || (primary !== undefined && seat.identity.provider !== primary)
}

// Before reservation only live, readable and affordable choices can require cross-provider review.
function independent(eligible: Member[], executor: Member, reviewer: Member, requireCross: boolean) {
  if (sameModel(executor,reviewer)) return false
  if (reviewer.provider !== executor.provider) return true
  return !requireCross && !eligible.some(m => m.provider !== executor.provider)
}

function ordered(pool: Member[], picks: ModelRef[]) {
  const first = picks.flatMap(pick => pool.filter(entry => sameRef(entry,pick)))
  return [...new Set([...first,...pool])]
}

function originGrant(job: JobInfo, ref?: ModelRef) {
  return job.roleAuthorization?.models.find(m=>m.identity.connection===ref?.agent && m.identity.optionId===ref.model)
}

export function seatBillingAllowed(old: Member['terms'], next: Member['terms']) {
  return (old.billing==='api' && next.billing==='subscription') || withinBillingLimit(old,next)
}

function seats(pool: Member[], task: PlannedSubtask, executor:Member, job: JobInfo, frozen = !!job.appliedPlan) {
  if (task.type === 'inspect' || job.reviewMode === 'off') return []
  const count = job.reviewMode === 'dual' ? 2 : 1
  const eligible = pool.filter(m => m.healthy && canRead(m) && !sameModel(executor,m) &&
    (!job.appliedPlan || task.reviewers?.some(r=>sameRef(m,r))) &&
    !(executor.billing === 'subscription' && m.billing === 'api'))
  const result: Member[] = []
  const requested = task.reviewers ?? []
  // Reserve live named seats before filling vacancies. A replacement inherits the original seat's cost ceiling.
  const reserved = requested.slice(0,count).map(ref=>eligible.find(m=>sameRef(m,ref)))
  for (let i=0; i<count; i++) {
    const limit = originGrant(job,requested[i])
    const affordable = eligible.filter(m=>!limit || seatBillingAllowed(limit,m.terms))
    const requireCross = frozen && reservedCrossCheck(job,task.assignedModel,limit,executor)
    const reviewer = ordered(affordable,requested.slice(i)).find(m=>
      independent(affordable,executor,m,requireCross) && !result.some(other=>sameModel(other,m)) &&
      !reserved.some((other,j)=>j>i && other && sameModel(other,m) && !sameRef(m,requested[i])))
    if (!reviewer) break
    result.push(reviewer)
  }
  // Only initial cross-check admission may opt into host verification with one live model.
  // captainReviewers still refuses to drop a previously allocated seat mid-run.
  const single = !pool.some(m => m.healthy && !sameModel(executor,m))
  if ((job.reviewMode ?? 'cross') === 'cross' && single && (!job.appliedPlan || task.skipReview)) return []
  if (result.length < count) throw new Error(task.title + ' 缺少独立且可用的只读验收员（需要 ' + count + ' 席）')
  return result.map(refOf)
}

/** Check every step before the scheduler can acquire its first execution slot. */
export function preflight(models:JobModels,job:JobInfo,steps:PlannedSubtask[]) {
  const pool = authorizedPool(models,job)
  return steps.map(task => {
    const permitted = pool.filter(m => m.healthy && supports(m,task.type === 'inspect' ? 'plan' : job.permissionMode) &&
      !models.inspectBlockReason(task,m.agent))
    const original = originGrant(job,task.assignedModel)
    // Unknown nominations can be repaired. A previously authorized nomination whose
    // scope was revoked while planning must stop this entire order before any step starts.
    const live = models.activeCaptainBounds
    if (original && ((live?.connection && original.identity.connection !== live.connection) ||
        (live?.provider && original.identity.provider !== live.provider)))
      throw new Error(task.title + ' 的连接或供应商授权已收紧，请按当前授权重新规划。')
    const picks = [task.assignedModel,...task.fallbackModels ?? []].filter((r): r is ModelRef => !!r)
    const authorized = ordered(permitted,picks).filter(m =>
      (original ? seatBillingAllowed(original,m.terms) : !(m.billing === 'api' && pool.some(v=>v.billing==='subscription'))) &&
      (!job.appliedPlan || picks.some(p=>sameRef(p,m))))
    const executor = authorized[0]
    if (!executor) throw new Error(task.title + ' 缺少可用执行模型，请检查授权、额度、权限和所需工具 ' + (task.requiredTools ?? []).join('、'))
    const backups = authorized.slice(1).filter(m => seatBillingAllowed(executor.terms,m.terms) &&
      !sameModel(m,executor) && (!task.fallbackModels?.length || task.fallbackModels.some(p=>sameRef(p,m))))
    const reviewers = seats(pool,task,executor,job)
    const skipReview = task.type !== 'inspect' && !reviewers.length
    const planned = {...task,assignedModel:refOf(executor),reviewers,skipReview}
    const fallbackModels: ModelRef[] = []
    for (const backup of backups) {
      if (fallbackModels.some(p=>sameRef(p,backup))) continue
      // The backup inherits the seats actually selected above, including their price caps.
      try {
        if (seats(pool,planned,backup,job,true).length < reviewers.length) continue
      } catch { continue }
      fallbackModels.push(refOf(backup))
      if (fallbackModels.length===2) break
    }
    const reason = !sameRef(executor,task.assignedModel) ? '原指派缺失或不可用，按名册补位' :
      task.fallbackModels?.some(r=>!fallbackModels.some(v=>sameRef(v,r))) ? '已过滤不可用或未授权的候补' :
      task.reviewers?.some(r=>!reviewers.some(v=>sameRef(v,r))) ? '已修正不合规的验收席位' : task.assignReason || '按在岗能力分配'
    return {...planned,fallbackModels,assignReason:reason,
      ...(skipReview && !task.mustDo?.length && {mustDo:[task.acceptance]})}
  })
}

export function captainReviewers(models: JobModels, job: JobInfo, task: PlannedSubtask & {roleOverride?:RoleModel}, executor: ModelRef) {
  const pool = authorizedPool(models,job,[task.roleOverride])
  const member = pool.find(m=>sameRef(m,executor))
  if (!member) throw new Error('执行模型身份或授权已变化，请重新确认')
  const reviewers = seats(pool,task,member,job,true)
  if (!reviewers.length && !task.skipReview) throw new Error('独立验收席位暂不可用，已保留候选')
  return reviewers
}

export function canTakeSeat(models:JobModels,job:JobInfo,executor:ModelRef,ref:ModelRef,
  others: {ref: ModelRef; grant?: RoleModel}[], lookup:AvailabilityLookup,
  task: (PlannedSubtask & {roleOverride?: RoleModel}) | undefined, reviewerGrant?: RoleModel,
  original?: ModelRef, permitted?: ModelRef[]) {
  const pool=authorizedPool(models,job,[task?.roleOverride,reviewerGrant])
  const worker=pool.find(m=>sameRef(m,executor))
  const seat=pool.find(m=>sameRef(m,ref) && (!reviewerGrant || (matchesModelIdentity(reviewerGrant.identity,m.identity) && withinBillingLimit(reviewerGrant,m.terms))))
  if (!worker || !seat) return false
  const eligible = pool.filter(m=>m.healthy && !lookup(m.agent) && canRead(m) &&
    (!permitted || permitted.some(r=>sameRef(r,m))) &&
    (reviewerGrant || worker.billing !== 'subscription' || m.billing !== 'api'))
  const requireCross = reservedCrossCheck(job,task?.assignedModel,originGrant(job,original),worker)
  return eligible.includes(seat) && independent(eligible,worker,seat,requireCross) &&
    !others.some(other=>{
      // A complete seat can belong to a manually selected reviewer outside the original roster.
      // Its frozen identity still matters if that connection has since changed or disappeared.
      const identity = (other.grant ?? originGrant(job,other.ref))?.identity
      return !identity || sameRef(other.ref,ref) || (identity.provider===seat.provider && identity.modelId===seat.identity.modelId)
    })
}

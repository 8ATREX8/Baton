import { NodeHealth } from './nodeHealth'
import { captainConnection, captainProvider, conversationConnection, sameRef } from '../../shared/dispatchSoul'
import { captainReviewers, canTakeSeat, seatBillingAllowed } from './captain'
import { sumUsage } from '../../shared/usage'
import { CONNECTION_LEVELS, type AgentAvailability, type AgentEvent, type ConnectionProtocol, type ConnectionSnapshot, type JobInfo, type ModelRef, type Strategy, type SubtaskInfo, type Usage } from '../../shared/types'
import { permissionForCapabilities, PermissionDeniedError } from '../../shared/permissionMode'
import { billingKind } from '../../shared/billing'
import type { Attempt, InspectTool, PlannedSubtask } from '../../shared/types'
import { matchesRoleTarget, roleChoice } from './roleAuthorization'
import { AUTO_PRESET_IDS, dispatchEligible, PROVIDER_FIRST } from '../../shared/dispatchPresets'
import { initialModelOptions, type ConnectionRegistry } from '../connections'
import type { SettingsStore } from '../settings'
import { getDriver, inspectTools, stockProtocol } from '../core/agents/registry'
import { runStructured, type AgentRunOptions } from '../core/agents'
import { classifyFailure, ModelError, type ModelFailure } from '../core/agents/failure'
import type { AvailabilityStore } from '../core/quota'
import { bandFor, reviewersFor } from '../core/router'
import type { JobStore } from './store'
import type { ApprovalBroker } from '../core/approvalBroker'
import { runDiscussionReader } from './discussionRead'
import { captureManualGrant, resolveManualGrant } from '../../shared/manualGrant'
import type { ManualGrant } from '../../shared/modelIdentity'
import type { EvidenceDecision, EvidenceRouter } from '../core/evidenceRoute'
import { refKey } from '../../shared/retryLadder'

type ObservedCall = Pick<AgentRunOptions, 'signal' | 'onEvent' | 'budget'>

export function unavailableReason(a: AgentAvailability, name?: string): string {
  const agent = name ?? (a.agent === 'claude' ? 'Claude' : a.agent === 'codex' ? 'Codex' : a.agent)
  if (a.state === 'auth-required') return agent + ' 需要重新登录'
  if (a.state === 'authenticating') return agent + ' 正在登录'
  const until = a.until ? new Date(a.until).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''
  return `${agent} ${a.reason || '额度不可用'}${until ? '（约 ' + until + ' 恢复）' : ''}`
}

export class UnavailableError extends Error {
  readonly quota: boolean
  constructor(message: string, availability?: AgentAvailability) {
    super(message)
    this.quota = availability?.state === 'blocked' || availability?.state === 'overage' || availability?.state === 'budget'
  }
}

export type AvailabilityLookup = ReturnType<AvailabilityStore['availabilitySnapshot']>
const noLimits: AvailabilityLookup = () => undefined

export function requiredInspectTools(task: Pick<PlannedSubtask,'type'|'requiredTools'>): readonly InspectTool[] {
  return task.type !== 'inspect' ? [] : task.requiredTools?.length ? task.requiredTools : ['workspace-read']
}

export function inspectToolError(needs: readonly InspectTool[]) {
  const labels = needs.map(tool => tool === 'external-read' ? '外部资料读取' : '本地工作区只读')
  return '当前派单策略内没有具备所需工具（' + labels.join('、') + '）的可选执行连接。请启用具备这些工具的连接并确认派单范围后重新发起调查。'
}

export class JobModels {
  private readonly health = new NodeHealth()
  cooling(ref: ModelRef) { return this.health.cooling(ref) }

  private readonly evidenceTrials = new WeakMap<JobInfo,{router:EvidenceRouter; executors:Map<string,EvidenceDecision>}>()

  constructor(private settings: SettingsStore, private store: JobStore, readonly availability?: AvailabilityStore,
    readonly registry?: ConnectionRegistry, private approvals?: ApprovalBroker) {}

  bindEvidenceTrial(job:JobInfo, router:EvidenceRouter) {
    this.evidenceTrials.set(job,{router,executors:new Map()})
  }

  trialExecutor(job:JobInfo, task:PlannedSubtask, lookup=this.availabilityForDecision(), reassessment=false):
    Pick<SubtaskInfo,'ladder'|'capabilityPick'|'routing'> | undefined {
    const trial=this.evidenceTrials.get(job)
    if (!trial) return
    const previous=trial.executors.get(task.key)
    const check:SubtaskInfo={...task,id:job.id+'-'+task.key,status:'waiting',ladder:[],attempts:[]}
    const decision=trial.router.route({role:'executor',task},{
      availability:this.availability?.list(),allowOverage:this.settings.get().avoidClaudeOverage===false,
      previousEvidenceFloor:reassessment ? previous?.floor ?? undefined : undefined,
      allowed:r=>{
        const actual=roleChoice(this,this.settings,job,check,r,'executor',false,undefined,undefined,lookup).ref
        return !!actual && refKey(actual)===refKey(r)
      }
    })
    // If a revised plan has no qualified executor, retain the previous approved plan and its ranks.
    if (!reassessment || decision.ladder.length) trial.executors.set(task.key,decision)
    const evidence=decision.eligible[0]?.evidence
    return {ladder:decision.ladder,routing:{source:evidence==='local' ? 'local' : evidence==='public' || evidence==='combined' ? 'benchmark' : 'strategy',
      samples:0,version:decision.evidenceVersion}}
  }

  evidenceAttempt(job:JobInfo, task:SubtaskInfo) {
    const decision=this.evidenceTrials.get(job)?.executors.get(task.key)
    if (!decision) return
    const ranks=new Map(decision.eligible.map(c=>[refKey(c.ref),c.rank]))
    // The scheduling ladder uses comparable evidence ranks. Identity, billing and authorization
    // still resolve against the unmodified live catalog in roleChoice and runOptions.
    const catalog=Object.fromEntries(Object.entries(this.options()).map(([agent,opts])=>[agent,opts.map(o=>{
      const rank=ranks.get(refKey({agent,model:o.id}))
      return rank == null ? o : {...o,level:CONNECTION_LEVELS[5][rank-1]}
    })]))
    return {catalog,decision}
  }

  options() {
    return this.registry?.options() ?? initialModelOptions
  }

  dispatchOptions() {
    return this.registry?.dispatchOptions() ?? initialModelOptions
  }

  canDispatch(ref: ModelRef) { return dispatchEligible(this.dispatchOptions(), ref) }

  checkDispatch(ref: ModelRef) {
    if (!this.canDispatch(ref)) throw new UnavailableError(this.modelLabel(ref) + ' 未参与自动派单，请到「模型设置」开启或重新选择模型。')
  }

  hasInspectTools(agent: string, needs: readonly InspectTool[]) {
    if (!needs.length) return true
    const connection = this.registry?.get(agent)
    const tools = inspectTools(this.registry ? connection?.protocol : stockProtocol(agent),connection)
    return needs.every(tool => tools.includes(tool))
  }

  inspectBlockReason(task: PlannedSubtask, agent: string) {
    const needs = requiredInspectTools(task)
    if (!this.hasInspectTools(agent,needs)) return inspectToolError(needs)
  }

  knownModel(ref?: ModelRef): boolean {
    const options = this.options()
    return typeof ref?.agent === 'string' && typeof ref.model === 'string' &&
      Object.hasOwn(options, ref.agent) && options[ref.agent].some(m => m.id === ref.model)
  }

  protocol(ref: ModelRef): ConnectionProtocol | undefined {
    return this.registry?.get(ref.agent)?.protocol ?? stockProtocol(ref.agent)
  }

  manualGrant(ref:ModelRef, flexible=false) {
    return captureManualGrant(ref,this.options()[ref.agent] ?? [],this.registry?.get(ref.agent),flexible)
  }

  captainGrant(ref: ModelRef): ManualGrant {
    return {...this.manualGrant(ref),connectionRevision:this.registry?.authorizationRevision?.(ref.agent)}
  }

  resolveCaptain(job: JobInfo, grant: ManualGrant) {
    const {connection,optionId} = grant.selected
    const known = job.roleAuthorization?.models.find(m =>
      m.identity.connection === connection && m.identity.optionId === optionId)
    const saved = grant.connectionRevision ?? known?.connectionRevision
    if ((saved || job.dispatchSoul) && saved !== this.registry?.authorizationRevision?.(connection))
      throw new Error('队长连接已变化或缺少原授权记录，请重新选择队长。')
    return this.resolveManual(grant)
  }

  legacyManualGrant(ref:ModelRef) {
    // Only the shipped, immutable builtin catalog identifies these historical calls.
    const original = !this.registry && Object.hasOwn(initialModelOptions,ref.agent) && initialModelOptions[ref.agent].find(m=>m.id === ref.model)
    if (!original) throw new Error('旧会话未记录原模型身份与换档授权，请在追问栏重新选择后发送。')
    return captureManualGrant(ref,[original])
  }

  availabilityForDecision() { return this.availability?.availabilitySnapshot() ?? noLimits }

  resolveManual(grant:ManualGrant, lookup = this.availabilityForDecision()) {
    const agent = grant.selected.connection
    const ref = resolveManualGrant(grant,this.options()[agent] ?? [],this.registry?.get(agent))
    const limit = lookup(agent)
    if (limit) {
      const advice = limit.state === 'budget' ? '请调整「预算与额度」或切换连接。' : '保留原选择，等待恢复或主动重选。'
      throw new Error(unavailableReason(limit, this.registry?.get(agent)?.name) + '。' + advice)
    }
    return ref
  }

  savedLeaderGrant(job:JobInfo, ref:ModelRef):ManualGrant {
    const saved=job.roleAuthorization?.models.find(m=>m.identity.connection===ref.agent && m.identity.optionId===ref.model)
    return saved ? {connectionRevision:saved.connectionRevision,selected:{...saved.identity,rank:saved.rank,billing:saved.billing,prices:saved.prices}} : this.legacyManualGrant(ref)
  }

  modelLabel(ref: ModelRef) {
    const options = this.options()
    const opt = Object.hasOwn(options, ref.agent) && options[ref.agent].find(m => m.id === ref.model)
    const name = this.registry?.get(ref.agent)?.name ?? (ref.agent === 'claude' ? 'Claude' : ref.agent === 'codex' ? 'Codex' : ref.agent)
    return name + ' ' + (opt ? opt.label : ref.model)
  }

  unavailability(ref: ModelRef, lookup = this.availabilityForDecision()) {
    if (!this.knownModel(ref)) return this.modelLabel(ref) + ' 的连接或模型未启用'
    const row = lookup(ref.agent)
    return row ? unavailableReason(row, this.registry?.get(ref.agent)?.name) : undefined
  }

  get activeCaptainBounds() {
    const settings = this.settings.get()
    return { connection: captainConnection(settings), provider: captainProvider(settings) }
  }

  private checkConnection(job: JobInfo, ref: ModelRef) {
    // Legacy auto presets only bound the executor. Their explicitly authorized review pool
    // may include other providers. A new SOUL order or a switched turn freezes its bounds.
    const saved = job.mode==='auto' && !job.dispatchSoul ? job.strategy?.allowedConnection : conversationConnection(job)
    if (saved && saved !== ref.agent) throw new Error('本次任务仅允许连接 ' + saved)
    const current = job.dispatchSoul && this.activeCaptainBounds.connection
    if (current && current !== ref.agent) throw new Error('本次任务仅允许连接 ' + current)
  }

  checkManualSend(ref:ModelRef, job:JobInfo, lookup?: AvailabilityLookup) {
    if (job.mode === 'manual') {
      this.checkConnection(job, ref)
      const current = this.resolveManual(job.manualGrant ?? this.legacyManualGrant(job.manual!), lookup)
      if (current.agent !== ref.agent || current.model !== ref.model)
        throw new Error('执行前模型目录已变更，已保留原选择，请重新发送。')
    }
  }

  checkTarget(job: JobInfo, ref: ModelRef, explicit = false, streamId?: string) {
    if (!job.dispatchSoul) return this.checkConnection(job,ref)
    this.checkRetryModel(job,ref,false)
    const task = job.subtasks.find(t=>t.id===streamId)
    const grants = explicit && task ? [task.roleOverride,...Object.values(task.attempts.at(-1)?.reviewerOverrides ?? {})] : []
    const selected = [...grants,...job.roleAuthorization?.models ?? []].find(g=>g &&
      sameRef({agent:g.identity.connection,model:g.identity.optionId},ref))
    if (!selected || !matchesRoleTarget(this,selected,ref))
      throw new Error('派单模型、计费、端点或凭据已变化，请重新确认模型后再执行。')
  }

  async runOptions(ref: ModelRef, job: JobInfo, explicitDispatchChoice = false, streamId?: string) {
    this.checkTarget(job,ref,explicitDispatchChoice,streamId)
    this.checkManualSend(ref, job)
    if (job.mode === 'auto' && (job.dispatchSoul || !explicitDispatchChoice)) this.checkDispatch(ref)
    const allowed = job.strategy?.allowedProvider
    if (allowed && (this.options()[ref.agent]?.[0]?.provider ?? ref.agent) !== allowed) throw new Error('本次任务仅允许供应商 ' + allowed)
    const connection = this.registry?.get(ref.agent)
    if (this.registry && (!connection || !this.knownModel(ref))) throw new Error('请在模型连接中启用 ' + this.modelLabel(ref))
    // A substitute may be outside the planned ladder. Record its actual provider before accounting.
    if (job.dispatchSoul) this.rememberTargets(job,[ref])
    const apiKey = await this.registry?.executionKey(ref.agent)
    return { connection, apiKey, mcpServers:this.settings.get().mcpServers, attachments: await this.store.attachments.readAll(job) }
  }

  resolveSideQuestionModel(root: JobInfo, latest: JobInfo, requested?: ModelRef): ModelRef {
    const check = (ref: ModelRef) => {
      if (!this.knownModel(ref)) throw new Error('侧问模型无效，请选择已启用的模型')
      this.checkRetryModel(latest, ref, true)
      const support = permissionForCapabilities(getDriver(this.protocol(ref))?.capabilities, 'plan')
      if (support.execution === 'unsupported') throw new PermissionDeniedError(support.note)
      return { agent: ref.agent, model: ref.model }
    }
    if (requested !== undefined) {
      if (!requested || typeof requested !== 'object' || typeof requested.agent !== 'string' || typeof requested.model !== 'string') {
        throw new Error('侧问模型无效，请选择已启用的模型')
      }
      return check(requested)
    }
    const candidates: ModelRef[] = []
    const seen = new Set<string>()
    const add = (ref?: ModelRef) => {
      if (!ref?.agent || !ref.model) return
      const key = ref.agent + '\0' + ref.model
      if (seen.has(key)) return
      seen.add(key)
      candidates.push(ref)
    }
    add(root.conversationModel)
    add(latest.manual)
    add(latest.leader)
    add(latest.consensus?.synthRef)
    add(latest.strategy?.planner)
    try { add(this.settings.strategy(latest.strategyId).planner) } catch { /* ignore fallback strategy errors */ }
    for (const [agent, list] of Object.entries(this.options())) {
      for (const opt of list) add({ agent, model: opt.id })
    }
    let firstError: unknown
    for (const ref of candidates) {
      try { return check(ref) }
      catch (err) { firstError ??= err }
    }
    if (firstError instanceof Error) throw firstError
    throw new Error('当前没有可用的只读模型来回答侧问')
  }

  async ephemeralRunOptions(ref: ModelRef): Promise<Pick<AgentRunOptions, 'connection' | 'apiKey' | 'mcpServers'>> {
    const connection = this.registry?.get(ref.agent)
    if (this.registry && (!connection || !this.knownModel(ref))) throw new Error('请在模型连接中启用 ' + this.modelLabel(ref))
    const apiKey = await this.registry?.executionKey(ref.agent)
    return { connection, apiKey, mcpServers:this.settings.get().mcpServers }
  }

  snapshot(refs: ModelRef[]): ConnectionSnapshot | undefined {
    if (!this.registry) return
    const idsByConnection = new Map<string, Set<string>>()
    for (const ref of refs) {
      const ids = idsByConnection.get(ref.agent) ?? new Set<string>()
      ids.add(ref.model)
      idsByConnection.set(ref.agent, ids)
    }
    const result: ConnectionSnapshot = {}
    for (const [id, models] of idsByConnection) {
      const c = this.registry.get(id)
      if (c) result[id] = { name: c.name, provider: c.provider,
        models: Object.fromEntries(c.models.filter(m => models.has(m.id)).map(m => [m.id, m.label])) }
    }
    return result
  }

  rememberTargets(job: JobInfo, refs: ModelRef[]) {
    for (const [id,current] of Object.entries(this.snapshot(refs) ?? {})) {
      const saved = (job.connectionSnapshot ??= {})[id]
      job.connectionSnapshot[id] = {...current, models:{...saved?.models,...current.models}}
    }
  }

  checkRetryModel(job: JobInfo, ref: ModelRef, requireAvailable = true, lookup?: AvailabilityLookup) {
    const provider = this.options()[ref.agent]?.[0]?.provider ?? ref.agent
    const active = this.settings.get()
    this.checkConnection(job,ref)
    const current = job.dispatchSoul ? captainProvider(active) : active.activeStrategyId === PROVIDER_FIRST && active.providerOnly ? active.preferredProvider : undefined
    for (const allowed of [job.strategy?.allowedProvider, current]) {
      if (allowed && allowed !== provider) throw new Error((job.mode === 'consensus' ? '当前讨论' : '本次任务') + '仅允许供应商 ' + allowed)
    }
    if (requireAvailable) {
      const reason = this.unavailability(ref, lookup)
      if (reason) throw new Error(reason)
    }
  }

  checkFallbackModel(job: JobInfo, ref: ModelRef, lookup?: AvailabilityLookup) {
    const active = this.settings.get().activeStrategyId
    if (active?.startsWith('connection-') && active !== 'connection-' + ref.agent)
      throw new Error('低档备用不在当前锁定的连接内')
    this.checkRetryModel(job,ref,true,lookup)
  }

  /** Read-only planning and diagnostic calls must still respect current and saved dispatch locks. */
  authorizedReadLeader(job: JobInfo, lookup = this.availabilityForDecision()): ModelRef {
    const ref = this.leaderFor(job,undefined,lookup)
    for (const id of [job.strategy?.id,job.strategyId,job.dispatchSoul ? undefined : this.settings.get().activeStrategyId]) {
      if (id?.startsWith('connection-') && id!=='connection-'+ref.agent) throw new Error('只读主导不在授权连接内')
    }
    this.checkRetryModel(job,ref,true,lookup)
    if (!this.hasInspectTools(ref.agent,['workspace-read'])) throw new Error('主导连接无法只读查看工作区')
    return ref
  }

  leaderFor(job: JobInfo, role?: string, lookup = this.availabilityForDecision()): ModelRef {
    let leader = job.leader!
    if (job.mode === 'auto') {
      const grant=job.leaderGrant ?? this.savedLeaderGrant(job,leader)
      leader=job.parentId ? this.resolveManual(grant,lookup) : resolveManualGrant(grant,this.options()[leader.agent] ?? [],this.registry?.get(leader.agent))
      this.checkRetryModel(job,leader,false)
    }
    const blocked = job.mode === 'auto' && !this.canDispatch(leader) ? this.modelLabel(leader) + ' 未参与自动派单' : this.unavailability(leader,lookup)
    if (!blocked) return leader
    if (this.evidenceTrials.has(job)) throw new UnavailableError('证据旁跑的规划模型不可用：' + blocked,lookup(leader.agent))
    const strategy = job.strategy ?? this.settings.strategy(job.strategyId)
    const leadAlternates = AUTO_PRESET_IDS.includes(strategy.id) && !strategy.altReviewers ? strategy.ladders.design : []
    const fallbacks = [strategy.planner, ...leadAlternates, ...strategy.reviewers ?? [], ...Object.values(strategy.altReviewers ?? {}), strategy.reviewer]
    const replacement = fallbacks.find(r => {
      if (this.unavailability(r,lookup)) return false
      if (job.mode !== 'auto') return true
      if (!this.canDispatch(r)) return false
      try {
        const resolved=this.resolveManual(this.savedLeaderGrant(job,r),lookup)
        this.checkRetryModel(job,resolved,false)
        return resolved.agent===r.agent && resolved.model===r.model
      } catch { return false }
    })
    if (!replacement) throw new UnavailableError('主导模型暂不可用：' + blocked, lookup(leader.agent))
    if (role) this.store.push(job.id, { kind: 'phase', text: `${role}主导替换 · ${blocked} → ${this.modelLabel(replacement)}` })
    return replacement
  }

  providerOf(job: JobInfo, id: string) {
    return job.connectionSnapshot?.[id]?.provider ?? this.registry?.get(id)?.provider ?? this.options()[id]?.[0]?.provider ?? id
  }

  private seatChoice(attempt: Attempt, s: SubtaskInfo, job: JobInfo, slot: number, seats: (ModelRef | undefined)[],
    unavailable = this.availabilityForDecision(), exclude?: ReadonlySet<string>) {
    const mode = job.reviewMode ?? 'cross'
    const options = this.options()
    const usable = (r: ModelRef) => Object.hasOwn(options, r.agent) && options[r.agent].some(m => m.id === r.model) && !unavailable(r.agent)
    const old = attempt.reviewerOrigins?.[slot] ?? attempt.reviewers![slot]
    if (job.dispatchSoul) {
      const others=seats.flatMap((r,i)=> i!==slot && r ? [{ref:r,grant:attempt.reviewerOverrides?.[i]}] : [])
      const saved=job.roleAuthorization?.models ?? []
      const grantFor = (ref: ModelRef) => saved.find(m=>m.identity.connection===ref.agent && m.identity.optionId===ref.model)
      const origin = grantFor(old)
      // A cheaper seat selected for this attempt narrows the original budget, including after restart.
      const current = grantFor(attempt.reviewers![slot])
      const override = attempt.reviewerOverrides?.[slot]
      const candidates = override ? [{agent:override.identity.connection,model:override.identity.optionId}] :
        [attempt.reviewers![slot],...saved.map(m=>({agent:m.identity.connection,model:m.identity.optionId}))].filter(candidate=>{
          const grant = grantFor(candidate)
          if (!grant || !origin || !current || !seatBillingAllowed(origin,grant) || !seatBillingAllowed(current,grant)) return false
          return !job.appliedPlan || !!s.reviewers?.some(r=>refKey(r)===refKey(candidate))
        })
      const ref=candidates.find(r=> !exclude?.has(r.agent+'\0'+r.model) &&
        canTakeSeat(this,job,attempt.ref,r,others,unavailable,s,override,old,candidates))
      return {old,replacement:{ref,reason:'需要独立且可用的验收员'}}
    }
    const eligible = (r: ModelRef) => usable(r) && !exclude?.has(r.agent + '\0' + r.model) &&
      (!this.evidenceTrials.has(job) || refKey(r)===refKey(old)) &&
      !seats.some((other, i) => i !== slot && other && (other.agent === r.agent && other.model === r.model ||
        mode === 'dual' && this.providerOf(job, other.agent) === this.providerOf(job, r.agent)))
    return { old, replacement: roleChoice(this, this.settings, job, s, old, 'reviewer', true, attempt.reviewerOverrides?.[slot], eligible, unavailable, attempt.ref) }
  }

  resolveReviewerSeat(attempt: Attempt, s: SubtaskInfo, job: JobInfo, slot: number, seats: (ModelRef | undefined)[],
    unavailable = this.availabilityForDecision(), exclude?: ReadonlySet<string>): ModelRef | undefined {
    const { replacement } = this.seatChoice(attempt, s, job, slot, seats, unavailable, exclude)
    if (!replacement.ref) return undefined
    try { this.checkRetryModel(job, replacement.ref, true, unavailable) } catch { return undefined }
    return replacement.ref
  }

  availableReviewers(attempt: Attempt, s: SubtaskInfo, strategy: Strategy, job: JobInfo, unavailable = this.availabilityForDecision()) {
    const ref = attempt.ref
    const band = bandFor(s.type, s.difficulty)
    const mode = job.reviewMode ?? 'cross'
    const provider = (id: string) => this.providerOf(job, id)
    const options = this.options()
    const usable = (r: ModelRef) => Object.hasOwn(options, r.agent) && options[r.agent].some(m => m.id === r.model) && !unavailable(r.agent)
    if (attempt.reviewers?.length) {
      const seats: (ModelRef | undefined)[] = attempt.reviewers.map(r => attempt.reviews?.some(v => v.ref.agent===r.agent && v.ref.model===r.model && !v.error) ? r : undefined)
      const resolved=seats.map((done,slot) => {
        if (done) return done
        const { old, replacement } = this.seatChoice(attempt, s, job, slot, seats, unavailable)
        if (!replacement.ref) throw new UnavailableError('没有符合空席资格的候补验收员 · '+(replacement.reason ?? this.modelLabel(old)),unavailable(old.agent))
        this.checkRetryModel(job,replacement.ref,true,unavailable)
        seats[slot]=replacement.ref
        return replacement.ref
      })
      attempt.reviewerOrigins ??= [...attempt.reviewers]
      return resolved
    }
    if (job.dispatchSoul) {
      const chosen = captainReviewers(this,job,s,ref)
      attempt.reviewerOrigins ??= chosen.map((current,i)=>s.reviewers?.[i] ?? current)
      return chosen
    }
    const resolve=(r:ModelRef)=>roleChoice(this,this.settings,job,s,r,'reviewer',false,undefined,undefined,unavailable,ref).ref
    const trial=this.evidenceTrials.get(job)
    let reviewStrategy=strategy
    let originalPool=[strategy.reviewer,...strategy.reviewers ?? [],...Object.values(strategy.altReviewers ?? {})]
    if (trial) {
      const pick=(excludeProviders?:ReadonlySet<string>)=>trial.router.route({role:'reviewer',task:s,reviewMode:mode,excludeProviders},{
        availability:this.availability?.list(),allowOverage:this.settings.get().avoidClaudeOverage===false,
        allowed:r=>usable(r) && this.hasInspectTools(r.agent,['workspace-read']) &&
          refKey(resolve(r) ?? {agent:'',model:''})===refKey(r)
      }).ladder[0]
      const first=pick()
      if (!first) throw new UnavailableError('证据旁跑没有合格的验收模型')
      const elevated=band==='hard'||band==='design'
      const other=elevated && mode==='cross' ? pick(new Set([provider(ref.agent)])) :
        elevated && mode==='dual' ? pick(new Set([provider(first.agent)])) : undefined
      originalPool=other && refKey(other)!==refKey(first) ? [first,other] : [first]
      reviewStrategy={...strategy,reviewer:first,reviewers:originalPool,altReviewers:undefined}
    }
    const roleMap=originalPool.flatMap(original=>{
      const target=resolve(original)
      return target ? [{original,target}] : []
    })
    const actual=(r:ModelRef)=>roleMap.find(({original})=>original.agent===r.agent && original.model===r.model)?.target ?? r
    const policy={...reviewStrategy,reviewer:actual(reviewStrategy.reviewer),reviewers:reviewStrategy.reviewers?.map(actual),
      altReviewers:reviewStrategy.altReviewers && Object.fromEntries(Object.entries(reviewStrategy.altReviewers).map(([k,r])=>[k,actual(r)]))}
    const refs = reviewersFor(ref, band, policy, mode, provider, r=>usable(r) && roleMap.some(({target})=>target.agent===r.agent && target.model===r.model))
    if (refs.length) attempt.reviewerOrigins=refs.map(r=>roleMap.find(({target})=>target.agent===r.agent && target.model===r.model)!.original)
    if (!refs.length) {
      const reason = this.unavailability(strategy.reviewer,unavailable) ??
        (!this.canDispatch(strategy.reviewer) ? this.modelLabel(strategy.reviewer) + ' 未参与自动派单' : '没有符合当前验收授权的模型')
      throw new UnavailableError('验收模型暂不可用：' + reason, unavailable(strategy.reviewer.agent))
    }
    const elevated = band === 'hard' || band === 'design'
    let message: string | undefined
    if (mode === 'dual' && elevated && refs.length < 2) message = '双审退化为单审（只有一家厂商可用）'
    else if (mode === 'cross' && elevated && provider(ref.agent) === provider(refs[0].agent)) message = '交叉审查退化为同厂单审'
    else if (!usable(strategy.reviewer)) message = '验收员替换'
    if (message) this.store.push(s.id, { kind: 'phase', text: message + ' · ' + this.modelLabel(refs[0]) })
    return refs
  }

  async callModel<T extends { ok: boolean; error?: string; failure?: ModelFailure; usage?: Usage }>(ref: ModelRef, stream: string, signal: AbortSignal,
    invoke: (options: ObservedCall) => Promise<T>) {
    return this.invokeObserved(ref, signal, invoke, event => this.store.push(stream, event))
  }

  /** Like callModel, observes quota/auth limits and billing without writing anything to JobStore. */
  async callEphemeral<T extends { ok: boolean; error?: string; failure?: ModelFailure; usage?: Usage }>(ref: ModelRef, signal: AbortSignal,
    invoke: (options: ObservedCall) => Promise<T>) {
    return this.invokeObserved(ref, signal, invoke)
  }

  private async invokeObserved<T extends { ok: boolean; error?: string; failure?: ModelFailure; usage?: Usage }>(ref: ModelRef, signal: AbortSignal,
    invoke: (options: ObservedCall) => Promise<T>,
    sink?: (event: AgentEvent) => void) {
    const connection = this.registry?.get(ref.agent)
    const protocol = connection?.protocol ?? stockProtocol(ref.agent)
    const billing = billingKind(connection ?? (protocol && {protocol}))
    const stop = new AbortController()
    const quotaOwner = this.availability?.captureOwner(ref.agent)
    let blockedBy: ModelFailure | undefined
    let reported: ModelFailure | undefined
    const observe = (failure: ModelFailure) => {
      if (!blockedBy && this.availability?.observeError(ref.agent, failure, quotaOwner)) blockedBy = failure
    }
    let cliError: string | undefined
    const result = await invoke({ budget: this.availability?.budgetFor(ref.agent), signal: AbortSignal.any([signal, stop.signal]), onEvent: (event, failure) => {
      if (event.kind === 'limit') {
        event = { ...event, agent: ref.agent }
        const accepted = this.availability?.observe(event, quotaOwner)
        const block = accepted && (event.status === 'rejected' || event.overage) && this.availability?.unavailable(ref.agent)
        if (block) blockedBy = {kind:'quota', message:unavailableReason(block, this.registry?.get(ref.agent)?.name)}
      } else if (event.kind === 'error') {
        cliError = event.message
        if (failure) { reported = failure; observe(failure) }
      }
      if (blockedBy && !stop.signal.aborted) stop.abort(new ModelError(blockedBy.kind,blockedBy.message,blockedBy.status,blockedBy.retryAfter))
      sink?.(event)
    } })
    const error = result.error ?? cliError
    const failure = result.failure ?? reported ?? (error ? classifyFailure(error) : undefined)
    if (failure && failure !== reported && (!result.ok || cliError)) observe(failure)
    if (!result.ok && failure && !signal.aborted && !blockedBy) this.health.observe(ref,failure)
    const usage: Usage = {...result.usage, billing}
    return { ...result, usage, ok: result.ok && !blockedBy, failure:blockedBy ?? (!result.ok ? failure : undefined),
      error:blockedBy?.message ?? error, quota:blockedBy?.kind === 'quota' || undefined }
  }

  readModel<T>(job: JobInfo, ref: ModelRef, prompt: string, schema: object, cwd: string, streamId: string, signal: AbortSignal,
    snapshot?: Pick<AgentRunOptions,'connection'|'apiKey'|'attachments'>, beforeSend?:(lookup: AvailabilityLookup)=>void,
    requiredTools?: readonly InspectTool[], explicitDispatchChoice = false, systemPrompt?: string) {
    return this.callModel(ref, streamId, signal, async opts => {
      const options = snapshot ?? await this.runOptions(ref,job,explicitDispatchChoice,streamId)
      opts.signal.throwIfAborted()
      const driver = getDriver(options.connection?.protocol ?? this.protocol(ref))
      const support = permissionForCapabilities(driver?.capabilities,'plan')
      if (support.execution === 'unsupported') throw new PermissionDeniedError(support.note)
      const lookup = this.availabilityForDecision()
      const blocked = lookup(ref.agent)
      if (blocked) throw new UnavailableError(unavailableReason(blocked, this.registry?.get(ref.agent)?.name), blocked)
      if (requiredTools?.length && !this.hasInspectTools(ref.agent,requiredTools)) throw new Error(inspectToolError(requiredTools))
      const call = { ...ref, ...options, mcpServers:this.settings.get().mcpServers, prompt, schema, cwd, permissionMode:'plan' as const, ...opts,
        ...(job.dispatchSoul && job.permissionMode !== 'ask' && {fastCliExit:true}),
        ...(systemPrompt && {systemPrompt}),
        ...(requiredTools?.length && {requiredInspectTools:requiredTools}) }
      if (job.mode==='auto' && streamId===job.id) {
        const current=this.leaderFor(job,undefined,lookup)
        if (current.agent!==ref.agent || current.model!==ref.model) throw new Error('发送前主导已变更，请重新选择后继续')
      }
      this.checkTarget(job,ref,explicitDispatchChoice,streamId)
      this.checkManualSend(ref,job,lookup)
      beforeSend?.(lookup)
      if (job.mode === 'auto' && (job.dispatchSoul || !explicitDispatchChoice)) this.checkDispatch(ref)
      if (job.mode === 'consensus' && driver?.capabilities.readOnly === 'snapshot-approval' && job.consensus?.snapshotCommit && this.approvals) {
        const discussion = job.consensus
        return runDiscussionReader<T>(call, job.id, streamId, job.consensus.snapshotCommit, this.approvals, {
          record: usage => {
            const partial = {...usage, billing:billingKind(options.connection)}
            const participant = discussion.opinions.find(o=>o.streamId===streamId)
            if (participant) participant.usage = partial
            else discussion.synthUsage = partial
            this.store.save(job)
          },
          beforeSend: () => {
            const blocked = this.availability?.unavailable(ref.agent)
            if (blocked) throw new UnavailableError(unavailableReason(blocked, this.registry?.get(ref.agent)?.name),blocked)
          }
        })
      }
      const result=await runStructured<T>(call)
      if (!job.dispatchSoul || result.ok || !result.invalidWire || opts.signal.aborted) return result
      // A schema mismatch gets one short repair request, never an execution retry.
      try {
        const latest=this.availabilityForDecision()
        this.checkTarget(job,ref,explicitDispatchChoice,streamId)
        this.checkRetryModel(job,ref,true,latest)
        this.checkDispatch(ref)
        if (streamId === job.id && refKey(this.leaderFor(job,undefined,latest)) !== refKey(ref)) throw new Error('修正格式前队长已变化')
        if (requiredTools?.length && !this.hasInspectTools(ref.agent,requiredTools)) throw new Error(inspectToolError(requiredTools))
        beforeSend?.(latest)
        const fixed=await runStructured<T>({...call,attachments:undefined,systemPrompt:undefined,mcpServers:[],
          prompt:'RETRY_WIRE_ONLY 仅修正下列数据的 JSON 格式以符合 schema。禁止重新调查、调用工具、添加事实或更改结论。\n'+result.invalidWire})
        return {...fixed,usage:sumUsage([result.usage,fixed.usage])}
      } catch (error) {
        // The first response has already been billed. Return it even when authorization changes before the repair.
        const message = error instanceof Error ? error.message : String(error)
        return {...result,error:message,failure:classifyFailure(message)}
      }
    })
  }
}

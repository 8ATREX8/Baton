import { releaseTurnBackground } from './jobs/turnBackground'
import { captainStrategy } from './jobs/captain'
import { conversationConnection, effectiveDispatchSoul, savedDispatchBounds } from '../shared/dispatchSoul'
import { randomBytes } from 'node:crypto'
import { ApprovalBroker } from './core/approvalBroker'
import { beginLatency, measureLatency } from './jobs/turnLatency'
import type { BatonDatabase } from './storage/database'
import { isPermissionMode, type ApplyPlanResult, type PermissionMode } from '../shared/permissionMode'
import type { AttachmentInput, ConversationDigest, ConversationMemory, ConversationMemoryPatch, FollowUpExtras, JobInfo, MergeRequestOptions, MergeResult, ModelRef, Opinion, OpinionFollowUp, QueueMode, RetrySubtaskRequest, RunRequest, SideQuestionRequest, SideQuestionResult, Strategy, SubtaskFallbacks, SubtaskInfo, TaskEvent, TurnExtras, TurnSetup } from '../shared/types'
import { WebSearchService, type WebSearchKeyReader } from './core/webSearch'
import { isRepoContextMode, type RepoContextRequest } from '../shared/repoContext'
import { supportedChatWebSearch } from '../shared/protocolCapabilities'
import { managedRepoContextWorktree, RepoContextReader } from './core/repoContext'
import type { WorkbenchScope } from '../shared/workbench'
import type { RepoGitDiffSection, RepoGitStashOptions, RepoGitStatus } from '../shared/repoGit'
import { deliversFiles, isDeliverable, isPdfBytes, isPdfFile, PDF_PREVIEW_BYTES, type ConversationFileRef } from '../shared/conversationFiles'
import { FileReadLimitError } from './core/fileReadLimit'
import { MEDIA_PREVIEW_BYTES, type MediaBytes } from '../shared/media'
import { verifyCheckout, verifyWorkbench } from './jobs/workbenchReview'
import { EDIT_CHECK_CHANGED, editCheckPlan, expireEditCheck } from './jobs/editCheckSettings'
import { needsWorkbenchReview, canMerge, effectivePermission, inheritedPermission, isInspectionJob, isPartialDelivery, isReadOnlyChat } from '../shared/jobs'
import { bandFor, PROVIDER_FIRST } from '../shared/dispatchPresets'
import { MEMORY_BRIEF_SCHEMA, reviewersFor } from './core/router'
import { makeTitle } from '../shared/titles'
import { fallbackChoices, retainedDraft } from '../shared/fallbackRetry'
import { interruptedFallback } from '../shared/attemptSelection'
import { manualApprovalCandidate, pendingInspectionSnapshot, pendingReviewEvidence, workbenchApprovals } from '../shared/acceptance'
import { routingHistory } from './core/routingHistory'
import type { EvidenceTrialFactory } from './core/evidenceRoute'
import type { CapabilityRoutes } from '../shared/capabilities'
import { formatProjectRulesForPrompt } from './projectRules'
import type { SettingsStore } from './settings'
import type { ConnectionRegistry } from './connections'
import type { AvailabilityStore } from './core/quota'
import { MODEL_OPTIONS, runAgent, runStructured } from './core/agents'
import * as wt from './core/worktree'
import { planProjectMerge, projectCheckFailure, projectLockKey, projectMergeError, resolveProjectRoot } from './core/projectMerge'
import { popRepoStash, readRepoGitDiff, readRepoGitStatus, stageRepoPaths, stashRepoChanges, unstageRepoPaths } from './core/repoGit'
import { approvedFinalCheck, checkFinalVersion, resolveEffectiveFinalCheckMode, sameMergeVersion } from './jobs/finalCheck'
import type { GoalAction } from '../shared/goal'
import { CHAT_GOAL_SCOPE_BLOCKED, chatGoalHasScopeWarnings, chatGoalOutcome, chatGoalProgress, goalQuota, goalRepair, matchesGoalSettings, resumeGoalState, startGoal } from './jobs/goals'
import { projectCandidate, mergedResult, mergeProjectJob } from './jobs/projectIntegration'
import { JobStateSaveError, JobStore } from './jobs/store'
import type { JobCursor } from '../shared/jobSync'
import { prepareAttachments } from './attachments'
import { continuedDiscussionPrompt, withFileMentionHint } from './prompts'
import { conversationTurns } from './jobs/conversationContext'
import { searchHistory } from './jobs/historySearch'
import { applyConversationMemoryPatch, buildMemoryDistillPrompt, deriveConversationMemory, formatConversationMemoryForPrompt, MEMORY_REFRESH_TIMEOUT_MS, parseDistilledMemory, validateConversationMemoryPatch, type RawDistilledMemory } from './jobs/conversationMemory'
import { buildConversationDigest, buildSideQuestionPrompt, sanitizeSideHistory, SIDE_QUESTION_MAX_CHARS, SIDE_QUESTION_TIMEOUT_MS } from './jobs/sideQuestion'
import { JobWorkspaces, checkoutSnapshot } from './jobs/workspaces'
import { JobModels } from './jobs/models'
import { captureRoles, replacementChoices, roleChoice } from './jobs/roleAuthorization'
import { errMsg, type JobContext } from './jobs/context'
import { activeJob, doneTask, downstreamCount, moveAttempt, moveJob, moveTask, reopenInspection, reopenWorkbench, reviewOutcome, schedule } from './jobs/state'
import { DispatchSlots } from './jobs/dispatchSlots'
import { cleanClosedJob, recoverJob } from './jobs/recovery'
import { planJob } from './jobs/planner'
import { reassessAfterInspection } from './jobs/reassessment'
import { replyToChat } from './jobs/manualChat'
import { runSubtask, type FallbackGrant, type SlotAdmission } from './jobs/attempts'
import { retryStart, sameExecutor } from './jobs/nextRung'
import { discuss, DISCUSSION_INTERRUPTED, finalReview, finishInspection, type DiscussionRetry } from './jobs/readOnly'

const legacySnapshot = Object.fromEntries(Object.entries({claude:['Claude','anthropic'],codex:['Codex','openai']}).map(([id, [name,provider]]) => [id, {
  name, provider, models: Object.fromEntries(MODEL_OPTIONS[id].map(m => [m.id, m.label]))
}]))

function makeId(): string {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(2, 14) // yyMMddHHmmss
  return `${stamp}-${randomBytes(6).toString('hex')}`
}
const conversationOf = (job: JobInfo) => job.conversationId ?? job.id
/** Every model a dispatch rule may call on. */
const strategyRoles = (s: Strategy): ModelRef[] => [s.planner, s.reviewer, ...(s.reviewers ?? []),
  ...Object.values(s.altReviewers ?? {}), ...Object.values(s.ladders).flat()]
/** Largest delivered file the files panel opens or saves. */
export const CONVERSATION_FILE_BYTES = 25 * 1024 * 1024

function turnPermission(mode: unknown, discussion: boolean): PermissionMode {
  if (mode !== undefined && !isPermissionMode(mode)) throw new Error('无效的权限模式')
  if (discussion && mode !== undefined && mode !== 'plan') throw new Error('讨论投票始终只读')
  return discussion ? 'plan' : mode ?? 'auto'
}

const isQueueMode = (v: unknown): v is QueueMode => v === 'auto' || v === 'manual'

function directChat(mode: JobInfo['mode'], requested: unknown) {
  if (requested !== undefined && (typeof requested !== 'boolean' || (requested && mode !== 'manual')))
    throw new Error('只有手动指定支持单模型聊天')
  return requested === true || undefined
}

export class JobManager {
  // The offline evidence comparison harness replays the original policy.
  protected useCaptain() { return !this.createEvidenceTrial }

  private store: JobStore
  private trees: JobWorkspaces
  private models: JobModels
  private readonly repoContext = new RepoContextReader()
  private ctx: JobContext
  private taskRuns = new Set<string>() // Includes queued continuations, which hold no capacity.
  private dispatchSlots: DispatchSlots
  private fallbackGrants = new Map<string, FallbackGrant>()
  private maintenance = new Map<string, Promise<void>>()
  readonly recovered: Promise<void>
  private closing = new Set<string>()
  private finalCheckStop = new AbortController()
  private projectLocks = new Map<string, Promise<unknown>>()
  private deleting = new Set<string>() // conversations being removed
  private aborts = new Map<string, AbortController>() // per job
  private finalizing = new Set<string>()
  private readOnlyCalls = new Map<string, Promise<void>>()
  private sideQuestions = new Map<string, AbortController>()
  private sideQuestionRuns = new Set<Promise<unknown>>()
  private memoryRefreshes = new Map<string, AbortController>()
  private memoryRefreshRuns = new Set<Promise<unknown>>()
  private promotedQueuedJob = new Map<string, string>() // conversationId -> queued jobId authorized to run next
  private shuttingDown = false

  constructor(dataDir: string, private settings: SettingsStore, emitEvent: (e: TaskEvent) => void,
    emitJob: (job: JobInfo) => void, availability?: AvailabilityStore, registry?: ConnectionRegistry,
    private scoreRoutes?: (strategy: Strategy, agents?: string[]) => Promise<CapabilityRoutes>,
    readonly approvals = new ApprovalBroker(), database?: BatonDatabase | import('./jobs/store').LegacyJobFiles,
    sync?: { changed(): void; legacySubscribed(): boolean }, resumeOnRecovery = true, webSearchKey?: WebSearchKeyReader,
    private readonly createEvidenceTrial?: EvidenceTrialFactory) {
    this.store = new JobStore(dataDir, emitEvent, job => {
      if (!sync || sync.legacySubscribed()) emitJob(job)
      availability?.refresh()
    }, database, sync)
    this.trees = new JobWorkspaces(dataDir, this.store)
    this.models = new JobModels(settings, this.store, availability, registry, approvals)
    this.dispatchSlots = new DispatchSlots(() => settings.get().maxParallel, id => registry?.get(id)?.maxParallel)
    const approvalTimings = new Map<string, ReturnType<typeof beginLatency>>()
    approvals.audit = (request, event) => {
      const job = this.store.must(request.jobId)
      const label = event === 'pending' ? '权限审批' : event === 'allowed' ? '已允许' : '已拒绝'
      this.store.push(request.taskId, {kind:'phase',text:label + ' · ' + request.title + ' · ' + (request.command ?? request.path ?? request.toolName)})
      if (event === 'pending') {
        approvalTimings.set(request.id, beginLatency(this.store, request.taskId, 'approval-wait'))
        return
      }
      approvalTimings.get(request.id)?.end(event === 'denied' ? 'cancelled' : 'settled')
      approvalTimings.delete(request.id)
      const summary = job.permissionSummary ??= {allowed:0, denied:0}
      summary[event]++
      this.store.touch(job)
    }
    this.ctx = { settings, approvals, store: this.store, trees: this.trees, models: this.models,
      webSearch: new WebSearchService(() => settings.get().webSearch, webSearchKey),
      getRepoContext: (req, path) => this.repoContext.collect(req, () => this.managedContextTree(path)),
      finish: this.finish.bind(this), withConversation: this.withConversation.bind(this) }
    const interrupted: JobInfo[] = []
    for (const job of this.store.jobs.values()) {
      if (job.goal?.status === 'active') {
        job.goal.status = 'paused'
        job.goal.reason = 'Baton 已重启，继续前请核对目标与候选。'
        if (job.status === 'queued') moveJob(job, 'cancelled')
        interrupted.push(job)
      } else if (activeJob(job.status)) interrupted.push(job)
      try {
        const pending = recoverJob(this.ctx, job)
        if (pending) this.maintenance.set(job.id, pending.catch(err => {
          job.error = [job.error, '恢复工作树失败：' + errMsg(err)].filter(Boolean).join('\n')
        }).finally(() => { this.maintenance.delete(job.id); this.store.touch(job) }))
      } catch (err) {
        if (activeJob(job.status)) moveJob(job, 'failed')
        job.failureCode = 'interrupted'
        job.error = '无法核对保存的 Git 提交：' + errMsg(err)
        interrupted.push(job)
      }
    }
    if (database && 'writeJobs' in database) {
      if (this.store.jobs.size) this.store.save()
    } else if (interrupted.length) this.store.save(interrupted[0],interrupted.slice(1))
    this.store.todayAnthropicCost(Date.now())
    this.recovered = Promise.all(this.maintenance.values()).then(async () => {
      for (const job of interrupted) {
        if (job.goal?.kind !== 'chat' && job.chatWorkspace && job.status === 'review' && !job.chatWorkspace.supersededBy)
          await this.trees.checkpointChat(job)
      }
      if (resumeOnRecovery) this.resumeSavedQueues()
    })
  }

  resumeSavedQueues() {
    const queues = new Set([...this.store.jobs.values()].filter(j => j.status === 'queued').map(conversationOf))
    for (const id of queues) this.advance(id)
  }

  todayAnthropicCost(now: number) { return this.store.todayAnthropicCost(now) }
  flushStorage() { this.store.flush() }
  closeStorage() { this.store.close() }
  releaseIdleChatWorkspaces() { return this.trees.releaseIdleChats() }
  conversationKey(id: string) { return conversationOf(this.store.must(id)) }

  list(): JobInfo[] {
    return [...this.store.jobs.values()].sort((a, b) => b.createdAt - a.createdAt)
      .map(j => this.detail(j))
  }
  private detail(job: JobInfo) {
    const detail = structuredClone(this.models.registry && !job.connectionSnapshot ? {...job,connectionSnapshot:legacySnapshot} : job)
    expireEditCheck(this.ctx,detail)
    return detail
  }
  syncJobs(cursor?: JobCursor, selected?: string, hydrate?: boolean) {
    return this.store.changes.read(this.store.jobs, j => this.detail(j), cursor, selected, hydrate)
  }
  searchJobs(query: string): string[] { return searchHistory(this.store.jobs, query) }
  getEvents(id: string) { return this.store.getEvents(id) }
  getChatPreview(id: string) { return this.store.previews.get(id) }
  getStreamSummary(id: string) { return this.store.getStreamSummary(id) }
  readAttachment(id: string, attachmentId: string) {
    const job = this.store.must(id)
    if (this.deleting.has(conversationOf(job))) throw new Error('对话正在删除')
    return this.store.attachments.read(job, attachmentId)
  }

  /**
   * The name and bytes of one file listed in the conversation's files panel, looked up again from the turn
   * record so the window can only name files Baton already shows: a saved attachment, or a delivered file
   * in a dispatch round's changes.
   */
  async conversationFile(ref: ConversationFileRef, limit = CONVERSATION_FILE_BYTES,
    validateName?: (name: string) => void): Promise<{ name: string; data: Uint8Array }> {
    if (!ref || typeof ref !== 'object' || typeof ref.jobId !== 'string') throw new Error('文件引用无效')
    const job = this.store.must(ref.jobId)
    if (job.deletedAt !== undefined || this.deleting.has(conversationOf(job))) throw new Error('找不到这轮对话')
    if (ref.source === 'attachment' && typeof ref.id === 'string') {
      const attachment = job.attachments?.find(a => a.id === ref.id)
      if (!attachment) throw new Error('找不到这条消息的附件')
      validateName?.(attachment.name)
      return { name: attachment.name, data: new Uint8Array(await this.store.attachments.read(job, ref.id)) }
    }
    if (ref.source === 'output' && typeof ref.id === 'string') {
      const output = job.outputs?.find(o => o.id === ref.id)
      if (!output) throw new Error('找不到这个生成文件')
      validateName?.(output.name)
      return { name: output.name, data: await this.store.artifacts.read(job, ref.id, limit) }
    }
    if (ref.source !== 'workbench' || typeof ref.path !== 'string' || !deliversFiles(job) || !isDeliverable(ref.path))
      throw new Error('只能打开本轮交付的文件')
    const scope = { jobId: job.id, target: 'job' as const }
    const listed = job.changedFiles ?? (await this.trees.workbenchChanges(scope)).files
    if (!listed.some(f => f.path === ref.path && f.status !== 'D')) throw new Error('这个文件不在本轮的交付文件中')
    const name = ref.path.slice(ref.path.lastIndexOf('/') + 1)
    validateName?.(name)
    return { name, data: await this.trees.workbenchBytes(scope, ref.path, limit) }
  }

  /** PDF previews use the existing conversation file authorization and a smaller byte budget. */
  async readConversationPdf(ref: ConversationFileRef): Promise<MediaBytes> {
    const tooLarge = 'PDF 文件超过 16 MiB，请用系统默认应用打开或另存查看'
    const { data } = await this.conversationFile(ref, PDF_PREVIEW_BYTES, name => {
      if (!isPdfFile(name)) throw new Error('只能预览 PDF 文件')
    }).catch(error => {
      if (error instanceof FileReadLimitError) throw new Error(tooLarge)
      throw error
    })
    if (data.byteLength > PDF_PREVIEW_BYTES) throw new Error(tooLarge)
    if (!isPdfBytes(data)) throw new Error('文件内容与 PDF 格式不符，无法在应用内预览')
    return { mimeType: 'application/pdf', data }
  }

  /** A saved output's bytes for previews in the window, capped like other previews. */
  async readOutput(id: string, outputId: string): Promise<MediaBytes> {
    const job = this.store.must(id)
    if (this.deleting.has(conversationOf(job))) throw new Error('对话正在删除')
    const output = job.outputs?.find(o => o.id === outputId)
    if (!output) throw new Error('找不到这个生成文件')
    return { mimeType: output.mimeType, data: await this.store.artifacts.read(job, outputId, MEDIA_PREVIEW_BYTES) }
  }

  private turnExtras(source: TurnExtras, mode: JobInfo['mode'], repoPath: string, selected?: ModelRef): TurnExtras {
    const { webSearch, repoContext } = source
    if (webSearch !== undefined && webSearch !== 'off' && webSearch !== 'cached' && webSearch !== 'live')
      throw new Error('无效的聊天联网搜索模式')
    if (webSearch && webSearch !== 'off') {
      if (mode !== 'manual') throw new Error('只有单模型聊天可以开启联网搜索')
      const protocol = selected && this.models.protocol(selected)
      const connection = selected && this.models.registry?.get(selected.agent)
      if (!supportedChatWebSearch(protocol, connection).includes(webSearch))
        throw new Error('所选模型连接不支持「' + (webSearch === 'cached' ? '缓存' : '实时') + '」联网搜索，请关闭联网搜索或换用支持的连接。')
    }
    if (repoContext !== undefined && !isRepoContextMode(repoContext)) throw new Error('无效的仓库现场模式')
    const effective = repoContext ?? this.settings.repo(repoPath).defaultRepoContext
    return { ...(webSearch !== undefined && { webSearch }), ...(effective !== undefined && { repoContext: effective }) }
  }

  async run(req: RunRequest | RetrySubtaskRequest): Promise<JobInfo> {
    if ('retrySubtask' in req) {
      if ('permissionMode' in req || 'permissionMode' in req.retrySubtask) throw new Error('续接沿用原回合的权限')
      return this.retrySubtask(req.retrySubtask)
    }
    const manualChat = directChat(req.mode, req.manualChat)
    // A chat writes only when the caller asks for a mode explicitly; the window always sends one (自动 by default).
    const permissionMode = turnPermission(req.permissionMode === undefined && manualChat ? 'plan' : req.permissionMode, req.mode === 'consensus')
    if (!['auto','manual','consensus'].includes(req.mode)) throw new Error('无效的工作方式')
    const prompt = req.prompt.trim()
    const contents = prepareAttachments(req.attachments)
    if (!prompt && !contents.length) throw new Error('命令不能为空')
    if (!req.repoPath) throw new Error('请先选择项目文件夹')
    if (!(await wt.isGitRepo(req.repoPath))) throw new Error('所选文件夹不是 git 仓库')
    if (req.mode === 'manual' && !req.manual) throw new Error('手动模式需要选择模型')
    if (req.mode === 'manual' && !this.models.knownModel(req.manual)) throw new Error('手动模型无效，请选择已启用的模型')
    if (req.allowEffortFallback !== undefined && (req.mode !== 'manual' || typeof req.allowEffortFallback !== 'boolean'))
      throw new Error('只有手动任务可以明确授权调整推理强度')
    const extras = this.turnExtras(req, req.mode, req.repoPath, req.manual)
    const goal = startGoal(req.goal, req.mode, permissionMode, this.settings.repo(req.repoPath), prompt, manualChat)
    const manualGrant = req.mode === 'manual' ? this.models.manualGrant(req.manual!,req.allowEffortFallback) : undefined
    const active = this.settings.get()
    const restricted = active.activeStrategyId === PROVIDER_FIRST && active.providerOnly
    const soul = req.mode === 'auto' && this.useCaptain()
    const strategy = soul ? captainStrategy(this.models,active,req.leader) : structuredClone(this.settings.strategy(restricted ? PROVIDER_FIRST : req.strategyId, req.mode === 'auto'))
    if (req.deadlineAt !== undefined && (!Number.isSafeInteger(req.deadlineAt) || req.deadlineAt <= Date.now())) throw new Error('任务时限必须是未来的有效时间')
    const requestedId = req.strategyId === 'codex-first' ? PROVIDER_FIRST : req.strategyId
    if (!soul && req.mode !== 'manual' && requestedId && strategy.id !== requestedId) throw new Error('所选派单策略已不可用，请重新选择')
    // Only the isolated A/B harness supplies this factory; normal dispatch keeps the saved strategy.
    const now = Date.now()
    const trial = req.mode === 'auto' && this.createEvidenceTrial
      ? this.createEvidenceTrial(strategy,this.models.dispatchOptions(),routingHistory(this.store.jobs.values(),now),now)
      : undefined
    const trialPlan = trial && !req.leader && trial.route({role:'planner'},{
      allowed:r=>this.models.hasInspectTools(r.agent,['workspace-read']),availability:this.models.availability?.list(),
      allowOverage:active.avoidClaudeOverage===false
    })
    if (trialPlan && !trialPlan.ladder.length) throw new Error('证据旁跑没有合格的规划模型')
    const leader = req.mode === 'manual' ? undefined : req.leader ?? (trialPlan || undefined)?.ladder[0] ?? strategy.planner
    if (req.mode !== 'manual' && req.leader && !this.models.knownModel(req.leader)) throw new Error('主导模型无效，请选择列表中的模型')
    if (req.mode === 'auto' && leader) this.models.checkDispatch(leader)
    const participants = req.participants
    if (req.mode === 'consensus') this.checkParticipants(participants)

    if (strategy.allowedProvider) {
      const explicit = [leader, req.manual, ...(participants ?? [])].filter((r): r is ModelRef => !!r)
      if (explicit.some(r => (this.models.options()[r.agent]?.[0]?.provider ?? r.agent) !== strategy.allowedProvider))
        throw new Error('当前派单策略仅允许供应商 ' + strategy.allowedProvider)
    }
    const connectionSnapshot = this.models.snapshot(req.mode === 'manual' ? [req.manual!] : [
      leader!, ...(participants ?? []), strategy.planner, strategy.reviewer,
      ...(strategy.reviewers ?? []), ...Object.values(strategy.altReviewers ?? {}), ...Object.values(strategy.ladders).flat()
    ])
    const id = makeId()
    const admissionTiming = beginLatency(this.store, id, 'host-admission')
    const leaderGrant=req.mode==='auto' ? this.models.captainGrant(leader!) : undefined
    const roleAuthorization=req.mode==='auto' ? captureRoles(this.models,strategy) : undefined
    const integ = await wt.prepareWorktree(req.repoPath, id, this.trees.root)
    const snapshotCommit = req.mode === 'consensus' ? await wt.discussionRevision(integ.repoRoot, integ.baseBranch) : undefined
    await wt.addWorktree(integ.repoRoot, integ, snapshotCommit)
    const job: JobInfo = {
      id,
      conversationId: id,
      ...extras,
      ...(goal && { goal }),
      ...(req.mode==='auto' && {roleAuthorization,leaderGrant,deadlineAt:req.deadlineAt}),
      permissionMode,
      title: makeTitle(prompt || contents[0].name),
      prompt,
      repoPath: req.repoPath,
      mode: req.mode,
      manual: req.mode === 'manual' ? req.manual : undefined,
      manualChat,
      ...(manualChat && { chatPermissionApplied: true as const }),
      manualGrant,
      strategyId: leader ? strategy.id : undefined,
      ...(soul && {dispatchSoul:effectiveDispatchSoul(active)}),
      strategy,
      connectionSnapshot,
      leader,
      reviewMode: req.mode === 'auto' ? this.settings.get().reviewMode : undefined,
      consensus: req.mode === 'consensus' ? { snapshotCommit, opinions: participants!.map((ref, i) => ({
        ref, streamId: `${id}-p${i + 1}`, status: 'running'
      })) } : undefined,
      // A read-only chat answers straight away; a chat that may write runs as one task in its own worktree.
      status: req.mode === 'consensus' || (manualChat && permissionMode === 'plan') ? 'running' : 'planning',
      createdAt: Date.now(),
      ...integ,
      workbench: await checkoutSnapshot(integ.repoRoot, integ.branch, snapshotCommit),
      subtasks: []
    }
    if (trial) this.models.bindEvidenceTrial(job,trial)
    if (manualChat && job.workbench && !(goal?.kind === 'chat' && permissionMode === 'plan'))
      job.chatWorkspace = {id, base:job.workbench.base, start:job.workbench.base}
    this.aborts.set(id, new AbortController())
    try { this.store.add(job, contents) }
    catch (error) {
      this.aborts.delete(id)
      await wt.removeWorktree(integ.repoRoot, integ)
      throw error
    }
    admissionTiming.end()
    this.launch(job)
    return structuredClone(job)
  }

  private conversation(id: string) {
    const root = this.conversationRoot(id)
    if (root.archivedAt !== undefined) throw new Error('请先恢复已存档的对话')
    // Prefer createdAt so reordered queues keep the true last queued turn as parent,
    // while >= preserves Map insertion order for simultaneous sends within the same millisecond.
    const parent = [...this.store.jobs.values()]
      .filter(j => conversationOf(j) === root.id)
      .reduce((latest, j) => j.createdAt >= latest.createdAt ? j : latest)
    const active = this.settings.get()
    if (active.activeStrategyId === PROVIDER_FIRST && active.providerOnly && parent.strategy?.allowedProvider !== active.preferredProvider)
      throw new Error('此对话的旧策略与当前供应商限制不同，请新建对话以使用当前限制')
    return { root, parent }
  }

  private conversationRoot(id: string): JobInfo {
    const root = this.store.must(conversationOf(this.store.must(id)))
    if (root.deletedAt !== undefined || this.deleting.has(root.id)) throw new Error('对话已删除或正在删除')
    return root
  }

  private orderedTurns(conversationId: string): JobInfo[] {
    return [...this.store.jobs.values()]
      .filter(j => conversationOf(j) === conversationId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  }

  private hasLiveOrQueued(conversationId: string): boolean {
    for (const j of this.store.jobs.values()) {
      if (conversationOf(j) === conversationId && (activeJob(j.status) || j.status === 'queued')) return true
    }
    return false
  }

  private checkConversationModel(job: JobInfo, ref: ModelRef) {
    if (!this.models.knownModel(ref)) throw new Error('请选择已启用的模型及推理档位')
    if (job.mode === 'auto') this.models.checkDispatch(ref)
    this.models.checkRetryModel(job, ref, false)
  }

  private checkParticipants(refs?: ModelRef[]) {
    if (!Array.isArray(refs) || refs.length < 2 || refs.length > 3 || !refs.every(r => this.models.knownModel(r)) ||
        refs.some((ref, i) => refs.slice(0, i).some(other => sameExecutor(ref, other)))) {
      throw new Error('请选择 2–3 个互不相同的有效参与模型')
    }
  }

  updateConversationModel(id: string, ref: ModelRef, participants?: ModelRef[], allowEffortFallback?: boolean): JobInfo {
    const { root, parent } = this.conversation(id)
    if (allowEffortFallback !== undefined && (parent.mode !== 'manual' || typeof allowEffortFallback !== 'boolean'))
      throw new Error('只有手动任务可以明确授权调整推理强度')
    if (parent.mode === 'consensus') {
      if ([...this.store.jobs.values()].some(turn => conversationOf(turn) === root.id && (activeJob(turn.status) || turn.status === 'queued'))) {
        throw new Error('讨论结束后才能更换模型')
      }
      if (participants !== undefined) {
        this.checkParticipants(participants)
        for (const participant of participants) this.models.checkRetryModel(parent, participant, false)
      }
    } else if (participants !== undefined) throw new Error('只有讨论对话可以设置参与模型')
    this.checkConversationModel(parent, ref)
    const previous = root.conversationModel
    const previousParticipants = root.conversationParticipants
    const previousGrant = root.conversationManualGrant
    const previousLeader = root.conversationLeaderGrant
    if (parent.mode === 'manual') root.conversationManualGrant = this.models.manualGrant(ref,allowEffortFallback)
    if (parent.mode === 'auto') root.conversationLeaderGrant = this.models.captainGrant(ref)
    root.conversationModel = { agent: ref.agent, model: ref.model }
    if (participants) root.conversationParticipants = participants.map(({agent, model}) => ({agent, model}))
    this.store.touch(root, () => {
      root.conversationModel = previous
      root.conversationParticipants = previousParticipants
      root.conversationManualGrant = previousGrant
      root.conversationLeaderGrant = previousLeader
    })
    return structuredClone(root)
  }

  private provider(ref: ModelRef): string {
    return this.models.options()[ref.agent]?.[0]?.provider ?? ref.agent
  }

  /** A strategy chosen inside a conversation, held to the same rules run() applies to a new conversation. */
  private conversationStrategy(id: string, leader?: ModelRef): Strategy {
    const active = this.settings.get()
    const wanted = id === 'codex-first' ? PROVIDER_FIRST : id
    if (active.activeStrategyId === PROVIDER_FIRST && active.providerOnly && wanted !== PROVIDER_FIRST)
      throw new Error('已开启「仅使用此供应商」，对话只能使用供应商优先的派单规则')
    const strategy = structuredClone(this.settings.strategy(wanted))
    if (strategy.id !== wanted) throw new Error('所选派单策略已不可用，请重新选择')
    if (strategy.allowedProvider && leader && this.provider(leader) !== strategy.allowedProvider)
      throw new Error('对话里选的主导模型不属于「' + strategy.name + '」允许的供应商 ' + strategy.allowedProvider + '，请先换主导模型')
    return strategy
  }

  /** Later auto-mode messages in this conversation plan, dispatch and review with this strategy. */
  updateConversationStrategy(id: string, strategyId: string): JobInfo {
    if (typeof strategyId !== 'string' || !strategyId) throw new Error('请选择派单规则')
    const { root, parent } = this.conversation(id)
    if (parent.mode !== 'auto') throw new Error('只有自动派活的对话可以切换派单规则')
    const strategy = this.conversationStrategy(strategyId, root.conversationModel)
    const previous = root.conversationStrategyId
    const previousGrant = root.conversationStrategyPlannerGrant
    root.conversationStrategyPlannerGrant = this.models.captainGrant(strategy.planner)
    root.conversationStrategyId = strategy.id
    this.store.touch(root, () => { root.conversationStrategyId = previous; root.conversationStrategyPlannerGrant=previousGrant })
    return structuredClone(root)
  }

  updateConversationPermissionMode(id: string, mode: PermissionMode): JobInfo {
    const {root, parent} = this.conversation(id)
    if (!isPermissionMode(mode)) throw new Error('无效的权限模式')
    const previous = root.conversationPermissionMode
    // The newest turn decides: a conversation that switched from a discussion to 派单 can write again.
    root.conversationPermissionMode = turnPermission(mode, parent.mode === 'consensus')
    this.store.touch(root, () => { root.conversationPermissionMode = previous })
    return structuredClone(root)
  }

  followUp(id: string, message: string, attachments?: AttachmentInput[], permissionMode?: PermissionMode, manualChat?: boolean,
    setup?: TurnSetup, extras?: FollowUpExtras): JobInfo {
    const contents = prepareAttachments(attachments)
    if (typeof message !== 'string' || (!message.trim() && !contents.length)) throw new Error('请输入要发送的消息')
    const prompt = message.trim()
    if (setup !== undefined && (typeof setup !== 'object' || setup === null || Array.isArray(setup))) throw new Error('无效的工作方式')
    if (extras !== undefined && (!extras || typeof extras !== 'object' || Array.isArray(extras))) throw new Error('无效的回合选项')
    const turnOptions = { ...setup, ...extras }
    const { root, parent } = this.conversation(id)
    if (extras?.goal !== undefined && (this.hasLiveOrQueued(root.id) || this.orderedTurns(root.id).some(turn =>
      ['paused', 'blocked'].includes(turn.goal?.status ?? '') && !['merged', 'discarded'].includes(turn.status))))
      throw new Error('请先结束或取消当前对话的目标和排队任务')
    // Naming the way of working the conversation already uses changes nothing; the saved selection applies.
    if (setup && setup.mode !== parent.mode) return this.switchedTurn(root, parent, prompt, contents, permissionMode, manualChat, setup, turnOptions)
    const conversationId = root.id
    // A chat conversation stays a chat: an outdated caller cannot turn it into a development job. Being a
    // chat no longer means read-only; the turn's own permission decides that.
    const chat = directChat(parent.mode, manualChat) || parent.manualChat || undefined
    // Older single-model turns recorded 'auto' without a chat ever running with it, so a chat continuing
    // them starts read-only. A development follow-up keeps the permission its parent actually ran with.
    const inherited = chat ? inheritedPermission(parent) : effectivePermission(parent)
    const permission = turnPermission(permissionMode ?? root.conversationPermissionMode ?? inherited, parent.mode === 'consensus')
    if (permissionMode !== undefined && !isPermissionMode(permissionMode)) throw new Error('无效的权限模式')
    const manualGrant = parent.mode === 'manual' ? root.conversationManualGrant ??
      (root.conversationModel ? this.models.legacyManualGrant(root.conversationModel) :
        parent.manualGrant ?? this.models.legacyManualGrant(parent.manual!)) : undefined
    const selected = manualGrant ? this.models.resolveManual(manualGrant) : root.conversationModel
    if (selected && parent.mode !== 'auto') this.checkConversationModel(parent, selected)
    const resolvedExtras = this.turnExtras(turnOptions, parent.mode, parent.repoPath, selected ?? parent.manual)
    const goal = startGoal(extras?.goal, parent.mode, permission, this.settings.repo(parent.repoPath), prompt, chat)
    // An old job keeps its frozen policy. A new order always gets a current, checked roster.
    const soul = parent.mode==='auto' && this.useCaptain()
    const switched = !parent.dispatchSoul && parent.mode === 'auto' && root.conversationStrategyId && root.conversationStrategyId !== parent.strategyId
      ? this.conversationStrategy(root.conversationStrategyId, selected) : undefined
    const priorLeader = selected ?? switched?.planner ?? parent.leader ?? parent.strategy?.planner
    if (parent.mode==='auto' && !priorLeader) throw new Error('旧任务没有可核对的主导身份，请重新选择主导。')
    const leaderGrant = parent.mode === 'auto' && priorLeader ? root.conversationLeaderGrant ??
      (switched && !selected ? root.conversationStrategyPlannerGrant : !selected ? parent.leaderGrant : undefined) ??
      this.models.savedLeaderGrant(parent,priorLeader) : undefined
    const authorizedLeader=leaderGrant ? this.models.resolveCaptain(parent,leaderGrant) : priorLeader
    if (leaderGrant && authorizedLeader) this.checkConversationModel({...parent,strategy:switched ?? parent.strategy},authorizedLeader)
    if (soul && switched && !selected && !root.conversationStrategyPlannerGrant)
      throw new Error('无法确认旧对话上次选择的队长，请重新选择队长。')
    const captain = soul ? captainStrategy(this.models,this.settings.get(),authorizedLeader,switched ?? savedDispatchBounds(parent)) : undefined
    let connectionSnapshot = structuredClone(parent.connectionSnapshot)
    const roster = parent.mode === 'consensus' ? root.conversationParticipants : undefined
    if (roster) {
      this.checkParticipants(roster)
      for (const ref of roster) this.models.checkRetryModel(parent, ref, false)
    }
    const fresh = [selected, ...(roster ?? []), ...(switched ? strategyRoles(switched) : [])].filter((r): r is ModelRef => !!r)
    connectionSnapshot = this.withSnapshot(connectionSnapshot, fresh)
    const nextId = makeId()
    const job: JobInfo = {
      id: nextId, parentId: parent.id, conversationId, title: makeTitle(prompt || contents[0].name), prompt,
      ...resolvedExtras,
      ...(goal && { goal }),
      repoPath: parent.repoPath, repoRoot: parent.repoRoot, mode: parent.mode, strategyId: captain?.id ?? switched?.id ?? parent.strategyId,
      strategy: captain ?? switched ?? parent.strategy ?? this.settings.strategy(parent.strategyId, parent.mode === 'auto'),
      ...(captain && {dispatchSoul:effectiveDispatchSoul(this.settings.get())}),
      roleAuthorization:captain ? captureRoles(this.models,captain) : switched ? captureRoles(this.models,switched) : parent.roleAuthorization,
      manual: parent.mode === 'manual' ? selected ?? parent.manual : undefined,
      manualChat: chat,
      ...(chat && { chatPermissionApplied: true as const }),
      manualGrant,
      leader: parent.mode === 'manual' ? undefined : authorizedLeader, leaderGrant, reviewMode: captain ? this.settings.get().reviewMode : parent.reviewMode,
      // Capability routes belong to a strategy; the planner recomputes them for a new one.
      capabilityRoutes: switched || captain ? undefined : parent.capabilityRoutes,
      connectionSnapshot, permissionMode:permission, status: 'queued',
      consensus: parent.consensus ? { opinions: (roster ?? parent.consensus.opinions.map(o => o.ref)).map((ref, i) =>
        ({ ref: {...ref}, status: 'running', streamId: nextId + '-p' + (i + 1) })) } : undefined,
      createdAt: Math.max(Date.now(), parent.createdAt + 1), branch: '', baseBranch: '', worktreePath: '', subtasks: []
    }
    if (!job.leader && job.mode !== 'manual') job.leader = job.strategy!.planner
    const immediate = !this.hasLiveOrQueued(conversationId)
    this.store.add(job, contents)
    if (immediate) this.promotedQueuedJob.set(conversationId, job.id)
    queueMicrotask(() => this.advance(conversationId))
    return structuredClone(job)
  }

  getQueueMode(id: string): QueueMode {
    const root = this.conversationRoot(id)
    return root.conversationQueueMode === 'manual' ? 'manual' : 'auto'
  }

  setQueueMode(id: string, mode: QueueMode): JobInfo {
    if (!isQueueMode(mode)) throw new Error('无效的队列模式')
    const root = this.conversationRoot(id)
    const previous = root.conversationQueueMode
    root.conversationQueueMode = mode
    this.store.touch(root, () => { root.conversationQueueMode = previous })
    if (mode === 'auto') queueMicrotask(() => this.advance(root.id))
    return structuredClone(root)
  }

  updateQueuedJob(id: string, message: string): JobInfo {
    if (typeof message !== 'string') throw new Error('请输入要发送的消息')
    const job = this.store.must(id)
    this.conversationRoot(id)
    if (job.status !== 'queued') throw new Error('只能编辑排队中的消息')
    const prompt = message.trim()
    if (!prompt && !job.attachments?.length) throw new Error('消息内容不能为空')
    const prevPrompt = job.prompt, prevTitle = job.title
    job.prompt = prompt
    job.title = makeTitle(prompt || job.attachments![0].name)
    this.store.touch(job, () => {
      job.prompt = prevPrompt
      job.title = prevTitle
    })
    return structuredClone(job)
  }

  reorderQueuedJobs(id: string, orderedJobIds: string[]): JobInfo[] {
    const root = this.conversationRoot(id)
    if (!Array.isArray(orderedJobIds) || !orderedJobIds.every(item => typeof item === 'string'))
      throw new Error('排序列表无效')
    const turns = this.orderedTurns(root.id)
    const queued = turns.filter(j => j.status === 'queued')
    const byId = new Map(queued.map(j => [j.id, j]))
    if (orderedJobIds.length !== queued.length || new Set(orderedJobIds).size !== orderedJobIds.length ||
        orderedJobIds.some(jobId => !byId.has(jobId))) {
      throw new Error('排序列表必须包含当前对话全部排队中的消息')
    }
    if (queued.length <= 1) return queued.map(j => this.detail(j))
    const nonQueued = turns.filter(j => j.status !== 'queued')
    const anchor = nonQueued.at(-1) ?? root
    const floor = nonQueued.length ? Math.max(...nonQueued.map(j => j.createdAt)) + 1 : 1
    const existingSlots = queued.map(j => j.createdAt).sort((a, b) => a - b)
    const slots: number[] = []
    for (let i = 0; i < existingSlots.length; i++) {
      slots.push(i === 0 ? Math.max(existingSlots[0], floor) : Math.max(existingSlots[i], slots[i - 1] + 1))
    }
    const reordered = orderedJobIds.map(jobId => byId.get(jobId)!)
    const previous = reordered.map(j => ({ job: j, createdAt: j.createdAt, parentId: j.parentId }))
    for (let i = 0; i < reordered.length; i++) {
      reordered[i].createdAt = slots[i]
      reordered[i].parentId = i === 0 ? anchor.id : reordered[i - 1].id
    }
    this.store.touch(reordered[0], () => {
      for (const item of previous) {
        item.job.createdAt = item.createdAt
        item.job.parentId = item.parentId
      }
    }, reordered.slice(1))
    for (const item of reordered.slice(1)) this.store.notify(item, true)
    return reordered.map(j => this.detail(j))
  }

  sendQueuedNow(id: string): void {
    const job = this.store.must(id)
    const root = this.conversationRoot(id)
    if (job.status !== 'queued') throw new Error('只能立即发送排队中的消息')
    const turns = this.orderedTurns(root.id)
    const queued = turns.filter(j => j.status === 'queued')
    if (queued.length > 1 && queued[0].id !== job.id) {
      this.reorderQueuedJobs(root.id, [job.id, ...queued.filter(j => j.id !== job.id).map(j => j.id)])
    }
    this.promotedQueuedJob.set(root.id, job.id)
    const active = turns.filter(j => activeJob(j.status))
    if (active.length) {
      for (const running of active) this.cancel(running.id)
    } else {
      this.advance(root.id)
    }
  }

  /** Records the connections and models a turn starts with, on top of what the conversation recorded before. */
  private withSnapshot(snapshot: JobInfo['connectionSnapshot'], refs: ModelRef[]): JobInfo['connectionSnapshot'] {
    let result = structuredClone(snapshot)
    for (const [agent, current] of Object.entries(refs.length ? this.models.snapshot(refs) ?? {} : {})) {
      result ??= structuredClone(legacySnapshot)
      const previous = result[agent]
      result[agent] = { ...current, models: { ...previous?.models, ...current.models } }
    }
    return result
  }

  /**
   * A follow-up in another way of working: 聊天, 派单 or 讨论 after a turn of a different kind. It is held to the
   * checks run() applies to a new conversation. Its models become the conversation's selection, so later messages
   * in the same way of working continue with them; earlier turns keep what they ran with.
   */
  private switchedTurn(root: JobInfo, parent: JobInfo, prompt: string, contents: ReturnType<typeof prepareAttachments>,
    permissionMode: PermissionMode | undefined, manualChat: boolean | undefined, setup: TurnSetup, extras: FollowUpExtras): JobInfo {
    const mode = setup.mode
    if (!['auto', 'manual', 'consensus'].includes(mode)) throw new Error('无效的工作方式')
    // A queued message would run in the old way of working after the switch, or the switch would overtake it.
    if ([...this.store.jobs.values()].some(turn => conversationOf(turn) === root.id && (activeJob(turn.status) || turn.status === 'queued')))
      throw new Error('请等当前回合结束后再切换工作方式')
    const chat = directChat(mode, manualChat)
    const discussion = mode === 'consensus'
    if (permissionMode !== undefined && !isPermissionMode(permissionMode)) throw new Error('无效的权限模式')
    const permission = turnPermission(discussion ? permissionMode : permissionMode ?? root.conversationPermissionMode ?? (chat ? 'plan' : 'auto'), discussion)
    if (setup.allowEffortFallback !== undefined && (mode !== 'manual' || typeof setup.allowEffortFallback !== 'boolean'))
      throw new Error('只有手动任务可以明确授权调整推理强度')
    if (mode === 'manual' && !this.models.knownModel(setup.manual)) throw new Error('手动模型无效，请选择已启用的模型')
    const resolvedExtras = this.turnExtras(extras, mode, parent.repoPath, setup.manual)
    const goal = startGoal(extras.goal, mode, permission, this.settings.repo(parent.repoPath), prompt, chat)
    if (mode !== 'manual' && setup.manual !== undefined) throw new Error('只有聊天可以指定单个模型')
    if (mode === 'manual' && setup.leader !== undefined) throw new Error('聊天不需要主导模型')
    if (setup.leader !== undefined && !this.models.knownModel(setup.leader)) throw new Error('主导模型无效，请选择列表中的模型')
    if (mode !== 'auto' && setup.strategyId !== undefined) throw new Error('只有派单可以选择派单规则')
    if (!discussion && setup.participants !== undefined) throw new Error('只有讨论对话可以设置参与模型')
    if (discussion) this.checkParticipants(setup.participants)
    const active = this.settings.get()
    const restricted = active.activeStrategyId === PROVIDER_FIRST && active.providerOnly
    // 派单 takes the rule picked with the switch, else the one picked earlier in this conversation, else the
    // default. The other ways of working keep the rule the conversation ran with: it bounds their providers.
    const bounds = savedDispatchBounds(parent)
    const strategy = mode === 'auto'
      ? this.useCaptain() ? captainStrategy(this.models,active,setup.leader,bounds) : this.conversationStrategy(setup.strategyId ?? root.conversationStrategyId ?? this.settings.strategy(restricted ? PROVIDER_FIRST : undefined).id, setup.leader)
      : structuredClone(parent.strategy ?? this.settings.strategy(restricted ? PROVIDER_FIRST : parent.strategyId, false))
    if (mode !== 'auto' && conversationConnection(parent)) strategy.allowedConnection = conversationConnection(parent)
    const leader = mode === 'manual' ? undefined : setup.leader ?? strategy.planner
    const participants = discussion ? setup.participants!.map(({ agent, model }) => ({ agent, model })) : undefined
    const chosen = [setup.manual, leader, ...(participants ?? [])].filter((r): r is ModelRef => !!r)
    if (strategy.allowedProvider && chosen.some(r => this.provider(r) !== strategy.allowedProvider))
      throw new Error('当前派单策略仅允许供应商 ' + strategy.allowedProvider)
    const shape: JobInfo = { ...parent, mode, strategy, strategyId: strategy.id }
    for (const ref of chosen) this.checkConversationModel(shape, ref)
    const manualGrant = mode === 'manual' ? this.models.manualGrant(setup.manual!, setup.allowEffortFallback) : undefined
    const leaderGrant = mode === 'auto' ? this.models.captainGrant(leader!) : undefined
    const nextId = makeId()
    const job: JobInfo = {
      id: nextId, parentId: parent.id, conversationId: root.id, title: makeTitle(prompt || contents[0].name), prompt,
      ...resolvedExtras,
      ...(goal && { goal }),
      repoPath: parent.repoPath, repoRoot: parent.repoRoot, mode, permissionMode: permission,
      strategyId: leader ? strategy.id : undefined, strategy,
      ...(mode === 'auto' && this.useCaptain() && {dispatchSoul:effectiveDispatchSoul(active)}),
      ...(mode === 'auto' && { roleAuthorization: captureRoles(this.models, strategy), leaderGrant, reviewMode: active.reviewMode }),
      manual: mode === 'manual' ? { agent: setup.manual!.agent, model: setup.manual!.model } : undefined,
      manualChat: chat,
      ...(chat && { chatPermissionApplied: true as const }),
      manualGrant, leader,
      connectionSnapshot: this.withSnapshot(parent.connectionSnapshot, mode === 'manual' ? chosen : [...chosen, ...strategyRoles(strategy)]),
      consensus: participants ? { opinions: participants.map((ref, i) => ({ ref, status: 'running', streamId: nextId + '-p' + (i + 1) })) } : undefined,
      status: 'queued', createdAt: Math.max(Date.now(), parent.createdAt + 1), branch: '', baseBranch: '', worktreePath: '', subtasks: []
    }
    const fields = ['conversationModel', 'conversationManualGrant', 'conversationLeaderGrant', 'conversationParticipants',
      'conversationStrategyId', 'conversationStrategyPlannerGrant', 'conversationPermissionMode'] as const
    const previous = Object.fromEntries(fields.map(field => [field, root[field]])) as Pick<JobInfo, typeof fields[number]>
    const selected = setup.manual ?? leader
    root.conversationModel = selected && { agent: selected.agent, model: selected.model }
    root.conversationManualGrant = manualGrant
    root.conversationLeaderGrant = leaderGrant
    if (participants) root.conversationParticipants = participants.map(ref => ({ ...ref }))
    if (mode === 'auto') {
      root.conversationStrategyId = strategy.id
      root.conversationStrategyPlannerGrant = undefined
    }
    if (!discussion) root.conversationPermissionMode = permission
    try { this.store.add(job, contents, [root]) }
    catch (err) {
      Object.assign(root, previous)
      throw err
    }
    this.promotedQueuedJob.set(root.id, job.id)
    queueMicrotask(() => this.advance(root.id))
    return structuredClone(job)
  }

  async applyPlan(id: string, mode: PermissionMode, confirmedHead?: string): Promise<ApplyPlanResult> {
    if (!isPermissionMode(mode) || mode === 'plan') throw new Error('请选择执行权限')
    const source = this.store.must(id)
    const proposal = source.planProposal
    if (source.mode === 'consensus' || source.permissionMode !== 'plan' || source.status !== 'answered' ||
        !proposal?.baseCommit || !source.baseBranch || source.deletedAt) throw new Error('没有可执行的完整计划')
    const existing = () => proposal.executionJobId ? structuredClone(this.store.must(proposal.executionJobId)) : undefined
    const previous = existing()
    if (previous) return {job:previous}
    if (source.dispatchSoul && (!proposal.subtasks?.length || proposal.subtasks.some(s => s.type !== 'inspect' && !s.outcomes?.length)))
      throw new Error('计划缺少可执行的分项验收条件，请重新规划。')
    const repo = source.repoRoot ?? source.repoPath
    const contents = await this.store.attachments.readAll(source)
    const branch = await wt.checkoutBranch(repo)
    const head = await wt.discussionRevision(repo,branch)
    // No await between this second check and the shared checkpoint of all three records.
    const concurrent = existing()
    if (concurrent) return {job:concurrent}
    const {root, parent} = this.conversation(id)
    if ((branch !== source.baseBranch || head !== proposal.baseCommit) && confirmedHead !== head) return {changedHead:head}
    const manualGrant = source.mode === 'manual' ? root.conversationManualGrant ?? source.manualGrant ?? this.models.legacyManualGrant(source.manual!) : undefined
    const originalLeader=source.leader ?? source.strategy?.planner
    if (source.mode==='auto' && !originalLeader && !root.conversationLeaderGrant) throw new Error('原计划未记录主导身份，请重新选择主导。')
    const leaderGrant = source.mode==='auto' ? root.conversationLeaderGrant ?? source.leaderGrant ??
      this.models.savedLeaderGrant(source,originalLeader!) : undefined
    const model = leaderGrant ? this.models.resolveCaptain(source,leaderGrant) :
      manualGrant ? this.models.resolveManual(manualGrant) : source.leader
    if (model) this.checkConversationModel(source,model)
    const nextId = makeId()
    const prompt = ['请按以下已确认的完整计划执行。',proposal.summary,proposal.markdown,
      proposal.subtasks?.length ? JSON.stringify(proposal.subtasks,null,2) : ''].filter(Boolean).join('\n\n')
    const job: JobInfo = {
      id:nextId, conversationId:root.id, parentId:parent.id, title:makeTitle(proposal.summary), prompt,
      mode:source.mode, manual:source.mode === 'manual' ? model : undefined, manualGrant, leader:source.mode==='auto' ? model : source.leader,
      leaderGrant, roleAuthorization:source.roleAuthorization, deadlineAt:source.deadlineAt, strategyId:source.strategyId,
      dispatchSoul:source.dispatchSoul, repoContext:source.repoContext, strategy:source.strategy, reviewMode:source.reviewMode, connectionSnapshot:source.connectionSnapshot,
      capabilityRoutes:source.capabilityRoutes, repoPath:source.repoPath, repoRoot:repo, permissionMode:mode,
      appliedPlan:{sourceId:id,baseCommit:head,baseBranch:branch},
      status:'queued', createdAt:Math.max(Date.now(),parent.createdAt+1), branch:'',baseBranch:'',worktreePath:'',subtasks:[]
    }
    const priorMode = root.conversationPermissionMode
    const immediate = !this.hasLiveOrQueued(root.id)
    proposal.executionJobId = nextId
    root.conversationPermissionMode = mode
    try { this.store.add(job,contents ?? [],[source, root]) }
    catch (err) { delete proposal.executionJobId; root.conversationPermissionMode = priorMode; throw err }
    if (immediate) this.promotedQueuedJob.set(root.id, job.id)
    this.store.notify(source,true)
    if (root !== source) this.store.notify(root,true)
    queueMicrotask(() => this.advance(root.id))
    return {job:structuredClone(job)}
  }

  private advance(conversationId: string) {
    if (this.shuttingDown) return
    const turns = this.orderedTurns(conversationId)
    if (turns.some(j => activeJob(j.status) || (j.chatWorkspace && this.closing.has(j.id)))) return
    const queued = turns.filter(j => j.status === 'queued')
    if (!queued.length) {
      this.promotedQueuedJob.delete(conversationId)
      return
    }
    const promotedId = this.promotedQueuedJob.get(conversationId)
    let job: JobInfo | undefined
    if (promotedId) {
      this.promotedQueuedJob.delete(conversationId)
      job = queued.find(j => j.id === promotedId)
    }
    if (!job) {
      const root = this.store.jobs.get(conversationId)
      if (root?.conversationQueueMode === 'manual') return
      job = queued[0]
    }
    this.store.endQueueTiming(job.id)
    moveJob(job, 'planning')
    job.startedAt = Date.now()
    const controller = new AbortController()
    this.aborts.set(job.id, controller)
    void measureLatency(this.store, job.id, 'turn-workspace', () => this.openTurn(job, controller.signal), controller.signal)
  }

  private async openTurn(job: JobInfo, signal: AbortSignal) {
    try {
      this.store.touch(job)
      const source = job.consensus?.continuation && this.store.must(job.consensus.continuation.sourceId)
      // Read-only Goals own a disposable snapshot and resume against the same committed source.
      const readOnlyGoal = job.goal?.kind === 'chat' && isReadOnlyChat(job)
      const goalSnapshot = readOnlyGoal ? job.workbench?.base : undefined
      const info = await wt.prepareWorktree(job.repoRoot ?? job.repoPath, job.id, this.trees.root,
        source?.baseBranch || (goalSnapshot ? job.baseBranch : undefined))
      if (job.appliedPlan && (info.baseBranch !== job.appliedPlan.baseBranch ||
          await wt.checkoutHead(info.repoRoot) !== job.appliedPlan.baseCommit)) {
        const proposal = this.store.must(job.appliedPlan.sourceId).planProposal
        if (proposal?.executionJobId === job.id) {
          delete proposal.executionJobId
          this.store.touch(this.store.must(job.appliedPlan.sourceId))
        }
        throw new Error('排队期间项目基线已变化，请回到原计划重新确认')
      }
      if (signal.aborted) return this.finish(job, 'cancelled')
      if (!readOnlyGoal && await this.trees.reuseChat(job, info)) {
        if (signal.aborted) return this.finish(job,'cancelled')
        this.launch(job)
        return
      }
      Object.assign(job, info)
      if (job.consensus) job.consensus.snapshotCommit ??= await wt.discussionRevision(info.repoRoot, info.baseBranch, source?.startedAt ?? source?.createdAt)
      // Record the exact paths before Git materializes them. Recovery can discard
      // an interrupted checkout without repeating a turn or guessing its branch.
      this.store.save(job)
      await wt.addWorktree(info.repoRoot, info, job.appliedPlan?.baseCommit ?? job.consensus?.snapshotCommit ?? goalSnapshot)
      job.workbench = await checkoutSnapshot(info.repoRoot, info.branch, job.consensus?.snapshotCommit ?? goalSnapshot)
      if (job.manualChat && job.workbench && !readOnlyGoal)
        job.chatWorkspace = {id:job.id, base:job.workbench.base, start:job.workbench.base}
      if (signal.aborted) {
        await this.trees.removeJobWorkspace(job)
        return this.finish(job, 'cancelled')
      }
      this.launch(job)
    } catch (err) {
      job.error = errMsg(err)
      if (err instanceof JobStateSaveError) job.failureCode = 'state-save-failed'
      this.finish(job, 'failed')
    }
  }


  private launch(job: JobInfo, retry?: DiscussionRetry) {
    if (job.consensus || isReadOnlyChat(job)) {
      if (job.status !== 'running') {
        moveJob(job, 'running')
        this.store.touch(job)
      }
      const signal = this.aborts.get(job.id)!.signal
      const call = job.manualChat ? replyToChat(this.ctx, job, signal) : discuss(this.ctx, job, signal, retry)
      this.readOnlyCalls.set(job.id, call.finally(() => this.readOnlyCalls.delete(job.id)))
    } else {
      const signal = this.aborts.get(job.id)!.signal
      void measureLatency(this.store, job.id, 'plan', () => planJob(this.ctx, job, signal, this.scoreRoutes), signal).then(() => this.pump(job))
    }
  }

  async continueDiscussion(id: string): Promise<JobInfo> {
    const source = this.store.must(id)
    const info = source.consensus
    if (source.mode !== 'consensus' || !info || !['answered','failed','cancelled'].includes(source.status) ||
        !info.opinions.some(o => o.status === 'done')) throw new Error('请先等所选讨论结束并取得参与者答复')
    const contents = await this.store.attachments.readAll(source)
    // Recheck the conversation after attachment I/O; the first click reserves its turn synchronously below.
    const { root, parent } = this.conversation(id)
    const turns = [...this.store.jobs.values()].filter(j => conversationOf(j) === root.id)
    if (this.shuttingDown || source.deletedAt || source.status === 'discarded' ||
        turns.some(j => activeJob(j.status) || j.status === 'queued')) throw new Error('请等当前讨论结束后再继续')
    const leader = source.leader ?? info.synthRef
    if (!leader) throw new Error('找不到所选轮次的主导模型')
    for (const ref of [leader, ...info.opinions.map(o => o.ref)]) this.checkConversationModel(source, ref)
    const nextId = makeId()
    const sourceRound = turns.indexOf(source) + 1
    const job: JobInfo = {
      id: nextId, parentId: parent.id, conversationId: root.id, prompt: source.prompt, title: '继续讨论第 ' + sourceRound + ' 轮',
      mode: 'consensus', permissionMode: 'plan', leader, strategy: source.strategy, strategyId: source.strategyId,
      connectionSnapshot: source.connectionSnapshot, repoPath: source.repoPath, repoRoot: source.repoRoot,
      consensus: { snapshotCommit: info.snapshotCommit, continuation: { sourceId: id, sourceRound,
        answeredStreams: info.opinions.filter(o => o.status === 'done').map(o => o.streamId) },
        opinions: info.opinions.map((o, i) => ({ ref: o.ref, streamId: nextId + '-p' + (i + 1), status: 'running' })) },
      status: 'queued', createdAt: Math.max(Date.now(), parent.createdAt + 1), branch: '', baseBranch: '', worktreePath: '', subtasks: []
    }
    this.store.add(job, contents ?? [])
    this.promotedQueuedJob.set(root.id, job.id)
    queueMicrotask(() => this.advance(root.id))
    return structuredClone(job)
  }

  retryDiscussion(id: string, streamId?: string): JobInfo {
    const job = this.store.must(id)
    const info = job.consensus
    if (job.mode !== 'consensus' || !info || job.deletedAt || this.deleting.has(conversationOf(job)) || !['answered','failed','cancelled'].includes(job.status))
      throw new Error('只能在已结束的讨论中补答或重新汇总')
    if (this.shuttingDown || this.readOnlyCalls.has(id) || [...this.store.jobs.values()].some(j =>
      conversationOf(j) === conversationOf(job) && (activeJob(j.status) || j.status === 'queued')))
      throw new Error('此对话还有任务在运行或排队')
    if (!job.baseBranch) throw new Error('这轮讨论还未建立项目快照，请发起新讨论')
    let opinion: Opinion | undefined
    if (streamId !== undefined) {
      opinion = info.opinions.find(o => o.streamId === streamId)
      if (opinion?.status !== 'error') throw new Error('只能补答本轮讨论中失败的参与方')
      this.models.checkRetryModel(job, opinion.ref)
    } else if (!info.opinions.some(o => o.status === 'done') || (info.synthesis && !info.needsSynthesis)) {
      throw new Error('没有待汇总的新意见')
    }
    // Both calls must respect today's provider restriction as well as this job's original one.
    const leader = job.leader ?? info.synthRef ?? this.settings.strategy(job.strategyId).planner
    // A temporarily offline leader can still synthesize later from the saved new answer.
    this.models.checkRetryModel(job, leader, !opinion)
    if (opinion) {
      const {ref, streamId, startedAt, finishedAt, usage, quota} = opinion
      if (startedAt != null || usage || quota)
        (info.previousCalls ??= []).push({role:'opinion', ref, startedAt, finishedAt, usage, quota})
      const next: Opinion = {ref, streamId, status:'running'}
      info.opinions[info.opinions.indexOf(opinion)] = next
      opinion = next
    }
    info.retryStartedAt = Date.now()
    delete job.error
    delete job.finishedAt
    this.aborts.set(id, new AbortController())
    this.launch(job, {opinion, leader})
    return structuredClone(job)
  }

  private assertEditableDiscussion(id: string) {
    const job = this.store.must(id)
    const info = job.consensus
    if (job.mode !== 'consensus' || !info || job.deletedAt || this.deleting.has(conversationOf(job)) || !['answered','failed','cancelled'].includes(job.status))
      throw new Error('只能在已结束的讨论中进行此操作')
    if (this.shuttingDown || this.readOnlyCalls.has(id) || [...this.store.jobs.values()].some(j =>
      conversationOf(j) === conversationOf(job) && (activeJob(j.status) || j.status === 'queued')))
      throw new Error('此对话还有任务在运行或排队')
    if (!job.baseBranch) throw new Error('这轮讨论还未建立项目快照，请发起新讨论')
    return { job, info }
  }

  /** Sends a targeted read-only follow-up question to a single answered participant without re-running peers or synthesis. */
  askDiscussionParticipant(id: string, streamId: string, prompt: string): JobInfo {
    const { job, info } = this.assertEditableDiscussion(id)
    if (typeof streamId !== 'string' || !streamId) throw new Error('请选择要追问的参与模型')
    const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : ''
    if (!cleanPrompt) throw new Error('追问内容不能为空')
    if (Array.from(cleanPrompt).length > 4000) throw new Error('追问内容过长，请精简后再试')
    const opinion = info.opinions.find(o => o.streamId === streamId)
    if (!opinion) throw new Error('找不到指定的参与模型')
    if (opinion.status !== 'done') throw new Error('只能追问已完成作答的参与模型')
    this.models.checkRetryModel(job, opinion.ref, true)
    const leader = job.leader ?? info.synthRef ?? this.settings.strategy(job.strategyId).planner
    const entry: OpinionFollowUp = {
      id: `${opinion.streamId}-f${(opinion.followUps?.length ?? 0) + 1}`,
      prompt: cleanPrompt,
      status: 'running',
      startedAt: Date.now()
    }
    ;(opinion.followUps ??= []).push(entry)
    info.retryStartedAt = Date.now()
    delete job.error
    delete job.finishedAt
    this.aborts.set(id, new AbortController())
    this.launch(job, { leader, followUp: { opinion, entry } })
    return structuredClone(job)
  }

  /** Re-runs only the leader synthesis over the selected answered participant streamIds (defaults to all answered). */
  resynthesizeDiscussion(id: string, includedStreamIds?: string[]): JobInfo {
    const { job, info } = this.assertEditableDiscussion(id)
    const doneIds = info.opinions.filter(o => o.status === 'done').map(o => o.streamId)
    if (!doneIds.length) throw new Error('没有已作答的意见可供汇总')
    let selected: string[]
    if (includedStreamIds !== undefined) {
      if (!Array.isArray(includedStreamIds)) throw new Error('采纳意见列表格式无效')
      const wanted = new Set(includedStreamIds)
      for (const sid of wanted) {
        if (typeof sid !== 'string' || !doneIds.includes(sid)) throw new Error('只能勾选已作答的意见参与汇总')
      }
      selected = doneIds.filter(sid => wanted.has(sid))
      if (!selected.length) throw new Error('请至少勾选 1 份已作答的意见参与汇总')
    } else {
      selected = doneIds
    }
    const leader = job.leader ?? info.synthRef ?? this.settings.strategy(job.strategyId).planner
    this.models.checkRetryModel(job, leader, true)
    info.retryStartedAt = Date.now()
    delete job.error
    delete job.finishedAt
    this.aborts.set(id, new AbortController())
    this.launch(job, { leader, includedStreams: selected })
    return structuredClone(job)
  }


  private liveExecutorRetryOverride(task: SubtaskInfo): SubtaskInfo['roleOverride'] {
    const identity = task.roleOverride?.identity
    // A prior hand-picked model cannot be carried forward automatically after it leaves the pool.
    // The enabled-only model remains available for a new explicit confirmation in replacementChoices.
    return identity && this.models.canDispatch({agent:identity.connection,model:identity.optionId}) ? task.roleOverride : undefined
  }

  getSubtaskFallbacks(id: string, subtaskId: string, lookup = this.models.availabilityForDecision()): SubtaskFallbacks {
    const job = this.store.must(id)
    const task = job.subtasks.find(s => s.id === subtaskId)
    if (!task || job.deletedAt || job.mergeIntent || this.closing.has(id) || this.deleting.has(conversationOf(job)) ||
        !['failed','cancelled'].includes(job.status) || !['failed','cancelled'].includes(task.status)) return {choices:[]}
    const catalog = this.models.options()
    const draft = retainedDraft(task,catalog)
    const last = task.attempts.at(-1)
    const reviewing = job.mode === 'auto' && last?.phase === 'reviewing' && !interruptedFallback(last) && reviewOutcome(last) !== 'rejected'
    const strategy = job.mode === 'auto' ? job.strategy ?? this.settings.strategy(job.strategyId) : undefined
    const reviewSeats = reviewing ? (() => {
      if (job.dispatchSoul && (task.skipReview || job.reviewMode === 'off')) return []
      if (last.reviewers?.length) {
        return last.reviewers.map((current, seat) => ({ current, original: last.reviewerOrigins?.[seat] ?? current, seat }))
      }
      const intended = job.dispatchSoul ? task.reviewers ?? [] : strategy ? reviewersFor(last.ref, bandFor(task.type, task.difficulty), strategy, job.reviewMode ?? 'cross',
        agent => this.models.providerOf(job, agent), () => true) : []
      const base = intended.length ? intended : strategy ? [strategy.reviewer] : []
      return base.map((ref, seat) => ({ current: ref, original: ref, seat }))
    })() : []
    const signedSeats: (ModelRef | undefined)[] = reviewSeats.map(({ current }) =>
      last?.reviews?.some(v => sameExecutor(v.ref, current) && !v.error) ? current : undefined)
    const openReviewSeats = reviewSeats.filter(({ seat }) => !signedSeats[seat])
    const mode = job.reviewMode ?? 'cross'
    const seatEligible = (seat: number, seats: (ModelRef | undefined)[]) => (r: ModelRef) =>
      this.models.knownModel(r) && !lookup(r.agent) &&
      !seats.some((other, i) => i !== seat && other && (sameExecutor(other, r) ||
        !job.dispatchSoul && mode === 'dual' && this.models.providerOf(job, other.agent) === this.models.providerOf(job, r.agent)))

    let reselect:SubtaskFallbacks['reselect']
    const blockedReviewRefs: ModelRef[] = []
    if (reviewing) {
      const resolvedSeats = [...signedSeats]
      let firstOpen: { original: ModelRef; seat: number; resolved: ModelRef; autoReplaced?: boolean } | undefined
      for (const { original, current, seat } of openReviewSeats) {
        const decision = job.dispatchSoul ? {
          ref: this.models.resolveReviewerSeat(last.reviewers?.length ? last :
            {...last,reviewers:reviewSeats.map(entry=>entry.current)},task,job,seat,resolvedSeats,lookup),
          reason: '需要符合原定独立性和计费限制的验收员，候选已保留。'
        } : roleChoice(this.models, this.settings, job, task, original, 'reviewer', true,
          last.reviewerOverrides?.[seat], seatEligible(seat, resolvedSeats), lookup, last.ref)
        if (!decision.ref) {
          blockedReviewRefs.push(original)
          if (!sameExecutor(current, original)) blockedReviewRefs.push(current)
          if (!reselect) {
            const choices = replacementChoices(this.models, this.settings, job, last, original, 'reviewer', seat, lookup)
            reselect = { original, reason: decision.reason!, choices }
          }
          continue
        }
        resolvedSeats[seat] = decision.ref
        firstOpen ??= { original, seat, resolved: decision.ref, autoReplaced: job.dispatchSoul ? !sameExecutor(decision.ref,current) : decision.autoReplaced }
      }
      if (!reselect && last.candidateRevision && firstOpen) {
        const choices = replacementChoices(this.models, this.settings, job, last, firstOpen.original, 'reviewer', firstOpen.seat, lookup, firstOpen.resolved)
        if (choices.length) {
          const actionLabel = pendingReviewEvidence(last) ? '重新验证此版本' : '补验收'
          const reason = firstOpen.autoReplaced
            ? `点击「${actionLabel}」将自动改用 ${this.models.modelLabel(firstOpen.resolved)}，也可以手动指定其他模型。`
            : `可直接点击「${actionLabel}」，或换用其他模型完成本次验收。`
          reselect = { original: firstOpen.original, reason, choices, optional: true }
        }
      }
    } else if (job.mode==='auto' && !['checking','integrating'].includes(last?.phase ?? '')) {
      const executorOverride = this.liveExecutorRetryOverride(task)
      for (const [seat, original] of task.ladder.entries()) {
        const decision=roleChoice(this.models,this.settings,job,task,original,'executor',true,executorOverride,undefined,lookup)
        if (decision.ref) continue
        const choices= replacementChoices(this.models,this.settings,job,last,original,'executor',seat,lookup)
          .filter(choice=>!this.models.inspectBlockReason(task,choice.target.identity.connection))
        reselect={original,reason:decision.reason!,choices}
        break
      }
    }

    const affected = reviewing ? blockedReviewRefs : last?.phase === 'reviewing' ? (last.reviewers ?? []).filter(ref =>
      !last.reviews?.some(vote => sameExecutor(ref,vote.ref) && !vote.error)) : task.ladder
    const untils = affected.map(ref => lookup(ref.agent)?.until)
    if (!reviewing && last?.unavailableUntil) untils.push(last.unavailableUntil)
    const deadlines = untils.filter((t): t is number => t !== undefined && t > Date.now())
    const blocked = last?.cause === 'quota' || last?.cause === 'environment' || last?.result === 'skipped' || last?.failureCode === 'review-call-failed' ||
      (draft && this.models.unavailability(draft.ref,lookup))
    const until = blocked && deadlines.length ? Math.min(...deadlines) : undefined
    const choices = fallbackChoices(job,task,catalog).filter(ref => {
      try { this.models.checkFallbackModel(job,ref,lookup); return true } catch { return false }
    })
    return {choices,expectedDraftSha:choices.length ? draft?.candidateRevision : undefined,until,...(reselect && {reselect})}
  }

  private async retrySubtask({jobId:id, subtaskId, fallbackRef, expectedDraftSha, reselect, recheckRevision}: RetrySubtaskRequest['retrySubtask'],
    goalResume = false) {
    await this.maintenance.get(id)
    const job = this.store.must(id)
    const task = job.subtasks.find(s => s.id === subtaskId)
    const inspection = task && pendingInspectionSnapshot(task)
    if (job.goal && !goalResume && ['paused', 'blocked'].includes(job.goal.status))
      throw new Error('请通过目标栏继续原目标，或另开回合。')
    if (goalResume && (!job.goal || !['paused', 'blocked'].includes(job.goal.status))) throw new Error('目标状态已变化')
    const repeatInspection = !!inspection && inspection === recheckRevision && ['failed','cancelled','review'].includes(job.status) &&
      !fallbackRef && !reselect && !expectedDraftSha
    if (!task || job.deletedAt || this.deleting.has(conversationOf(job)) || job.mode === 'consensus' || !job.worktreePath || this.closing.has(id) ||
        !(repeatInspection || (['failed','cancelled'].includes(job.status) && ['failed','cancelled'].includes(task.status))))
      throw new Error('只能续接已结束作业中未完成的子任务')
    if (job.mergeIntent) throw new Error('合并结果待核对，请先重试合并以确认主仓状态')
    if (this.shuttingDown || [...this.store.jobs.values()].some(j => conversationOf(j) === conversationOf(job) &&
        (activeJob(j.status) || j.status === 'queued' || this.closing.has(j.id)))) throw new Error('此对话还有任务在运行或排队')
    if (job.chatWorkspace && (job.chatWorkspace.closed || job.chatWorkspace.supersededBy ||
        await wt.checkoutHead(job.worktreePath) !== (goalResume && job.goal?.kind === 'chat' ? job.workbench?.head ?? job.chatWorkspace.start : job.chatWorkspace.start)))
      throw new Error('会话代码已被后续改动更新，请从最新聊天继续')
    if (!task.dependsOn.every(key => job.subtasks.some(s => s.key === key && s.status === 'passed'))) throw new Error('请先完成依赖的子任务')
    const last = task.attempts.at(-1)
    if (recheckRevision !== undefined && !repeatInspection && (!last || (last.phase !== 'checking' && !pendingReviewEvidence(last)) || !last.pinned || interruptedFallback(last) ||
        last.candidateRevision !== recheckRevision || fallbackRef || reselect || expectedDraftSha ||
        !wt.matchesDraftRef(job.repoRoot ?? job.repoPath, task.id, last.n, recheckRevision)))
      throw new Error('原候选已变化，请刷新后重新确认。')
    let grant: FallbackGrant | undefined
    let confirmed:typeof reselect
    const lookup = this.models.availabilityForDecision()
    const executorOverride = this.liveExecutorRetryOverride(task)
    const expiredPoolOverride = !!task.roleOverride && !executorOverride
    if (reselect) {
      if (fallbackRef || expectedDraftSha) throw new Error('仅能确认一个续接目标')
      confirmed=this.getSubtaskFallbacks(id,subtaskId,lookup).reselect?.choices.find(c => JSON.stringify(c)===JSON.stringify(reselect))
      if (!confirmed) throw new Error('候选或授权范围已变化，请重新选择')
    } else if (fallbackRef !== undefined || expectedDraftSha !== undefined) {
      if (!fallbackRef || !this.models.knownModel(fallbackRef)) throw new Error('低档备用模型无效或未启用')
      this.models.checkFallbackModel(job,fallbackRef,lookup)
      const options = this.getSubtaskFallbacks(id,subtaskId,lookup)
      const ref = options.choices.find(r => sameExecutor(r,fallbackRef))
      if (!ref) throw new Error('该低档备用当前不可用、违反策略锁或已用于此份草稿')
      const source = retainedDraft(task,this.models.options())
      if (!source || !expectedDraftSha || expectedDraftSha !== options.expectedDraftSha ||
          !wt.matchesDraftRef(job.repoRoot ?? job.repoPath,task.id,source.n,expectedDraftSha))
        throw new Error('原草稿 SHA 待重新核对，请刷新后再次确认低档备用')
      const samples = routingHistory(this.store.jobs.values(),Date.now()).find(row =>
        row.dimension === (task.capability ?? task.type) && row.band === bandFor(task.type,task.difficulty) && sameExecutor(row.ref,ref))?.samples ?? 0
      grant = {ref,source,sha:expectedDraftSha,samples}
    } else if (last?.phase === 'reviewing' && !interruptedFallback(last)) {
      if (!last.reviews?.some(r=>!r.error && !r.pass))
        this.models.availableReviewers(last,task,job.strategy ?? this.settings.strategy(job.strategyId),job,lookup)
    } else if (last?.phase !== 'integrating' && !(last?.phase === 'checking' && last.pinned && last.candidateRevision)) {
      for (const ref of task.ladder) this.models.checkRetryModel(job, ref, false)
      if (job.mode==='auto' && last?.phase!=='checking') {
        const decisions=task.ladder.map(ref=>roleChoice(this.models,this.settings,job,task,ref,'executor',true,
          executorOverride,undefined,lookup))
        const next=decisions[Math.min(retryStart(task),decisions.length-1)]
        if (next?.waitUntil) throw new Error(next.reason)
        if (!decisions.some(d=>d.ref)) throw new Error(decisions[0]?.reason ?? task.stopReason ?? '需要重新选择执行模型')
      }
    }
    const before = {status:job.status, error:job.error, finishedAt:job.finishedAt, failureCode:job.failureCode}
    const beforeTask = {status:task.status, stopReason:task.stopReason,roleOverride:task.roleOverride,resumedAt:task.resumedAt}
    const beforeGoal = job.goal
    const oldSeats=last?.reviewerOverrides
    const oldReviewers=last?.reviewers
    const oldOrigins=last?.reviewerOrigins
    if (confirmed?.role==='executor') task.roleOverride=confirmed.target
    else if (expiredPoolOverride) delete task.roleOverride
    if (confirmed?.role==='reviewer' && last) {
      if (!last.reviewers?.length) {
        const strategy=job.strategy ?? this.settings.strategy(job.strategyId)
        const intended=job.dispatchSoul ? task.reviewers ?? [] : reviewersFor(last.ref,bandFor(task.type,task.difficulty),strategy,job.reviewMode ?? 'cross',
          agent=>this.models.providerOf(job,agent),()=>true)
        const base=intended.length ? intended : [confirmed.original]
        last.reviewers=[...base]
        last.reviewerOrigins=[...base]
      }
      last.reviewerOverrides={...oldSeats,[confirmed.seat]:confirmed.target}
    }
    task.resumedAt=Date.now()
    const blocked = job.subtasks.filter(s => s.status === 'blocked' || (goalResume && s !== task && s.status === 'cancelled'))
      .map(task => ({task, status:task.status}))
    if (goalResume && beforeGoal) job.goal = resumeGoalState(beforeGoal)
    if (repeatInspection) reopenInspection(job,task,inspection!)
    else moveTask(task, 'waiting')
    delete task.stopReason
    for (const row of blocked) moveTask(row.task, 'waiting')
    delete job.error
    delete job.finishedAt
    delete job.failureCode
    moveJob(job, 'running')
    this.store.touch(job, function restoreRetrySnapshot() {
      Object.assign(job,before)
      Object.assign(task,beforeTask)
      if (last) {
        last.reviewerOverrides=oldSeats
        last.reviewers=oldReviewers
        last.reviewerOrigins=oldOrigins
      }
      for (const row of blocked) moveTask(row.task, row.status)
      job.goal = beforeGoal
    })
    this.aborts.set(id, new AbortController())
    if (grant) this.fallbackGrants.set(task.id,grant)
    this.pump(job)
    return structuredClone(job)
  }

  async approveSubtask(id: string, subtaskId: string, expectedRevision: string): Promise<JobInfo> {
    if (typeof id !== 'string' || typeof subtaskId !== 'string' || typeof expectedRevision !== 'string' || !expectedRevision.trim())
      throw new Error('人工放行参数无效')
    await this.maintenance.get(id)
    const job = this.store.must(id)
    const task = job.subtasks.find(s => s.id === subtaskId)
    if (!task || job.deletedAt || this.deleting.has(conversationOf(job)) || job.mode === 'consensus' ||
        job.permissionMode === 'plan' || !job.worktreePath || this.closing.has(id) ||
        !['failed', 'cancelled'].includes(job.status) || !['failed', 'cancelled'].includes(task.status))
      throw new Error('只能对已结束作业中未完成的子任务执行人工放行')
    if (job.mergeIntent) throw new Error('合并结果待核对，请先重试合并以确认主仓状态')
    if (this.shuttingDown || [...this.store.jobs.values()].some(j => conversationOf(j) === conversationOf(job) &&
        (activeJob(j.status) || j.status === 'queued')))
      throw new Error('此对话还有任务在运行或排队')
    if (!task.dependsOn.every(key => job.subtasks.some(s => s.key === key && s.status === 'passed')))
      throw new Error('请先完成依赖的子任务')
    const last = task.attempts.at(-1)
    if (!last || last.phase !== 'reviewing' || !last.pinned || !last.candidateRevision || interruptedFallback(last))
      throw new Error('当前候选不处于可人工放行的待验收状态')
    if (reviewOutcome(last) === 'rejected' || last.failureCode === 'review-rejected')
      throw new Error('该候选存在代码缺陷退回，不可人工放行集成')
    if (last.candidateRevision !== expectedRevision || !wt.matchesDraftRef(job.repoRoot ?? job.repoPath, task.id, last.n, expectedRevision))
      throw new Error('原候选已变化，请刷新后重新确认。')
    const eligible = manualApprovalCandidate(job, task)
    if (!eligible || eligible.revision !== expectedRevision)
      throw new Error('仅支持 0 条代码缺陷退回且仅卡在待验证或环境受限的候选人工放行')
    const before = { status: job.status, error: job.error, finishedAt: job.finishedAt, failureCode: job.failureCode }
    const beforeTask = { status: task.status, stopReason: task.stopReason, resumedAt: task.resumedAt }
    const oldPhase = last.phase
    const oldManualApproval = last.manualApproval
    const blocked = job.subtasks.filter(s => s.status === 'blocked')
    last.manualApproval = { approvedAt: Date.now(), revision: expectedRevision, pendingItems: eligible.pendingItems }
    moveAttempt(last, 'integrating')
    task.resumedAt = Date.now()
    moveTask(task, 'waiting')
    delete task.stopReason
    for (const s of blocked) moveTask(s, 'waiting')
    delete job.error
    delete job.finishedAt
    delete job.failureCode
    moveJob(job, 'running')
    this.store.touch(job, function restoreApproveSnapshot() {
      Object.assign(job, before)
      Object.assign(task, beforeTask)
      last.phase = oldPhase
      last.manualApproval = oldManualApproval
      for (const s of blocked) moveTask(s, 'blocked')
    })
    this.store.push(task.id, {
      kind: 'phase',
      text: `人工认可代码并放行集成 · 候选 ${expectedRevision.slice(0, 8)}（待实机核对 ${eligible.pendingItems.length} 项）`
    })
    this.aborts.set(id, new AbortController())
    this.pump(job)
    return structuredClone(job)
  }

  async controlGoal(id: string, action: GoalAction): Promise<JobInfo> {
    if (!['status', 'pause', 'resume', 'cancel'].includes(action)) throw new Error('无效的目标操作')
    const root = this.conversationRoot(id)
    const job = this.orderedTurns(root.id).findLast(turn => !!turn.goal)
    if (!job?.goal) throw new Error('此对话没有 /goal 目标')
    if (action === 'status') return this.detail(job)
    if (root.archivedAt !== undefined) throw new Error('请先恢复已存档的对话')
    if (['merged', 'discarded'].includes(job.status) || ['verified', 'answered', 'cancelled'].includes(job.goal.status))
      throw new Error('此目标已结束')
    if (action === 'resume') return this.resumeGoal(job)
    if (action === 'pause' && job.goal.status !== 'active') throw new Error('只有运行中的目标可以暂停')
    const previous = job.goal
    if (this.closing.has(job.id)) throw new Error('目标候选正在合并或清理')
    job.goal = { ...previous, status: action === 'pause' ? 'paused' : 'cancelled',
      reason: action === 'pause' ? '已手动暂停，保留当前候选。' : '已取消目标，未删除候选。' }
    this.store.touch(job, () => { job.goal = previous })
    if (activeJob(job.status) || job.status === 'queued') this.cancel(job.id)
    return this.detail(job)
  }

  private async resumeGoal(job: JobInfo): Promise<JobInfo> {
    await this.maintenance.get(job.id)
    const goal = job.goal!
    const chatGoal = goal.kind === 'chat'
    const readOnlyGoal = chatGoal && isReadOnlyChat(job)
    const id = conversationOf(job)
    const ended = ['cancelled', 'failed', 'review'].includes(job.status) || (chatGoal && job.status === 'answered')
    if (!['paused', 'blocked'].includes(goal.status) || !ended ||
        this.deleting.has(id) || this.shuttingDown || this.closing.has(job.id) || this.hasLiveOrQueued(id))
      throw new Error('当前不能继续目标，请等待正在停止的步骤或处理排队任务。')
    const repo = this.settings.repo(job.repoPath)
    if ((!chatGoal || goal.command) && !matchesGoalSettings(goal, repo))
      throw new Error('目标的项目全量检查配置已变化。请恢复原设置，或取消后按新设置创建目标。')
    if (chatGoal && !readOnlyGoal && job.chatWorkspace) {
      if (chatGoalHasScopeWarnings(job)) throw new Error(CHAT_GOAL_SCOPE_BLOCKED)
      const lease = job.chatWorkspace
      const accepted = job.subtasks.findLast(task => task.attempts.at(-1)?.phase === 'integrated')?.attempts.at(-1)?.candidateRevision
      const head = job.worktreePath && await wt.checkoutHead(job.worktreePath)
      if (lease.closed || lease.supersededBy || (head && head !== (job.workbench?.head ?? lease.start)) ||
          (accepted && (!head || !await wt.commitContains(job.worktreePath, accepted, head))))
        throw new Error('会话代码已被后续改动更新，请从最新聊天继续')
    }
    if (job.goal !== goal || this.hasLiveOrQueued(id)) throw new Error('目标已变化，请刷新后继续。')
    const next = job.subtasks.find(task => ['failed', 'cancelled'].includes(task.status) &&
      task.dependsOn.every(key => job.subtasks.some(dep => dep.key === key && dep.status === 'passed')))
    if (job.subtasks.length && !job.subtasks.every(task => task.status === 'passed')) {
      if (!next) throw new Error('没有可以安全续接的子任务，请核对工作台和诊断。')
      return this.retrySubtask({ jobId: job.id, subtaskId: next.id }, true)
    }
    if (job.failureCode === 'missing-source' || job.mergeIntent)
      throw new Error('原项目或候选待核对，不能自动续跑。')
    if (needsWorkbenchReview(job))
      return this.startWorkbenchReview(job,job.workbench?.head ?? '',goal)
    const before = { goal, status: job.status, error: job.error, finishedAt: job.finishedAt, failureCode: job.failureCode }
    job.goal = resumeGoalState(goal)
    // An initially unconfigured writable chat may explicitly adopt a newly saved project check.
    // A check already captured at admission is never replaced silently.
    if (chatGoal && !readOnlyGoal && !goal.command && repo.finalCheckMode !== 'off' && repo.finalCheckCommand?.trim()) {
      job.goal.command = repo.finalCheckCommand.trim()
      job.goal.linkDeps = repo.linkNodeModules
    }
    delete job.error
    delete job.finishedAt
    delete job.failureCode
    // Only an explicit resume of a paused Goal can re-enter planning or verify a preserved review candidate.
    job.status = readOnlyGoal ? 'queued' : job.subtasks.length ? 'running' : job.workbench && job.worktreePath ? 'planning' : 'queued'
    this.store.touch(job, () => Object.assign(job, before))
    if (job.status === 'queued') {
      this.promotedQueuedJob.set(id, job.id)
      this.advance(id)
    } else {
      this.aborts.set(job.id, new AbortController())
      if (job.status === 'planning') this.launch(job)
      else if (chatGoal) {
        if (goal.checkpoint?.state === 'done' || job.subtasks.at(-1)?.attempts.at(-1)?.chatGoalProgress?.state === 'done')
          this.finishChatGoalRound(job)
        else this.queueChatGoalRound(job)
      }
      else if ((job.finalReview?.stale || job.finalReview?.verdict !== 'pass') && this.settings.get().finalReview) this.pump(job)
      else this.finish(job, 'review')
    }
    return this.detail(job)
  }

  cancel(id: string) {
    const job = this.store.must(id)
    this.approvals.clearJob(id)
    const convId = conversationOf(job)
    if (this.promotedQueuedJob.get(convId) === id) this.promotedQueuedJob.delete(convId)
    if (job.status === 'queued') {
      for (const opinion of job.consensus?.opinions ?? []) {
        opinion.status = 'error'
        opinion.error = '在开始前已取消'
      }
      this.finish(job, 'cancelled')
      return
    }
    this.aborts.get(id)?.abort()
    let changed = false
    for (const s of job.subtasks) {
      if (s.status === 'waiting') {
        this.fallbackGrants.delete(s.id)
        moveTask(s, 'cancelled')
        changed = true
      }
    }
    if (changed) this.store.touch(job)
    this.pump(job)
  }

  interruptDiscussions(): Promise<void> | undefined {
    this.shuttingDown = true
    this.finalCheckStop.abort()
    for (const controller of this.sideQuestions.values()) controller.abort()
    this.sideQuestions.clear()
    for (const controller of this.memoryRefreshes.values()) controller.abort()
    this.memoryRefreshes.clear()
    if (!this.readOnlyCalls.size && !this.sideQuestionRuns.size && !this.memoryRefreshRuns.size) return
    for (const id of this.readOnlyCalls.keys()) this.aborts.get(id)?.abort(DISCUSSION_INTERRUPTED)
    return Promise.allSettled([...this.readOnlyCalls.values(), ...this.sideQuestionRuns, ...this.memoryRefreshRuns]).then(() => {})
  }

  private manualRepliesFor(turns: readonly JobInfo[]): Map<string, string> {
    const replies = new Map<string, string>()
    for (const job of turns) {
      if (job.mode === 'manual' && job.subtasks[0] && !job.consensus?.synthesis &&
          !(job.answer ?? job.finalReview?.summary ?? job.planSummary)) {
        const last = this.store.getEvents(job.subtasks[0].id).findLast(e => e.event.kind === 'text')?.event
        if (last?.kind === 'text') replies.set(job.id, last.text)
      }
    }
    return replies
  }

  /**
   * Ephemeral read-only side question (/btw) that runs concurrently with active turns
   * without mutating JobInfo, SQLite storage, worktrees, or dispatch slots.
   */
  async askSideQuestion(req: SideQuestionRequest): Promise<SideQuestionResult> {
    if (!req || typeof req !== 'object') throw new Error('侧问请求参数无效')
    const requestId = typeof req.requestId === 'string' ? req.requestId.trim() : ''
    if (!requestId || requestId.length > 128) throw new Error('缺少有效的侧问请求 ID')
    if (typeof req.conversationId !== 'string' || !req.conversationId) throw new Error('缺少对话 ID')
    const question = typeof req.question === 'string' ? req.question.trim() : ''
    if (!question) throw new Error('侧问内容不能为空')
    if (Array.from(question).length > SIDE_QUESTION_MAX_CHARS) throw new Error('侧问内容过长，请精简后再试')
    const history = sanitizeSideHistory(req.history)
    if (this.shuttingDown) throw new Error('应用正在关闭，无法发起侧问')

    const root = this.conversationRoot(req.conversationId)
    const turns = this.orderedTurns(root.id)
    const latest = turns[turns.length - 1] ?? root
    const model = this.models.resolveSideQuestionModel(root, latest, req.model)
    const manualReplies = this.manualRepliesFor(turns)
    const memory = deriveConversationMemory(root, turns, manualReplies)
    const worktree = latest.worktreePath
    const repo = latest.repoRoot ?? latest.repoPath
    const revision = latest.consensus?.snapshotCommit ?? latest.workbench?.head ?? latest.workbench?.base
    const prompt = buildSideQuestionPrompt(turns, question, history, manualReplies, memory)

    const prior = this.sideQuestions.get(requestId)
    if (prior) prior.abort()
    const controller = new AbortController()
    this.sideQuestions.set(requestId, controller)
    const timeout = AbortSignal.timeout(SIDE_QUESTION_TIMEOUT_MS)
    const signal = AbortSignal.any([controller.signal, timeout])

    const run = (async (): Promise<SideQuestionResult> => {
      try {
        const rules = await formatProjectRulesForPrompt(worktree || (revision ? repo : ''), this.settings.repo(latest.repoPath).injectProjectRules,
          2000, worktree ? undefined : revision)
        const options = await this.models.ephemeralRunOptions(model)
        if (controller.signal.aborted) throw new Error('侧问已取消')
        if (timeout.aborted) throw new Error('侧问等待超时，请重试')
        let answer = ''
        const result = await this.models.callEphemeral(model, signal, stream => runAgent({
          ...options,
          ...model,
          cwd: repo,
          prompt: rules + prompt,
          budget: stream.budget,
          permissionMode: 'plan',
          readOnlyChat: true,
          saveImages: false,
          signal: stream.signal,
          onEvent(event, failure) {
            stream.onEvent(event, failure)
            if (event.kind === 'text') answer = event.text.trim()
          }
        }))
        if (controller.signal.aborted) throw new Error('侧问已取消')
        if (timeout.aborted) throw new Error('侧问等待超时，请重试')
        if (!result.ok) throw new Error(result.error || '侧问模型未能完成回答')
        if (!answer) throw new Error('侧问模型未返回回复正文')
        return { requestId, answer, model, ...(result.usage ? { usage: result.usage } : {}) }
      } finally {
        if (this.sideQuestions.get(requestId) === controller) this.sideQuestions.delete(requestId)
      }
    })()

    this.sideQuestionRuns.add(run)
    try { return await run }
    finally { this.sideQuestionRuns.delete(run) }
  }

  cancelSideQuestion(requestId: string): void {
    if (typeof requestId !== 'string' || !requestId.trim()) return
    const key = requestId.trim()
    const controller = this.sideQuestions.get(key)
    if (!controller) return
    this.sideQuestions.delete(key)
    controller.abort()
  }

  getConversationDigest(id: string): ConversationDigest {
    if (typeof id !== 'string' || !id) throw new Error('缺少对话 ID')
    const root = this.conversationRoot(id)
    const turns = this.orderedTurns(root.id)
    return buildConversationDigest(root, turns, this.manualRepliesFor(turns))
  }

  getConversationMemory(id: string): ConversationMemory {
    if (typeof id !== 'string' || !id) throw new Error('缺少对话 ID')
    const root = this.conversationRoot(id)
    const turns = this.orderedTurns(root.id)
    return structuredClone(deriveConversationMemory(root, turns, this.manualRepliesFor(turns)))
  }

  updateConversationMemory(id: string, patch: ConversationMemoryPatch): ConversationMemory {
    if (typeof id !== 'string' || !id) throw new Error('缺少对话 ID')
    const validated = validateConversationMemoryPatch(patch)
    const root = this.conversationRoot(id)
    const turns = this.orderedTurns(root.id)
    const previous = root.conversationMemory
    const { stored, effective } = applyConversationMemoryPatch(root, turns, validated, this.manualRepliesFor(turns))
    root.conversationMemory = stored
    this.store.touch(root, () => { root.conversationMemory = previous })
    return structuredClone(effective)
  }

  async refreshConversationMemory(id: string, model?: ModelRef): Promise<ConversationMemory> {
    if (typeof id !== 'string' || !id) throw new Error('缺少对话 ID')
    if (this.shuttingDown) throw new Error('应用正在关闭，无法整理记忆简报')
    const root = this.conversationRoot(id)
    const turns = this.orderedTurns(root.id)
    const latest = turns[turns.length - 1] ?? root
    const chosenModel = this.models.resolveSideQuestionModel(root, latest, model)
    const manualReplies = this.manualRepliesFor(turns)
    const existing = deriveConversationMemory(root, turns, manualReplies)
    const prompt = buildMemoryDistillPrompt(root, turns, existing, manualReplies)

    const prior = this.memoryRefreshes.get(root.id)
    if (prior) prior.abort()
    const controller = new AbortController()
    this.memoryRefreshes.set(root.id, controller)
    const timeout = AbortSignal.timeout(MEMORY_REFRESH_TIMEOUT_MS)
    const signal = AbortSignal.any([controller.signal, timeout])

    const run = (async (): Promise<ConversationMemory> => {
      try {
        const options = await this.models.ephemeralRunOptions(chosenModel)
        if (controller.signal.aborted) throw new Error('记忆简报整理已取消')
        if (timeout.aborted) throw new Error('记忆简报整理超时，请重试')
        const result = await this.models.callEphemeral(chosenModel, signal, stream => runStructured<RawDistilledMemory>({
          ...options,
          ...chosenModel,
          cwd: latest.repoRoot ?? latest.repoPath,
          prompt,
          schema: MEMORY_BRIEF_SCHEMA,
          budget: stream.budget,
          signal: stream.signal,
          onEvent: stream.onEvent
        }))
        if (controller.signal.aborted) throw new Error('记忆简报整理已取消')
        if (timeout.aborted) throw new Error('记忆简报整理超时，请重试')
        if (!result.ok) throw new Error(result.error || '记忆整理模型未能完成提炼')
        if (this.deleting.has(root.id) || root.deletedAt !== undefined) throw new Error('找不到这轮对话')

        const freshTurns = this.orderedTurns(root.id)
        const freshReplies = this.manualRepliesFor(freshTurns)
        const latestPinned = root.conversationMemory?.pinnedNotes ?? existing.pinnedNotes
        const next = parseDistilledMemory(
          result.value,
          root,
          freshTurns,
          { ...existing, pinnedNotes: latestPinned },
          chosenModel,
          result.usage,
          freshReplies
        )
        const previous = root.conversationMemory
        root.conversationMemory = next
        this.store.touch(root, () => { root.conversationMemory = previous })
        return structuredClone(next)
      } finally {
        if (this.memoryRefreshes.get(root.id) === controller) this.memoryRefreshes.delete(root.id)
      }
    })()

    this.memoryRefreshRuns.add(run)
    try { return await run }
    finally { this.memoryRefreshRuns.delete(run) }
  }


  getDiff(id: string) { return this.trees.getDiff(id) }
  writeRunReport(id: string) { return this.store.writeRunReport(id) }
  workbenchFiles(scope: WorkbenchScope, dir = '') { return this.trees.workbenchFiles(scope, dir) }
  workbenchRead(scope: WorkbenchScope, path: string) { return this.trees.workbenchRead(scope, path) }
  async recheckWorkbench(id: string, revision: string): Promise<JobInfo> {
    await this.maintenance.get(id)
    const job = this.store.must(id)
    if (job.goal && job.goal.status !== 'cancelled') throw new Error('请通过继续目标重新验证工作台版本。')
    return this.startWorkbenchReview(job,revision)
  }

  async approveWorkbench(id: string, revision: string): Promise<JobInfo> {
    await this.maintenance.get(id)
    return this.startWorkbenchReview(this.store.must(id),revision,undefined,true)
  }

  private startWorkbenchReview(job: JobInfo, revision: string, goal?: JobInfo['goal'], confirm = false) {
    return this.trees.withLock(job.id, async () => {
      const conversation = conversationOf(job)
      if (this.refreshEditCheck(job) && confirm) throw new Error(EDIT_CHECK_CHANGED)
      const approvals = confirm ? workbenchApprovals(job) : []
      if (confirm) {
        if (!approvals.length || revision !== job.workbench?.head || job.deletedAt || job.mergeIntent || job.discardPending)
          throw new Error('没有可以人工核对的当前版本，请先重新验证。')
        await verifyCheckout(job,revision)
        if (job.workbenchCheck?.settingsHash !== editCheckPlan(this.ctx,job).settingsHash)
          throw new Error(EDIT_CHECK_CHANGED)
      }
      if (!needsWorkbenchReview(job) || job.deletedAt || this.deleting.has(conversation) || this.shuttingDown ||
          this.closing.has(job.id) || job.mergeIntent || job.discardPending || this.hasLiveOrQueued(conversation) ||
          this.store.must(conversation).archivedAt !== undefined || (goal && job.goal !== goal))
        throw new Error('当前无法复验，请等待对话空闲后核对工作台版本。')
      const previous = {status:job.status,finishedAt:job.finishedAt,workbenchCheck:job.workbenchCheck,goal:job.goal}
      reopenWorkbench(job,revision)
      if (goal) job.goal = resumeGoalState(goal)
      this.store.touch(job,()=>Object.assign(job,previous))
      const controller = new AbortController()
      this.aborts.set(job.id,controller)
      this.finalizing.add(job.id)
      const run = this.runWorkbenchReview(job,revision,controller.signal,approvals)
      this.readOnlyCalls.set(job.id,run.finally(()=>this.readOnlyCalls.delete(job.id)))
      return this.detail(job)
    })
  }

  private async runWorkbenchReview(job: JobInfo, revision: string, signal: AbortSignal, approvals: ReturnType<typeof workbenchApprovals>) {
    try {
      // Confirmation consumes the checked settings and SHA without repeating checks or votes.
      const settingsHash = editCheckPlan(this.ctx,job).settingsHash
      if (!approvals.length) {
        const result = await verifyWorkbench(this.ctx,job,revision,signal)
        signal.throwIfAborted()
        // Cleanup of the isolated checkout also yields to settings updates.
        if (result.settingsHash !== settingsHash || editCheckPlan(this.ctx,job).settingsHash !== settingsHash)
          throw new Error(EDIT_CHECK_CHANGED)
        if (result.needsApproval) {
          const detail = '宿主检查已通过，请逐项核对当前版本。'
          job.workbenchCheck = {revision,status:'awaiting-approval',settingsHash:result.settingsHash,detail}
          if (job.goal?.status === 'active') {
            job.goal.status = 'blocked'
            job.goal.reason = detail
          }
          return this.finish(job,'review')
        }
      }
      signal.throwIfAborted()
      for (const {wave,rows} of approvals) {
        wave.manualApproval = {approvedAt:Date.now(),revision,
          pendingItems:rows.map(({key,title,status,evidence})=>({key,title,status,evidence}))}
      }
      job.workbenchCheck = {revision,status:'passed',settingsHash}
      this.store.save(job)
    } catch (error) {
      for (const {wave} of approvals) delete wave.manualApproval
      const detail = signal.aborted ? '复验已停止，候选已保留。' : errMsg(error)
      job.workbenchCheck = {revision,status:'pending',detail}
      if (job.goal?.status==='active') {
        job.goal.status = 'blocked'
        job.goal.reason = detail
      }
      return this.finish(job,'review')
    }
    if (job.finalReview) {
      (job.previousFinalReviews ??= []).push(job.finalReview)
      delete job.finalReview
    }
    if (this.settings.get().finalReview) return finalReview(this.ctx,job,signal)
    this.finish(job,'review')
  }

  workbenchWrite(scope: WorkbenchScope, path: string, text: string) { return this.trees.workbenchWrite(scope, path, text) }
  workbenchMedia(scope: WorkbenchScope, path: string) { return this.trees.workbenchMedia(scope, path) }
  workbenchChanges(scope: WorkbenchScope) { return this.trees.workbenchChanges(scope) }
  workbenchPatch(scope: WorkbenchScope, path: string) { return this.trees.workbenchPatch(scope, path) }
  workbenchRevertFile(scope: WorkbenchScope, path: string) { return this.trees.workbenchRevertFile(scope, path) }

  private repoTarget(jobId: string): string {
    if (typeof jobId !== 'string' || !jobId) throw new Error('缺少对话 ID')
    const job = this.store.must(jobId)
    if (job.deletedAt !== undefined || this.deleting.has(conversationOf(job))) throw new Error('找不到这轮对话')
    return job.repoRoot ?? job.repoPath
  }

  private async withProjectLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const key = projectLockKey(root)
    const previous = this.projectLocks.get(key)
    const current = previous ? previous.then(fn, fn) : fn()
    this.projectLocks.set(key, current)
    try { return await current }
    finally { if (this.projectLocks.get(key) === current) this.projectLocks.delete(key) }
  }

  private managedContextTree(path?: string) {
    return path && managedRepoContextWorktree(this.trees.root, path) ? path : undefined
  }

  getRepoContext(req: RepoContextRequest) {
    return this.repoContext.collect(req, root => {
      if (!req.conversationId || this.deleting.has(req.conversationId)) return
      const turn = [...this.store.jobs.values()].filter(job => job.deletedAt === undefined &&
        conversationOf(job) === req.conversationId && (activeJob(job.status) || job.status === 'review') &&
        projectLockKey(job.repoRoot ?? job.repoPath) === projectLockKey(root))
        .sort((a, b) => b.createdAt - a.createdAt)[0]
      if (!turn) return
      const attempts = turn.subtasks.flatMap(task => task.attempts).filter(attempt => !attempt.result && attempt.worktreePath)
      const latest = attempts.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
      return this.managedContextTree(latest?.worktreePath) ?? this.managedContextTree(turn.worktreePath)
    })
  }

  async repoGitStatus(jobId: string): Promise<RepoGitStatus> {
    return readRepoGitStatus(this.repoTarget(jobId))
  }

  async repoGitDiff(jobId: string, path: string, section: RepoGitDiffSection) {
    return readRepoGitDiff(this.repoTarget(jobId), path, section)
  }

  async repoGitStage(jobId: string, paths?: string[]): Promise<RepoGitStatus> {
    const root = await resolveProjectRoot(this.repoTarget(jobId))
    return this.withProjectLock(root, () => stageRepoPaths(root, paths))
  }

  async repoGitUnstage(jobId: string, paths?: string[]): Promise<RepoGitStatus> {
    const root = await resolveProjectRoot(this.repoTarget(jobId))
    return this.withProjectLock(root, () => unstageRepoPaths(root, paths))
  }

  async repoGitStash(jobId: string, options?: RepoGitStashOptions): Promise<RepoGitStatus> {
    const root = await resolveProjectRoot(this.repoTarget(jobId))
    return this.withProjectLock(root, () => stashRepoChanges(root, options))
  }

  async repoGitStashPop(jobId: string, stashRef?: string): Promise<RepoGitStatus> {
    const root = await resolveProjectRoot(this.repoTarget(jobId))
    return this.withProjectLock(root, () => popRepoStash(root, stashRef))
  }

  async merge(id: string, expected?: MergeRequestOptions): Promise<MergeResult> {
    return this.closeJob(id, async job => {
      if (job.mode === 'consensus') throw new Error('讨论模式没有代码改动')
      if (job.permissionMode === 'plan') throw new Error('计划回合没有可合并的改动')
      if (job.goal && !['verified', 'cancelled'].includes(job.goal.status))
        throw new Error('目标还未通过本地验收；继续目标，或明确取消目标后按普通流程处理。')
      if (job.status === 'merged' && !job.mergeIntent) return mergedResult(job, true)
      if (job.status !== 'merged') {
        if (!['review', 'failed', 'cancelled'].includes(job.status)) throw new Error('作业还在进行中，不能合并')
        this.refreshEditCheck(job)
        if (needsWorkbenchReview(job)) throw new Error(job.workbenchCheck?.detail === EDIT_CHECK_CHANGED
          ? EDIT_CHECK_CHANGED : '工作台已修改，合并前请重新验证此版本。')
        if (!job.mergeIntent && !canMerge(job)) throw new Error(isPartialDelivery(job)
          ? '没有依赖、验收与宿主检查齐全的独立提交。草稿已保留，请补验或拆分交付。'
          : '没有依赖完整且通过验收的代码改动可合并')
      }
      try {
        const root = await resolveProjectRoot(job.repoRoot ?? job.repoPath)
        const forceFullCheck = expected?.forceFullCheck === true
        const expectedVersion = expected?.revision && expected?.targetHead
          ? { revision: expected.revision, targetHead: expected.targetHead } : undefined
        const repoSettings = this.settings.repo(job.repoPath)
        const effectiveMode = resolveEffectiveFinalCheckMode(repoSettings, root, forceFullCheck)
        const signal = this.finalCheckStop.signal
        if (expectedVersion && effectiveMode === 'off') throw new Error('合并前检查命令已变化，请重新确认合并。')
        if (effectiveMode !== 'off') {
          const {revision} = await projectCandidate(job, root)
          if (!wt.alreadyIntegrated(root, job.baseBranch, revision)) {
            const plan = await planProjectMerge(root, job.baseBranch, revision)
            if (!plan.ok) return plan
            if (expectedVersion && !sameMergeVersion(expectedVersion, plan)) throw new Error('待验证版本已变化，请重新确认合并。')
            try { await checkFinalVersion(this.ctx, job, plan, signal, { forceFullCheck }) }
            catch (error) {
              const receipt = job.finalCheck
              return projectCheckFailure(job.baseBranch, error, plan.preservedFiles, {
                summary: receipt?.detail?.split('\n')[0] ?? '合并前检查未完成',
                failedFiles: receipt?.failedFiles,
                firstError: receipt?.firstError
              })
            }
          }
        }
        return await this.withProjectLock(root, () => mergeProjectJob(this.ctx, job, root, effectiveMode !== 'off', forceFullCheck, signal))
      } catch (error) {
        const failure = projectMergeError(job.baseBranch, error, !job.mergeIntent)
        if (job.mergeIntent) failure.summary = '合并结果待核对。请检查主仓库后重试。'
        else if (isPartialDelivery(job)) failure.summary = '部分提交尚不能安全合并，草稿已保留。请核对隔离范围或拆分交付。'
        return failure
      } finally {
        // A configuration change can also occur while the merge preview is running.
        this.refreshEditCheck(job)
      }
    })
  }

  async discard(id: string): Promise<JobInfo> {
    return this.closeJob(id, async j => {
      if (activeJob(j.status) || j.status === 'queued') throw new Error('作业还在运行或排队，请先取消')
      if (j.status === 'merged' || j.status === 'discarded') {
        if (j.discardPending || j.mergeIntent) await cleanClosedJob(this.ctx, j)
      } else {
        if (j.mergeIntent) throw new Error('合并结果待核对，请先重试合并以确认主仓状态')
        j.discardPending = true
        moveJob(j, 'discarded')
        this.store.save(j)
        await cleanClosedJob(this.ctx, j)
      }
      this.store.touch(j)
      return structuredClone(j)
    })
  }

  private async closeJob<T>(id: string, action: (job: JobInfo) => Promise<T>): Promise<T> {
    const job = this.store.must(id)
    if (job.chatWorkspace) {
      if (job.chatWorkspace.supersededBy) throw new Error('改动已累计至后续聊天，请从最新候选操作')
      if ([...this.store.jobs.values()].some(j => j.id !== id && conversationOf(j) === conversationOf(job) &&
          (activeJob(j.status) || this.closing.has(j.id)))) throw new Error('请等待本次聊天结束后操作')
    }
    if (this.closing.has(id)) throw new Error('作业正在合并或清理')
    this.closing.add(id)
    try {
      await this.maintenance.get(id)
      return await action(job)
    } finally {
      this.closing.delete(id)
      if (job.chatWorkspace) this.advance(conversationOf(job))
    }
  }

  renameConversation(id: string, title: string): JobInfo {
    const name = typeof title === 'string' ? title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 80) : ''
    if (!name) throw new Error('对话名称不能为空')
    const first = this.store.must(conversationOf(this.store.must(id)))
    first.title = name
    this.store.touch(first)
    return structuredClone(first)
  }

  /** Archive is a durable visibility change, not a deletion or workspace cleanup. */
  setConversationArchived(id: string, archived: boolean): void {
    if (typeof id !== 'string' || !id || typeof archived !== 'boolean') throw new Error('对话存档参数无效')
    const root = this.conversationRoot(id)
    if (archived === (root.archivedAt !== undefined)) return
    if (archived) {
      if (this.hasLiveOrQueued(root.id)) throw new Error('对话还在运行，请先停止')
      if (this.orderedTurns(root.id).some(turn => this.closing.has(turn.id))) throw new Error('作业正在合并或清理')
    }
    const previous = root.archivedAt
    const set = (timestamp?: number) => {
      if (timestamp === undefined) delete root.archivedAt
      else root.archivedAt = timestamp
    }
    set(archived ? Date.now() : undefined)
    this.store.touch(root, () => set(previous))
  }

  /** Hide a conversation and free its worktrees and run logs. Its usage stays in the statistics. */
  async deleteConversation(id: string): Promise<void> {
    const conversation = conversationOf(this.store.must(id))
    if (this.deleting.has(conversation)) throw new Error('正在删除对话')
    const turns = [...this.store.jobs.values()].filter(j => conversationOf(j) === conversation)
    if (turns.some(j => activeJob(j.status) || j.status === 'queued')) throw new Error('对话还在运行，请先停止')
    this.memoryRefreshes.get(conversation)?.abort()
    this.deleting.add(conversation)
    try {
      for (const j of turns) {
        if (!j.chatWorkspace?.supersededBy && j.worktreePath && ['review', 'failed', 'cancelled'].includes(j.status)) await this.discard(j.id)
        if (j.status === 'merged' && j.mergeIntent) await cleanClosedJob(this.ctx,j)
        if (j.status === 'merged' && j.subtasks.some(s=>s.attempts.some(a=>a.altarEvidenceRevision)))
          for (const task of j.subtasks) await this.trees.releasePins(j,task)
        if (j.chatWorkspace?.closed && j.subtasks.some(s => s.attempts.some(a => a.pinned || a.worktreePath))) {
          await this.trees.cleanupAttempts(j)
          for (const task of j.subtasks) await this.trees.releasePins(j,task)
        }
        if (j.workbench?.head) await wt.setWorkbenchRef(j.repoRoot ?? j.repoPath, j.id).catch(err => console.warn('清理工作台 Git 引用失败', err))
        const streams = [j.id, ...j.subtasks.map(s => s.id),
          ...(j.consensus?.opinions ?? []).flatMap(o => [o.streamId, ...(o.followUps ?? []).map(f => f.id)])]
        for (const stream of streams) this.store.deleteEvents(stream)
        if (j.attachments) { this.store.attachments.remove(j); delete j.attachments }
        if (j.outputs) { this.store.artifacts.remove(j); delete j.outputs }
        j.deletedAt = Date.now()
        this.store.touch(j)
      }
      await this.trees.releaseIdleChats(conversation)
    } finally { this.deleting.delete(conversation) }
  }

  private async withConversation(job: JobInfo, command: string): Promise<string> {
    const selected = job.consensus?.continuation
    if (selected) return continuedDiscussionPrompt(this.store.must(selected.sourceId), selected.answeredStreams)
    command = withFileMentionHint(command)
    if (!command && job.attachments?.length) command = '请查看本条消息的附件。'
    if (!job.parentId) return command
    const history: JobInfo[] = []
    const visited = new Set<string>()
    let previous = this.store.jobs.get(job.parentId)
    while (previous && !visited.has(previous.id) && conversationOf(previous) === conversationOf(job)) {
      visited.add(previous.id)
      if (previous.status !== 'cancelled' || previous.worktreePath) history.push(previous)
      previous = previous.parentId ? this.store.jobs.get(previous.parentId) : undefined
    }
    const manualReplies = this.manualRepliesFor(history)
    const root = this.store.jobs.get(conversationOf(job)) ?? history.at(-1) ?? job
    const memory = deriveConversationMemory(root, [...history].reverse(), manualReplies)
    const memoryBlock = formatConversationMemoryForPrompt(memory)
    const turns = conversationTurns(history.map(item => ({ job: item, manualReply: manualReplies.get(item.id) })))
    // A review branch can be separately merged or discarded. Supply its changes
    // as reference text only; the new worktree starts from the committed project.
    const pending = history.find(j => canMerge(j) && (!job.chatWorkspace || job.chatWorkspace.id !== j.chatWorkspace?.id))
    let patch = ''
    if (pending) {
      try {
        const diff = await this.trees.getDiff(pending.id)
        patch = diff.map(f => f.path + '\n' + f.patch).join('\n').slice(0, 6000)
      } catch { /* The user may have disposed of the previous checkout. */ }
    }
    const sections: string[] = []
    if (memoryBlock) sections.push(memoryBlock)
    sections.push('本会话之前的消息和实际结果（按时间顺序，仅供理解本次追问）\n' +
      JSON.stringify(turns) + (patch ? '\n上一轮待审改动，仅供参考。当前工作树基于项目已提交版本。\n' + patch : ''))
    sections.push('当前用户消息\n' + command)
    return sections.join('\n\n')
  }

  refreshDispatchLimits() { this.dispatchSlots.refresh() }

  private refreshEditCheck(job: JobInfo) {
    if (!expireEditCheck(this.ctx,job)) return false
    this.store.touch(job)
    return true
  }

  refreshProjectChecks() {
    for (const job of this.store.jobs.values()) {
      if (job.workbenchCheck) this.refreshEditCheck(job)
    }
  }

  private readonly dependencyTimings = new Map<string, ReturnType<typeof beginLatency>>()

  private pump(job: JobInfo) {
    if (job.status !== 'running' || job.mode === 'consensus' || isReadOnlyChat(job) || this.finalizing.has(job.id)) return
    if (goalQuota(job)) {
      if (job.subtasks.some(task => this.taskRuns.has(task.id))) return
      for (const task of job.subtasks) if (task.status === 'waiting') moveTask(task, 'cancelled')
      this.finish(job, 'failed')
      return
    }
    const { blocked, ready } = schedule(job.subtasks)
    const waiting = new Set([...ready, ...blocked].map(s => s.id))
    for (const s of job.subtasks) {
      if (s.status !== 'waiting' || waiting.has(s.id) || !s.dependsOn.length || this.taskRuns.has(s.id)) continue
      if (!this.dependencyTimings.has(s.id)) this.dependencyTimings.set(s.id, beginLatency(this.store, s.id, 'dependency-wait'))
    }
    for (const s of blocked) {
      this.dependencyTimings.get(s.id)?.end('failed')
      this.dependencyTimings.delete(s.id)
      moveTask(s, 'blocked')
    }
    for (const s of ready) {
      if (this.taskRuns.has(s.id)) continue
      this.dependencyTimings.get(s.id)?.end()
      this.dependencyTimings.delete(s.id)
      this.taskRuns.add(s.id)
      const grant = this.fallbackGrants.get(s.id)
      this.fallbackGrants.delete(s.id)
      const signal = this.aborts.get(job.id)!.signal
      const priority = downstreamCount(job.subtasks, s.key)
      const slots = {
        acquire: async (connection: string, readOnly = false): Promise<SlotAdmission> => {
          let wait: ReturnType<typeof beginLatency> | undefined
          const ok = await this.dispatchSlots.acquire(s.id, connection, job.repoRoot ?? job.repoPath, readOnly ? [] : s.writePaths, priority, signal, reason => {
            const code = reason === '连接并发已满' ? 'connection' : reason === '全局并发已满' ? 'global' : 'paths'
            wait = beginLatency(this.store, s.id, 'slot-wait', code)
            moveTask(s, 'waiting')
            this.store.push(s.id, {kind:'phase', text:'等待派单 · ' + reason})
            this.store.notify(job)
          })
          wait?.end(ok ? 'settled' : 'cancelled')
          if (!ok) return 'cancelled'
          return wait ? 'recheck' : 'ready'
        },
        release: () => this.dispatchSlots.release(s.id)
      }
      const execute = () => measureLatency(this.store, s.id, 'attempt', () => runSubtask(this.ctx, job, s, signal, slots, grant), signal)
      const assessment = reassessAfterInspection(this.ctx,job,s,signal)
      void (assessment ? assessment.then(() => { if (!signal.aborted) return execute() }) : execute()).catch(err => {
        if (!doneTask(s)) moveTask(s, 'failed')
        job.error = errMsg(err)
        if (err instanceof JobStateSaveError) job.failureCode = 'state-save-failed'
      }).finally(() => {
        this.taskRuns.delete(s.id)
        if (job.goal?.kind === 'chat') {
          // A serial chat phase must release its reservation before admitting the next one.
          slots.release()
          this.pump(job)
        } else {
          // Register newly unlocked dispatch dependents before offering this slot to the waiting queue.
          try { this.pump(job) } finally { slots.release() }
        }
      })
    }
    // Each started attempt checkpoints the job, as does finish() once all tasks settle.
    if (blocked.length && job.subtasks.some(s => !doneTask(s))) this.store.notify(job)
    if (job.subtasks.some(s => !doneTask(s) || this.taskRuns.has(s.id))) return
    const signal = this.aborts.get(job.id)!.signal
    const allPassed = job.subtasks.every(s => s.status === 'passed')
    if (job.goal?.kind === 'chat' && allPassed) {
      if (signal.aborted) this.finish(job, 'cancelled')
      else this.finishChatGoalRound(job)
      return
    }
    if (job.dispatchSoul) {
      job.dispatchReport = job.subtasks.flatMap(task => {
        const done = task.attempts.at(-1)
        if (task.type === 'inspect' || done?.phase !== 'integrated') return []
        return [{task:task.title,executor:done.ref,files:done.acceptancePaths ?? [],
          checked:!!done.checkedRevision && done.checkedRevision===done.candidateRevision,
          reviews:done.reviews?.filter(r=>r.pass && !r.error).length ?? 0,pointer:done.handoffPointer}]
      })
    }
    if (isInspectionJob(job)) {
      this.finalizing.add(job.id)
      void finishInspection(this.ctx, job, signal)
    } else if (allPassed && job.mode === 'auto' && this.settings.get().finalReview) {
      this.finalizing.add(job.id)
      void measureLatency(this.store, job.id, 'final-review', () => finalReview(this.ctx, job, signal), signal)
    } else this.finish(job, allPassed ? 'review' : signal.aborted ? 'cancelled' : 'failed')
  }

  private queueChatGoalRound(job: JobInfo) {
    const goal = job.goal!
    const rounds = goal.rounds ?? job.subtasks.length
    const key = 'chat-goal-' + (rounds + 1)
    // The next stage is materialized only after all earlier stages have completed. It uses the
    // same chat/permission/worktree and can hold at most the single existing manual-chat slot.
    const prior = job.subtasks.at(-1)
    job.subtasks.push({id:job.id + '-' + key,key,title:'目标第 ' + (rounds + 1) + ' 阶段',prompt:job.prompt,
      type:'feature',difficulty:3,acceptance:'在原有权限内继续用户目标。',dependsOn:prior ? [prior.key] : [],
      status:'waiting',attempts:[],ladder:[job.manual!]})
    goal.rounds = rounds + 1
    try {
      this.store.touch(job, () => { job.subtasks.pop(); goal.rounds = rounds })
    } catch (error) {
      job.error = errMsg(error)
      job.failureCode = 'state-save-failed'
      this.finish(job, 'failed')
      return
    }
    this.pump(job)
  }

  private finishChatGoalRound(job: JobInfo) {
    const goal = job.goal!
    const stage = job.subtasks.at(-1)?.attempts.at(-1)
    const changedCode = job.subtasks.some(task => task.attempts.at(-1)?.phase === 'integrated')
    if (goal.status === 'active' && chatGoalHasScopeWarnings(job)) {
      goal.status = 'blocked'
      goal.reason = CHAT_GOAL_SCOPE_BLOCKED
      this.finish(job, changedCode ? 'review' : 'answered')
      return
    }
    const completion = goal.status === 'active' ? chatGoalOutcome(goal, stage?.chatGoalProgress ?? chatGoalProgress(job.answer),
      stage?.phase === 'integrated') : undefined
    if (completion && 'continue' in completion) {
      this.queueChatGoalRound(job)
      return
    }
    if (completion && 'reason' in completion) {
      goal.status = 'blocked'
      goal.reason = completion.reason
    }
    if (completion && 'done' in completion && !changedCode) {
      goal.status = 'answered'
      goal.reason = '已完成聊天答复；没有可作代码验收的本轮改动。'
    }
    this.finish(job, changedCode ? 'review' : 'answered')
  }

  /** Run the existing version-bound host check without invoking the project merge endpoint. */
  private async verifyGoal(job: JobInfo, signal: AbortSignal) {
    const goal = job.goal!
    try {
      goal.phase = 'checking'
      this.store.touch(job)
      if (!goal.command)
        throw new Error('候选已保留。请在「设置 → 当前项目」配置并启用全量检查，再手动继续目标。')
      if (!matchesGoalSettings(goal, this.settings.repo(job.repoPath)))
        throw new Error('项目全量检查配置已改变，请核对后继续。')
      if (goal.kind === 'chat' && chatGoalHasScopeWarnings(job)) throw new Error(CHAT_GOAL_SCOPE_BLOCKED)
      if (job.subtasks.some(task => task.attempts.at(-1)?.manualApproval))
        throw new Error('候选含人工放行项，不能将其标为自动验收通过。')
      const root = await resolveProjectRoot(job.repoRoot ?? job.repoPath)
      const { revision } = await projectCandidate(job, root)
      if (!job.worktreePath || await wt.checkoutHead(job.worktreePath) !== revision || await wt.hasTrackedChanges(job.worktreePath))
        throw new Error('无法确认当前集成候选，请先核对工作台。')
      if (goal.kind === 'chat' && job.chatWorkspace && !((await wt.editedPaths(root, job.chatWorkspace.start, revision)).length))
        throw new Error('本轮目标没有保留下来的净代码改动，不能标为代码验收通过。')
      for (const task of job.subtasks.filter(step => step.type !== 'inspect')) {
        const accepted = task.attempts.at(-1)
        if (accepted?.phase !== 'integrated' || !accepted.candidateRevision ||
            !await wt.commitContains(root, accepted.candidateRevision, revision))
          throw new Error('当前候选不包含每个子任务已验收的版本。')
      }
      const plan = await planProjectMerge(root, job.baseBranch, revision)
      if (!plan.ok) throw new Error(plan.summary)
      const stillCurrent = async () => (await wt.discussionRevision(root, job.baseBranch)) === plan.targetHead &&
        (await wt.discussionRevision(root, job.branch)) === revision &&
        matchesGoalSettings(goal, this.settings.repo(job.repoPath))
      try {
        signal.throwIfAborted()
        if (!matchesGoalSettings(goal, this.settings.repo(job.repoPath)))
          throw new Error('项目全量检查配置已改变，请核对后继续。')
        await checkFinalVersion(this.ctx, job, plan, signal, { forceFullCheck: true })
      } catch (error) {
        signal.throwIfAborted()
        if (job.goal !== goal || goal.status !== 'active') throw error
        // A user-edited candidate is authorized for re-verification only.
        if (!job.workbenchCheck && await stillCurrent()) {
          const paths = plan.touchedPaths?.map(item => item.path) ?? await wt.editedPaths(root, plan.targetHead, revision)
          signal.throwIfAborted()
          const repair = goalRepair(job, plan, paths)
          if (repair) {
            // Save the repair decision and step together before admitting any new model call.
            const previousReview = job.finalReview
            goal.repairs++
            goal.phase = 'dispatch'
            job.subtasks.push(repair)
            delete job.finalReview
            this.store.touch(job, () => {
              job.subtasks.pop()
              job.finalReview = previousReview
              goal.repairs--
              goal.phase = 'checking'
            })
            this.finalizing.delete(job.id)
            this.pump(job)
            return
          }
        }
        throw error
      }
      if (!(await stillCurrent()) || !approvedFinalCheck(this.ctx, job, plan, true))
        throw new Error('候选、目标分支或检查配置已变化，请重新验证。')
      signal.throwIfAborted()
      if (job.goal === goal && goal.status === 'active') {
        goal.status = 'verified'
        goal.reason = '已核对当前候选的本地检查；未自动合并或验证外部交付。'
      }
    } catch (error) {
      if (job.goal === goal && goal.status === 'active') {
        goal.status = signal.aborted ? 'paused' : 'blocked'
        goal.reason = signal.aborted ? '检查已中断，候选已保留。' :
          (errMsg(error).split('\n')[0] || '全量检查未通过').slice(0, 240)
      }
    }
    this.finish(job, 'review')
  }

  private finish(job: JobInfo, status: JobInfo['status']) {
    if (status === 'review') {
      expireEditCheck(this.ctx,job)
      // Project checks may have expired while the final reviewer was still answering.
      if (job.workbenchCheck && job.workbenchCheck.status !== 'passed' && job.finalReview)
        job.finalReview.stale = true
    }
    const goal = job.goal
    if (goal?.status === 'active') {
      if (status === 'cancelled') {
        goal.status = 'paused'
        goal.reason = '已停止当前执行，保留候选，可手动继续。'
      } else if (goalQuota(job)) {
        goal.status = 'blocked'
        goal.reason = '触发用量限制，已停止派出后续轮次。'
      } else if (status === 'review' && this.aborts.get(job.id)?.signal.aborted) {
        goal.status = 'paused'
        goal.reason = '已停止当前执行，保留候选，可手动继续。'
      } else if (status === 'review' && (!job.finalReview || job.finalReview.verdict === 'pass')) {
        this.finalizing.add(job.id)
        void this.verifyGoal(job, this.aborts.get(job.id)!.signal)
        return
      } else {
        goal.status = 'blocked'
        goal.reason = status === 'review' ? '终审未通过，候选已保留。' :
          status === 'answered' ? '当前只得到答复，没有可验收的代码候选。' :
          goal.kind === 'chat' ? '聊天目标的当前阶段未通过，已保留答复与候选；没有自动改换模型或权限。' :
          '派单未通过；不自动重复没有进展的轮次，候选和诊断已保留。'
      }
    }
    releaseTurnBackground(job)
    this.store.endQueueTiming(job.id, true)
    for (const task of job.subtasks) {
      this.dependencyTimings.get(task.id)?.end('cancelled')
      this.dependencyTimings.delete(task.id)
    }
    this.approvals.clearJob(job.id)
    this.finalizing.delete(job.id)
    moveJob(job, status)
    job.finishedAt = Date.now()
    if (status === 'failed' && !job.error) {
      const n = job.subtasks.filter((s) => s.status !== 'passed').length
      const blocked = job.subtasks.flatMap(s => {
        const last = s.attempts.at(-1)
        if (s.status !== 'failed') return []
        if (!last?.feedback) return s.stopReason ? [s.stopReason] : []
        if (last.result === 'skipped') {
          const reasons = s.attempts.filter(a => a.result === 'skipped').map(a => a.feedback)
          const unavailable = '所有模型暂不可用：' + [...new Set(reasons)].join('、')
          return s.stopReason ? [unavailable,s.stopReason] : [unavailable]
        }
        return s.stopReason ? [s.stopReason] : last.quota ? [last.feedback] : []
      })
      job.failureCode = 'subtasks-incomplete'
      job.error = [`${n} 个子任务未完成`, ...new Set(blocked)].join('\n')
    }
    this.aborts.delete(job.id)
    if (status === 'failed') {
      try {
        this.store.push(job.id, { kind:'phase', text:'诊断报告位置 ' + this.store.runReportPath(job.id) })
        this.store.writeRunReport(job.id)
      } catch (err) { console.warn('保存作业诊断报告失败', err) }
    }
    try { this.store.touch(job) }
    catch (err) {
      if (!(err instanceof JobStateSaveError)) throw err
      job.failureCode = 'state-save-failed'
      if (!job.error?.includes(err.message)) job.error = [job.error, err.message].filter(Boolean).join('\n')
      this.store.notify(job)
    }
    const convId = conversationOf(job)
    // A direct user cancel pauses remaining queued drafts instead of unexpectedly auto-firing them,
    // unless sendQueuedNow explicitly promoted a draft to interrupt and run next.
    if (status !== 'cancelled' || this.promotedQueuedJob.has(convId)) {
      this.advance(convId)
    }
  }
}

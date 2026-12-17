import { parentPort, workerData } from 'node:worker_threads'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AgentId, ModelRef, Settings, StatsQuery, Strategy } from '../../shared/types'
import { capabilityGroups, modelMeasurements, scoreFor } from '../../shared/octathlon'
import { groupModels } from '../../shared/modelReasoning'
import { ConnectionRegistry } from '../connections'
import { canReadQuota, readQuota, runStructured } from '../core/agents'
import { ApprovalBroker } from '../core/approvalBroker'
import { AvailabilityStore } from '../core/quota'
import { buildCsv, buildStats } from '../core/stats'
import { JobManager } from '../jobManager'
import { WebSearchService } from '../core/webSearch'
import { SoulTeamBuilder } from '../jobs/soulTeamBuilder'
import type { SoulTeamRequest } from '../../shared/soulTeamBuilder'
import { chatOperations } from '../jobs/chatOperations'
import { initProjectRules, inspectProjectRules } from '../projectRules'
import { SettingsStore } from '../settings'
import { BatonDatabase } from './database'
import type { HostServices, WorkerOptions } from './runtimeProtocol'
import { WorkerRpc } from './workerRpc'
import { SessionCommands } from './sessionCommands'
import { EventStreamFeed } from './eventStreamFeed'
import type { ConversationFileRef } from '../../shared/conversationFiles'

function start({ dataDir, sourceProject }: WorkerOptions) {
  if (!parentPort) throw new Error('后台存储需要 Worker 消息端口')
  const port = parentPort
  const publish = (topic: string, value: unknown) => port.postMessage({ type: 'notify', topic, value })
  const db = new BatonDatabase(dataDir)
  const registry = new ConnectionRegistry(dataDir, ciphertext => host.call('unlock', ciphertext))
  const settings = new SettingsStore(dataDir, registry, sourceProject)
  let jobs: JobManager
  const availability = new AvailabilityStore(dataDir, () => settings.get(),
    now => jobs?.todayAnthropicCost(now) ?? 0, rows => publish('availability', rows), Date.now,
    () => registry.quotaConnections(), {supports:canReadQuota, read:readQuota}, db)
  const checkLogins = () => Promise.all(registry.list().map(c => availability.claudeLogin.check(c)))
  const refreshAccess = () => { void checkLogins(); void availability.readQuotas() }
  const approvals = new ApprovalBroker(requests => publish('approvals',requests))
  let legacyJobs = false
  let changeTimer: ReturnType<typeof setTimeout> | undefined
  const jobSync = {
    legacySubscribed: () => legacyJobs,
    changed() {
      changeTimer ??= setTimeout(() => {
        changeTimer = undefined
        publish('jobsChanged', undefined)
      }, 16)
    }
  }
  const eventFeed = new EventStreamFeed(rows => publish('taskEventBatch',rows))
  jobs = new JobManager(dataDir, settings, e => eventFeed.push(e), j => publish('jobUpdate',j), availability,
    registry, undefined, approvals, db, jobSync, false,
    provider => host.call('webSearchKey', provider))

  const teamBuilder = new SoulTeamBuilder(registry,availability,
    new WebSearchService(() => settings.get().webSearch, provider => host.call('webSearchKey',provider)))

  let analystBusy = false
  const stopAnalyst = new AbortController()
  async function interpretCapabilityScores(target: ModelRef, analyst: ModelRef) {
    if (analystBusy) throw new Error('正在解读成绩，请等本次完成')
    analystBusy = true
    try {
      const { catalog, snapshot } = await host.call('scoreInputs')
      const selected = catalog[target.agent]?.find(m => m.id === target.model)
      const analystModel = registry.options()[analyst.agent]?.find(m => m.id === analyst.model)
      const connection = registry.get(analyst.agent)
      if (!selected || !connection || !analystModel) throw new Error('请选择已启用的目标模型和解读模型')
      settings.checkManualScoreAnalyst(connection)
      const metrics = modelMeasurements(selected,snapshot)
      const supported = groupModels(catalog[target.agent]).find(g => g.id === (selected.reasoning?.model ?? selected.id))?.options.map(m => m.reasoning?.effort ?? 'default')
      if (!metrics.length) throw new Error(snapshot.error ?? '此模型没有可供解读的 Octathlon 成绩')
      const matched = new Set(metrics.map(m => m.sourceRow))
      const groups = snapshot.rows.filter(row => matched.has(row.id)).map(row => ({
        sourceRow:row.id, groups:Object.fromEntries(capabilityGroups.map(group => [group.label, scoreFor(row,group.key)]))
      }))
      const prompt = '请用简短中文解读这份 Octathlon 公开评测。分数为 0–100 分。整套费用以人民币计价，¥/题为整套费用除以实际计费题数。评测费用不等于实际任务报价。' +
        '请注明版本、评测 agent、推理档、覆盖题数、计价依据和暂定或零分原因。仅列在 supportedEfforts 的推理档可调用，歧义记录仅供展示。仅依据提供的数据，不读取文件或调用工具。\n' +
        JSON.stringify({ model:selected.id, supportedEfforts:supported, sourceVersion:snapshot.sha, publishedAt:snapshot.publishedAt, metrics, groups })
      const quotaOwner = availability.captureOwner(analyst.agent)
      const apiKey = await registry.executionKey(analyst.agent)
      const cwd = await mkdtemp(join(tmpdir(),'baton-score-'))
      try {
        const blocked = availability.unavailable(analyst.agent)
        if (blocked) throw new Error(blocked.reason ?? '该模型连接暂不可用')
        const answer = await runStructured<{text:string}>({ ...analyst, connection, apiKey, cwd, prompt,
          budget: availability.budgetFor(analyst.agent),
          schema:{type:'object',additionalProperties:false,properties:{text:{type:'string'}},required:['text']},
          signal:AbortSignal.any([stopAnalyst.signal,AbortSignal.timeout(120000)]),
          onEvent:event => { if (event.kind === 'limit') availability.observe({...event,agent:analyst.agent}, quotaOwner) }
        })
        availability.recordAnalystCost(connection.provider, answer.usage?.costUsd)
        if (!answer.ok || typeof answer.value?.text !== 'string' || !answer.value.text.trim()) {
          const message = answer.error ?? '解读模型没有返回有效文本'
          availability.observeError(analyst.agent,answer.failure ?? message,quotaOwner)
          throw new Error(message)
        }
        return {text:answer.value.text.trim(),usage:answer.usage}
      } finally { await rm(cwd,{recursive:true,force:true}) }
    } finally { analystBusy = false }
  }

  const operations = {
    ...chatOperations(jobs), // getRepoContext and readConversationPdf deliberately stay outside writes.
    interpretCapabilityScores,
    listStrategies: () => settings.strategies(),
    saveStrategy: (s: Strategy) => settings.saveStrategy(s),
    deleteStrategy: (id: string) => settings.deleteStrategy(id),
    getStats: (q: StatsQuery) => buildStats(jobs.list(), q, Date.now()),
    async getAvailability(refreshQuota?: boolean) {
      const reading = availability.readQuotas(refreshQuota === true)
      await Promise.all([checkLogins(), refreshQuota === true ? reading : undefined])
      return availability.list()
    },
    async loginConnection(agent: AgentId) {
      const owner = availability.captureOwner(agent)
      await availability.claudeLogin.login(registry.get(agent))
      if (owner && availability.captureOwner(agent) === owner) availability.forgetQuota(agent, true)
      return availability.list()
    },
    clearBlock: (agent: AgentId) => availability.clearBlock(agent),
    inspectProjectRules: (repoPath: string) => inspectProjectRules(repoPath, settings.repo(repoPath).injectProjectRules),
    initProjectRules: (repoPath: string) => initProjectRules(repoPath, settings.repo(repoPath).injectProjectRules),
    getSettings: () => settings.get(),
    saveSettings(s: Settings) {
      const saved = settings.save(s)
      jobs.refreshDispatchLimits()
      jobs.refreshProjectChecks()
      availability.refresh()
      return saved
    },
    listJobs: () => jobs.list(),
    syncJobs: jobs.syncJobs.bind(jobs),
    searchJobs: jobs.searchJobs.bind(jobs),
    getEvents: (id: string) => jobs.getEvents(id),
    getChatPreview: (id: string) => jobs.getChatPreview(id),
    setEventStreams: (ids: string[] | null) => eventFeed.setStreams(ids),
    getStreamSummary: (id: string) => jobs.getStreamSummary(id),
    async retryDiscussion(id: string, streamId?: string) {
      await checkLogins()
      return jobs.retryDiscussion(id, streamId)
    },
    async askDiscussionParticipant(id: string, streamId: string, prompt: string) {
      await checkLogins()
      return jobs.askDiscussionParticipant(id, streamId, prompt)
    },
    async resynthesizeDiscussion(id: string, includedStreamIds?: string[]) {
      await checkLogins()
      return jobs.resynthesizeDiscussion(id, includedStreamIds)
    },
    async refreshConversationMemory(id: string, model?: import('../../shared/types').ModelRef) {
      await checkLogins()
      return jobs.refreshConversationMemory(id, model)
    },
    cancel: jobs.cancel.bind(jobs),
    getDiff: jobs.getDiff.bind(jobs),
    workbenchFiles: jobs.workbenchFiles.bind(jobs),
    workbenchRead: jobs.workbenchRead.bind(jobs),
    recheckWorkbench: jobs.recheckWorkbench.bind(jobs),
    approveWorkbench: jobs.approveWorkbench.bind(jobs),
    workbenchWrite: jobs.workbenchWrite.bind(jobs),
    workbenchMedia: jobs.workbenchMedia.bind(jobs),
    workbenchChanges: jobs.workbenchChanges.bind(jobs),
    workbenchPatch: jobs.workbenchPatch.bind(jobs),
    workbenchRevertFile: jobs.workbenchRevertFile.bind(jobs),
    merge: jobs.merge.bind(jobs),
    discard: jobs.discard.bind(jobs),
    renameConversation: jobs.renameConversation.bind(jobs),
    deleteConversation: jobs.deleteConversation.bind(jobs)
  }

  // Serialize admissions and mutations of the same conversation, including different
  // turn IDs. Work on another conversation, reads, approvals and cancellation remain independent.
  const writes = new Set<keyof typeof operations>(['followUp','controlGoal','recheckWorkbench','approveWorkbench','continueDiscussion','applyPlan','retryDiscussion','askDiscussionParticipant','resynthesizeDiscussion','approveSubtask',
    'updateQueuedJob','reorderQueuedJobs','sendQueuedNow','setQueueMode',
    'updateConversationModel','updateConversationPermissionMode','updateConversationMemory','merge','discard',
    'deleteConversation','renameConversation','setConversationArchived'])
  const commands = new SessionCommands()

  function invoke(name: string, args: unknown[]) {
    if (!Object.hasOwn(operations, name)) throw new Error('未知的作业操作')
    const fn = operations[name as keyof typeof operations]
    const arg = args[0]
    let id = writes.has(name as keyof typeof operations) && typeof arg === 'string' ? arg : undefined
    if ((name === 'workbenchWrite' || name === 'workbenchRevertFile') && arg && typeof arg === 'object' &&
        'jobId' in arg && typeof arg.jobId === 'string') id = arg.jobId
    if (name === 'run' && arg && typeof arg === 'object' && 'retrySubtask' in arg &&
        arg.retrySubtask && typeof arg.retrySubtask === 'object' && 'jobId' in arg.retrySubtask &&
        typeof arg.retrySubtask.jobId === 'string') id = arg.retrySubtask.jobId
    const key = id && jobs.conversationKey(id)
    return commands.run(key, () => Reflect.apply(fn, undefined, args))
  }

  const internal = {
    activate() { jobs.resumeSavedQueues(); refreshAccess() },
    watchLegacyJobs(enabled: boolean) { legacyJobs = enabled === true },
    invoke,
    designSoulTeam: (request:SoulTeamRequest) => teamBuilder.design(request),
    cancelSoulTeamDesign: () => teamBuilder.cancel(),
    async channels() {
      await jobs.recovered
      return Object.keys(operations)
    },
    refreshAccess,
    refreshQuotas: () => { void availability.readQuotas() },
    connectionsChanged(deleted?: string) {
      registry.reload()
      jobs.refreshDispatchLimits()
      if (deleted) {
        availability.claudeLogin.forget(deleted)
        availability.forgetQuota(deleted)
      } else refreshAccess()
      availability.refresh()
    },
    csv: (query: StatsQuery) => buildCsv(jobs.list(), query, Date.now()),
    report: (id: string) => jobs.writeRunReport(id),
    conversationFile: (ref: ConversationFileRef) => jobs.conversationFile(ref),
    async close() {
      clearTimeout(changeTimer)
      const pending = commands.stop()
      teamBuilder.cancel()
      stopAnalyst.abort()
      approvals.dispose()
      const drained = jobs.interruptDiscussions()
      availability.claudeLogin.dispose()
      availability.closeQuotaReads()
      availability.dispose()
      // Opening the window reports recovery failures. A failed startup must still be able to flush and close.
      await Promise.all([jobs.recovered.catch(() => {}), pending, drained])
      await jobs.interruptDiscussions()
      await jobs.releaseIdleChatWorkspaces()
      jobs.flushStorage()
      eventFeed.flush()
      db.close()
    }
  }
  const host: WorkerRpc<HostServices> = new WorkerRpc(port, internal, undefined, method => {
    // Acknowledge the final checkpoint before exiting this worker. Late child callbacks
    // cannot re-enter job storage after its connection is closed.
    if (method === 'close') process.exit(0)
  })
  return internal
}

export type WorkerServices = ReturnType<typeof start>
start(workerData as WorkerOptions)

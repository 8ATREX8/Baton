import { identifyModel, matchesModelIdentity } from '../../shared/modelIdentity'
import type { Attempt, JobInfo, ModelConnection, ModelRef } from '../../shared/types'
import type { JobContext } from './context'
import { getDriver } from '../core/agents/registry'
import { formatMemorySyncNote } from './conversationMemory'

export function executorIdentity(job: JobInfo, connection: ModelConnection | undefined, ref: ModelRef) {
  if (job.mode !== 'auto' || !connection || connection.args?.length || connection.executable ||
      (job.permissionMode && job.permissionMode !== 'auto' && job.permissionMode !== 'acceptEdits')) return
  const driver = getDriver(connection.protocol)
  const model = connection.models.find(m => m.id === ref.model)
  if (model && driver && !driver.runApi && driver.sessionResume)
    return identifyModel(ref, model, connection.provider, connection.protocol)
}

/** Native chat has one linear parent. Never resume across branches, modes, or a different checkout. */
export function chatContinuation(ctx: JobContext, job: JobInfo, connection: ModelConnection | undefined, ref: ModelRef, cwd: string) {
  const lease = job.chatWorkspace
  if (!lease || !job.manualChat) return
  const mode = job.permissionMode ?? 'plan'
  const driver = connection && getDriver(connection.protocol)
  const model = connection?.models.find(m => m.id === ref.model)
  const native = driver && !driver.runApi && driver.sessionResume
  const identity = process.platform === 'win32' && connection && model && native &&
    !connection.args?.length && !connection.executable && !job.attachments?.length &&
    (mode !== 'ask' || driver.approvals) ? identifyModel(ref,model,connection.provider,connection.protocol) : undefined
  const parent = job.parentId && ctx.store.jobs.get(job.parentId)
  const saved = parent && parent.conversationId === job.conversationId && parent.baseBranch === job.baseBranch && parent.manualChat &&
    (parent.status === 'answered' || parent.status === 'review') && parent.chatWorkspace?.id === lease.id && parent.chatSession
  const session = saved && identity && (saved.webSearch ?? 'off') === (job.webSearch ?? 'off') && saved.permissionMode === mode && saved.cwd === cwd && saved.baseRevision === lease.start &&
    saved.identity.optionId === identity.optionId && matchesModelIdentity(saved.identity,identity) ? saved : undefined
  const root = ctx.store.jobs.get(job.conversationId ?? job.id) ?? job
  const savedMemory = root.conversationMemory
  const memorySyncNote = session && savedMemory && savedMemory.updatedAt > (session.memoryUpdatedAt ?? 0)
    ? formatMemorySyncNote(savedMemory) : ''
  if (job.parentId) ctx.store.push(job.id,{kind:'phase',text:session ? '续接同一模型的聊天会话' : '本轮使用历史摘要开启聊天会话'})
  return {session, native:!!identity, memorySyncNote: memorySyncNote || undefined, remember(result: {sessionId?: string; sessionUsageTotal?: import('../../shared/types').Usage}) {
    if (identity && result.sessionId && native && (!native.accounting || native.accounting.hasBaseline(result.sessionUsageTotal))) {
      const memoryUpdatedAt = (ctx.store.jobs.get(job.conversationId ?? job.id) ?? job).conversationMemory?.updatedAt
      job.chatSession = {id:result.sessionId, identity, permissionMode:mode, cwd, baseRevision:lease.start, usageTotal:result.sessionUsageTotal,
        ...(job.webSearch !== undefined && { webSearch: job.webSearch }),
        ...(memoryUpdatedAt !== undefined ? { memoryUpdatedAt } : {})}
    }
  }}
}

export function retrySessionId(attempts: Attempt[], attempt: Attempt, draft: Attempt | undefined,
  identity: ReturnType<typeof executorIdentity>, permissionMode: NonNullable<JobInfo['permissionMode']>) {
  if (!identity || !draft || !draft.pinned || !draft.candidateRevision || attempt.fallbackDraftSha ||
      attempt.selection?.transition !== 'self-retry' || draft.fallbackDraftSha) return
  // A failed/interrupted native turn may already have advanced the session and its billing counters.
  const previous = attempts.slice(0, -1).findLast(a => a.result !== 'skipped')
  const session = draft.nativeSession
  if (previous === draft && session && session.permissionMode === permissionMode &&
      session.identity.optionId === identity.optionId && matchesModelIdentity(session.identity, identity)) return session.id
}

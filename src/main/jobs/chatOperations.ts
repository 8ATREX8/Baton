import type { ApprovalDecision, AttachmentInput, ConversationMemoryPatch, FollowUpExtras, ModelRef, PermissionMode, QueueMode, SideQuestionRequest, TurnSetup } from '../../shared/types'
import type { RepoGitDiffSection, RepoGitStashOptions } from '../../shared/repoGit'
import type { RepoContextRequest } from '../../shared/repoContext'
import type { JobManager } from '../jobManager'

export function chatOperations(jobs: JobManager) {
  return {
    continueDiscussion: jobs.continueDiscussion.bind(jobs),
    askDiscussionParticipant: (id: string, streamId: string, prompt: string) => jobs.askDiscussionParticipant(id, streamId, prompt),
    resynthesizeDiscussion: (id: string, includedStreamIds?: string[]) => jobs.resynthesizeDiscussion(id, includedStreamIds),
    run: jobs.run.bind(jobs),
    controlGoal: jobs.controlGoal.bind(jobs),
    approveSubtask: jobs.approveSubtask.bind(jobs),
    getSubtaskFallbacks: (id: string, task: string) => jobs.getSubtaskFallbacks(id, task),
    followUp: (id: string, prompt: string, attachments?: AttachmentInput[], mode?: PermissionMode, manualChat?: boolean, setup?: TurnSetup, extras?: FollowUpExtras) =>
      jobs.followUp(id, prompt, attachments, mode, manualChat, setup, extras),
    updateQueuedJob: (id: string, prompt: string) => jobs.updateQueuedJob(id, prompt),
    reorderQueuedJobs: (id: string, orderedJobIds: string[]) => jobs.reorderQueuedJobs(id, orderedJobIds),
    sendQueuedNow: (id: string) => jobs.sendQueuedNow(id),
    setConversationArchived: jobs.setConversationArchived.bind(jobs),
    setQueueMode: (id: string, mode: QueueMode) => jobs.setQueueMode(id, mode),
    getQueueMode: (id: string) => jobs.getQueueMode(id),
    askSideQuestion: (req: SideQuestionRequest) => jobs.askSideQuestion(req),
    cancelSideQuestion: (requestId: string) => jobs.cancelSideQuestion(requestId),
    getConversationDigest: (id: string) => jobs.getConversationDigest(id),
    getConversationMemory: (id: string) => jobs.getConversationMemory(id),
    updateConversationMemory: (id: string, patch: ConversationMemoryPatch) => jobs.updateConversationMemory(id, patch),
    refreshConversationMemory: (id: string, model?: ModelRef) => jobs.refreshConversationMemory(id, model),
    getRepoContext: (req: RepoContextRequest) => jobs.getRepoContext(req),
    repoGitStatus: (jobId: string) => jobs.repoGitStatus(jobId),
    repoGitDiff: (jobId: string, path: string, section: RepoGitDiffSection) => jobs.repoGitDiff(jobId, path, section),
    repoGitStage: (jobId: string, paths?: string[]) => jobs.repoGitStage(jobId, paths),
    repoGitUnstage: (jobId: string, paths?: string[]) => jobs.repoGitUnstage(jobId, paths),
    repoGitStash: (jobId: string, options?: RepoGitStashOptions) => jobs.repoGitStash(jobId, options),
    repoGitStashPop: (jobId: string, stashRef?: string) => jobs.repoGitStashPop(jobId, stashRef),
    updateConversationPermissionMode: jobs.updateConversationPermissionMode.bind(jobs),
    applyPlan: jobs.applyPlan.bind(jobs),
    listApprovals: () => jobs.approvals.list(),
    resolveApproval: (id: string, decision: ApprovalDecision) => jobs.approvals.resolve(id,decision),
    updateConversationModel: jobs.updateConversationModel.bind(jobs),
    readAttachment: jobs.readAttachment.bind(jobs),
    readOutput: jobs.readOutput.bind(jobs),
    readConversationPdf: jobs.readConversationPdf.bind(jobs)
  }
}

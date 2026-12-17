import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Attempt, DiffFile, JobInfo, SubtaskInfo } from '../../shared/types'
import { isInspectionJob, isReadOnlyChat } from '../../shared/jobs'
import { inheritsFallbackDraft } from '../../shared/fallbackRetry'
import { WORKBENCH_ENTRY_LIMIT, type WorkbenchChanges, type WorkbenchRevertResult, type WorkbenchScope, type WorkbenchSnapshot, type WorkbenchWriteResult } from '../../shared/workbench'
import { listWorkbenchChanges, listWorkbenchFiles, readWorkbenchBytes, readWorkbenchFile, readWorkbenchMedia, readWorkbenchPatch, revertWorkbenchFile, writeWorkbenchFile, type WorkbenchSource } from '../core/workbench'
import { unlinkDeps } from '../core/verify'
import * as wt from '../core/worktree'
import { beginLatency } from './turnLatency'
import type { JobStore } from './store'
import { clearCandidateApproval, retainedDraft } from './state'

// Workbench metadata is observational. A failed Git read must not abort model execution or merging.
const branchRevision = (repo: string, branch: string) => wt.discussionRevision(repo, branch).catch(() => undefined)
export async function checkoutSnapshot(repo: string, branch: string, known?: string): Promise<WorkbenchSnapshot | undefined> {
  const base = known ?? await branchRevision(repo, branch)
  return base ? { base } : undefined
}

// A full merge publishes 'merged' before cleanup pins the workbench ref. An unsaved draft can
// delay cleanup until a later launch. Read the confirmed candidate, never a live project checkout.
function workbenchRevision(job: JobInfo) {
  if (!job.workbench) return
  if (job.workbench.head) return job.workbench.head
  if (job.status === 'merged' && !job.mergeIntent?.partialTaskKey) return job.mergeIntent?.revision
}

export class JobWorkspaces {
  readonly root: string
  private locks = new Map<string, Promise<unknown>>()
  constructor(dataDir: string, private store: JobStore) { this.root = join(dataDir, 'worktrees') }

  withLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(jobId) ?? Promise.resolve()
    const wait = beginLatency(this.store, jobId, 'git-lock-wait')
    const execute = () => { wait.end(); return fn() }
    const next = prev.then(execute, execute)
    this.locks.set(
      jobId,
      next.catch(() => undefined)
    )
    return next
  }

  private chatTurns(id: string) {
    return [...this.store.jobs.values()].filter(j => j.chatWorkspace?.id === id)
  }

  async reuseChat(job: JobInfo, fresh: wt.WorktreeInfo & {repoRoot:string}) {
    if (!job.manualChat) return false
    const previous = [...this.store.jobs.values()].findLast(j => j.id !== job.id && j.manualChat && j.conversationId === job.conversationId &&
      !j.deletedAt && (j.chatWorkspace || j.status === 'review') && isReadOnlyChat(j) === isReadOnlyChat(job))
    // Adopt a pre-upgrade review only when the recorded checkout, managed branch and accepted Git candidate agree.
    if (previous && !previous.chatWorkspace && previous.status === 'review' && previous.workbench && !previous.mergeIntent &&
        !previous.discardPending && !isReadOnlyChat(previous)) {
      const expected = await wt.prepareWorktree(fresh.repoRoot, previous.id, this.root, previous.baseBranch)
      const accepted = previous.subtasks.flatMap(s => s.attempts).findLast(a => a.phase === 'integrated')
      if (!accepted?.baseRevision || !accepted.candidateRevision || expected.worktreePath !== previous.worktreePath || expected.branch !== previous.branch ||
          await wt.checkoutBranch(expected.worktreePath) !== expected.branch ||
          !await wt.isChatIntegration(expected.worktreePath,accepted.baseRevision,accepted.candidateRevision))
        throw new Error('无法核对旧聊天候选的工作树，请先处理原草稿')
      previous.chatWorkspace = {id:previous.id,base:previous.workbench.base,start:previous.workbench.base}
      await this.checkpointChat(previous)
    }
    const lease = previous?.chatWorkspace
    if (!previous || !lease) return false
    const turns = this.chatTurns(lease.id)
    if (turns.some(j => j.mergeIntent || j.discardPending)) throw new Error('会话分支的合并或清理尚待核对')
    if (turns.some(j => j.chatWorkspace?.closed)) return false
    // Failed candidates keep their own retry/pin lifecycle. A pending accepted checkpoint can still be continued.
    const owner = turns.findLast(j => j.status === 'review' && !j.chatWorkspace?.supersededBy)
    const hasRetainedDraft = turns.some(j => !j.chatWorkspace?.supersededBy && j.subtasks.some(s => s.attempts.some(a => a.pinned)))
    const baseBranch = owner || hasRetainedDraft ? previous.baseBranch : fresh.baseBranch
    const info = await wt.prepareWorktree(fresh.repoRoot, lease.id, this.root, baseBranch)
    const revision = owner?.workbench?.head ?? (hasRetainedDraft ? lease.start : await wt.checkoutHead(fresh.repoRoot))
    if (!existsSync(info.worktreePath)) {
      if (owner || hasRetainedDraft) throw new Error('未合并的聊天工作树缺失，已保留原分支')
      if (!lease.parked) return false
      // A graceful exit released the checkout. Recreate at the same path; the session still has to match this revision.
      Object.assign(job,info)
      job.chatWorkspace = {id:lease.id,base:revision,start:revision}
      this.store.save(job)
      await wt.addWorktree(info.repoRoot,info,revision)
    }
    // If the main branch was rewritten, start a fresh lease rather than resetting a saved checkout.
    if (!owner && !await wt.commitContains(info.worktreePath, await wt.checkoutHead(info.worktreePath), revision)) {
      await this.releaseChatWorkspace(previous, 'replace')
      return false
    }
    await wt.advanceChatCheckout(info, revision)
    Object.assign(job, info)
    const inheritedWarnings = owner?.chatWorkspace?.outOfPlanFiles
    job.chatWorkspace = { id:lease.id, base:owner || hasRetainedDraft ? lease.base : revision, start:revision,
      // Preserve the warnings on the adopted revision before any new stage checkpoints it.
      ...(inheritedWarnings?.length && {outOfPlanFiles:[...inheritedWarnings]}) }
    job.workbench = { base:job.chatWorkspace.base }
    if (!owner && (lease.start !== revision || previous.baseBranch !== baseBranch)) this.store.push(job.id,{kind:'phase', text:'项目基线已更新到 ' + revision})
    this.store.save(job)
    return true
  }

  chatDraft(job: JobInfo) {
    const parent = job.parentId && this.store.jobs.get(job.parentId)
    if (!parent || !job.chatWorkspace || parent.chatWorkspace?.id !== job.chatWorkspace.id ||
        !['failed','cancelled'].includes(parent.status)) return
    const task = parent.subtasks[0]
    const draft = task?.attempts.findLast(a => a.pinned && a.candidateRevision)
    if (draft && !wt.matchesDraftRef(job.repoRoot ?? job.repoPath,task.id,draft.n,draft.candidateRevision!))
      throw new Error('聊天草稿引用发生变化，请先核对上一轮候选')
    return draft
  }

  async chatAttempt(job: JobInfo) {
    return wt.prepareWorktree(job.repoRoot ?? job.repoPath, job.chatWorkspace!.id + '-chat', this.root, job.branch)
  }

  async releaseChatWorkspace(job: JobInfo, mode: 'close' | 'replace' | 'park' = 'close') {
    const lease = job.chatWorkspace
    if (!lease) return
    const root = job.repoRoot ?? job.repoPath
    const turns = this.chatTurns(lease.id)
    const info = await wt.prepareWorktree(root, lease.id, this.root, job.baseBranch)
    const trees = isReadOnlyChat(job) ? [info] : [await this.chatAttempt(job), info]
    if (mode !== 'close') {
      // Check both before removing either. A normal exit leaves a dirty lease available after restart.
      for (const tree of trees) {
        if (existsSync(tree.worktreePath) && !await wt.cleanChatCheckout(tree)) {
          if (mode === 'park') return
          throw new Error('聊天工作树有未处理的更改，已保留原目录，请先核对：' + tree.worktreePath)
        }
      }
    }
    for (const tree of trees) await wt.removeWorktree(root, tree, mode === 'close')
    for (const turn of turns) {
      if (mode === 'park') turn.chatWorkspace!.parked = true
      else turn.chatWorkspace!.closed = true
      turn.worktreePath = ''
    }
    this.store.save(job, turns)
  }

  async releaseIdleChats(conversation?: string) {
    const seen = new Set<string>()
    for (const job of this.store.jobs.values()) {
      const lease = job.chatWorkspace
      if (!lease || seen.has(lease.id) || lease.closed || (conversation && conversation !== job.conversationId)) continue
      seen.add(lease.id)
      const turns = this.chatTurns(lease.id)
      if (!conversation && !isReadOnlyChat(job) &&
          turns.some(j => !['answered', 'discarded', 'merged'].includes(j.status) ||
            // An answer-only writable Goal can still resume on this exact checkout.
            (j.goal?.kind === 'chat' && ['active', 'paused', 'blocked'].includes(j.goal.status)))) continue
      await this.releaseChatWorkspace(job,conversation ? 'close' : 'park')
    }
  }

  async checkpointChat(job: JobInfo, expectedHead?: string) {
    const lease = job.chatWorkspace
    if (!lease) return
    const root = job.repoRoot ?? job.repoPath
    const head = await wt.checkoutHead(job.worktreePath)
    if (expectedHead && head !== expectedHead) throw new Error('聊天候选在恢复核对期间已变化')
    if (!job.workbench) job.workbench = {base:lease.base}
    job.workbench.head = head
    await wt.setWorkbenchRef(root, job.id, head)
    lease.turnFiles = await wt.changedFilesBetween(root, lease.start, head)
    job.changedFiles = lease.base === lease.start ? lease.turnFiles : await wt.changedFilesBetween(root, lease.base, head)
    if (job.chatSession) job.chatSession.baseRevision = head
    const older = this.chatTurns(lease.id).filter(j => j.id !== job.id && j.status === 'review' && !j.chatWorkspace?.supersededBy)
    const warnings = new Set([...older.flatMap(j => j.chatWorkspace?.outOfPlanFiles ?? []),
      ...job.subtasks.flatMap(s => s.attempts.flatMap(a => a.outOfPlanFiles ?? []))])
    if (warnings.size) lease.outOfPlanFiles = [...warnings]
    for (const turn of older) turn.chatWorkspace!.supersededBy = job.id
    try { this.store.save(job, older) }
    catch (error) {
      for (const turn of older) delete turn.chatWorkspace!.supersededBy
      throw error
    }
    for (const turn of older) this.store.notify(turn,true)
  }

  async getDiff(id: string): Promise<DiffFile[]> {
    const j = this.store.must(id)
    if (j.chatWorkspace && j.workbench?.head && j.status === 'review')
      return wt.getDiff(j.repoRoot ?? j.repoPath,j,j.workbench.head,j.workbench.base)
    if (!j.worktreePath || j.mode === 'consensus' || isInspectionJob(j) || ['answered','queued','merged','discarded'].includes(j.status)) return []
    return wt.getDiff(j.repoRoot ?? j.repoPath, j)
  }

  private workbenchJob(scope: WorkbenchScope) {
    const job = this.store.jobs.get(scope?.jobId)
    if (!job || job.deletedAt !== undefined) throw new Error('找不到这轮对话')
    return job
  }

  private workbenchSource(scope: WorkbenchScope, job = this.workbenchJob(scope)): WorkbenchSource {
    const project = job.repoRoot ? { root: job.repoRoot } : { root: job.repoPath, repositoryPath: true as const }
    if (scope.target === 'project') return { ...project, base: 'HEAD' }
    if (scope.target === 'job') {
      const saved = job.workbench
      const revision = workbenchRevision(job)
      if (saved && revision) return { ...project, base: saved.base, revision }
      if (saved && job.worktreePath && !['answered', 'merged', 'discarded'].includes(job.status) && existsSync(job.worktreePath)) {
        return { root: job.worktreePath, base: saved.base }
      }
      const discussion = job.consensus?.snapshotCommit
      if (discussion) return { ...project, base: discussion, revision: discussion }
      if (job.status === 'queued' || (job.status === 'planning' && !job.worktreePath)) throw new Error('本轮正在等待创建工作区')
      if (job.changedFiles) throw new Error('这轮旧对话只保存了改动文件清单，没有逐行差异或文件快照')
      throw new Error('这轮对话没有可读取的工作区快照')
    }
    if (scope.target !== 'subtask') throw new Error('未知的工作区范围')
    const task = job.subtasks.find(s => s.id === scope.subtaskId)
    if (!task) throw new Error('这轮对话没有这个子任务')
    const attempt = task.attempts.findLast(a => a.result !== 'skipped')
    if (!attempt) throw new Error('子任务尚无实际执行的模型')
    const saved = attempt.workbench
    if (saved?.head) return { ...project, base: saved.base, revision: saved.head }
    if (!attempt.result && saved && attempt.worktreePath && existsSync(attempt.worktreePath)) {
      return { root: attempt.worktreePath, base: saved.base }
    }
    if (!attempt.result && ['running', 'verifying'].includes(task.status)) throw new Error('正在准备这次尝试的工作区')
    throw new Error('这次尝试没有保留可读取的文件快照')
  }

  async workbenchFiles(scope: WorkbenchScope, dir = '') {
    return listWorkbenchFiles(this.workbenchSource(scope), dir)
  }

  async workbenchRead(scope: WorkbenchScope, path: string) {
    return readWorkbenchFile(this.workbenchSource(scope), path)
  }

  async workbenchMedia(scope: WorkbenchScope, path: string) {
    return readWorkbenchMedia(this.workbenchSource(scope), path)
  }

  async workbenchBytes(scope: WorkbenchScope, path: string, limit: number) {
    return readWorkbenchBytes(this.workbenchSource(scope), path, limit)
  }

  async workbenchChanges(scope: WorkbenchScope): Promise<WorkbenchChanges> {
    const job = this.workbenchJob(scope)
    if (scope.target === 'job' && job.status === 'merged' && !workbenchRevision(job) && job.changedFiles) {
      return { files: job.changedFiles.slice(0, WORKBENCH_ENTRY_LIMIT), truncated: job.changedFiles.length > WORKBENCH_ENTRY_LIMIT }
    }
    return listWorkbenchChanges(this.workbenchSource(scope, job))
  }

  async workbenchPatch(scope: WorkbenchScope, path: string) {
    return readWorkbenchPatch(this.workbenchSource(scope), path)
  }

  private editableReviewJob(job: JobInfo): { repo: string; base: string; worktreePath: string } {
    if (job.mode === 'consensus') throw new Error('讨论快照为只读，无法修改')
    if (job.permissionMode === 'plan') throw new Error('计划回合没有可编辑的代码工作区')
    if (job.status !== 'review') throw new Error('只能在待合并（review）状态的候选工作区中修改或还原文件')
    if (job.mergeIntent || job.discardPending) throw new Error('当前回合正在合并或清理中，请稍后再试')
    if (job.chatWorkspace?.supersededBy || job.chatWorkspace?.closed)
      throw new Error('此回合改动已被后续回合取代，请在最新待合并回合中操作')
    if (!job.worktreePath || !existsSync(job.worktreePath) || !job.workbench?.base)
      throw new Error('这轮候选工作区已不可用，无法操作')
    return { repo: job.repoRoot ?? job.repoPath, base: job.workbench.base, worktreePath: job.worktreePath }
  }

  private async commitReviewUpdate(job: JobInfo, repo: string, base: string, worktreePath: string, message: string) {
    await wt.commitAll(worktreePath, message)
    const head = await wt.checkoutHead(worktreePath)
    job.workbench = { base, head }
    if (job.dispatchSoul) {
      // Invalidate before the next fallible read. An interrupted save cannot endorse a new HEAD.
      job.workbenchCheck = {revision:head,status:'pending'}
      if (job.finalReview) job.finalReview.stale = true
    }
    delete job.finalCheck
    if (job.goal?.status === 'verified') {
      job.goal.status = 'blocked'
      job.goal.reason = '工作台已更新候选，请继续目标以重新验证当前版本。'
    }
    if (job.dispatchSoul) this.store.save(job)
    await wt.setWorkbenchRef(repo, job.id, head)
    job.changedFiles = await wt.changedFilesBetween(repo, base, head)
    if (job.chatWorkspace) {
      job.chatWorkspace.turnFiles = await wt.changedFilesBetween(repo, job.chatWorkspace.start, head)
      if (job.chatSession) job.chatSession.baseRevision = head
    }
    if (!job.dispatchSoul && job.finalReview) {
      const tree = await wt.checkoutTree(worktreePath).catch(()=>undefined)
      job.finalReview.stale = !tree || tree !== job.finalReview.tree
    }
    this.store.touch(job)
    return head
  }

  async workbenchWrite(scope: WorkbenchScope, path: string, text: string): Promise<WorkbenchWriteResult> {
    if (scope.target !== 'project' && scope.target !== 'job') throw new Error('子任务快照不支持直接编辑')
    const job = this.workbenchJob(scope)
    if (scope.target === 'project') {
      const source: WorkbenchSource = job.repoRoot
        ? { root: job.repoRoot, base: 'HEAD' }
        : { root: job.repoPath, repositoryPath: true, base: 'HEAD' }
      return writeWorkbenchFile(source, path, text)
    }
    return this.withLock(job.id, async () => {
      const { repo, base, worktreePath } = this.editableReviewJob(job)
      const saved = await writeWorkbenchFile({ root: worktreePath, base }, path, text)
      const revision = await this.commitReviewUpdate(job, repo, base, worktreePath, 'baton: 工作台编辑 ' + saved.path)
      return { ...saved, revision }
    })
  }

  async workbenchRevertFile(scope: WorkbenchScope, path: string): Promise<WorkbenchRevertResult> {
    if (scope.target !== 'job') throw new Error('只能在待合并回合的整轮改动中还原单个文件')
    const job = this.workbenchJob(scope)
    return this.withLock(job.id, async () => {
      const { repo, base, worktreePath } = this.editableReviewJob(job)
      const reverted = await revertWorkbenchFile(worktreePath, base, path)
      const revision = await this.commitReviewUpdate(job, repo, base, worktreePath, 'baton: 还原文件 ' + reverted.path)
      return { path: reverted.path, revision, remainingFiles: job.changedFiles?.length ?? 0 }
    })
  }

  async removeJobWorkspace(job: JobInfo) {
    const repo = job.repoRoot ?? job.repoPath
    const saved = job.workbench
    if (saved && !saved.head) {
      saved.head = workbenchRevision(job) ?? await branchRevision(repo, job.branch)
      if (saved.head) {
        await wt.setWorkbenchRef(repo, job.id, saved.head).catch(err => console.warn('保存工作台 Git 引用失败', err))
        this.store.save(job)
      }
    }
    await wt.removeWorktree(repo, job)
  }

  async closeInspectionWorkspace(job: JobInfo) {
    if (!job.worktreePath) return
    if (job.chatWorkspace && isReadOnlyChat(job)) {
      job.workbench = {base:job.chatWorkspace.start, head:job.chatWorkspace.start}
      await wt.setWorkbenchRef(job.repoRoot ?? job.repoPath, job.id, job.chatWorkspace.start)
      job.worktreePath = ''
      this.store.save(job)
      return
    }
    await this.cleanupAttempts(job)
    await this.withLock(job.id, () => this.removeJobWorkspace(job))
    job.worktreePath = ''
  }

  /** Journal the evidence pointer before the only checkout can be removed, including during restart. */
  async secureAttempt(job: JobInfo, task: SubtaskInfo, attempt: Attempt): Promise<boolean> {
    const cwd = attempt.worktreePath
    if (!cwd || !attempt.baseRevision || !existsSync(join(cwd,'.git'))) return !attempt.retainedCheckout
    try {
      const revision = await wt.snapshotAltarEvidence(cwd,attempt.baseRevision,attempt.candidateRevision)
      if (revision) {
        await wt.setAltarEvidenceRef(job.repoRoot ?? job.repoPath,task.id,attempt.n,revision)
        attempt.altarEvidenceRevision = revision
      }
      delete attempt.retainedCheckout
    } catch {
      attempt.retainedCheckout = true
    }
    this.store.save(job)
    return !attempt.retainedCheckout
  }

  async dropAttempt(job: JobInfo, info: wt.WorktreeInfo, attempt: Attempt, keep = false) {
    try {
      await unlinkDeps(info.worktreePath)
      if (!keep) await this.withLock(job.id, () => wt.removeWorktree(job.repoRoot ?? job.repoPath, info))
      attempt.worktreePath = undefined
      attempt.branch = undefined
    } catch (err) {
      // keep the path recorded so discard/merge can retry the cleanup
      console.error('cleanup failed', err)
    }
  }

  /** Release retained drafts and retry cleanup of worktrees recorded before an interruption. */
  async cleanupAttempts(job: JobInfo, subtasks = job.subtasks, preserveAltar = false) {
    for (const s of subtasks) {
      for (const a of s.attempts) {
        // Recovery can defer an unbacked checkout, but merge cleanup must secure it first.
        if (a.retainedCheckout && job.status !== 'discarded') {
          if (preserveAltar) continue
          if (!await this.secureAttempt(job,s,a))
            throw new Error('未能保存旧草稿，已保留隔离工作树。检查磁盘后请重试清理。')
        }
        if (preserveAltar && a.worktreePath && a.result!=='passed' && s.type!=='inspect') {
          if (a.retainedCheckout || a.altarTag?.endsWith(' a:ptr:checkout#r' + a.n)) continue
          if (job.dispatchSoul && !await this.secureAttempt(job,s,a)) continue
        }
        if (a.worktreePath && a.branch) {
          await this.dropAttempt(job, { worktreePath: a.worktreePath, branch: a.branch, baseBranch: job.branch }, a)
        }
        if (!a.candidateRevision) await this.releaseBatchScope(job,s,a)
      }
    }
    this.store.save(job)
  }

  async recordBatchChanges(cwd: string, task: SubtaskInfo, a: Attempt, revision?: string) {
    const scope = a.batchApproval
    if (!scope) return
    const changed = await wt.editedPaths(cwd,scope.tree,revision)
    const outside = changed.filter(file => !scope.paths.includes(file))
    const previous = a.outOfPlanFiles ?? []
    a.outOfPlanFiles = outside
    if (outside.join('\0') === previous.join('\0')) return
    const detail = outside.length ? '发现整批方案清单之外的改动：' + outside.join('、') : '候选已无整批方案清单之外的改动'
    this.store.push(task.id,{kind:'phase',text:'权限说明 · ' + detail})
  }

  async releaseBatchScope(job: JobInfo, task: SubtaskInfo, a: Attempt) {
    if (a.batchApproval?.privateRef) await wt.setBatchTreeRef(job.repoRoot ?? job.repoPath,task.id,a.n)
    delete a.batchApproval
  }

  async pin(job: JobInfo, task: SubtaskInfo, attempt: Attempt, base: string, revision: string) {
    await this.recordBatchChanges(job.repoRoot ?? job.repoPath,task,attempt,revision)
    if (attempt.candidateRevision !== revision) clearCandidateApproval(attempt)
    Object.assign(attempt, { baseRevision: base, candidateRevision: revision, pinned: false })
    this.store.save(job) // the attempt branch protects the candidate until its private ref exists
    await wt.setDraftRef(job.repoRoot ?? job.repoPath, task.id, attempt.n, revision)
    if (attempt.workbench) attempt.workbench.head = revision
    attempt.pinned = true
    this.store.save(job)
  }

  async forgetCandidate(job: JobInfo, task: SubtaskInfo, attempt: Attempt) {
    await wt.setDraftRef(job.repoRoot ?? job.repoPath, task.id, attempt.n)
    delete attempt.pinned
    clearCandidateApproval(attempt)
    delete attempt.candidateRevision
    if (attempt.batchApproval) attempt.outOfPlanFiles = []
    if (attempt.workbench) delete attempt.workbench.head
    this.store.save(job)
  }

  async releasePins(job: JobInfo, task: SubtaskInfo, keep?: Attempt, preserveAltar = false, keepEvidence = false) {
    const preserveSource = keep && job.mode === 'auto' && !job.strategy?.custom && task.type !== 'inspect'
    const retained = preserveSource && retainedDraft(task)
    for (const a of task.attempts) {
      if (a === keep || a === retained || (preserveSource && inheritsFallbackDraft(a,keep))) continue
      if ((keep || preserveAltar) && (a.altarTag || a.altarEvidenceRevision || a.retainedCheckout) && a.result !== 'passed') continue
      if (a.altarEvidenceRevision && !keepEvidence) {
        await wt.setAltarEvidenceRef(job.repoRoot ?? job.repoPath,task.id,a.n)
        delete a.altarEvidenceRevision
      }
      await this.releaseBatchScope(job,task,a)
      if (a.pinned === undefined) continue
      await wt.setDraftRef(job.repoRoot ?? job.repoPath, task.id, a.n)
      delete a.pinned
    }
    this.store.save(job)
  }
}

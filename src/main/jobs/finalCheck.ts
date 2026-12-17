import { createHash } from 'node:crypto'
import { needsWorkbenchReview } from '../../shared/jobs'
import { staleEditCheck } from './editCheckSettings'
import { measureLatency } from './turnLatency'
import type { FinalCheckMode, JobInfo, RepoSettings } from '../../shared/types'
import { formatCheckFailureReport, stripAnsi } from '../../shared/checkDiagnostics'
import { MergeCheckSettingsError, type ProjectMergePlan } from '../core/projectMerge'
import { linkDeps, runCheck, unlinkDeps } from '../core/verify'
import * as wt from '../core/worktree'
import { errMsg, type JobContext } from './context'
import {
  capRelatedInputs,
  effectiveFinalCheckMode,
  extractTypecheckCommand,
  filterOutTypeOnlyChanges,
  hasVitestProject,
  relatedVitestCommand,
  requiresFullFinalCheck,
  selectRelatedInputs
} from './relatedChecks'

type Receipt = NonNullable<JobInfo['finalCheck']>
export type ExpectedVersion = Pick<Receipt, 'revision' | 'targetHead'>

export function sameMergeVersion(proof: ExpectedVersion, plan: ProjectMergePlan) {
  return proof.revision === plan.revision && proof.targetHead === plan.targetHead
}

export function resolveEffectiveFinalCheckMode(repo: RepoSettings, topLevel: string, forceFullCheck = false): FinalCheckMode {
  if (forceFullCheck) return 'full'
  const configured = effectiveFinalCheckMode(repo)
  if (configured !== 'related') return configured
  if (hasVitestProject(topLevel)) return 'related'
  return repo.finalCheckCommand?.trim() ? 'full' : 'off'
}

export async function cleanCheckWorkspace(ctx: JobContext, job: JobInfo) {
  const repo = job.repoRoot ?? job.repoPath
  const tree = await wt.prepareWorktree(repo, job.id + '-final-check', ctx.trees.root, job.baseBranch)
  await unlinkDeps(tree.worktreePath)
  await wt.removeWorktree(repo, tree)
}

// The quick command supplies the type check. Adding a full command may now require escalation
// for configuration changes or too many inputs, even when both Git revisions are unchanged.
function relatedSettingsHash(repo: RepoSettings) {
  return createHash('sha256').update(JSON.stringify([repo.checkCommand.trim(), !!repo.finalCheckCommand?.trim()])).digest('hex')
}

export function approvedFinalCheck(ctx: JobContext, job: JobInfo, plan: ProjectMergePlan, forceFullCheck = false) {
  if (needsWorkbenchReview(job) || staleEditCheck(ctx,job) ||
      (job.dispatchSoul && job.workbench?.head && job.workbench.head !== plan.revision)) return false
  const repo = ctx.settings.repo(job.repoPath)
  const mode = resolveEffectiveFinalCheckMode(repo, plan.topLevel, forceFullCheck)
  if (mode === 'off') return true
  const proof = job.finalCheck
  if (!proof || proof.status !== 'passed' || !sameMergeVersion(proof, plan)) return false
  if (proof.linkDeps !== repo.linkNodeModules) return false
  if (plan.mergedTree && proof.tree !== plan.mergedTree) return false
  if (proof.mode === 'related') {
    return mode === 'related' && proof.relatedSettingsHash === relatedSettingsHash(repo)
  }
  // Related checks can escalate to a full suite. Bind that receipt to the actual command
  // on both reuse and final write. Older receipts without a mode only recorded full checks.
  const command = repo.finalCheckCommand?.trim()
  return (proof.mode === 'full' || proof.mode === undefined) && !!command && proof.command === command
}

/**
 * Reuses a subtask's passed host+related check when the proposed merge produces the exact same Git tree
 * and all touched files were already covered by that single verified attempt.
 */
function canReuseSubtaskCheck(job: JobInfo, plan: ProjectMergePlan, changedPaths: string[], repo: RepoSettings): boolean {
  if ((job.dispatchSoul && job.workbench?.head) || !plan.mergedTree || requiresFullFinalCheck(changedPaths)) return false
  const codeSubtasks = job.subtasks.filter(s => s.type !== 'inspect')
  if (!codeSubtasks.length) return false
  const quickCmd = repo.checkCommand.trim()
  if (!quickCmd) return false
  const expectedTypecheck = extractTypecheckCommand(plan.topLevel, quickCmd)
  if (expectedTypecheck && !/\b(?:typecheck|tsc)\b/i.test(quickCmd)) return false

  for (const task of codeSubtasks) {
    if (task.status !== 'passed') continue
    const match = task.attempts.findLast(a =>
      a.phase === 'integrated' &&
      a.result === 'passed' &&
      a.checkedRevision === a.candidateRevision &&
      a.checkedTree === plan.mergedTree &&
      a.checkedRelated === true &&
      (a.checkCommand?.trim() ?? '') === quickCmd
    )
    if (!match) continue
    if (codeSubtasks.length === 1) return true
    if (match.acceptancePaths?.length && changedPaths.every(p => match.acceptancePaths!.includes(p))) return true
  }
  return false
}

/** Test the proposed merge, including target-branch changes, without holding the project write lock. */
export async function checkFinalVersion(
  ctx: JobContext,
  job: JobInfo,
  plan: ProjectMergePlan,
  signal: AbortSignal,
  options?: { forceFullCheck?: boolean }
) {
  const forceFullCheck = options?.forceFullCheck === true
  const settings = ctx.settings.repo(job.repoPath)
  const initialMode = resolveEffectiveFinalCheckMode(settings, plan.topLevel, forceFullCheck)
  if (initialMode === 'off') return
  const fullCommand = settings.finalCheckCommand?.trim() ?? ''
  if (initialMode === 'full' && !fullCommand) {
    throw new MergeCheckSettingsError('当前项目未配置全量检查命令，请在「设置 → 当前项目」填写后再运行全量检查。')
  }
  if (approvedFinalCheck(ctx, job, plan, forceFullCheck)) return

  let runMode: FinalCheckMode = initialMode
  const preChangedPaths = plan.touchedPaths
    ? plan.touchedPaths.map(t => t.path)
    : await wt.editedPaths(plan.topLevel, plan.targetHead, plan.revision)

  if (runMode === 'related') {
    const configHit = requiresFullFinalCheck(preChangedPaths)
    if (configHit && fullCommand) {
      runMode = 'full'
      ctx.store.push(job.id, { kind: 'phase', text: `合并前检查 · 改动涉及 ${configHit}，自动升级为全量检查` })
    } else if (canReuseSubtaskCheck(job, plan, preChangedPaths, settings)) {
      job.finalCheck = {
        status: 'passed',
        mode: 'related',
        relatedSettingsHash: relatedSettingsHash(settings),
        reused: true,
        revision: plan.revision,
        targetHead: plan.targetHead,
        tree: plan.mergedTree,
        command: 'reused-subtask-check',
        linkDeps: settings.linkNodeModules,
        durationMs: 0
      }
      ctx.store.push(job.id, { kind: 'phase', text: '合并前相关检查 · 代码树与子任务验收完全一致，已复用检查结果' })
      ctx.store.touch(job)
      return
    }
  }

  const tree = await wt.prepareWorktree(plan.topLevel, job.id + '-final-check', ctx.trees.root, job.baseBranch)
  const receipt: Receipt = {
    status: 'running',
    mode: runMode,
    relatedSettingsHash: runMode === 'related' ? relatedSettingsHash(settings) : undefined,
    revision: plan.revision,
    targetHead: plan.targetHead,
    command: runMode === 'full' ? fullCommand : 'vitest related',
    linkDeps: settings.linkNodeModules
  }
  job.finalCheck = receipt
  ctx.store.touch(job)
  let created = false
  try {
    try {
      const preview = plan.mergedTree ? await wt.previewCommit(plan.topLevel, plan.mergedTree, plan.targetHead, plan.revision) : plan.targetHead
      await wt.addWorktree(plan.topLevel, tree, preview)
      created = true
      if (!plan.mergedTree) await wt.mergeWorktree(tree.worktreePath, { ...tree, baseBranch: tree.branch }, plan.revision)
      const head = await wt.checkoutHead(tree.worktreePath)
      receipt.tree = await wt.checkoutTree(tree.worktreePath)
      if (settings.linkNodeModules) await linkDeps(job.repoPath, tree.worktreePath)

      let command = fullCommand
      if (runMode === 'related') {
        const changedPaths = plan.touchedPaths
          ? plan.touchedPaths.map(t => t.path)
          : await wt.editedPaths(tree.worktreePath, plan.targetHead, head)
        const related = selectRelatedInputs(tree.worktreePath, changedPaths)
        if (!related.hasCodeChanges) {
          receipt.command = 'related-no-code-changes'
          receipt.durationMs = 0
          receipt.status = 'passed'
          ctx.store.push(job.id, { kind: 'phase', text: '合并前相关检查 · 本轮仅含非代码改动，跳过测试' })
          return
        }
        const { runtimeFiles } = await filterOutTypeOnlyChanges(tree.worktreePath, plan.targetHead, head, related.sourceFiles)
        const capped = capRelatedInputs(related.testFiles, runtimeFiles)
        if ((related.omitted > 0 || capped.omitted > 0) && fullCommand) {
          runMode = 'full'
          receipt.mode = 'full'
          delete receipt.relatedSettingsHash
          command = fullCommand
          ctx.store.push(job.id, { kind: 'phase', text: '合并前检查 · 改动文件超过相关检查上限，自动升级为全量检查' })
        } else {
          const typecheckCmd = extractTypecheckCommand(tree.worktreePath, settings.checkCommand)
          const relatedCmd = capped.files.length ? relatedVitestCommand(capped.files) : undefined
          command = [typecheckCmd, relatedCmd].filter(Boolean).join(' && ')
          if (!command) {
            receipt.command = 'related-no-tests'
            receipt.durationMs = 0
            receipt.status = 'passed'
            ctx.store.push(job.id, { kind: 'phase', text: '合并前相关检查 · 无受影响测试需要执行' })
            return
          }
        }
      }

      receipt.command = command
      receipt.mode = runMode
      ctx.store.touch(job)
      const label = runMode === 'related' ? '合并前相关检查' : '合并前全量检查'
      if (job.permissionMode === 'ask' || job.permissionMode === 'acceptEdits') {
        const allowed = await ctx.approvals.request({
          jobId: job.id, taskId: job.id, agent: 'baton', model: '宿主',
          kind: 'host_check', toolName: 'check', title: label, detail: '候选 ' + plan.revision + ' · 目标 ' + plan.targetHead,
          command, cwd: tree.worktreePath
        }, signal)
        if (!allowed) throw new Error(`${label}未获授权`)
      }
      signal.throwIfAborted()
      ctx.store.push(job.id, { kind: 'phase', text: `${label} · ${plan.revision} · ${command}` })
      const startedAt = Date.now()
      const checkCommand = command
      const result = await measureLatency(ctx.store, job.id, 'final-check', () => runCheck(tree.worktreePath, checkCommand, signal), signal)
      const durationMs = Date.now() - startedAt
      receipt.durationMs = durationMs
      const cleanDetail = stripAnsi(result.output).slice(-2000)
      ctx.store.push(job.id, { kind: 'tool_result', ok: result.ok, detail: cleanDetail })
      signal.throwIfAborted()
      if (!result.ok) {
        receipt.status = result.timedOut ? 'timed-out' : 'failed'
        if (result.environment) receipt.environment = true
        const report = formatCheckFailureReport({
          timedOut: result.timedOut,
          output: result.output,
          assertion: result.assertion,
          diagnostics: result.diagnostics,
          durationMs,
          subject: label
        })
        if (report.failedFiles.length) receipt.failedFiles = report.failedFiles
        if (report.firstError) receipt.firstError = report.firstError
        if (report.testCounts) receipt.testCounts = report.testCounts
        throw new Error(report.detail)
      }
      const headChanged = await wt.checkoutHead(tree.worktreePath) !== head
      if (!headChanged) await wt.restoreLineEndingOnlyChanges(tree.worktreePath)
      if (headChanged || await wt.hasTrackedChanges(tree.worktreePath))
        throw new Error(`${label}改变了待验证代码，请核对检查命令。`)
    } finally {
      if (created) {
        await unlinkDeps(tree.worktreePath)
        await wt.removeWorktree(plan.topLevel, tree)
      }
    }
    receipt.status = 'passed'
  } catch (error) {
    if (receipt.status === 'running') receipt.status = signal.aborted ? 'interrupted' : 'failed'
    receipt.detail = errMsg(error)
    throw error
  } finally {
    ctx.store.touch(job)
  }
}

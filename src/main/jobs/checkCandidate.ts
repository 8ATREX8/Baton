import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { measureLatency } from './turnLatency'
import type { Attempt, JobInfo, SubtaskInfo } from '../../shared/types'
import { NO_CODE_CHANGES } from '../../shared/jobs'
import { PermissionDeniedError } from '../../shared/permissionMode'
import * as wt from '../core/worktree'
import { runCheck } from '../core/verify'
import { AttemptFailure, ensureScope } from './candidate'
import type { JobContext } from './context'
import { moveAttempt } from './state'
import { excerpt } from './handoffLedger'
import { capRelatedInputs, filterOutTypeOnlyChanges, hasVitestProject, RELATED_INPUT_LIMIT, relatedVitestCommand, requiresFullFinalCheck, selectRelatedInputs } from './relatedChecks'

export const TARGETED_TEST_LIMIT = 8
export const TARGETED_TEST_TIMEOUT_MS = 5 * 60_000

const INTEGRATION_TEST = /(?:^|\/)[^/]+\.integration\.test\.[cm]?[jt]sx?$/i
const DOM_TEST = /(?:^|\/)[^/]+\.dom\.test\.[cm]?[jt]sx?$/i
const IGNORED_PREFIX = /^(?:\.baton-worktrees|\.tmp-test|node_modules)\//
const UNSAFE_SHELL_CHARS = /[&|<>^%!;"'`$\r\n]/
const VITEST_CONFIGS = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.cts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.cjs']

function safeRelativeTestPath(path: string): boolean {
  if (!path || path.startsWith('-') || path.startsWith('/') || path.includes('\\') || IGNORED_PREFIX.test(path)) return false
  if (UNSAFE_SHELL_CHARS.test(path)) return false
  return !path.split('/').some(part => !part || part === '.' || part === '..')
}

export function selectTargetedTestFiles(worktreePath: string, changedPaths: string[], limit = TARGETED_TEST_LIMIT): { files: string[]; omitted: number } {
  const integration: string[] = []
  const dom: string[] = []
  for (const path of changedPaths) {
    if (!safeRelativeTestPath(path)) continue
    const isIntegration = INTEGRATION_TEST.test(path)
    const isDom = !isIntegration && DOM_TEST.test(path)
    if (!isIntegration && !isDom) continue
    try {
      if (!statSync(join(worktreePath, path)).isFile()) continue
    } catch { continue }
    if (isIntegration) integration.push(path)
    else dom.push(path)
  }
  const matched = [...integration.sort(), ...dom.sort()]
  return { files: matched.slice(0, limit), omitted: Math.max(0, matched.length - limit) }
}

export function supportsVitest(worktreePath: string): boolean {
  const bin = process.platform === 'win32' ? 'vitest.cmd' : 'vitest'
  if (existsSync(join(worktreePath, 'node_modules', '.bin', bin)) || existsSync(join(worktreePath, 'node_modules', 'vitest'))) return true
  if (VITEST_CONFIGS.some(file => existsSync(join(worktreePath, file)))) return true
  const pkgPath = join(worktreePath, 'package.json')
  if (!existsSync(pkgPath)) return true
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string>
    }
    if (pkg.dependencies?.vitest || pkg.devDependencies?.vitest) return true
    return Object.values(pkg.scripts ?? {}).some(script => typeof script === 'string' && /\bvitest\b/i.test(script))
  } catch {
    return false
  }
}

export function targetedTestCommand(files: string[]): string {
  const runner = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const args = files.map(file => /\s/.test(file) ? `"${file}"` : file)
  // Name the reporter: Vitest picks its minimal reporter, which hides console output from passing tests, whenever it
  // detects an AI agent in the environment (AI_AGENT, CLAUDECODE, …). The evidence kept for review must not depend on
  // how Baton was launched.
  return `${runner} vitest run --reporter=default ${args.join(' ')}`
}

// Read HEAD itself: a check can commit, switch branches, or detach HEAD.
async function refreshHead(ctx: JobContext, job: JobInfo, task: SubtaskInfo, a: Attempt, info: wt.WorktreeInfo) {
  const head = await wt.checkoutHead(info.worktreePath)
  if (head === a.candidateRevision) {
    // Commands can leave out-of-scope files without moving HEAD, even on failure.
    await ensureScope(job,task,a,info.worktreePath)
    return
  }
  if (a.workbenchEdit) throw new AttemptFailure('check-failed','宿主检查改变了工作台提交，请核对检查命令后再验证原版本。')
  const diff = await wt.getReviewDiff(job.worktreePath, info, head, a.baseRevision)
  if (diff.kind !== 'content') {
    await ctx.trees.forgetCandidate(job, task, a)
    throw new AttemptFailure('no-changes', NO_CODE_CHANGES + '。' + diff.evidence)
  }
  await ctx.trees.pin(job, task, a, diff.base, diff.revision)
  // A failing check can commit too. Classify the new snapshot before offering it as repair input.
  await ensureScope(job,task,a,info.worktreePath)
  return diff
}

// The worktree still owns a commit until its journalled ref update completes.
export async function recoverChecking(ctx: JobContext, job: JobInfo, task: SubtaskInfo, a: Attempt) {
  if ((a.failureCode === 'check-timeout' || a.failureCode === 'check-unavailable') && a.pinned && a.candidateRevision) return
  if (a.worktreePath && a.branch && existsSync(join(a.worktreePath, '.git'))) {
    try { await refreshHead(ctx, job, task, a, {worktreePath:a.worktreePath, branch:a.branch, baseBranch:job.branch}) }
    catch (err) {
      if (!(err instanceof AttemptFailure) || (err.code !== 'no-changes' && err.code !== 'outside-scope')) throw err
      a.failureCode = err.code
      a.feedback = err.message
      ctx.store.save(job)
      return
    }
  }
  if (!a.pinned && a.baseRevision && a.candidateRevision) await ctx.trees.pin(job, task, a, a.baseRevision, a.candidateRevision)
  else if (a.batchApproval && a.candidateRevision) await ctx.trees.recordBatchChanges(job.repoRoot ?? job.repoPath,task,a,a.candidateRevision)
}

export async function checkCandidate(ctx: JobContext, job: JobInfo, task: SubtaskInfo, a: Attempt, info: wt.WorktreeInfo,
  signal: AbortSignal, evidence?: string, editQuickCommand?: string) {
  await ensureScope(job,task,a,info.worktreePath)
  const configured = a.checkCommand
  if (job.permissionMode === 'plan') throw new PermissionDeniedError('只读计划不能执行宿主检查')
  if (!configured) {
    if (job.dispatchSoul) {
      a.cause = 'environment'
      a.failureCode = 'check-unavailable'
      a.feedback = '待宿主验证，请配置项目检查命令，再点击「重新验证此版本」。候选已保留。'
      ctx.store.save(job)
      throw new AttemptFailure(a.failureCode,a.feedback)
    }
    a.checkNote = '全量待宿主验证（项目未配置检查命令）。'
    return evidence
  }
  // A one-off transforming check can stabilize. A command that commits every time must go back for repair.
  // Do not replace the project's quick checks with a distinct folded final command.
  // For workbench edits both commands must come from the same receipt, even across a settings change.
  const quick = job.dispatchSoul && task.foldedStepCount
    ? editQuickCommand ?? ctx.settings.repo(job.repoPath).checkCommand.trim() : ''
  const commands = quick && quick !== configured ? [quick,configured] : [configured]
  let stage = 0
  let run = 1
  for (;;) {
    const command = commands[stage]
    const start = a.candidateRevision!
    if (job.permissionMode === 'ask' || job.permissionMode === 'acceptEdits') {
      const allowed = await ctx.approvals.request({ jobId:job.id, subtaskId:task.id, taskId:task.id, attemptN:a.n,
        agent:a.ref.agent, model:a.ref.model, protocol:ctx.models.protocol(a.ref), kind:'host_check', toolName:'check',
        title:'运行宿主验收命令', detail:'候选提交 ' + start, command, cwd:info.worktreePath }, signal)
      signal.throwIfAborted()
      if (!allowed) throw new PermissionDeniedError('验收命令未获授权')
      if (await wt.checkoutHead(info.worktreePath) !== start || await wt.hasTrackedChanges(info.worktreePath)) {
        throw new PermissionDeniedError('等待授权期间候选工作树已变化，请重新核对后续接检查')
      }
    }
    ctx.store.push(task.id, {kind:'phase', text:'验收 · 运行检查命令 · ' + start})
    ctx.store.push(task.id, {kind:'tool', name:'check', detail:command})
    delete a.scopeChecked
    const c = await measureLatency(ctx.store, task.id, 'quick-check', () => runCheck(info.worktreePath, command, signal), signal)
    const cleanOutput = stripVTControlCharacters(c.output)
    const tail = cleanOutput.slice(-1500)
    const leadLines: string[] = []
    if (!c.ok && c.diagnostics?.failedFiles?.length) {
      const shown = c.diagnostics.failedFiles.slice(0, 5).join('、')
      leadLines.push(`失败文件：${shown}${c.diagnostics.failedFiles.length > 5 ? ` 等共 ${c.diagnostics.failedFiles.length} 个` : ''}`)
    }
    const leadError = c.assertion || (!c.ok ? c.diagnostics?.firstError : undefined)
    if (leadError && !tail.includes(leadError)) leadLines.push(leadError)
    const feedback = leadLines.length ? leadLines.join('\n') + '\n输出末尾：\n' + tail : tail
    ctx.store.push(task.id, {kind:'tool_result', ok:c.ok, detail:c.ok ? cleanOutput.slice(-2000) : feedback})
    // A killed check may have left a half-transformed checkout. Revalidate its pinned input.
    if (c.timedOut || (!c.ok && c.environment && !c.assertion && !signal.aborted)) {
      delete a.checkedRevision
      delete a.checkedTree
      delete a.checkedRelated
      delete a.checkNote
      a.cause = 'environment'
      a.failureCode = c.timedOut ? 'check-timeout' : 'check-unavailable'
      a.feedback = (c.timedOut ? '快速检查超时' : '宿主检查环境不可用') + '，已保留候选 ' + a.candidateRevision + '。可重新验证此版本。\n' + feedback
      ctx.store.save(job)
      throw new AttemptFailure(a.failureCode, a.feedback)
    }
    const changed = await refreshHead(ctx, job, task, a, info).catch(err => {
      if (!c.ok && err instanceof AttemptFailure && err.code === 'no-changes') {
        throw new AttemptFailure(err.code, err.message + '\n检查命令未通过：\n' + feedback)
      }
      throw err
    })
    signal.throwIfAborted()
    if (c.ok) {
      const restoredEol = await wt.restoreLineEndingOnlyChanges(info.worktreePath)
      if (restoredEol.length) {
        ctx.store.push(task.id, { kind:'phase', text:`验收 · 已还原 ${restoredEol.length} 个仅行尾变化的已跟踪文件` })
      }
    }
    const dirty = c.ok && await wt.hasTrackedChanges(info.worktreePath)
    if (!c.ok || dirty || (changed && run === 2)) {
      const reason = !c.ok ? '检查命令未通过' :
        dirty ? '检查命令留下未提交的已跟踪文件改动，候选提交尚未通过检查。请在接手的草稿中修复后重新验证' :
        '检查命令连续改变 HEAD，最终候选尚未通过宿主检查'
      a.cause = dirty ? 'environment' : 'quality'
      moveAttempt(a, 'rejected')
      a.failureCode = 'check-failed'
      a.feedback = a.workbenchEdit && !c.ok && !feedback.trim()
        ? '检查命令未通过，未返回错误信息。请核对「设置 → 当前项目」中的检查命令。'
        : reason + '：\n' + feedback
      a.checkFailureSummary = excerpt(reason + '：\n' + (c.assertion || stripVTControlCharacters(feedback)),1100)
      ctx.store.save(job)
      // This rejection and its draft are durable. A later integration or discard retries old-ref cleanup.
      if (!a.workbenchEdit) await ctx.trees.releasePins(job, task, a).catch(err => console.warn('清理之前的草稿引用失败', err))
      throw new AttemptFailure('check-failed', a.feedback)
    }
    if (changed) { evidence = changed.evidence; stage = 0; run++; continue }
    if (++stage < commands.length) continue
    let note = '候选 ' + start + ' 的宿主检查 `' + commands.join('`、`') + '` 已通过。\n' + tail
    const alreadyFullSuite = /^npm(?:\.cmd)?\s+test$/i.test(command.trim())
    let checkedRelated = alreadyFullSuite
    if (!alreadyFullSuite && a.baseRevision && supportsVitest(info.worktreePath)) {
      const edited = await wt.editedPaths(info.worktreePath, a.baseRevision, start)
      const targeted = selectTargetedTestFiles(info.worktreePath, edited)
      const vitestProject = hasVitestProject(info.worktreePath)
      const related = vitestProject ? selectRelatedInputs(info.worktreePath, edited) : undefined
      let followUpCmd: string | undefined
      let followUpFiles: string[] = []
      let followUpOmitted = 0
      let isRelatedRun = false
      if (related?.sourceFiles.length) {
        const { runtimeFiles } = await filterOutTypeOnlyChanges(info.worktreePath, a.baseRevision, start, related.sourceFiles)
        if (runtimeFiles.length) {
          const capped = capRelatedInputs(targeted.files, runtimeFiles)
          followUpFiles = capped.files
          followUpOmitted = related.omitted + capped.omitted
          followUpCmd = relatedVitestCommand(followUpFiles)
          isRelatedRun = true
        } else if (targeted.files.length) {
          followUpFiles = targeted.files
          followUpOmitted = targeted.omitted
          followUpCmd = targetedTestCommand(targeted.files)
        }
      } else if (targeted.files.length) {
        followUpFiles = targeted.files
        followUpOmitted = targeted.omitted
        followUpCmd = targetedTestCommand(targeted.files)
      }

      if (followUpCmd) {
        const approvalTitle = isRelatedRun ? '运行候选相关测试' : '运行候选改动测试'
        const stageLabel = isRelatedRun ? '候选相关测试' : '候选改动测试'
        if (job.permissionMode === 'ask' || job.permissionMode === 'acceptEdits') {
          const allowed = await ctx.approvals.request({ jobId:job.id, subtaskId:task.id, taskId:task.id, attemptN:a.n,
            agent:a.ref.agent, model:a.ref.model, protocol:ctx.models.protocol(a.ref), kind:'host_check', toolName:'check',
            title:approvalTitle, detail:'候选提交 ' + start + ' · ' + followUpFiles.join('、'), command:followUpCmd, cwd:info.worktreePath }, signal)
          signal.throwIfAborted()
          if (!allowed) throw new PermissionDeniedError(`${stageLabel}命令未获授权`)
          if (await wt.checkoutHead(info.worktreePath) !== start || await wt.hasTrackedChanges(info.worktreePath)) {
            throw new PermissionDeniedError('等待授权期间候选工作树已变化，请重新核对后续接检查')
          }
        }
        ctx.store.push(task.id, { kind:'phase', text:`验收 · ${isRelatedRun ? '补跑相关测试' : '补跑改动测试'}（${followUpFiles.length} 个文件）· ${start}` })
        ctx.store.push(task.id, { kind:'tool', name:'check', detail:followUpCmd })
        const selectedCommand = followUpCmd
        delete a.scopeChecked
        const tc = await measureLatency(ctx.store, task.id, 'related-check', () => runCheck(info.worktreePath, selectedCommand, signal, TARGETED_TEST_TIMEOUT_MS), signal)
        const cleanTOutput = stripVTControlCharacters(tc.output)
        const tTail = cleanTOutput.slice(-1500)
        const tLeadLines: string[] = []
        if (!tc.ok && tc.diagnostics?.failedFiles?.length) {
          const shown = tc.diagnostics.failedFiles.slice(0, 5).join('、')
          tLeadLines.push(`失败文件：${shown}${tc.diagnostics.failedFiles.length > 5 ? ` 等共 ${tc.diagnostics.failedFiles.length} 个` : ''}`)
        }
        const tLeadError = tc.assertion || (!tc.ok ? tc.diagnostics?.firstError : undefined)
        if (tLeadError && !tTail.includes(tLeadError)) tLeadLines.push(tLeadError)
        const tFeedback = tLeadLines.length ? tLeadLines.join('\n') + '\n输出末尾：\n' + tTail : tTail
        ctx.store.push(task.id, { kind:'tool_result', ok:tc.ok, detail:tc.ok ? cleanTOutput.slice(-2000) : tFeedback })
        if (tc.timedOut || (!tc.ok && tc.environment && !tc.assertion && !signal.aborted)) {
          delete a.checkedRevision
          delete a.checkedTree
          delete a.checkedRelated
          delete a.checkNote
          a.cause = 'environment'
          a.failureCode = tc.timedOut ? 'check-timeout' : 'check-unavailable'
          a.feedback = (tc.timedOut ? `${stageLabel}超时` : `${stageLabel}环境不可用`) + '，已保留候选 ' + a.candidateRevision + '。可重新验证此版本。\n' + tFeedback
          ctx.store.save(job)
          throw new AttemptFailure(a.failureCode, a.feedback)
        }
        const tChanged = await refreshHead(ctx, job, task, a, info).catch(err => {
          if (!tc.ok && err instanceof AttemptFailure && err.code === 'no-changes') {
            throw new AttemptFailure(err.code, err.message + `\n${stageLabel}未通过：\n` + tFeedback)
          }
          throw err
        })
        signal.throwIfAborted()
        if (tc.ok) {
          const restoredEol = await wt.restoreLineEndingOnlyChanges(info.worktreePath)
          if (restoredEol.length) {
            ctx.store.push(task.id, { kind:'phase', text:`验收 · 已还原 ${restoredEol.length} 个仅行尾变化的已跟踪文件` })
          }
        }
        const tDirty = tc.ok && await wt.hasTrackedChanges(info.worktreePath)
        if (!tc.ok || tDirty || tChanged) {
          const reason = !tc.ok ? `${stageLabel}未通过` :
            tDirty ? `${stageLabel}留下未提交的已跟踪文件改动，候选提交尚未通过检查。请在接手的草稿中修复后重新验证` :
            `${stageLabel}改变了 HEAD，最终候选尚未通过宿主检查`
          a.cause = tDirty ? 'environment' : 'quality'
          moveAttempt(a, 'rejected')
          a.failureCode = 'check-failed'
          a.feedback = reason + '：\n' + tFeedback
          a.checkFailureSummary = excerpt(reason + '：\n' + (tc.assertion || stripVTControlCharacters(tFeedback)), 1100)
          ctx.store.save(job)
          if (!a.workbenchEdit) await ctx.trees.releasePins(job, task, a).catch(err => console.warn('清理之前的草稿引用失败', err))
          throw new AttemptFailure('check-failed', a.feedback)
        }
        const limitUsed = isRelatedRun ? RELATED_INPUT_LIMIT : TARGETED_TEST_LIMIT
        const extra = followUpOmitted ? `\n（另有 ${followUpOmitted} 个改动文件超过单次上限 ${limitUsed}，将在合并前检查中覆盖。）` : ''
        note += `\n\n候选 ${start} 的${isRelatedRun ? '相关测试' : '改动测试'} \`${followUpCmd}\`（${followUpFiles.length} 个文件）已通过。\n${tTail}${extra}`
      }
      checkedRelated = vitestProject && followUpOmitted === 0 && !requiresFullFinalCheck(edited)
    }
    a.checkedRevision = start
    a.checkedTree = await wt.checkoutTree(info.worktreePath)
    if (checkedRelated) a.checkedRelated = true
    else delete a.checkedRelated
    a.checkNote = note
    return evidence
  }
}

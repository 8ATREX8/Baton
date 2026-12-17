import { measureLatency } from './turnLatency'
import type { Attempt, JobInfo, ModelRef, SubtaskInfo } from '../../shared/types'
import { existsSync } from 'node:fs'
import { NO_CODE_CHANGES } from '../../shared/jobs'
import { COMPACT_BLOCKED_MARKER, isCompactTransport, isPrefixCacheTransport, isPseudo4bTransport, parseAltarWorkReceipt, resolveDispatchTransportMode, type AltarStatus } from '../../shared/dispatchTransport'
import { runAgent } from '../core/agents'
import { turnBackground } from './turnBackground'
import { FINDINGS_SCHEMA, SCOPED_FINDINGS_SCHEMA } from '../core/router'
import { checkedVote, requiredReviewVotes, isManuallyApproved, pendingReviewEvidence } from '../../shared/acceptance'
import { modelCause, outcome } from '../core/routingHistory'
import { checkInspection, type Inspection } from '../core/inspection'
import { linkDeps } from '../core/verify'
import { checkCandidate, recoverChecking } from './checkCandidate'
import { formatProjectRulesForPrompt } from '../projectRules'
import * as wt from '../core/worktree'
import { buildExecutorPromptParts, CHAT_OUTPUTS_NOTE, withFileMentionHint, MANUAL_ANSWER_MARKER, manualPrompt, NEEDS_PROJECT_MARKER } from '../prompts'
import { excerpt } from './handoffLedger'
import { collectOutputs } from './outputs'
import { errMsg, missingProjectSource, type JobContext } from './context'
import { altarAttemptTag, AttemptFailure, finishCandidate } from './candidate'
import { doneTask, moveAttempt, moveTask, resumeAttempt, retainedDraft, settleAttempt, startAttempt } from './state'
import { requiredInspectTools, UnavailableError, type AvailabilityLookup } from './models'
import { JobStateSaveError } from './store'
import { PermissionDeniedError } from '../../shared/permissionMode'
import { executionPermission } from './executionPermission'
import { formatReviewBreakerStopReason, nextRung, rankFor, rankLabel, retryFloor, retryStart, reviewRejectionBreaker, sameExecutor, type ReviewRejectionBreaker, type RungChoice } from './nextRung'
import { actuallyExecuted, attemptSelectionLabel, buildAttemptSelection, interruptedFallback } from '../../shared/attemptSelection'
import { retryConstraints } from '../../shared/retryLadder'
import { fallbackModelsForDraft, rejectedPin } from '../../shared/fallbackRetry'
import { bandFor, routeLadder } from '../core/router'
import { roleChoice } from './roleAuthorization'
import { diagnoseRetry, diagnosisCheckpoint } from './diagnostics'
import { chatContinuation, executorIdentity, retrySessionId } from './executorSession'
import { boundedInspectionTarget } from './reassessment'
import { chatGoalProgress, chatGoalPrompt, ensureGoalRepairScope, goalQuota } from './goals'

export interface FallbackGrant { ref: ModelRef; source: Attempt; sha: string; samples: number }
export type SlotAdmission = 'ready' | 'recheck' | 'cancelled'

export async function runSubtask(ctx: JobContext, job: JobInfo, s: SubtaskInfo, signal: AbortSignal,
  slots: { acquire(connection: string, readOnly?: boolean): Promise<SlotAdmission>; release(): void }, grant?: FallbackGrant) {
  if (job.permissionMode === 'plan' && s.type !== 'inspect') throw new PermissionDeniedError('只读计划不能派出修改任务')
  const repo = ctx.settings.repo(job.repoPath)
  // A goal may have only a full check configured. Never publish an unchecked SOUL candidate.
  const hostCommand = repo.checkCommand.trim() || (job.dispatchSoul && job.goal?.command) || ''
  // A folded step names the project's final gate, not a permanent copy of an obsolete quick command.
  const foldedCheck = job.dispatchSoul && s.foldedStepCount
    ? (repo.finalCheckMode !== 'off' && repo.finalCheckCommand?.trim()) || hostCommand
    : s.foldedCheckCommand
  const strategy = job.mode === 'auto' ? job.strategy ?? ctx.settings.strategy(job.strategyId) : undefined
  const transportMode = job.dispatchSoul ? 'pseudo-4b-self' : job.mode === 'auto' ? resolveDispatchTransportMode() : 'baseline'
  const pseudo4b = isPseudo4bTransport(transportMode)
  const altarWork = pseudo4b && s.type !== 'inspect'
  const compactWriteDone = (isCompactTransport(transportMode) || altarWork) && s.type !== 'inspect'
  const last = s.attempts.at(-1)
  const inspectionSnapshot = s.type === 'inspect' && s.resumedAt
    ? s.attempts.findLast(a => a.result === 'passed' && !a.inspectionOutcomes)?.baseRevision : undefined
  if (last?.candidateRevision && (last.phase === 'checking' || last.phase === 'reviewing' || last.phase === 'integrating')) {
    if (await slots.acquire(last.ref.agent) === 'cancelled' || signal.aborted) { moveTask(s, 'cancelled'); return }
  }
  if (last?.phase === 'checking' && last.candidateRevision) {
    await recoverChecking(ctx, job, s, last)
    if (last.failureCode === 'outside-scope') {
      s.stopReason = last.feedback
      moveTask(s, 'failed')
      ctx.store.save(job)
      return
    }
  }
  const resume = !interruptedFallback(last) && last?.candidateRevision && (last.phase === 'checking' || last.phase === 'reviewing' || last.phase === 'integrating') ? last : undefined
  if (resume && !resume.pinned) await ctx.trees.pin(job, s, resume, resume.baseRevision!, resume.candidateRevision!)
  if (resume?.worktreePath && resume.branch) {
    if (altarWork && !await ctx.trees.secureAttempt(job,s,resume)) {
      s.stopReason='隔离工作树尚有无法保存的改动，请保留现场，检查磁盘后再重验。'
      moveTask(s,'failed')
      ctx.store.save(job)
      return
    }
    await ctx.trees.dropAttempt(job, { worktreePath: resume.worktreePath, branch: resume.branch, baseBranch: job.branch }, resume)
  }
  const lastRung = last?.rung ?? Math.max(0, s.attempts.length - 1)
  const managed = strategy && !strategy.custom && s.type !== 'inspect' ? strategy : undefined
  const trial=ctx.models.evidenceAttempt(job,s)
  const catalog = trial?.catalog ?? ctx.models.options()
  const dispatch = (r: ModelRef, lookup: AvailabilityLookup) => {
    const choice=strategy
      ? roleChoice(ctx.models,ctx.settings,job,s,r,'executor',!!s.resumedAt,s.roleOverride,undefined,lookup) : {ref:r}
    return trial && choice.ref && !sameExecutor(r,choice.ref) ? {reason:'证据旁跑不替换已选的执行席位'} : choice
  }
  const floor=managed && (trial ? trial.decision.reason==='ranked' ? trial.decision.floor ?? undefined : undefined :
    s.roleOverride?.rank ?? retryFloor(s,managed,catalog) ?? job.roleAuthorization?.models.find(m=>
      s.ladder[0]?.agent===m.identity.connection && s.ladder[0].model===m.identity.optionId)?.rank)
  const original = last?.fallbackDraftSha && !grant && !resume ? retainedDraft(s,catalog) : undefined
  const canDiagnose = () => {
    if (job.mode!=='auto' || grant || original) return false
    if (!job.dispatchSoul) return !altarWork
    const pair=s.attempts.filter(a=>a.result!=='skipped').slice(-2)
    return pair.length===2 && pair.every(a=>!a.checkFailureSummary && a.failureCode!=='outside-scope' &&
      (a.failureCode==='no-changes' || a.cause==='quality'))
  }
  const retryDraft = () => grant?.source ?? (managed ? retainedDraft(s,catalog) : s.attempts.findLast(a=>a.failureCode!=='outside-scope' && rejectedPin(a)))
  if (grant) {
    ctx.models.checkFallbackModel(job,grant.ref)
    if (!fallbackModelsForDraft(job,s,grant.source,catalog).some(ref => sameExecutor(ref,grant.ref)))
      throw new Error('当前策略或推理档已变化，请重新确认低档备用')
    if (grant.source.candidateRevision !== grant.sha || !wt.matchesDraftRef(job.repoRoot ?? job.repoPath,s.id,grant.source.n,grant.sha))
      throw new Error('高档来源草稿已经变更，请重新确认低档备用')
  }
  const start = managed ? retryStart(s) : last?.phase === 'rejected' ? Math.min(lastRung + 1, s.ladder.length - 1) : lastRung
  let manualContinuation = !!last
  let pending = resume
  let finalRepair = false
  let breakerTripped: ReviewRejectionBreaker | undefined
  let altarStop: string | undefined
  const sameTier = (prior: Attempt, ref: ModelRef, rank = rankFor(ref,catalog)) => {
    const previous = prior.selection?.rank ?? rankFor(prior.ref,catalog)
    return previous !== undefined && rank !== undefined ? previous === rank : sameExecutor(prior.ref,ref)
  }
  for (let cursor = start; !signal.aborted && !finalRepair && !goalQuota(job);) {
    if (trial?.decision.reason==='unverified' && s.attempts.length) break
    const lookup = ctx.models.availabilityForDecision()
    const decisions = s.ladder.map(r => dispatch(r,lookup))
    const current = {...s,ladder:decisions.map((d,i)=>d.ref ?? s.ladder[i])}
    const effective = !trial && managed && routeLadder(s.type,s.difficulty,managed).flatMap(r=>dispatch(r,lookup).ref ?? [])
    const policy = !trial && managed && retryConstraints(managed,effective || [],catalog,floor)
    const allowed = (ref: ModelRef) => (!strategy || decisions.some(d=>d.ref && sameExecutor(d.ref,ref))) && (!policy || policy.eligible(ref))
    const next = decisions[Math.min(cursor,decisions.length-1)]
    if (cursor === start && !resume && !grant && s.resumedAt && next?.waitUntil) {
      s.stopReason=next.reason
      moveTask(s,'failed')
      ctx.store.touch(job)
      return
    }
    const continuingRef = pending
    if (!job.dispatchSoul && strategy && !continuingRef && !grant && !original && !manualContinuation) {
      const breaker = reviewRejectionBreaker(s.attempts, catalog)
      if (breaker) {
        breakerTripped = breaker
        break
      }
    }
    let override = false
    let choice: RungChoice | undefined
    if (grant) choice = {rung:grant.source.rung ?? 0,ref:grant.ref}
    else if (original) {
      if (!allowed(original.ref)) break
      choice = {rung:original.rung ?? 0,ref:original.ref,repair:'manual'}
    }
    else if (continuingRef) choice = {rung:continuingRef.rung ?? lastRung,ref:continuingRef.ref}
    else if (s.roleOverride && !finalRepair && current.ladder[0] && allowed(current.ladder[0])) {
      choice={rung:0,ref:current.ladder[0]}
      override=true
    } else if (managed) {
      choice = nextRung(current,cursor,floor,catalog,allowed,r => !ctx.models.unavailability(r,lookup),manualContinuation)
      if (!choice && manualContinuation && last?.rung !== undefined) {
        const replacement=decisions[last.rung]?.ref
        if (replacement && !sameExecutor(replacement,last.ref) && allowed(replacement))
          choice={rung:last.rung,ref:replacement}
      }
    } else if (decisions[cursor]?.ref) choice = {rung:cursor,ref:decisions[cursor].ref!}
    if (!choice && s.type === 'inspect' && cursor < decisions.length && !ctx.models.hasInspectTools(s.ladder[cursor].agent,requiredInspectTools(s))) {
      cursor++
      continue
    }
    if (job.dispatchSoul && !continuingRef && !grant && !override && !original) {
      // One repair and one different worker per explicit run. A broken endpoint never gets a self-repair.
      const ran = s.attempts.slice(last ? last.n : 0).filter(a=>a.result!=='skipped')
      const prior=ran.at(-1)
      const self=prior && (prior.cause==='quality' || prior.failureCode==='no-changes') &&
        !ran.some((a,i)=>i>0 && sameExecutor(a.ref,ran[i-1].ref))
      const usable=(ref:ModelRef)=>allowed(ref) && !ctx.models.unavailability(ref,lookup) && !ctx.models.cooling(ref)
      const cross=ran.some(a=>!sameExecutor(a.ref,ran[0].ref))
      const repair=self && usable(prior.ref)
      const rung=repair ? prior.rung ?? 0 : cross ? -1 :
        current.ladder.findIndex((ref,i)=>i>=cursor && usable(ref) && !ran.some(a=>sameExecutor(a.ref,ref)))
      choice=rung>=0 ? {rung,ref:current.ladder[rung],...(repair && {repair:'auto' as const})} : undefined
      if (!choice) altarStop=(prior ? '已停止自动返工。'+(prior.feedback ?? '') : '本单授权的执行者与候补均不可用。')
    } else if (pseudo4b && !continuingRef && !job.dispatchSoul) {
      const executed = s.attempts.filter(a => a.execFinishedAt !== undefined || actuallyExecuted(a))
      const previous = executed.at(-1)
      if (previous) {
        const same = executed.slice(1).filter((a,index) => sameTier(executed[index],a.ref,a.selection?.rank)).length
        const cross = executed.length - 1 - same
        const quality = previous.cause === 'quality' || previous.failureCode === 'no-changes'
        if (!quality || (same >= 1 && cross >= 1)) {
          altarStop = quality ? 'Altar 已达到返工上限。' + (previous.feedback ?? '') : previous.feedback
          break
        }
        const previousRung = current.ladder.findIndex(ref => sameExecutor(ref,previous.ref))
        if (!grant && !original && same < 1 && previousRung >= 0 &&
            allowed(previous.ref) && !ctx.models.unavailability(previous.ref,lookup)) {
          choice = {rung:previousRung,ref:previous.ref,repair:'auto'}
        }
        const priorRank = previous.selection?.rank ?? rankFor(previous.ref,catalog)
        const canEscalate = (ref: ModelRef) => {
          const rank = rankFor(ref,catalog)
          return cross < 1 && (grant || (rank !== undefined && priorRank !== undefined && rank > priorRank))
        }
        if (choice && (sameTier(previous,choice.ref) ? same >= 1 : !canEscalate(choice.ref))) {
          // The next available rung may still be in the same tier as the exhausted repair.
          const rung = !grant && !original && !override && cross < 1
            ? current.ladder.findIndex((ref,index) => index >= cursor && allowed(ref) && canEscalate(ref) && !ctx.models.unavailability(ref,lookup))
            : -1
          choice = rung >= 0 ? {rung,ref:current.ladder[rung]} : undefined
          if (!choice) altarStop = 'Altar 已达到返工上限。' + (previous.feedback ?? '')
        }
      }
    }
    if (!choice) break
    const draft = retryDraft() ?? (job.chatWorkspace && !last ? ctx.trees.chatDraft(job) : undefined)
    const checkpoint = canDiagnose() && !continuingRef ? diagnosisCheckpoint(s.attempts,choice.repair === 'auto' ? 'self-repair' : 'retry') : undefined
    if (checkpoint && !checkpoint.expertDiagnosis && !ctx.models.unavailability(choice.ref,lookup)) {
      if (await diagnoseRetry(ctx,job,s,checkpoint,draft,signal,slots) === 'cancelled') break
      continue // Recheck execution authorization, quota and admission after the independent read.
    }
    const admission = await slots.acquire(choice.ref.agent)
    if (admission === 'cancelled' || signal.aborted) break
    if (admission === 'recheck') continue // A queued turn may wake after its model or authorization has changed.
    if (goalQuota(job)) { slots.release(); break }
    finalRepair = finalRepair || override || (!!choice.repair && !altarWork) || !!grant || !!continuingRef?.fallbackDraftSha
    const {rung:i,ref} = choice
    cursor = i + 1
    pending = undefined
    const attempt = continuingRef ?? startAttempt(s.attempts.length + 1, ref, grant ? undefined : i)
    if (grant) attempt.fallbackDraftSha = grant.sha
    const continuing = attempt === resume
    if (!continuing) {
      const previous = s.attempts.findLast(actuallyExecuted)
      const prior = s.attempts.at(-1)
      const manual = !!grant || choice.repair === 'manual' || (manualContinuation && previous && sameExecutor(previous.ref,ref))
      const trigger = manual ? 'manual' : choice.repair === 'auto' ? 'quality' : prior?.cause === 'quota' || prior?.cause === 'environment' ? prior.cause : undefined
      attempt.selection = buildAttemptSelection(job,s,attempt,catalog,{trigger,auto:choice.repair === 'auto',floorRank:floor,
        draftFromAttempt:draft?.n,authorizedSource:grant?.source,samples:grant?.samples})
    }
    manualContinuation = false
    if (!continuing) s.attempts.push(attempt)
    else resumeAttempt(attempt)
    moveTask(s, 'running')
    const triggerLabel = attempt.selection?.trigger === 'quota' ? ' · 额度分流' : attempt.selection?.trigger === 'environment' ? ' · 不可用替补' : ''
    ctx.store.push(s.id, { kind: 'phase', text: continuing ? '续接已保存的候选提交 · ' + attempt.candidateRevision :
      `第 ${attempt.n} 次尝试 · ${ctx.models.modelLabel(ref)}（${attemptSelectionLabel(attempt.selection)}${triggerLabel}）` })
    if (!continuing && attempt.selection) ctx.store.push(s.id, {kind:'phase', text:'选人依据 · ' + attempt.selection.reason})

    let info: wt.WorktreeInfo | undefined
    let batchStarted = false
    let altarStatus: AltarStatus | undefined
    let keepDirtyCheckout = false
    const skipUnavailable = (snapshot: AvailabilityLookup) => {
      const blocked = ctx.models.unavailability(ref,snapshot)
      if (!blocked) return false
      const row = snapshot(ref.agent)
      const state = row?.state
      if (row?.until) attempt.unavailableUntil = row.until
      settleAttempt(attempt, 'skipped', state && ['blocked','overage','budget'].includes(state) ? 'quota' : 'environment')
      attempt.feedback = blocked
      ctx.store.push(s.id, { kind: 'phase', text: '跳过 · ' + attempt.feedback })
      return true
    }
    try {
      ctx.store.touch(job)
      if (!continuing && skipUnavailable(lookup)) {
        if (altarWork && !job.dispatchSoul) break
        continue
      }
      info = await measureLatency(ctx.store, s.id, 'attempt-workspace', () => ctx.trees.withLock(job.id, async () => {
        const chatExecution = job.chatWorkspace && !altarWork && !continuing && !draft
        const tree = chatExecution ? await ctx.trees.chatAttempt(job) : await wt.prepareWorktree(job.repoRoot ?? job.repoPath, `${s.id}-a${attempt.n}`, ctx.trees.root, job.branch)
        const revision = continuing ? attempt.candidateRevision! : inspectionSnapshot ?? await wt.discussionRevision(job.worktreePath, job.branch)
        attempt.worktreePath = tree.worktreePath
        attempt.branch = tree.branch
        if (!continuing) {
          attempt.baseRevision = revision
          attempt.workbench = { base: revision }
        }
        ctx.store.save(job)
        if (chatExecution && existsSync(tree.worktreePath)) await wt.advanceChatCheckout(tree, revision)
        else await wt.addWorktree(tree.repoRoot, tree, revision)
        return tree
      }), signal)
      if (continuing) {
        const manualApproved = !requiredReviewVotes(job,s) && isManuallyApproved(attempt)
        const needsHost = !manualApproved && pendingReviewEvidence(attempt) === 'host-pending'
        const configuredCheck = foldedCheck ?? hostCommand
        const reconfigured = needsHost || attempt.failureCode === 'check-unavailable' ||
          (job.dispatchSoul && attempt.failureCode === 'check-timeout')
        if (!manualApproved && (!attempt.checkCommand || (reconfigured && (configuredCheck || job.dispatchSoul))))
          attempt.checkCommand = configuredCheck
        if (needsHost && !attempt.checkCommand) throw new AttemptFailure('review-evidence-pending','待宿主验证：请配置必要检查，再续验本候选。')
        if (attempt.phase === 'checking' || needsHost || (!manualApproved && attempt.checkCommand && attempt.checkedRevision !== attempt.candidateRevision)) {
          delete attempt.checkedRevision
          delete attempt.checkNote
          moveAttempt(attempt, 'checking')
          // pin() archives existing votes if the host changes HEAD.
          ctx.store.save(job)
          if (repo.linkNodeModules) await linkDeps(job.repoPath, info.worktreePath)
          await checkCandidate(ctx, job, s, attempt, info, signal)
          moveAttempt(attempt, strategy && (job.reviewMode !== 'off' || (job.dispatchSoul && s.skipReview)) ? 'reviewing' : 'integrating')
        }
        await finishCandidate(ctx, job, s, attempt, info, signal, strategy, undefined, altarWork)
        return
      }
      // A different job may have exhausted the provider while Git prepared this workspace.
      const afterSetup = ctx.models.availabilityForDecision()
      if (skipUnavailable(afterSetup)) {
        if (altarWork && !job.dispatchSoul) break
        continue
      }
      const explicitDispatchChoice = !!grant || (!!s.roleOverride && override && !!s.resumedAt &&
        !s.attempts.slice(0,-1).some(a => a.startedAt >= s.resumedAt! && sameExecutor(a.ref,ref) && a.result !== 'skipped'))
      const verifyDispatch=(snapshot: AvailabilityLookup) => {
        if (!strategy) return
        ctx.models.checkTarget(job,ref,explicitDispatchChoice,s.id)
        if (job.dispatchSoul || !explicitDispatchChoice) ctx.models.checkDispatch(ref)
        if (grant) return
        const decision=dispatch(s.ladder[i] ?? ref,snapshot)
        if (!decision.ref || !sameExecutor(decision.ref,ref)) throw new UnavailableError(decision.reason ?? '执行模型身份或授权已更改，请重新选择')
      }
      verifyDispatch(afterSetup)
      if (grant) ctx.models.checkFallbackModel(job,ref,afterSetup)
      const checkCommand = foldedCheck ?? (hostCommand || (draft?.failureCode === 'check-failed' ? draft.checkCommand : '') || '')
      let handoff = ''
      if (draft) {
        if (await wt.stageReviewedDraft(info.worktreePath, draft.candidateRevision!)) {
          handoff = `已接手第 ${draft.n} 次尝试的草稿。用 git diff --cached 查看已有改动，按验收意见继续修订。`
        } else {
          throw new AttemptFailure('merge-conflict', '上一份草稿与最新集成版本冲突，已回退本次续接，保留原草稿及验收意见。')
        }
        ctx.store.push(s.id, { kind:'phase', text:handoff })
      }
      const advice = checkpoint?.expertDiagnosis?.advice
      if (advice) handoff += '\n只读专家诊断（根因与最小修复建议）：\n' + advice
      if (s.type !== 'inspect' && repo.linkNodeModules) await linkDeps(job.repoPath, info.worktreePath)
      attempt.startedAt = Date.now()
      ctx.store.touch(job)
      const previous = s.attempts.slice(0, -1).filter(a => (!a.quota || a === draft) && a.result !== 'skipped')
      const chatGoal = job.goal?.kind === 'chat' && job.goal.status === 'active' ? job.goal : undefined
      const chat = !chatGoal && job.manualChat && attempt.n === 1 && !continuing && !draft
        ? chatContinuation(ctx,job,ctx.models.registry?.get(ref.agent),ref,info.worktreePath) : undefined
      const executionRoot = info.worktreePath
      const attachRepo = job.repoContext === 'local' || job.repoContext === 'remote'
      const background = attachRepo || (!job.dispatchSoul && !altarWork)
        ? await measureLatency(ctx.store, s.id, 'context', () => turnBackground(ctx, job, ref, s.id, executionRoot, signal, attempt.n), signal)
        : ''
      const buildPrompt = async (): Promise<{prompt: string; systemPrompt?: string}> => {
        const objective = job.mode === 'manual' ? await ctx.withConversation(job, job.prompt) : undefined
        const projectRules = await formatProjectRulesForPrompt(executionRoot, repo.injectProjectRules)
        const appendix = altarWork ? '' : (handoff ? '\n\n' + handoff : '')
        if (objective !== undefined) {
          return {prompt: background + (projectRules ?? '') +
            manualPrompt(chatGoal ? chatGoalPrompt(chatGoal, objective) : objective,
              ctx.models.registry?.get(ref.agent)?.protocol === 'antigravity-cli' ? job.repoPath : undefined, checkCommand, !chatGoal) +
            (draft?.feedback ? '\n上次反馈：' + draft.feedback : '') + (job.manualChat ? '\n\n' + CHAT_OUTPUTS_NOTE : '') + appendix}
        }
        const { systemPrefix, userBody, handoffChars } = buildExecutorPromptParts(
          s, job.appliedPlan ? job.prompt : job.planSummary, previous, job.connectionSnapshot, checkCommand, job.subtasks, {transportMode, projectRules})
        attempt.handoffChars = handoffChars
        if (job.dispatchSoul || isPrefixCacheTransport(transportMode)) return {systemPrompt: systemPrefix, prompt: background + userBody + appendix}
        return {prompt: background + systemPrefix + '\n\n' + userBody + appendix}
      }
      const resumedPrompt = chat?.memorySyncNote
        ? chat.memorySyncNote + '\n\n' + withFileMentionHint(job.prompt)
        : withFileMentionHint(job.prompt)
      const {prompt, systemPrompt} = chat?.session ? {prompt: background + resumedPrompt} :
        await measureLatency(ctx.store, s.id, 'context', buildPrompt, signal)
      if (s.type === 'inspect') {
        const findingsSchema = s.outcomes?.length ? SCOPED_FINDINGS_SCHEMA : FINDINGS_SCHEMA
        const target = job.dispatchSoul || inspectionSnapshot ? undefined : boundedInspectionTarget(job,s)
        const schema = target ? {...findingsSchema,required:[...findingsSchema.required,'retainPlan'],
          properties:{...findingsSchema.properties,retainPlan:{type:'boolean'}}} : findingsSchema
        const inspectionPrompt = (inspectionSnapshot && s.findings ? prompt + '\n同一快照中已保存的原调查报告，请核对证据并补齐逐项结论：\n' +
          s.findings : prompt) + (target ? '\n\n仅用于是否跳过可选重估：只有调查确认现有计划足够、没有新风险、无需新增写入路径或补充实施要求，且覆盖没有局限时，retainPlan 才填 true；任何不确定性都填 false。该字段不是验收证据。\n下游计划：' +
          JSON.stringify(target) : '')
        const r = await measureLatency(ctx.store, s.id, 'execute', () => ctx.models.readModel<Inspection>(
          job, ref, inspectionPrompt, schema, executionRoot, s.id, signal,undefined,verifyDispatch,requiredInspectTools(s),explicitDispatchChoice,systemPrompt), signal)
        attempt.execFinishedAt = Date.now()
        attempt.usage = r.usage
        if (r.usage?.costUsd) ctx.store.recordUsage(job)
        attempt.quota = r.quota || (job.goal && r.failure?.kind === 'quota') || undefined
        signal.throwIfAborted()
        if (!r.ok) { attempt.cause = modelCause(r.failure?.kind); throw new Error(r.error || '调查执行失败') }
        const priorQualityTries = s.attempts.filter(a => a !== attempt && outcome(a) === 'quality').length
        const canRetrySourceFormat = !finalRepair && priorQualityTries === 0
        const check = checkInspection(r.value, s.requiredTools, { allowSoftSourceWarning: !canRetrySourceFormat })
        if (check.missingSourceFormat && canRetrySourceFormat) {
          if (!decisions.slice(cursor).some(d => !!d.ref)) cursor = i
          attempt.cause = 'quality'
          throw new Error(check.text + ' 若确无直链或对应路径，请保留已核实的结论与具体资料/项目名称并在 limitations 说明。')
        }
        if (check.kind === 'limited') {
          settleAttempt(attempt, 'failed', 'environment')
          attempt.feedback = check.text
          ctx.store.push(s.id, {kind:'phase', text:'调查范围不可用 · ' + check.text})
          break
        }
        if (check.kind === 'incomplete') {
          attempt.cause = 'quality'
          throw new Error(check.text)
        }
        if (s.outcomes?.length) {
          attempt.cause = 'quality'
          const vote = checkedVote(s,attempt.baseRevision!,{pass:true,feedback:'',outcomes:r.value?.outcomes})
          attempt.inspectionOutcomes = vote.outcomes
          if (!vote.pass) {
            if (!('error' in vote)) throw new Error(vote.feedback)
            settleAttempt(attempt, 'failed', 'environment')
            attempt.feedback = vote.error
            break
          }
          delete attempt.cause
        }
        if (attempt.workbench) attempt.workbench.head = attempt.workbench.base
        await ctx.trees.dropAttempt(job, info, attempt)
        info = undefined
        signal.throwIfAborted()
        s.findings = check.text
        if (target && r.value?.retainPlan === true && !r.value.limitations.trim() && !check.softWarning)
          attempt.inspectionRetainsPlan={key:target.key,path:target.path}
        settleAttempt(attempt, 'passed')
        moveTask(s, 'passed')
        ctx.store.push(s.id, {kind:'phase', text:check.softWarning ? '已提交调查结果（含未附直链/路径局限警示）' : '已提交调查结果'})
        return
      }
      let lastResponse: string | undefined
      let explicitAnswer = false
      let progress: ReturnType<typeof chatGoalProgress> | undefined
      let missingSource = ''
      let compactBlocked: string | undefined
      const runOptions = await ctx.models.runOptions(ref,job,explicitDispatchChoice,s.id)
      signal.throwIfAborted()
      const permission = await measureLatency(ctx.store, s.id, 'permission', () => executionPermission(
        ctx,job,s,attempt,executionRoot,prompt,signal,runOptions,explicitDispatchChoice,systemPrompt), signal)
      signal.throwIfAborted()
      batchStarted = !!attempt.batchApproval
      const beforeSend = ctx.models.availabilityForDecision()
      if (skipUnavailable(beforeSend)) {
        if (altarWork && !job.dispatchSoul) break
        continue
      }
      verifyDispatch(beforeSend)
      ctx.models.checkManualSend(ref,job,beforeSend)
      const mode = job.permissionMode ?? 'auto'
      const identity = !grant && !runOptions.attachments?.length ? executorIdentity(job,runOptions.connection,ref) : undefined
      const sessionId = altarWork ? undefined : chat?.session?.id ?? retrySessionId(s.attempts,attempt,draft,identity,mode)
      const execute = (resumeSessionId?: string, message = permission.prompt) => measureLatency(ctx.store, s.id, 'execute', () => ctx.store.previews.run(job, s.id, preview => ctx.models.callModel(ref, s.id, signal, async opts => {
        verifyDispatch(ctx.models.availabilityForDecision())
        return runAgent({
        ...ref,
        ...runOptions,
        mcpServers:ctx.settings.get().mcpServers,
        ...permission.options,
        nativeChat:chat?.native,
        webSearch: job.mode === 'manual' ? job.webSearch : undefined,
        ...(job.mode === 'manual' && job.webSearch === 'live' && {webSearchClient:ctx.webSearch}),
        ...(resumeSessionId && {resumeSessionId,resumeUsageBaseline:chat?.session?.usageTotal ?? draft?.nativeSession?.usageTotal}),
        systemPrompt,
        compactWriteDone,
        ...(altarWork && !job.manualChat && !chatGoal && !chat?.session && !resumeSessionId && mode !== 'ask' && {fastCliExit:true}),
        prompt:resumeSessionId && !chat ? '这是同一子任务的新工作树。只在当前工作目录 ' + info!.worktreePath +
          ' 继续，以当前暂存的草稿和本次验收反馈为准。\n\n' + permission.prompt : message,
        cwd: info!.worktreePath,
        saveImages: !!job.manualChat,
        preview,
        ...opts,
        onEvent: (event, failure) => {
          if (altarWork && (event.kind === 'tool' || event.kind === 'tool_result')) lastResponse = undefined
          if (event.kind === 'text' && event.text.trim()) {
            const text = event.text.trim()
            const end = text.indexOf('\n')
            const marker = end >= 0 ? text.slice(0, end).trim() : text
            if (chatGoal) {
              progress = chatGoalProgress(text)
              lastResponse = progress.text
              if (progress.state !== 'unknown') event = { ...event, text: progress.text }
            } else if (job.mode === 'manual') {
              explicitAnswer = end >= 0 && marker === MANUAL_ANSWER_MARKER
              lastResponse = explicitAnswer ? text.slice(end + 1).trim() : text
              if (explicitAnswer) event = { ...event, text: lastResponse }
            } else if (compactBlocked === undefined) {
              lastResponse = text
              if (!altarWork && compactWriteDone && marker === COMPACT_BLOCKED_MARKER) {
                compactBlocked = (end >= 0 ? text.slice(end + 1).trim().slice(0, 200) : '') || '模型报告子任务受阻。'
              }
              missingSource = marker === NEEDS_PROJECT_MARKER && end >= 0 ? text.slice(end + 1).trim().slice(0, 800) : ''
              if (missingSource) event = { ...event, text: missingSource }
            }
          }
          opts.onEvent(event, failure)
        }
        })
      })), signal)
      const run = await execute(sessionId).then(async result => {
        if (!sessionId || !result.resumeUnavailable || result.ok || result.quota || signal.aborted || permission.denial() || compactBlocked !== undefined) return result
        const current = ctx.models.availabilityForDecision()
        verifyDispatch(current)
        ctx.models.checkRetryModel(job,ref,true,current)
        if (chat?.session) {
          ctx.models.checkManualSend(ref,job,current)
          lastResponse = undefined
          explicitAnswer = false
          ctx.store.push(s.id,{kind:'phase',text:'原生会话不可用，使用历史摘要重新启动'})
          return execute(undefined,(await buildPrompt()).prompt)
        }
        const currentIdentity = executorIdentity(job,ctx.models.registry?.get(ref.agent),ref)
        if (retrySessionId(s.attempts,attempt,draft,currentIdentity,mode) !== sessionId)
          throw new UnavailableError('执行模型或连接配置已更改，已保留草稿')
        ctx.store.push(s.id,{kind:'phase',text:'原生会话无法续接，本次使用暂存草稿与验收反馈重新启动'})
        return execute()
      }).finally(async () => {
        if (job.mode === 'auto' && lastResponse) attempt.lastResponse = excerpt(lastResponse,1200)
        if (attempt.batchApproval) await ctx.trees.recordBatchChanges(info!.worktreePath,s,attempt)
      })
      attempt.execFinishedAt = Date.now()
      attempt.usage = run.usage
      if (run.usage?.costUsd) ctx.store.recordUsage(job)
      attempt.quota = run.quota || (job.goal && run.failure?.kind === 'quota') || undefined
      if (signal.aborted) throw new Error('已取消')
      const denial = permission.denial()
      if (denial) throw new PermissionDeniedError(denial)
      const receipt = altarWork && parseAltarWorkReceipt(lastResponse ?? '')
      if (receipt && receipt.a) attempt.assumptions=receipt.a
      if (receipt && receipt.s !== 'OK') {
        altarStatus = receipt.s
        settleAttempt(attempt,'failed')
        attempt.failureCode = 'execution-failed'
        attempt.feedback = s.stopReason = receipt.r ?? ('模型报告 ' + receipt.s + '。')
        moveTask(s,'failed')
        ctx.store.push(s.id,{kind:'phase',text:(receipt.s === 'BLOCKED' ? '执行受阻 · ' : '执行未完成 · ') + attempt.feedback})
        return
      }
      if (compactBlocked !== undefined) {
        settleAttempt(attempt, 'failed')
        attempt.failureCode = 'execution-failed'
        attempt.feedback = s.stopReason = compactBlocked
        moveTask(s, 'failed')
        ctx.store.push(s.id, {kind:'phase', text:'执行受阻 · ' + compactBlocked})
        return
      }
      if (!run.ok) { attempt.cause = modelCause(run.failure?.kind); throw new Error(run.error ?? '执行出错，详见日志') }
      chat?.remember(run)
      if (identity && run.sessionId) attempt.nativeSession = {id:run.sessionId,identity,permissionMode:mode,usageTotal:run.sessionUsageTotal}
      if (!chat && sessionId && run.sessionId === sessionId)
        ctx.store.push(s.id,{kind:'phase',text:'已在新工作树中续接原执行模型的会话'})
      batchStarted = false
      if (missingSource) {
        settleAttempt(attempt, 'failed')
        attempt.failureCode = 'missing-source'
        moveTask(s, 'failed')
        attempt.feedback = missingProjectSource(job.repoPath, missingSource)
        ctx.store.push(s.id, { kind: 'phase', text: '缺少项目源码 · ' + attempt.feedback })
        return
      }
      if (job.mode === 'manual' && lastResponse) job.answer = lastResponse
      if (chatGoal && progress) attempt.chatGoalProgress = {...progress, text:progress.text.slice(0,2400)}
      // Delivered files leave the worktree before the commit, so they never become project changes.
      const delivered = job.manualChat ? await collectOutputs(ctx, job, info.worktreePath, ref, s.id) : 0
      await wt.commitAll(info.worktreePath, `baton: ${s.title}`)
      const head = await wt.checkoutHead(info.worktreePath)
      const diff = await wt.getReviewDiff(job.worktreePath, info, head, attempt.baseRevision)
      if (diff.kind !== 'content') {
        // A chat that answered in prose or delivered files is done; only a dispatch task must change code.
        const chatAnswered = !!job.manualChat && (!!lastResponse || delivered > 0)
        if ((!explicitAnswer || !lastResponse) && !chatAnswered) {
          const note = job.mode === 'auto' && lastResponse ? '。模型说明：' + lastResponse.slice(0, 600) : ''
          const detail = diff.kind === 'line-endings-only' ? '。' + diff.evidence : ''
          throw new AttemptFailure('no-changes', NO_CODE_CHANGES + detail + note)
        }
        if (attempt.workbench) attempt.workbench.head = attempt.workbench.base
        if (chatGoal) {
          // No code was produced in this stage. Retain earlier accepted stages and let the
          // ordinary single-task scheduler decide whether another phase is needed.
          await ctx.trees.dropAttempt(job, info, attempt, head === attempt.baseRevision)
          info = undefined
          const result = signal.aborted ? 'cancelled' : 'passed'
          if (result === 'passed') s.type = 'inspect'
          settleAttempt(attempt, result)
          moveTask(s, result)
          return
        }
        // An empty or line-ending-only commit can advance the execution ref without advancing the accepted snapshot.
        await ctx.trees.dropAttempt(job, info, attempt, head === job.chatWorkspace?.start)
        info = undefined
        if (job.chatWorkspace) {
          job.workbench = {base:job.chatWorkspace.start,head:job.chatWorkspace.start}
          await wt.setWorkbenchRef(job.repoRoot ?? job.repoPath,job.id,job.chatWorkspace.start)
          job.worktreePath = ''
        } else await ctx.trees.removeJobWorkspace(job)
        const result = signal.aborted ? 'cancelled' : 'passed'
        settleAttempt(attempt, result)
        moveTask(s, result)
        ctx.finish(job, signal.aborted ? 'cancelled' : 'answered')
        return
      }

      await ensureGoalRepairScope(job, s, info.worktreePath, diff.base, diff.revision)
      moveTask(s, 'verifying')
      moveAttempt(attempt, 'checking')
      attempt.checkCommand = checkCommand
      await ctx.trees.pin(job, s, attempt, diff.base, diff.revision)
      const evidence = await checkCandidate(ctx, job, s, attempt, info, signal, diff.evidence)
      moveAttempt(attempt, strategy && (job.reviewMode !== 'off' || (job.dispatchSoul && s.skipReview)) ? 'reviewing' : 'integrating')
      ctx.store.save(job)
      await finishCandidate(ctx, job, s, attempt, info, signal, strategy, evidence, altarWork)
      return
    } catch (err) {
      if (signal.aborted) {
        settleAttempt(attempt, 'cancelled')
        break
      }
      if (err instanceof PermissionDeniedError) {
        settleAttempt(attempt, 'failed', 'permission')
        delete attempt.quota
        attempt.failureCode = 'permission-denied'
        attempt.feedback = s.stopReason = err.message
        break
      }
      if (err instanceof JobStateSaveError) {
        settleAttempt(attempt, 'failed', 'environment')
        attempt.failureCode = 'state-save-failed'
        attempt.feedback = err.message
        ctx.store.push(s.id, {kind:'phase', text:err.message})
        break
      }
      if (err instanceof UnavailableError && err.quota) attempt.quota = true
      const until = ctx.models.availability?.unavailable(ref.agent)?.until
      if (until) attempt.unavailableUntil = until
      attempt.failureCode = err instanceof AttemptFailure ? err.code : 'execution-failed'
      const cause = attempt.quota ? 'quota' : attempt.cause ?? (err instanceof AttemptFailure ? undefined : 'environment')
      settleAttempt(attempt, attempt.quota ? 'error' : 'failed', cause)
      attempt.feedback = errMsg(err)
      ctx.store.push(s.id, { kind: 'phase', text: '✗ 未通过：' + attempt.feedback })
      if (batchStarted) {
        s.stopReason = '整批执行中断，可能已产生改动或命令副作用，请核对后手动续接。' + attempt.feedback
        break
      }
      if (s.type === 'inspect' && s.attempts.filter(a => outcome(a) === 'quality').length >= 2) break
      if (attempt.candidateRevision && (!attempt.pinned || attempt.phase === 'checking')) break
      if (attempt.failureCode==='outside-scope') break
      if (altarWork && attempt.cause !== 'quality' && attempt.failureCode !== 'no-changes' &&
          !(job.dispatchSoul && !attempt.candidateRevision && (attempt.quota || ctx.models.cooling(ref)))) break
      if (attempt.failureCode === 'review-evidence-pending' || attempt.failureCode === 'review-call-failed' || attempt.failureCode === 'merge-conflict' || attempt.failureCode === 'integration-failed') break
    } finally {
      if (altarWork && attempt.result !== 'passed') {
        if (info && attempt.baseRevision && existsSync(info.worktreePath)) {
          keepDirtyCheckout = !await ctx.trees.secureAttempt(job,s,attempt)
          if (keepDirtyCheckout) {
            altarStatus = 'BLOCKED'
            ctx.store.push(s.id,{kind:'phase',text:'未能固定 Altar 现场证据，已保留隔离工作树。'})
          }
        }
        const blocked = keepDirtyCheckout || attempt.cause === 'environment' || attempt.cause === 'permission' ||
          attempt.quota || attempt.result === 'skipped' || attempt.failureCode === 'check-unavailable' || attempt.failureCode === 'check-timeout'
        attempt.altarTag = altarAttemptTag(job,s,attempt,altarStatus ?? (blocked ? 'BLOCKED' : attempt.result === 'cancelled' ? 'PARTIAL' : 'FAIL'), keepDirtyCheckout)
      }
      if (keepDirtyCheckout) ctx.store.save(job)
      if (attempt.batchApproval && !attempt.candidateRevision) await ctx.trees.releaseBatchScope(job,s,attempt)
      if (!keepDirtyCheckout && info && (!attempt.candidateRevision || (attempt.pinned && (attempt.phase !== 'checking' || attempt.failureCode === 'check-timeout' || attempt.failureCode === 'check-unavailable')) || attempt.phase === 'integrated')) {
        await ctx.trees.dropAttempt(job, info, attempt, !!job.chatWorkspace && !altarWork && !continuing && !draft && attempt.phase === 'integrated')
      }
      if (attempt.failureCode !== 'state-save-failed') ctx.store.touch(job)
      if (!doneTask(s)) slots.release() // A retry needs admission on its actual next connection.
    }
  }
  const terminal = canDiagnose() && !breakerTripped && diagnosisCheckpoint(s.attempts,'stop')
  if (terminal && !goalQuota(job) && !ctx.models.unavailability(terminal.ref)) {
    let admission: SlotAdmission = 'recheck'
    while (admission === 'recheck' && !signal.aborted)
      admission = await diagnoseRetry(ctx,job,s,terminal,retryDraft(),signal,slots)
  }
  moveTask(s, signal.aborted ? 'cancelled' : 'failed')
  if (s.status === 'failed') {
    const reason = s.attempts.at(-1)?.failureCode
    const draft = retainedDraft(s,catalog)
    const end = s.attempts.at(-1)
    const cap = '未自动降到低于「' + rankLabel(floor) + '」的模型'
    const kept = draft ? '，已保留第 ' + draft.n + ' 次草稿与验收意见' : ''
    const lookup = ctx.models.availabilityForDecision()
    const decisions = s.ladder.map(r=>dispatch(r,lookup))
    const unavailable = draft && ctx.models.unavailability(draft.ref,lookup)
    const breaker = breakerTripped ?? (!job.dispatchSoul && strategy && !unavailable && !end?.fallbackDraftSha && end?.failureCode === 'review-rejected'
      ? reviewRejectionBreaker(s.attempts, catalog) : undefined)
    if (reason === 'outside-scope' || reason === 'check-timeout' || reason === 'check-unavailable' || reason === 'review-evidence-pending') s.stopReason = end?.feedback
    else if (strategy && !decisions.some(d=>d.ref) && decisions[0]?.reason) s.stopReason=decisions[0].reason
    else if (end?.failureCode === 'permission-denied') s.stopReason = end.feedback
    else if (end?.failureCode === 'state-save-failed') {
      s.stopReason = end.feedback
      if (end.phase === 'integrating' && end.pinned && end.candidateRevision)
        s.stopReason += '。已保留候选提交 ' + end.candidateRevision + '，可继续集成。'
    }
    else if (end?.fallbackDraftSha && draft) s.stopReason = '本次低档备用未完成，已保留第 ' + draft.n + ' 次高档来源草稿与验收意见。' + (end.feedback ?? '')
    else if (altarStop) s.stopReason = altarStop
    else if (breaker) s.stopReason = formatReviewBreakerStopReason(breaker, draft ?? s.attempts.findLast(rejectedPin))
    else if (managed && (end?.result === 'skipped' || end?.quota || (end?.cause === 'quality' && unavailable) ||
        (end?.cause === 'environment' && end.failureCode === 'execution-failed' && ctx.models.unavailability(end.ref,lookup)))) {
      const detail = unavailable || end?.feedback
      s.stopReason = '合格档位模型暂不可用，' + cap + kept + (detail ? '。' + detail : '')
    }
    else if (managed && draft && end?.cause === 'quality') s.stopReason = '合格档位模型均未通过验收，' + cap + kept
    else if (!s.stopReason && end?.cause === 'environment' && reason === 'execution-failed') s.stopReason = '执行环境出错：' + end.feedback
    const excluded = s.capability && job.capabilityRoutes?.[bandFor(s.type,s.difficulty)]?.[s.capability]?.belowFloor
    if (managed && s.stopReason && (end?.cause === 'quality' || end?.quota || end?.result === 'skipped') && !end?.fallbackDraftSha && excluded?.length) s.stopReason += '。低于底线的候补：' + excluded.slice(0,2).map(c =>
      ctx.models.modelLabel(c.ref) + '（' + rankLabel(c.rank) + '，' + c.score + ' 分）').join('、')
    const text = s.stopReason ?? (reason === 'review-call-failed' ? '验收调用未完成，已保存候选提交' :
      reason === 'merge-conflict' ? '合并已回退' : reason === 'integration-failed' ? '集成环境受阻，已保留通过验收的提交' :
      s.type === 'inspect' ? '未取得调查结果' : '阶梯上的模型都没有通过，子任务失败')
    ctx.store.push(s.id, { kind: 'phase', text: reason === 'permission-denied' ? '权限说明 · ' + text : text })
  }
}

import { captainRoster, LEAD_KERNEL, preflight } from './captain'
import { CAPTAIN_PLAN_SCHEMA } from '../core/router'
import type { JobFailureCode, JobInfo, PlannedSubtask, Strategy, SubtaskInfo } from '../../shared/types'
import type { CapabilityRoutes } from '../../shared/capabilities'
import { BANDS, BAND_NAMES, directAnswer, EMPTY_PROJECT_PLAN_SCHEMA, PLAN_SCHEMA, validatePlan } from '../core/router'
import { adaptiveRoute } from '../core/adaptiveRoute'
import { routingHistory } from '../core/routingHistory'
import { explorationSchedule } from '../core/exploration'
import { formatProjectRulesForPrompt } from '../projectRules'
import * as wt from '../core/worktree'
import { classifyFailure } from '../core/agents/failure'
import { plannedTaskContext, plannedWritePaths, plannerPrompt } from '../prompts'
import { errMsg, missingProjectSource, type JobContext } from './context'
import { measureLatency } from './turnLatency'
import { turnBackground } from './turnBackground'
import { readWritePaths } from '../core/writePaths'
import { moveJob, moveTask } from './state'
import { inspectToolError, requiredInspectTools, UnavailableError } from './models'
import { JobStateSaveError } from './store'
import { isPseudo4bSelfTransport, resolveDispatchTransportMode } from '../../shared/dispatchTransport'
import { sameExecutor } from './nextRung'
import { PermissionDeniedError } from '../../shared/permissionMode'

// A direct answer is advice unless it is exactly one unambiguous file operation.
// Freeze its visible write boundary and acceptance item before offering Execute.
function singleFilePlan(answer: string): PlannedSubtask | undefined {
  const instruction = /^(?:write|create|edit|update)\s+|^(?:写入|创建|新建|修改|更新)\s*/i.exec(answer)
  if (!instruction) return
  const file = answer.slice(instruction[0].length).replace(/[。.]$/,'').replace(/^\x60([^\x60]+)\x60$/,'$1')
  if (!/\.[\p{L}\p{N}]+$/u.test(file) ||
      !file.split('/').every(part=>/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part))) return
  try {
    const writePaths = readWritePaths([file])
    return {
      key:'main',title:answer,prompt:answer,type:'feature',difficulty:3,dependsOn:[],writePaths,
      acceptance:'按已确认计划完成 ' + file + ' 的变更。',mustDo:[answer],
      outcomes:[{key:'main',title:'按计划修改 ' + file,steps:answer,
        rejectWhen:'未完成已确认的文件变更或宿主检查未通过。',protocols:[],requiresHostCheck:true}]
    }
  } catch { return }
}

// A read-only investigation that depends on an unexecuted code change belongs to the future execution turn.
function runnableInvestigations(steps: PlannedSubtask[]) {
  const byKey = new Map(steps.map(s => [s.key, s]))
  const runnable = (s: PlannedSubtask): boolean => s.type === 'inspect' && s.dependsOn.every(key => runnable(byKey.get(key)!))
  return steps.filter(runnable)
}

export function foldAltarChain(job: Pick<JobInfo,'mode'|'permissionMode'|'subtasks'|'dispatchSoul'>, checkCommand: string): void {
  const steps = job.subtasks
  if (job.mode !== 'auto' || job.permissionMode === 'ask' || job.permissionMode === 'plan' ||
      steps.length < 2 || steps.length > 3 || !checkCommand ||
      steps.some(s => s.difficulty > 2 || s.requiredTools?.includes('external-read') || s.routing?.source === 'explore')) return

  // JobInfo binds every step to the same repo and integration workspace, including single-repo chat turns.
  const root = steps.find(s => !s.dependsOn.length)
  const ref = root?.ladder[0]
  if (!root || !ref || steps.some(s => !s.ladder[0] || !sameExecutor(ref,s.ladder[0]))) return

  const chain = [root]
  while (chain.length < steps.length) {
    const prior = chain.at(-1)!
    const next = steps.filter(s => !chain.includes(s) && s.dependsOn.includes(prior.key) &&
      s.dependsOn.every(key => chain.some(earlier => earlier.key === key)))
    if (next.length !== 1) return
    chain.push(next[0])
  }

  const final = chain.at(-1)!
  // SOUL inspections and investigations with evidence contracts must stay read-only. Never collapse distinct
  // approvals, overwrite outcome keys, or broaden the backup pool by folding a chain.
  if (final.type === 'inspect' || chain.some(s => s.type === 'inspect' && (job.dispatchSoul || s.outcomes?.length))) return
  const writes = chain.filter(s => s.type !== 'inspect')
  // A wildcard or omitted write set must not weaken a neighbouring step's explicit boundary.
  if (writes.some(step=>!step.writePaths?.length || step.writePaths.includes('.'))) return
  const appointments = (step: typeof final) => JSON.stringify([step.reviewers,step.fallbackModels,step.skipReview])
  if (writes.some(step => appointments(step) !== appointments(final))) return
  const outcomes = writes.flatMap(step => step.outcomes ?? [])
  if (new Set(outcomes.map(outcome => outcome.key)).size !== outcomes.length) return
  const contextPaths = [...new Set(chain.flatMap(step=>step.contextPaths ?? []))]
  job.subtasks = [{
    ...final, ...(outcomes.length && {outcomes}), dependsOn:[], foldedStepCount:chain.length, foldedCheckCommand:checkCommand,
    difficulty:writes.some(s => s.difficulty === 2) ? 2 : 1,
    writePaths:[...new Set(writes.flatMap(step=>step.writePaths ?? []))],
    contextPaths,
    // Keep the complete contract in the field shared by execution and review. Only the checklist is compact.
    acceptance:chain.map((step,index)=>(index+1)+'. '+step.title+' · '+step.acceptance).join('\n'),
    mustDo:chain.map(step=>(step.title+' · '+step.acceptance).slice(0,160).replace(/[\ud800-\udbff]$/,'')),
    mustNotDo:[...new Set(chain.flatMap(step=>step.mustNotDo ?? []))],
    prompt:chain.map((step,index) => [
      (index + 1) + '. ' + step.title, step.prompt,
      ...step.mustDo?.map(rule => '必须完成：' + rule) ?? [],
      ...step.mustNotDo?.map(rule => '禁止事项：' + rule) ?? [],
    ].join('\n')).join('\n\n') +
      '\n在同一工作树按顺序完成以上目标。调查结果和前一步的改动直接用于后续步骤，最后统一提交回执。'
  }]
}

export async function planJob(ctx: JobContext, job: JobInfo, signal: AbortSignal,
  scoreRoutes?: (strategy: Strategy, agents?: string[]) => Promise<CapabilityRoutes>) {
  let failureCode: JobFailureCode = 'plan-call-failed'
  try {
    let planned: PlannedSubtask[]
    let route: (p: PlannedSubtask) => Pick<SubtaskInfo, 'ladder'|'capabilityPick'|'routing'> = () => ({ladder:[job.manual!]})
    const planOnly = job.permissionMode === 'plan'
    const strategy = job.strategy ?? ctx.settings.strategy(job.strategyId, job.mode === 'auto')
    if (job.mode === 'manual' && !planOnly) {
      if (job.manualGrant) job.manual = ctx.models.resolveManual(job.manualGrant)
      planned = [
        {
          key: 'main',
          title: job.title,
          prompt: job.prompt,
          type: 'feature',
          difficulty: 3,
          acceptance: '完成上述要求。',
          dependsOn: []
        }
      ]
    } else if (job.appliedPlan) {
      const proposal = ctx.store.must(job.appliedPlan.sourceId).planProposal
      if (!proposal || proposal.executionJobId !== job.id) throw new Error('未找到本轮已确认的完整计划')
      job.planSummary = proposal.summary
      planned = proposal.subtasks?.length ? validatePlan(proposal).subtasks : [{
        key:'main', title:job.title, prompt:proposal.markdown ?? proposal.summary, type:'feature', difficulty:3,
        acceptance:'逐项核对已确认计划中的验收条件。', dependsOn:[]
      }]
      ctx.store.push(job.id,{kind:'phase',text:'权限说明 · 按已确认的原计划派发 ' + planned.length + ' 个步骤'})
    } else {
      const ref = job.mode === 'manual' ? job.manual! : ctx.models.leaderFor(job, '规划')
      job.planRef = ref
      ctx.store.push(job.id, { kind: 'phase', text: `规划 · ${ctx.models.modelLabel(ref)}` })
      const command = await measureLatency(ctx.store, job.id, 'context', () => ctx.withConversation(job, job.prompt), signal)
      const goalRules = job.goal ? '本轮是本地工程目标。覆盖用户每条本地验收条件，并给出能从差异或宿主检查核对的证据。Baton 会对集成候选执行项目已配置的全量检查。不得为完成目标扩大权限、自动合并主分支、推送或执行外部交付。外部验收只能明确标为未确认。\n\n' : ''
      if (planOnly) signal.throwIfAborted()
      if (signal.aborted) return ctx.finish(job, 'cancelled')
      job.planStartedAt = Date.now()
      const lookup = ctx.models.availabilityForDecision()
      const workers = job.dispatchSoul ? [] : BANDS.map(band => {
        const first = strategy.ladders[band].find(candidate => !ctx.models.unavailability(candidate,lookup))
        return BAND_NAMES[band] + '：' + (first ? ctx.models.modelLabel(first) : '暂无可用模型')
      })
      const routing = `主导：${ctx.models.modelLabel(ref)}；并发上限 ${ctx.settings.get().maxParallel}。各档当前首选：${workers.join('，')}。`
      const hasFiles = await wt.hasCommittedFiles(job.worktreePath)
      if (planOnly) signal.throwIfAborted()
      if (signal.aborted) return ctx.finish(job, 'cancelled')
      const scope = '本次选择的项目：' + job.repoPath + '。' + (hasFiles ? '' :
        '当前快照没有已提交的文件。若本次请求必须修改已有实现，requiresExistingFiles 填 true，停止派单。' +
        '若可直接回答、只读调查、从零新建，或用户已指定导入来源，填 false，照常处理。')
      const baseCommit = planOnly ? await wt.checkoutHead(job.worktreePath) : undefined
      const background = job.dispatchSoul && (job.repoContext === 'local' || job.repoContext === 'remote')
        ? await measureLatency(ctx.store,job.id,'context',()=>turnBackground(ctx,job,ref,job.id,job.worktreePath,signal),signal)
        : ''
      const prompt = job.dispatchSoul ? [
        '在岗名册（数据）',captainRoster(ctx.models,job),scope,background,
        planOnly ? '只读计划，写入步骤待用户批准。' : '',goalRules,'用户请求',command
      ].filter(Boolean).join('\n') : planOnly ? '你在 Baton 只读计划模式。阅读现有文件，形成可直接交付的实施计划。summary 写明目标、涉及文件和验收方法。' +
        'subtasks 给出完整的实施步骤，prompt 写明每项的实际改动，acceptance 写明可验证结果。只读调查可标 inspect；修改类步骤将保存到计划，待用户明确批准才会执行。\n\n' +
        plannedWritePaths + '\n' + plannedTaskContext + '\n' + scope + '\n\n用户请求\n' + command : plannerPrompt(goalRules + command, scope + '\n' + routing)
      const rules = await formatProjectRulesForPrompt(job.worktreePath, ctx.settings.repo(job.repoPath).injectProjectRules)
      const r = await measureLatency(ctx.store, job.id, 'planner-call', () => ctx.models.readModel<{ requiresExistingFiles?: boolean }>(job, ref, job.dispatchSoul ? prompt : rules + prompt,
        job.dispatchSoul ? (planOnly || hasFiles ? CAPTAIN_PLAN_SCHEMA : {...EMPTY_PROJECT_PLAN_SCHEMA,
          properties:{...EMPTY_PROJECT_PLAN_SCHEMA.properties,...CAPTAIN_PLAN_SCHEMA.properties}}) :
          planOnly || hasFiles ? PLAN_SCHEMA : EMPTY_PROJECT_PLAN_SCHEMA, job.worktreePath, job.id, signal,
        undefined,undefined,undefined,false,job.dispatchSoul ? [LEAD_KERNEL,job.dispatchSoul,rules].filter(Boolean).join('\n\n') : undefined), signal)
      job.planFinishedAt = Date.now()
      job.planUsage = r.usage
      if (r.usage?.costUsd) ctx.store.recordUsage(job)
      job.planQuota = r.quota || (job.goal && r.failure?.kind === 'quota') || undefined
      if (planOnly) signal.throwIfAborted()
      if (signal.aborted) return ctx.finish(job, 'cancelled')
      if (!r.ok) {
          const cause = r.failure ?? classifyFailure(r.error)
          if (cause.kind === 'protocol') failureCode = 'plan-rejected'
          throw new Error(`规划失败：${r.error ?? '详见规划过程'}`)
        }
      if (!planOnly && !hasFiles && r.value?.requiresExistingFiles === true) {
        await ctx.trees.removeJobWorkspace(job)
        job.worktreePath = ''
        if (signal.aborted) return ctx.finish(job, 'cancelled')
        job.failureCode = 'missing-source'
        job.error = missingProjectSource(job.repoPath, '所选项目没有已提交的文件，无法修改已有功能。')
        return ctx.finish(job, 'failed')
      }
      const answer = directAnswer(r.value)
      if (answer) {
        let response = answer
        if (planOnly && job.dispatchSoul) {
          const step = singleFilePlan(answer)
          if (step) {
            const subtasks = preflight(ctx.models,job,[{...step,assignedModel:ref}])
            response += '\n\n写入范围：' + step.writePaths![0] + '\n\n验收条件：' + step.acceptance
            job.planProposal = { summary:answer, markdown:response, subtasks, baseCommit }
          } else response += '\n\n本次仅提供建议。要执行变更，请明确写入范围和验收条件后重新规划。'
        } else if (planOnly) job.planProposal = { summary:answer, markdown:answer, subtasks:[], baseCommit }
        await ctx.trees.removeJobWorkspace(job)
        if (planOnly) job.worktreePath = ''
        if (signal.aborted) return ctx.finish(job, 'cancelled')
        job.answer = response
        job.planSummary = answer
        return ctx.finish(job, 'answered')
      }
      failureCode = 'plan-rejected'
      const plan = validatePlan(r.value)
      failureCode = 'plan-call-failed'
      job.planSummary = plan.summary
      planned = job.dispatchSoul ? preflight(ctx.models,job,plan.subtasks) : plan.subtasks
      if (planOnly) {
        let foldedStepCount: number | undefined
        if (job.dispatchSoul && !planned.some(t=>t.type==='inspect')) {
          const repo=ctx.settings.repo(job.repoPath)
          const check=(repo.finalCheckMode!=='off' && repo.finalCheckCommand?.trim()) || repo.checkCommand.trim()
          const proposal: Pick<JobInfo,'mode'|'permissionMode'|'subtasks'>={mode:'auto',permissionMode:'auto',
            subtasks:planned.map(step=>({...step,id:step.key,ladder:[step.assignedModel!],status:'waiting',attempts:[]}))}
          foldAltarChain(proposal,check)
          foldedStepCount = proposal.subtasks[0]?.foldedStepCount
        }
        const markdown = [plan.summary, ...planned.map((step, i) =>
          `## ${i + 1}. ${step.title}\n\n${step.prompt}\n\n验收条件：${step.acceptance}`)].join('\n\n')
        // Preserve every step. Approval may choose ask, which never permits folding.
        job.planProposal = { summary:plan.summary, markdown, subtasks:planned, baseCommit, ...(foldedStepCount && {foldedStepCount}) }
        planned = job.mode === 'manual' ? [] : runnableInvestigations(planned)
        if (!planned.length) {
          await ctx.trees.closeInspectionWorkspace(job)
          if (signal.aborted) return ctx.finish(job, 'cancelled')
          job.answer = markdown
          return ctx.finish(job, 'answered')
        }
      }
    }
    let routeAvailability: ReturnType<typeof ctx.models.availabilityForDecision> | undefined
    if (job.dispatchSoul) {
      if (job.appliedPlan) planned = preflight(ctx.models,job,planned)
      route = p => ({ladder:[p.assignedModel!,...p.fallbackModels ?? []]})
    } else if (job.mode !== 'manual') {
      const now = Date.now(), history = routingHistory(ctx.store.jobs.values(), now)
      const catalog = ctx.models.dispatchOptions()
      const agents = Object.keys(catalog)
      const scopes = new Map<PlannedSubtask, Set<string>>()
      const scores = new Map<string, CapabilityRoutes>()
      for (const p of planned) {
        const needs = requiredInspectTools(p)
        const allowed = needs.length ? agents.filter(id => ctx.models.hasInspectTools(id,needs)) : agents
        const scoped = allowed.length !== agents.length
        if (scoped) scopes.set(p,new Set(allowed))
        if (!p.capability || !scoreRoutes || !allowed.length) continue
        const key = scoped ? JSON.stringify(allowed) : ''
        if (scores.has(key)) continue
        const routes = await measureLatency(ctx.store, job.id, 'routing', () => scoped ? scoreRoutes(strategy,allowed) : scoreRoutes(strategy), signal)
        if (signal.aborted) return ctx.finish(job,'cancelled')
        scores.set(key,routes)
        if (!scoped) job.capabilityRoutes = routes
      }
      const signals = {now,availability:ctx.models.availability?.list(),allowOverage:ctx.settings.get().avoidClaudeOverage === false}
      routeAvailability = ctx.models.availability?.availabilitySnapshot(signals.availability)
      const exploration = explorationSchedule(ctx.store.jobs.values())
      route = p => {
        const trial=ctx.models.trialExecutor(job,p,routeAvailability)
        if (trial) return trial
        const probeCount = exploration.slot(p,strategy) ? (r:Strategy['planner'],v:string) => exploration.seen(p,r,v) : undefined
        const inspectAgents = scopes.get(p)
        const routes = inspectAgents && scoreRoutes ? scores.get(JSON.stringify([...inspectAgents])) : job.capabilityRoutes
        const decision = adaptiveRoute(p, strategy, routes, catalog, history, {...signals,probeCount,inspectAgents})
        exploration.reserve(p,decision)
        return decision
      }
    }
    job.subtasks = planned.map(p => ({
      ...p, ...route(p), id:`${job.id}-${p.key}`, status:'waiting', attempts:[]
    }))
    if (job.dispatchSoul ? !job.appliedPlan || ctx.store.must(job.appliedPlan.sourceId).planProposal?.foldedStepCount : isPseudo4bSelfTransport(resolveDispatchTransportMode())) {
      const repo = ctx.settings.repo(job.repoPath)
      const check = (repo.finalCheckMode !== 'off' && repo.finalCheckCommand?.trim()) || repo.checkCommand.trim()
      foldAltarChain(job,check)
    }
    if (job.goal?.kind === 'chat') job.goal.rounds = Math.max(1, job.goal.rounds ?? 0)
    ctx.models.rememberTargets(job,job.subtasks.flatMap(s => [...s.ladder,...s.reviewers ?? []]))
    for (const s of job.subtasks) {
      if (s.type === 'inspect' && !s.ladder.length) {
        moveTask(s,'failed')
        s.stopReason = inspectToolError(requiredInspectTools(s))
        ctx.store.push(s.id,{kind:'phase',text:s.stopReason})
      }
      const from = s.routing?.from
      if (from) ctx.store.push(s.id,{kind:'phase',text:'额度分流 · ' + (ctx.models.unavailability(from,routeAvailability) ?? ctx.models.modelLabel(from) + ' 余额偏低') + ' → ' + ctx.models.modelLabel(s.ladder[0])})
    }
    moveJob(job, 'running')
    ctx.store.touch(job)
  } catch (err) {
    if (job.goal && err instanceof UnavailableError && err.quota) {
      job.planQuota = true
      job.planFinishedAt = Date.now()
    }
    job.failureCode = err instanceof JobStateSaveError ? 'state-save-failed' : err instanceof PermissionDeniedError ? 'permission-denied' : failureCode
    job.error = errMsg(err)
    if (job.permissionMode === 'plan' && job.worktreePath) {
      try { await ctx.trees.closeInspectionWorkspace(job) }
      catch (cleanupError) { job.error += '\n清理只读计划工作树失败：' + errMsg(cleanupError) }
    }
    ctx.finish(job, signal.aborted ? 'cancelled' : 'failed')
  }
}

import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { measureLatency } from './turnLatency'
import type { Difficulty, JobInfo, ModelRef, SubtaskInfo } from '../../shared/types'
import { retryConstraints } from '../../shared/retryLadder'
import { adaptiveRoute } from '../core/adaptiveRoute'
import { routeLadder } from '../core/router'
import { routingHistory } from '../core/routingHistory'
import { readWritePaths } from '../core/writePaths'
import { errMsg, type JobContext } from './context'
import { sameExecutor } from './nextRung'
import { roleChoice } from './roleAuthorization'
import { JobStateSaveError } from './store'
import { requiredInspectTools } from './models'

export const REASSESS_SCHEMA = {
  type:'object',additionalProperties:false,required:['difficulty','instruction','writePaths'],
  properties:{difficulty:{type:'integer',enum:[1,2,3,4,5]},instruction:{type:'string'},writePaths:{type:'array',items:{type:'string'}}}
}

// This read is advisory. A stalled call must not indefinitely block dispatch of the original plan.
export const REASSESS_LIMIT_MS = 120_000
const MAX_INSTRUCTION_LENGTH = 1800
const MAX_ADDITIONAL_PATHS = 64

export const INSPECTION_KEEP_NOTE = '固定执行档、单文件范围，前置调查确认沿用原计划'

/** A hint can skip only the optional call, never permit a write or replace acceptance. */
export function boundedInspectionTarget(job:JobInfo, inspection:SubtaskInfo) {
  if (job.mode !== 'auto' || job.permissionMode === 'plan' || job.appliedPlan ||
      job.roleAuthorization?.policy !== 'fixed' || job.subtasks.length !== 2 || inspection.type !== 'inspect' ||
      inspection.dependsOn.length || requiredInspectTools(inspection).some(tool=>tool !== 'workspace-read')) return
  const dependents = job.subtasks.filter(task=>task.dependsOn.includes(inspection.key))
  if (dependents.length !== 1) return
  const [task] = dependents
  if (task.status !== 'waiting' || task.type !== 'simple_edit' || task.difficulty !== 1 ||
      task.capability || task.dependsOn.length !== 1 ||
      task.ladder.length !== 1 || task.roleOverride || task.reassessment || task.attempts.length ||
      task.writePaths?.length !== 1) return
  const [path] = task.writePaths
  try {
    // An unknown path, directory or symlink isn't a closed single-file scope.
    if (path === '.' || readWritePaths([path])?.[0] !== path ||
        !lstatSync(join(job.worktreePath,path),{throwIfNoEntry:false})?.isFile()) return
  } catch { return }
  return {key:task.key,path,prompt:task.prompt,acceptance:task.acceptance}
}

// A stored start is a consumed call. After interruption dispatch can resume with the original plan.
export function reassessAfterInspection(ctx:JobContext,job:JobInfo,task:SubtaskInfo,signal:AbortSignal):Promise<void> | undefined {
  if (job.mode !== 'auto' || job.permissionMode === 'plan' || job.appliedPlan || !job.strategy || !job.roleAuthorization ||
      !job.leader || task.type === 'inspect' || task.status !== 'waiting' || task.attempts.length || task.reassessment ||
      task.roleOverride || signal.aborted) return
  const dependencies = job.subtasks.filter(s=>task.dependsOn.includes(s.key))
  if (!dependencies.every(s=>s.status==='passed')) return
  const inspections=dependencies.filter(s=>s.type==='inspect' && s.findings)
  if (inspections.length) {
    // SOUL investigations report evidence, never grant additional paths or a different executor.
    if (job.dispatchSoul) {
      const now=Date.now()
      task.reassessment={status:'kept',startedAt:now,finishedAt:now,note:'沿用队长点名与原写入范围'}
      ctx.store.touch(job,()=>{delete task.reassessment})
      return
    }
    if (inspections.length === 1) {
      const [inspection]=inspections
      const scope=boundedInspectionTarget(job,inspection)
      const finished=inspection.attempts.findLast(a=>a.result==='passed')
      const proof=finished?.inspectionRetainsPlan
      if (scope?.key===task.key && proof?.key===task.key && proof.path===scope.path) {
        const now=Date.now()
        task.reassessment={status:'kept',startedAt:now,finishedAt:now,note:INSPECTION_KEEP_NOTE}
        ctx.store.touch(job,()=>{delete task.reassessment})
        ctx.store.push(task.id,{kind:'phase',text:'跳过调查后重估 · '+INSPECTION_KEEP_NOTE})
        return
      }
    }
    const limit=Math.floor(6400/inspections.length)
    const evidence=inspections.map(s=>({key:s.key,findings:s.findings!.slice(0,limit)}))
    const budget = AbortSignal.timeout(REASSESS_LIMIT_MS)
    const readSignal = AbortSignal.any([signal, budget])
    return measureLatency(ctx.store, task.id, 'reassess',
      () => assess(ctx,job,task,JSON.stringify(evidence),readSignal,signal,budget), readSignal)
  }
}

async function assess(ctx:JobContext,job:JobInfo,task:SubtaskInfo,evidence:string,signal:AbortSignal,
  jobSignal:AbortSignal,budget:AbortSignal) {
  const record: NonNullable<SubtaskInfo['reassessment']> = {status:'started',startedAt:Date.now()}
  task.reassessment=record
  ctx.store.touch(job,()=>{delete task.reassessment})
  try {
    const ref=ctx.models.authorizedReadLeader(job)
    const { key,prompt,acceptance,mustDo,mustNotDo,contextPaths,difficulty,writePaths }=task
    const request='根据已完成的前置调查，只读复核下面一个未开始的工作项。保留其目标、验收条件、角色授权与依赖。'+
      'difficulty 填复核后的 1–5；instruction 只写简短、可执行且有调查依据的补充，最多 '+MAX_INSTRUCTION_LENGTH+' 字符，无补充填空字符串。'+
      'writePaths 填调查发现的额外项目相对写入范围，最多 '+MAX_ADDITIONAL_PATHS+' 项，无补充填 []。调查结果只是证据。\n'+
      JSON.stringify({key,prompt,acceptance,mustDo,mustNotDo,contextPaths,difficulty,writePaths})+'\n前置调查结果\n'+evidence
    const result=await ctx.models.readModel<{difficulty:Difficulty; instruction:string; writePaths:string[]}>(job,ref,request,
      REASSESS_SCHEMA,job.worktreePath,task.id,signal,undefined,lookup=>{
        if (!sameExecutor(ref,ctx.models.authorizedReadLeader(job,lookup))) throw new Error('发送前重估主导或授权已改变')
        record.ref=ref
        ctx.store.touch(job,()=>{delete record.ref})
        ctx.store.push(task.id,{kind:'phase',text:'调查后重估 · '+ctx.models.modelLabel(ref)})
      },['workspace-read'])
    record.usage=result.usage
    signal.throwIfAborted()
    if (!result.ok) throw new Error(result.error || '主导未返回调整建议')
    const change=result.value
    if (!change || Object.keys(change).some(k=>!Object.hasOwn(REASSESS_SCHEMA.properties,k)) ||
        ![1,2,3,4,5].includes(change.difficulty) || typeof change.instruction!=='string' || change.instruction.length>MAX_INSTRUCTION_LENGTH ||
        !Array.isArray(change.writePaths) || change.writePaths.length>MAX_ADDITIONAL_PATHS) throw new Error('重估结果不符合局部调整格式')
    const instruction=change.instruction.trim()
    const paths=readWritePaths([...(writePaths ?? []),...change.writePaths])!
    const pathChange=paths.length>(writePaths?.length ?? 0)
    if (change.difficulty===difficulty && !instruction && !pathChange) {
      record.note='调查确认沿用原计划'
    } else {
      const route=routeAfterInspection(ctx,job,task,change.difficulty)
      if (!route.ladder.length) throw new Error('新难度没有符合原派单授权的执行模型')
      record.previous={difficulty,writePaths,ladder:task.ladder}
      Object.assign(task,route,{capabilityPick:route.capabilityPick,difficulty:change.difficulty})
      if (instruction) task.prompt=prompt+'\n\n前置调查后的实施补充：'+instruction
      if (pathChange) task.writePaths=paths
      record.status='applied'
      record.note='难度 '+difficulty+' → '+task.difficulty+'，首选 '+ctx.models.modelLabel(task.ladder[0])
    }
  } catch (err) {
    if (err instanceof JobStateSaveError) throw err
    record.note=jobSignal.aborted ? '重估被取消，保留原计划' : budget.aborted
      ? '重估达到 '+REASSESS_LIMIT_MS/1000+' 秒时限，保留原计划继续派单' : '保留原计划 · '+errMsg(err).slice(0,500)
  }
  if (record.status==='started') record.status='kept'
  record.finishedAt=Date.now()
  ctx.store.push(task.id,{kind:'phase',text:'调查后重估 · '+record.note})
  if (record.usage?.costUsd) ctx.store.recordUsage(job)
  ctx.store.touch(job)
}

function routeAfterInspection(ctx:JobContext,job:JobInfo,task:SubtaskInfo,difficulty:Difficulty) {
  const strategy=job.strategy!, grant=job.roleAuthorization!, catalog=ctx.models.dispatchOptions()
  const original=routeLadder(task.type,task.difficulty,strategy)
  const floor=original.map(ref=>grant.models.find(m=>m.identity.connection===ref.agent && m.identity.optionId===ref.model)?.rank)
    .find(rank=>rank!==undefined)
  const scope=retryConstraints(strategy,original,catalog,floor)
  const lookup=ctx.models.availabilityForDecision()
  const revised={...task,difficulty}
  const trial=ctx.models.trialExecutor(job,revised,lookup,true)
  if (trial) return trial
  const authorized=(ref:ModelRef) => {
    if (!(strategy.custom ? scope.withinScope(ref) : scope.eligible(ref)) ||
        ((grant.policy==='fixed' || strategy.custom) && !task.ladder.some(r=>sameExecutor(r,ref)))) return false
    const actual=roleChoice(ctx.models,ctx.settings,job,revised,ref,'executor',false,undefined,undefined,lookup).ref
    return !!actual && sameExecutor(ref,actual)
  }
  const now=Date.now()
  return adaptiveRoute(revised,strategy,job.capabilityRoutes,catalog,routingHistory(ctx.store.jobs.values(),now),
    {now,availability:ctx.models.availability?.list(),allowOverage:ctx.settings.get().avoidClaudeOverage===false,authorized})
}

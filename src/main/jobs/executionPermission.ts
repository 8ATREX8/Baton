import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import type { Attempt, JobInfo, SubtaskInfo } from '../../shared/types'
import { permissionForCapabilities, PermissionDeniedError, type ApprovalOperation } from '../../shared/permissionMode'
import { getDriver } from '../core/agents/registry'
import type { AgentRunOptions } from '../core/agents'
import { parentIdentity, validateWorkspacePath } from '../core/agents/apiWorkspace'
import { schemaValue } from '../core/agents/protocol'
import { approvedBatchTree, setBatchTreeRef } from '../core/worktree'
import type { JobContext } from './context'

const text = {type:'string'}
const batchSchema = {type:'object', additionalProperties:false, required:['summary','files','checks'], properties:{
  summary:text, files:{type:'array',items:{type:'object',additionalProperties:false,required:['path','change'],properties:{path:text,change:text}}},
  checks:{type:'array',items:text}
}}
interface BatchPlan {summary:string; files:{path:string;change:string}[]; checks:string[]}

async function batchTarget(cwd: string, relative: string) {
  const target = await validateWorkspacePath(cwd,relative)
  const parent = await parentIdentity(target)
  const file = await open(target,'r').catch((err:NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err })
  if (!file) return parent + ':absent'
  try {
    const st = await file.stat({bigint:true})
    if (!st.isFile() || st.nlink !== 1n) throw new Error('清单应指定普通文件')
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({autoClose:false})) hash.update(chunk)
    return [parent,st.dev,st.ino,hash.digest('hex')].join(':')
  } finally { await file.close() }
}

export async function executionPermission(ctx: JobContext, job: JobInfo, task: SubtaskInfo, attempt: Attempt,
  cwd: string, prompt: string, signal: AbortSignal, snapshot: Pick<AgentRunOptions,'connection'|'apiKey'|'attachments'>, explicitDispatchChoice = false,
  systemPrompt?: string) {
  const permissionMode = job.permissionMode ?? 'auto'
  if (permissionMode === 'plan') throw new PermissionDeniedError('只读计划不能执行文件修改')
  const protocol = snapshot.connection?.protocol ?? ctx.models.protocol(attempt.ref)
  const driver = getDriver(protocol)
  const realtime = permissionMode === 'ask' && driver && !driver.runApi && driver.approvals
    ? await driver.approvals.supports(snapshot.connection) : undefined
  const support = permissionForCapabilities(driver?.capabilities, permissionMode, realtime)
  attempt.permissionNote = support.note
  ctx.store.push(task.id,{kind:'phase',text:'权限说明 · ' + support.note})
  if (support.execution === 'unsupported') throw new PermissionDeniedError(support.note)
  let denial: string | undefined
  const request = async (operation: ApprovalOperation, callSignal?: AbortSignal) => {
    if (denial) return false
    const allowed = await ctx.approvals.request({...operation, jobId:job.id, subtaskId:task.id, taskId:task.id,
      attemptN:attempt.n, ...attempt.ref, protocol, cwd},callSignal ? AbortSignal.any([signal,callSignal]) : signal)
    if (!allowed) denial = '用户拒绝了' + operation.title
    return allowed
  }
  if (support.execution === 'batch') {
    const readPrompt = '现在只读拟定改动清单，供用户整批确认。files 逐一列出项目相对文件路径和改动，重命名需列出原路径和新路径。checks 列出拟执行的检查。此阶段不得执行写入或检查。\n\n' +
      (systemPrompt ? systemPrompt + '\n\n' : '') + prompt
    const read = await ctx.models.readModel<BatchPlan>(
      job, attempt.ref, readPrompt, batchSchema, cwd, task.id, signal,snapshot,undefined,undefined,explicitDispatchChoice)
    signal.throwIfAborted()
    if (job.goal && (read.quota || read.failure?.kind === 'quota')) {
      attempt.quota = true
      throw new Error(read.error ?? '整批写入方案触发用量限制')
    }
    const plan = read.value
    if (!read.ok || !plan || !schemaValue(plan, batchSchema) || !plan.summary.trim()) {
      throw new PermissionDeniedError('未取得可确认的改动清单：' + (read.error ?? '方案格式无效'))
    }
    const snapshots = new Map<string,string>()
    for (const file of plan.files) {
      if (!file.change.trim()) throw new PermissionDeniedError('整批方案缺少文件改动说明')
      try { snapshots.set(file.path,await batchTarget(cwd,file.path)) }
      catch { throw new PermissionDeniedError('整批方案包含不可用的文件路径：' + file.path) }
    }
    const detail = [plan.summary,...plan.files.map(f => f.path + ' — ' + f.change),...plan.checks.map(c => '检查：' + c)].join('\n')
    // A chat question that writes nothing and runs nothing has no plan to approve. It still runs with an
    // empty approved scope, so any write it attempts is recorded as outside the plan.
    if (job.manualChat && !plan.files.length && !plan.checks.length) {
      ctx.store.push(task.id,{kind:'phase',text:'权限说明 · 本条消息不改动文件、不执行检查，无需确认方案'})
    } else {
      const allowed = await request({kind:'plan_apply',toolName:'plan_apply',title:'确认工作树改动方案',detail,degradedNote:support.note})
      signal.throwIfAborted()
      if (!allowed) throw new PermissionDeniedError('用户拒绝了写入工作树的方案')
    }
    for (const file of plan.files) {
      try {
        if (snapshots.get(file.path) !== await batchTarget(cwd,file.path)) throw new Error()
      } catch { throw new PermissionDeniedError('等待授权期间方案文件已变化：' + file.path) }
    }
    const source = task.attempts.find(a => a.n === attempt.selection?.draftFromAttempt)?.candidateRevision
    const scope = await approvedBatchTree(cwd,[attempt.baseRevision!,...source ? [source] : []])
    attempt.batchApproval = {...scope,paths:plan.files.map(f => f.path.split(/[\\/]/).filter(p=>p && p!=='.').join('/'))}
    ctx.store.save(job)
    if (scope.privateRef) await setBatchTreeRef(cwd,task.id,attempt.n,scope.tree)
    prompt += '\n\n仅按本次用户已确认的改动清单执行：\n' + JSON.stringify(plan)
  }
  return {prompt,denial:() => denial,options:{permissionMode,batchApproved:!!attempt.batchApproval,onApproval:request}}
}

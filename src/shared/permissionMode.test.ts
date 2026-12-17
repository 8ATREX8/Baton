import { expect, it } from 'vitest'
import { isPermissionMode, PERMISSION_MODES, permissionSupport } from './permissionMode'
import { canMerge, hasPassedChanges, workSummary } from './jobs'
import type { JobInfo, TaskEvent } from './types'

it('defines exactly four valid wire values', () => {
  expect(PERMISSION_MODES.map(p=>p.value)).toEqual(['auto','ask','acceptEdits','plan'])
  expect(PERMISSION_MODES.map(p=>isPermissionMode(p.value))).toEqual([true,true,true,true])
  for (const value of ['manual','bypass','bypassPermissions','',null,undefined,{}]) expect(isPermissionMode(value)).toBe(false)
})

it('describes the support of the actual protocol and capability', () => {
  for (const protocol of ['openai-api','anthropic-api'] as const) expect(permissionSupport(protocol,'ask').execution).toBe('realtime')
  expect(permissionSupport('claude-cli','ask',true).execution).toBe('realtime')
  expect(permissionSupport('claude-cli','ask',false).execution).toBe('batch')
  for (const protocol of ['codex-cli','gemini-cli','antigravity-cli'] as const) {
    expect(permissionSupport(protocol,'ask').execution).toBe('batch')
    expect(permissionSupport(protocol,'plan').execution).toBe('readonly')
  }
  expect(permissionSupport('codex-cli','acceptEdits').note).toContain('命令可自动运行')
  expect(permissionSupport('jsonl-cli','plan').execution).toBe('unsupported')
  expect(permissionSupport('jsonl-cli','ask').execution).toBe('unsupported')
  expect(permissionSupport('jsonl-cli','acceptEdits').note).toContain('无法逐项拦截')
})

it('never offers a merge for a plan and ignores permission phases when finding the executor summary', () => {
  const legacy: JobInfo = {id:'j',title:'修改',prompt:'编辑',repoPath:'.',branch:'job',baseBranch:'main',worktreePath:'tree',
    createdAt:0,mode:'auto',status:'review',subtasks:[{id:'j-a',key:'a',title:'编辑',prompt:'编辑',type:'feature',
      difficulty:1,acceptance:'文件已修改',status:'passed',dependsOn:[],ladder:[],attempts:[]}]}
  expect(canMerge(legacy)).toBe(true)
  const plan = {...legacy,permissionMode:'plan' as const}
  expect(hasPassedChanges(plan)).toBe(false)
  expect(canMerge(plan)).toBe(false)
  const phases = ['第 1 次尝试 · Sol','权限说明 · 编辑','权限审批 · 等待','已允许 · 编辑','已拒绝 · 某次操作']
  const events: TaskEvent[] = [...phases.map(text=>({kind:'phase' as const,text})),
    {kind:'text' as const,text:'实际交付的修改'}, {kind:'phase' as const,text:'验收 · 模型'},
    {kind:'phase' as const,text:'✓ 子任务通过'}].map((event,sequence)=>({event,sequence,ts:sequence,taskId:'x'}))
  expect(workSummary(events)).toBe('实际交付的修改')
})

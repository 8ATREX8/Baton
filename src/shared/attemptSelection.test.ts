import { expect, it } from 'vitest'
import { attemptSelectionLabel, buildAttemptSelection, inferAttemptSelection } from './attemptSelection'
import { refKey } from './retryLadder'
import type { Attempt, JobInfo, ModelOption, ModelRef, SubtaskInfo } from './types'

const sol = {agent:'codex',model:'sol@medium'}, astra = {agent:'codex',model:'astra@high'}
const luna = {agent:'codex',model:'luna@low'}, peer = {agent:'other',model:'peer'}
const catalog = {codex:[{id:sol.model,label:'Sol',tier:'mid'},{id:astra.model,label:'Astra',tier:'strong'},
  {id:luna.model,label:'Luna',tier:'cheap'}],other:[{id:peer.model,label:'Peer',tier:'mid'}]} satisfies Record<string,ModelOption[]>
const task:SubtaskInfo = {key:'setup',id:'setup',title:'配置',type:'feature',capability:'interact',difficulty:3,prompt:'',acceptance:'',
  dependsOn:[],status:'running',ladder:[sol,astra],attempts:[],routing:{source:'benchmark',samples:0}}
const job:JobInfo = {id:'job',title:'',prompt:'',mode:'auto',repoPath:'',baseBranch:'main',branch:'',worktreePath:'',status:'running',
  createdAt:1,subtasks:[task],capabilityRoutes:{medium:{interact:{ref:sol,priors:[{ref:sol,score:78.6},{ref:astra,score:75.8}]}}}}
const run = (n:number,ref:ModelRef,other:Partial<Attempt> = {}):Attempt => ({n,ref,startedAt:n,...other})
const failed = run(1,sol,{result:'failed',cause:'quality',failureCode:'review-rejected'})

it('uses the samples of the actual model, including its connection and effort, when retrying or replaying',()=>{
  const old={...task,routing:{source:'local' as const,samples:12},attempts:[failed]}
  const samplesByModel={[refKey(sol)]:12,[refKey(astra)]:3,[refKey(luna)]:1}
  const saved={...old,routing:{...old.routing,samplesByModel}}
  expect(buildAttemptSelection(job,saved,run(2,astra),catalog)).toMatchObject({localSamples:3,reason:expect.stringContaining('本地样本 3（未参与）')})
  expect(inferAttemptSelection(job,saved,run(2,luna),catalog).localSamples).toBe(1)
  for (const ref of [{...sol,agent:'mirror'},{...sol,model:'sol@low'}]) {
    expect(inferAttemptSelection(job,saved,run(2,ref),catalog).localSamples).toBe(0)
  }
  expect(buildAttemptSelection(job,old,run(2,sol),catalog)?.localSamples).toBe(12)
  expect(buildAttemptSelection(job,old,run(2,astra),catalog)?.localSamples).toBe(0)
})

it('identifies all five selections by identity and tier, independent of score direction', () => {
  expect(buildAttemptSelection(job,task,run(1,sol),catalog)?.transition).toBe('initial')
  const old = {...task,attempts:[failed]}
  for (const [ref,transition,label] of [[sol,'self-retry','原模型重试 · 自动自修 1/1'],[peer,'same-tier','同档换模型'],
    [astra,'escalate','升档'],[luna,'downgrade','降档备用']] as const) {
    const choice = buildAttemptSelection(job,old,run(2,ref),catalog,{auto:true,floorRank:3,draftFromAttempt:1})
    expect(choice).toMatchObject({transition,trigger:'quality',from:sol,fromRank:3,floorRank:3,category:'interact',localSamples:0,draftFromAttempt:1})
    expect(attemptSelectionLabel(choice)).toBe(label)
    for (const text of ['第 1 次验收退回','本地样本 0（未参与）','第 1 次尝试的草稿']) expect(choice!.reason).toContain(text)
    if (ref === peer) expect(choice!.reason).toContain('连接 codex → other')
    if (ref === astra) for (const text of ['档位 中档 → 高档','78.6 → 75.8 分（低 2.8 分）','推理档 medium → high']) expect(choice!.reason).toContain(text)
  }
})

it('keeps skipped or unexecuted providers out of the comparison base and separates quota, environment and manual triggers', () => {
  for (const cause of ['quota','environment'] as const) {
    const unavailable = run(2,luna,{result:'error',cause,failureCode:'execution-failed',usage:{inputTokens:10},execFinishedAt:4})
    const s = {...task,attempts:[failed,unavailable]}
    expect(buildAttemptSelection(job,s,run(3,astra),catalog)).toMatchObject({from:sol,trigger:cause,transition:'escalate'})
    const first = buildAttemptSelection(job,{...task,attempts:[unavailable]},run(3,sol),catalog)
    expect(first).toMatchObject({transition:'initial',trigger:cause})
  }
  const manual = buildAttemptSelection(job,{...task,attempts:[failed]},run(2,sol),catalog,{trigger:'manual'})
  expect(attemptSelectionLabel(manual)).toBe('原模型重试 · 手动续接')
  const diverted = buildAttemptSelection(job,{...task,routing:{source:'quota',samples:2,from:luna}},run(1,sol),catalog)
  expect(diverted).toMatchObject({transition:'initial',trigger:'quota'})
  expect(diverted?.reason).toContain(luna.model)
})

it('replays stored choices and identifies historical downgrades only when tier evidence exists', () => {
  const s = {...task,attempts:[run(1,astra,{result:'failed',failureCode:'check-failed'})]}, next = run(2,luna)
  expect(inferAttemptSelection(job,s,next,catalog)).toMatchObject({transition:'downgrade',fromRank:5,rank:1})
  expect(inferAttemptSelection(job,s,next,catalog).reason).toContain('第 1 次宿主检查未过')
  expect(inferAttemptSelection(job,s,next,catalog).reason).toContain('无公开分')
  const snapshot = {...job,capabilityRoutes:{medium:{interact:{...job.capabilityRoutes!.medium!.interact!,belowFloor:[{ref:luna,rank:1,score:26}]}}}}
  expect(inferAttemptSelection(snapshot,s,next,catalog)).toMatchObject({fromScore:75.8,score:26,transition:'downgrade'})
  expect(attemptSelectionLabel(inferAttemptSelection(job,s,next,{}))).toBe('接手')
  const persisted = buildAttemptSelection(job,s,next,catalog)
  expect(inferAttemptSelection(job,s,{...next,selection:persisted},{})).toBe(persisted)
  expect(s.attempts[0].selection).toBeUndefined()
})

it('explains an authorized downgrade from its retained draft while reporting the last actual executor',()=>{
  const source=run(1,astra,{phase:'rejected',result:'failed',pinned:true,candidateRevision:'high'})
  const prior=run(2,peer,{result:'failed',failureCode:'review-rejected',cause:'quality'})
  const conflict=run(3,luna,{result:'failed',failureCode:'merge-conflict'})
  const choice=buildAttemptSelection(job,{...task,attempts:[source,prior,conflict]},run(4,luna),catalog,
    {authorizedSource:source,trigger:'manual',auto:false,draftFromAttempt:1,samples:4})
  expect(choice).toMatchObject({transition:'downgrade',trigger:'manual',from:peer,draftFromAttempt:1,localSamples:4})
  expect(choice?.reason).toContain('用户确认低档备用')
  expect(choice?.reason).toContain(source.ref.model)
})

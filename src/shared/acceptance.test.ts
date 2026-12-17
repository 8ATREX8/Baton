import { expect, it } from 'vitest'
import { verifiedEdit, workbenchApprovals, workbenchWave, attemptOutcomes, checkedVote, deliveryAcceptance, impactedOutcomes, inspectionOutcomes, isManuallyApproved, manualApprovalCandidate, outcomeVerifyBy, pendingManualChecks, pendingReviewEvidence, readOutcomeSpecs } from './acceptance'
import { canMerge, partialDeliveryCandidates } from './jobs'
import type { Attempt, JobInfo, SubtaskInfo, WorkbenchReviewWave } from './types'

const [spec] = readOutcomeSpecs([{key:'persist',title:'重开后保留选择',steps:'保存、关闭并重开',rejectWhen:'勾选丢失',
  protocols:['http','cli'],sharedPaths:['src/shared/parser.ts']}])
const task:SubtaskInfo = {id:'a',key:'a',title:'设置',acceptance:'设置持久化',prompt:'',dependsOn:[],difficulty:2,type:'feature',
  status:'passed',ladder:[],outcomes:[spec],attempts:[]}
const ref = {agent:'a',model:'r'}
const job:JobInfo={id:'j',mode:'auto',status:'review',createdAt:1,prompt:'',title:'任务',repoPath:'',baseBranch:'main',branch:'job',worktreePath:'',subtasks:[task]}
const row={key:'persist',status:'passed',protocols:['cli','http'],evidence:'逐项核验保存重开。'}
it('keeps a historical report and its snapshot without treating task success as a per-outcome pass',()=>{
  const s:SubtaskInfo = {...task,type:'inspect',findings:'README.md — observed title',outcomes:[{...spec,protocols:[]}],
    attempts:[{n:1,startedAt:1,ref,result:'passed',baseRevision:'snapshot'}]}
  expect(inspectionOutcomes(s)).toMatchObject([{revision:'snapshot',evidence:expect.stringContaining(s.findings!),status:'unverified'}])
  expect(deliveryAcceptance(job,s)).toBe('blocked')
  for (const incomplete of [{...s,findings:''},{...s,outcomes:[spec]},{...s,outcomes:[{...spec,requiresHostCheck:true}]},
    {...s,outcomes:[...s.outcomes!,{...spec,key:'another'}]},{...s,attempts:[]},{...s,status:'failed' as const}])
    expect(deliveryAcceptance(job,incomplete)).toBe('blocked')
})
it('ignores waiting evidence from an old revision, superseded vote or replaced reviewer',()=>{
  const evidence = {...spec,delivery:task.key,status:'host-pending' as const,evidence:'missing',revision:'sha'}
  const pending = {ref,error:'missing',feedback:'',pass:false,outcomes:[evidence]}
  const a:Attempt = {n:1,startedAt:1,phase:'reviewing',ref,candidateRevision:'sha',reviewers:[ref],reviews:[pending]}
  expect(pendingReviewEvidence(a)).toBe('host-pending')
  expect(pendingReviewEvidence({...a,candidateRevision:'other'})).toBeUndefined()
  expect(pendingReviewEvidence({...a,reviews:[pending,{ref,pass:true,feedback:''}]})).toBeUndefined()
  expect(pendingReviewEvidence({...a,reviewers:[{...ref,agent:'new'}]})).toBeUndefined()
})
it('requires scoped evidence per outcome and distinguishes denial, pending host checks and missing coverage',()=>{
  const vote = (outcomes:unknown) => ({pass:true,feedback:'',outcomes})
  expect(checkedVote(task,'r1',vote([row]))).toMatchObject({pass:true})
  expect(checkedVote(task,'r1',vote([{...row,protocols:['cli']}]))).toMatchObject({pass:false,outcomes:[{status:'unverified'}]})
  expect(checkedVote({...task,outcomes:[{...spec,requiresHostCheck:true}]},'r2',vote([row]),'r1')).toMatchObject({pass:false,outcomes:[{status:'host-pending'}]})
  expect(checkedVote(task,'r1',vote([{...row,status:'rejected'}]))).toMatchObject({pass:false,outcomes:[{status:'rejected'}]})
  expect(()=>checkedVote(task,'r1',vote([]))).toThrow()
  expect(()=>checkedVote(task,'r1',vote([{...row,evidence:' '}]))).toThrow()
})
it('does not approve a missing vote or use green evidence from an older revision',()=>{
  const proof=checkedVote(task,'r1',{pass:true,feedback:'',outcomes:[row]})
  const a:Attempt={n:1,startedAt:1,ref,candidateRevision:'r1',phase:'integrated',reviewers:[ref],reviews:[{ref,...proof}]}
  expect(deliveryAcceptance(job,{...task,attempts:[a]})).toBe('passed')
  expect(attemptOutcomes(task,{...a,candidateRevision:'r2'})[0].status).toBe('unverified')
  expect(attemptOutcomes(task,{...a,cause:'quota',reviewers:[ref,{agent:'b',model:'r'}]})[0].status).toBe('interrupted')
})
it('requires a fresh result only for a changed declared shared dependency',()=>{
  const next={...task,key:'retry'}
  expect(impactedOutcomes(job,next,['src/shared/parser.tsx'])).toEqual([])
  expect(impactedOutcomes(job,next,['src/shared/parser.ts'])).toMatchObject([{key:'a/persist',title:'设置 · 重开后保留选择'}])
  expect(()=>readOutcomeSpecs([{...spec,sharedPaths:['../private']}])).toThrow()
})

it('rechecks delivered impact only, excluding descendants even with a stale integrated attempt',()=>{
  const current = {...task,key:'current'}
  const previous:Attempt = {n:1,startedAt:1,ref,phase:'integrated',acceptancePaths:['src/shared/parser.ts']}
  const before = {...task,key:'before',status:'failed' as const,attempts:[previous],outcomes:[{...spec,sharedPaths:[]}]}
  const statuses = ['waiting','running','blocked','failed','cancelled'] as const
  // Put the transitive descendant first so discovery is independent of plan order.
  const leaf = {...task,key:'leaf',dependsOn:['middle'],attempts:[previous]}
  const middle = {...task,key:'middle',status:'waiting' as const,dependsOn:[current.key],outcomes:[]}
  expect(impactedOutcomes({...job,subtasks:[leaf,before,task,middle,current,...statuses.map(status=>({...task,status,key:status}))]},
    current,['src/shared/parser.ts']).map(row=>row.key)).toEqual(['before/persist','a/persist'])
})

it('defaults omitted verifyBy to auto and validates explicit auto/manual values',()=>{
  expect(outcomeVerifyBy(spec)).toBe('auto')
  expect(spec).not.toHaveProperty('verifyBy')
  const [autoSpec, manualSpec] = readOutcomeSpecs([
    {...spec,key:'auto_item',verifyBy:'auto'},
    {...spec,key:'manual_item',verifyBy:'manual',protocols:[]}
  ])
  expect(outcomeVerifyBy(autoSpec)).toBe('auto')
  expect(autoSpec.verifyBy).toBe('auto')
  expect(outcomeVerifyBy(manualSpec)).toBe('manual')
  expect(manualSpec.verifyBy).toBe('manual')
  expect(()=>readOutcomeSpecs([{...spec,verifyBy:'hybrid'}])).toThrow('auto 或 manual')
})

it('allows unverified/host-pending manual outcomes to pass while still rejecting explicit code defects',()=>{
  const manualSpec = readOutcomeSpecs([{key:'ui_feel',title:'真机窗口目检',steps:'启动桌面版观察弹窗',rejectWhen:'弹窗逻辑缺失',protocols:[],verifyBy:'manual'}])[0]
  const mixedTask: SubtaskInfo = {...task,outcomes:[spec,manualSpec]}
  const manualUnverified = {key:'ui_feel',status:'unverified',protocols:[],evidence:'离线沙盒无法目检真实桌面窗口'}
  const manualHostPending = {key:'ui_feel',status:'host-pending',protocols:[],evidence:'需真机核对'}
  // Even if reviewer conservatively sets pass=false / blockedByEnvironment=true for the manual item, all auto passed & 0 rejected => pass=true.
  const passedUnverified = checkedVote(mixedTask,'r1',{pass:false,blockedByEnvironment:true,feedback:'仅剩人工目检项',outcomes:[row,manualUnverified]})
  expect(passedUnverified).toMatchObject({pass:true})
  const passedHostPending = checkedVote(mixedTask,'r1',{pass:true,feedback:'',outcomes:[row,manualHostPending]})
  expect(passedHostPending).toMatchObject({pass:true})
  const integrated: Attempt = {n:1,startedAt:1,ref,candidateRevision:'r1',phase:'integrated',result:'passed',reviewers:[ref],reviews:[{ref,...passedUnverified}]}
  expect(deliveryAcceptance(job,{...mixedTask,attempts:[integrated]})).toBe('passed')
  expect(canMerge({...job,subtasks:[{...mixedTask,attempts:[integrated]}]})).toBe(true)
  expect(pendingManualChecks({...job,subtasks:[{...mixedTask,attempts:[integrated]}]})).toMatchObject([
    {taskKey:'a',title:'真机窗口目检',status:'unverified',source:'manual-outcome'}
  ])
  // Code defect on a manual outcome STILL rejects and blocks delivery.
  const defectOnManual = checkedVote(mixedTask,'r1',{pass:false,feedback:'弹窗未绑定关闭回调',outcomes:[row,{...manualUnverified,status:'rejected',evidence:'缺少关闭回调'}]})
  expect(defectOnManual).toMatchObject({pass:false,feedback:expect.stringContaining('缺少关闭回调')})
  expect(defectOnManual).not.toHaveProperty('error')
  const rejectedAttempt: Attempt = {n:1,startedAt:1,ref,candidateRevision:'r1',phase:'integrated',result:'passed',reviewers:[ref],reviews:[{ref,...defectOnManual}]}
  expect(deliveryAcceptance(job,{...mixedTask,attempts:[rejectedAttempt]})).toBe('blocked')
  // Legacy outcome without verifyBy defaults to auto and still blocks when unverified.
  const legacyUnverified = checkedVote(task,'r1',{pass:true,feedback:'',outcomes:[{...row,status:'unverified'}]})
  expect(legacyUnverified).toMatchObject({pass:false,error:expect.stringContaining('重开后保留选择')})
})

it('restricts manual approval to pinned reviewing drafts blocked only by unverified/host-pending/environment',()=>{
  const sha = 'a'.repeat(40)
  const baseJob: JobInfo = {...job,status:'failed',worktreePath:'C:/wt/j'}
  const unverifiedRow = {...spec,delivery:task.key,revision:sha,status:'unverified' as const,evidence:'沙盒断网无法实测'}
  const envAttempt: Attempt = {n:1,startedAt:1,ref,phase:'reviewing',pinned:true,candidateRevision:sha,result:'failed',
    failureCode:'review-evidence-pending',reviewers:[ref],reviews:[{ref,pass:false,feedback:'',error:'缺证据',outcomes:[unverifiedRow]}]}
  const envTask: SubtaskInfo = {...task,status:'failed',attempts:[envAttempt]}
  expect(manualApprovalCandidate(baseJob,envTask)).toEqual({
    revision:sha,
    pendingItems:[{key:'persist',title:'重开后保留选择',status:'unverified',evidence:'沙盒断网无法实测'}]
  })
  // blockedByEnvironment without outcomes is also eligible.
  const noOutcomesTask: SubtaskInfo = {...task,outcomes:undefined,status:'failed',attempts:[{
    n:1,startedAt:1,ref,phase:'reviewing',pinned:true,candidateRevision:sha,result:'failed',failureCode:'review-call-failed',
    reviewers:[ref],reviews:[{ref,pass:false,blockedByEnvironment:true,feedback:'',error:'无外网访问权限'}]
  }]}
  expect(manualApprovalCandidate(baseJob,noOutcomesTask)).toMatchObject({
    revision:sha, pendingItems:[{title:'设置持久化',status:'unverified',evidence:'无外网访问权限'}]
  })
  // Rejected code defect, unpinned draft, wrong phase, or pure transport/quota failure are NOT eligible.
  const rejectedAttempt: Attempt = {...envAttempt,failureCode:'review-rejected',reviews:[{ref,pass:false,feedback:'存在缺陷',outcomes:[{...unverifiedRow,status:'rejected'}]}]}
  expect(manualApprovalCandidate(baseJob,{...envTask,attempts:[rejectedAttempt]})).toBeUndefined()
  expect(manualApprovalCandidate(baseJob,{...envTask,attempts:[{...envAttempt,pinned:false}]})).toBeUndefined()
  expect(manualApprovalCandidate(baseJob,{...envTask,attempts:[{...envAttempt,phase:'rejected'}]})).toBeUndefined()
  const transportFailure: Attempt = {...envAttempt,failureCode:'review-call-failed',reviews:[{ref,pass:false,feedback:'',error:'HTTP 502'}]}
  expect(manualApprovalCandidate(baseJob,{...envTask,attempts:[transportFailure]})).toBeUndefined()
  const quotaFailure: Attempt = {...envAttempt,failureCode:'review-call-failed',reviews:[{ref,pass:false,feedback:'',error:'429',quota:true,blockedByEnvironment:true}]}
  expect(manualApprovalCandidate(baseJob,{...envTask,attempts:[quotaFailure]})).toBeUndefined()
  // Once manually approved & integrated, deliveryAcceptance passes and pendingManualChecks retains pending items.
  const approvedAttempt: Attempt = {
    ...envAttempt, phase:'integrated', result:'passed', failureCode:undefined,
    manualApproval:{approvedAt:2,revision:sha,pendingItems:[{key:'persist',title:'重开后保留选择',status:'unverified',evidence:'沙盒断网无法实测'}]}
  }
  expect(isManuallyApproved(approvedAttempt)).toBe(true)
  const approvedTask: SubtaskInfo = {...task,status:'passed',attempts:[approvedAttempt]}
  expect(deliveryAcceptance(job,approvedTask)).toBe('passed')
  expect(canMerge({...job,status:'review',subtasks:[approvedTask]})).toBe(true)
  expect(pendingManualChecks({...job,status:'review',subtasks:[approvedTask]})).toMatchObject([
    {taskKey:'a',title:'重开后保留选择',source:'manual-override'}
  ])
})

it('allows host-checked or command-free deliveries to merge under reviewMode off while keeping manual reminders and inspect gates',()=>{
  const sha = 'c'.repeat(40), base = 'b'.repeat(40)
  const manualSpec = readOutcomeSpecs([{key:'desktop_check',title:'桌面窗口实测',steps:'打开窗口核对',rejectWhen:'窗口未出现',protocols:[],verifyBy:'manual'}])[0]
  const hostSpec = readOutcomeSpecs([{key:'unit_ok',title:'单测通过',steps:'运行单测',rejectWhen:'失败',protocols:[],requiresHostCheck:true}])[0]
  const codeTask: SubtaskInfo = {...task,outcomes:[hostSpec,manualSpec]}
  const offJob = (subtasks: SubtaskInfo[], status: JobInfo['status'] = 'review'): JobInfo => ({...job,status,reviewMode:'off',subtasks})

  // Host check passed without AI subtask reviews -> passes deliveryAcceptance, canMerge is true, manual check still surfaced.
  const checkedAttempt: Attempt = {n:1,startedAt:1,finishedAt:2,ref,baseRevision:base,candidateRevision:sha,
    checkCommand:'npm test',checkedRevision:sha,phase:'integrated',result:'passed'}
  const checkedTask: SubtaskInfo = {...codeTask,attempts:[checkedAttempt]}
  expect(deliveryAcceptance(offJob([checkedTask]), checkedTask)).toBe('passed')
  expect(canMerge(offJob([checkedTask]))).toBe(true)
  expect(pendingManualChecks(offJob([checkedTask]), {passedOnly:true})).toMatchObject([
    {taskKey:'a',title:'桌面窗口实测',source:'manual-outcome'}
  ])

  // Configured checkCommand missing matching checkedRevision -> still blocked!
  const uncheckedWithCmd: Attempt = {...checkedAttempt,checkedRevision:undefined}
  const uncheckedTask: SubtaskInfo = {...codeTask,attempts:[uncheckedWithCmd]}
  expect(deliveryAcceptance(offJob([uncheckedTask]), uncheckedTask)).toBe('blocked')
  expect(canMerge(offJob([uncheckedTask]))).toBe(false)

  // Repo without checkCommand (empty string) -> does not deadlock full merge even if outcome declared requiresHostCheck.
  const noCmdAttempt: Attempt = {n:1,startedAt:1,finishedAt:2,ref,baseRevision:base,candidateRevision:sha,
    checkCommand:'',phase:'integrated',result:'passed'}
  const noCmdTask: SubtaskInfo = {...codeTask,attempts:[noCmdAttempt]}
  expect(deliveryAcceptance(offJob([noCmdTask]), noCmdTask)).toBe('passed')
  expect(canMerge(offJob([noCmdTask]))).toBe(true)

  // Partial delivery under reviewMode off accepts a host-checked integrated subtask without AI review votes.
  const failedSibling: SubtaskInfo = {...task,id:'b',key:'b',title:'失败项',status:'failed',attempts:[]}
  const partialJob = offJob([checkedTask, failedSibling], 'failed')
  expect(partialDeliveryCandidates(partialJob).map(s => s.key)).toEqual(['a'])
  expect(canMerge(partialJob)).toBe(true)

  // Read-only inspect subtasks still require per-outcome inspection verification even when reviewMode is off.
  const unverifiedInspect: SubtaskInfo = {...task,type:'inspect',findings:'README.md — observed',
    outcomes:[{...spec,protocols:[]}],attempts:[{n:1,startedAt:1,ref,result:'passed',baseRevision:'snap'}]}
  expect(deliveryAcceptance(offJob([unverifiedInspect]), unverifiedInspect)).toBe('blocked')
})

it('never lets a manual acknowledgement supply a missing mandatory vote, including on restored deliveries', () => {
  const sha = 'b'.repeat(40)
  const second = {agent:'b',model:'r2'}
  const base:JobInfo = {...job,dispatchSoul:'handbook',reviewMode:'dual',status:'failed',worktreePath:'draft'}
  const approval = {ref, ...checkedVote(task,sha,{pass:true,feedback:'',outcomes:[row]})}
  const missing = {ref:second,pass:false,feedback:'',error:'环境无法访问',blockedByEnvironment:true}
  const a:Attempt = {n:1,startedAt:1,phase:'reviewing',ref:{agent:'writer',model:'x'},pinned:true,
    candidateRevision:sha,result:'failed',failureCode:'review-evidence-pending',reviewers:[ref,second],reviews:[approval,missing]}
  const failed:SubtaskInfo = {...task,status:'failed',attempts:[a]}
  expect(manualApprovalCandidate(base,failed)).toBeUndefined()
  expect(manualApprovalCandidate({...base,reviewMode:'single'},{...failed,attempts:[{...a,reviewers:[second]}]})).toBeUndefined()
  const restored:Attempt = {...a,phase:'integrated',result:'passed',failureCode:undefined,
    manualApproval:{approvedAt:2,revision:sha,pendingItems:[{title:'核验',status:'unverified',evidence:'缺票'}]}}
  for (const reviewers of [[ref,second],[ref],[ref,ref],[]]) {
    for (const outcomes of [task.outcomes,undefined]) {
      const delivered:SubtaskInfo = {...task,outcomes,attempts:[{...restored,reviewers}]}
      const review:JobInfo = {...base,status:'review',subtasks:[delivered]}
      expect(deliveryAcceptance(review,delivered)).toBe('blocked')
      expect(canMerge(review)).toBe(false)
      expect(partialDeliveryCandidates(review)).toEqual([])
    }
  }
  const complete:Attempt = {...restored,manualApproval:undefined,reviews:[approval,{...approval,ref:second}]}
  expect(deliveryAcceptance(base,{...task,attempts:[complete]})).toBe('passed')
  const unscoped = {...task,skipReview:true,outcomes:undefined,attempts:[{...restored,reviewers:[],reviews:[]}]}
  const oldSolo:JobInfo = {...base,reviewMode:'cross',status:'review',subtasks:[unscoped]}
  expect(deliveryAcceptance(oldSolo,unscoped)).toBe('blocked')
  expect(canMerge(oldSolo)).toBe(false)
})

it('honors the single seat assigned by a legacy conditional dual policy without relaxing SOUL dual', () => {
  const revision = 'e'.repeat(40)
  const vote = {ref, ...checkedVote(task,revision,{pass:true,feedback:'',outcomes:[row]})}
  const delivered:SubtaskInfo = {...task,attempts:[{n:1,startedAt:1,phase:'integrated',ref:{agent:'writer',model:'x'},
    candidateRevision:revision,result:'passed',reviewers:[ref],reviews:[vote]}]}
  const legacy:JobInfo = {...job,reviewMode:'dual',subtasks:[delivered]}
  expect(deliveryAcceptance(legacy,delivered)).toBe('passed')
  expect(deliveryAcceptance({...legacy,dispatchSoul:'handbook'},delivered)).toBe('blocked')
  const missing = {agent:'b',model:'r2'}
  const dual = {...delivered,attempts:[{...delivered.attempts[0],reviewers:[ref,missing]}]}
  expect(deliveryAcceptance(legacy,dual)).toBe('blocked')
})

it('restricts the workbench checklist to clean, checked host-only waves with no missing peer evidence',()=>{
  const wave:WorkbenchReviewWave={n:1,ref,workbenchEdit:true,revision:'updated',candidateRevision:'updated',
    phase:'reviewing',startedAt:3,checkedRevision:'updated',checkedTree:'tree',checkCommand:'verify',reviewers:[],reviews:[]}
  const edited:SubtaskInfo={...task,skipReview:true,attempts:[{n:1,ref,startedAt:1,phase:'integrated',
    candidateRevision:'first',manualApproval:{approvedAt:2,revision:'first',pendingItems:[]},result:'passed',reviewHistory:[wave]}]}
  const candidate:JobInfo={...job,dispatchSoul:'手册',reviewMode:'cross',workbench:{head:'updated',base:'root'},
    workbenchCheck:{status:'awaiting-approval',revision:'updated'},subtasks:[edited]}
  expect(workbenchApprovals(candidate)[0].rows.map(row=>row.key)).toEqual([spec.key])
  expect(verifiedEdit(candidate,edited,'updated')).toBe(false)
  const other={...edited,id:'b',key:'b',skipReview:false}
  expect(workbenchApprovals({...candidate,subtasks:[edited,other]})).toEqual([])
  for (const change of [{checkedRevision:'first'},{checkedTree:undefined},{invalidated:true as const},
    {phase:'rejected' as const},{reviewers:[ref],reviews:[{ref,pass:false,feedback:'拒绝'}]}]) {
    const sample=structuredClone(candidate)
    Object.assign(workbenchWave(sample.subtasks[0],'updated')!,change)
    expect(workbenchApprovals(sample)).toEqual([])
  }
  wave.manualApproval={approvedAt:10,revision:'first',pendingItems:[]}
  expect(verifiedEdit(candidate,edited,'updated')).toBe(false)
  wave.manualApproval={approvedAt:11,revision:'updated',pendingItems:[{key:spec.key,title:spec.title}]}
  expect(verifiedEdit(candidate,edited,'updated')).toBe(true)
  expect(verifiedEdit({...candidate,reviewMode:'dual'},edited,'updated')).toBe(false)
})

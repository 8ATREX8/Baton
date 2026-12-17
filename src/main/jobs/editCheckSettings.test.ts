import { expect, it } from 'vitest'
import type { JobInfo, RepoSettings } from '../../shared/types'
import type { JobContext } from './context'
import { editCheckPlan, expireEditCheck, staleEditCheck } from './editCheckSettings'

function candidate(folded = false) {
  const repo: RepoSettings = {checkCommand:'node quick',linkNodeModules:false,finalCheckMode:'full',finalCheckCommand:'node full'}
  const ctx = {settings:{repo:()=>repo}} as unknown as JobContext
  const job = {
    dispatchSoul:'handbook',mode:'auto',status:'review',workbench:{base:'base',head:'edited'},
    subtasks:[{type:'feature',foldedStepCount:folded ? 2 : undefined}],
    finalReview:{verdict:'pass'}, goal:{status:'verified'}
  } as JobInfo
  const {settingsHash} = editCheckPlan(ctx,job)
  job.workbenchCheck = {status:'passed',revision:'edited',settingsHash}
  return {ctx,job,repo}
}

it('binds a folded edit to both commands and the dependency link, independently of merge-time receipts',()=>{
  const {ctx,job,repo} = candidate(true)
  expect(editCheckPlan(ctx,job)).toMatchObject({command:'node full',quick:'node quick',folded:2})
  repo.checkCommand = 'node changed'
  expect(staleEditCheck(ctx,job)).toBe(true)
  repo.checkCommand = ' node quick  '
  expect(staleEditCheck(ctx,job)).toBe(false)
  repo.finalCheckCommand = 'node changed'
  expect(staleEditCheck(ctx,job)).toBe(true)
  repo.finalCheckCommand = 'node full'
  repo.finalCheckMode = 'off'
  expect(staleEditCheck(ctx,job)).toBe(true)
  repo.finalCheckMode = 'full'
  repo.linkNodeModules = true
  expect(staleEditCheck(ctx,job)).toBe(true)
})

it('preserves unrelated settings and marks unverifiable old receipts and goal verdicts pending',()=>{
  const {ctx,job,repo} = candidate()
  repo.finalCheckCommand = 'node new-final'
  repo.injectProjectRules = false
  expect(expireEditCheck(ctx,job)).toBe(false)
  delete job.workbenchCheck!.settingsHash
  expect(expireEditCheck(ctx,job)).toBe(true)
  expect(job.workbenchCheck).toMatchObject({revision:'edited',status:'pending',detail:expect.stringContaining('重新验证')})
  expect(job.goal?.status).toBe('blocked')
  expect(job.finalReview?.stale).toBe(true)
  expect(expireEditCheck(ctx,job)).toBe(false)
})

it('withdraws an obsolete checklist but keeps the Git reconciliation journal and closed turns intact',()=>{
  const {ctx,job,repo} = candidate()
  job.workbenchCheck!.status = 'awaiting-approval'
  repo.linkNodeModules = true
  job.mergeIntent = {revision:'edited',files:[]}
  expect(staleEditCheck(ctx,job)).toBe(true)
  expect(expireEditCheck(ctx,job)).toBe(false)
  delete job.mergeIntent
  expect(expireEditCheck(ctx,{...job,status:'merged'})).toBe(false)
  expect(expireEditCheck(ctx,{...job,status:'discarded'})).toBe(false)
  expect(expireEditCheck(ctx,{...job,dispatchSoul:undefined})).toBe(false)
  expect(expireEditCheck(ctx,job)).toBe(true)
  expect(job.workbenchCheck?.status).toBe('pending')
})

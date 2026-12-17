// Lower-tier attempts and retries on a saved draft.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { auto, callsFor, dir, exec, git, inspect, jobs, rendezvous, repo, script, settings, settle, systemRetryFixture, traceCheckpoints } from './jobManager.integration.kit'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { JobInfo, ModelRef } from '../shared/types'
import { REVIEW_SCHEMA } from './core/router'
import { JobStore } from './jobs/store'

it.for(['pass','check-failed','review-rejected','cancelled','conflict'] as const)(
  'runs one signed lower-tier Git attempt (%s) on the saved Astra draft without changing the normal ladder', async (outcome,{annotate}) => {
    const trace = outcome === 'pass' ? traceCheckpoints() : undefined
    const {refs:[sol,strong,luna],restart} = systemRetryFixture()
    const check = 'node -e "const fs=require(\'node:fs\'),git=require(\'node:child_process\');if(fs.readFileSync(\'system.txt\',\'utf8\').includes(\'BAD_CHECK\')){console.error(\'LUNA_ASSERTION\');process.exit(1)}console.log(\'HOST_VERIFIED\',git.execFileSync(\'git\',[\'rev-parse\',\'HEAD\'],{encoding:\'utf8\'}).trim())"'
    settings.save({...settings.get(),repos:{[repo]:{checkCommand:check,linkNodeModules:false}}})
    let ordinaryRepair = false
    const executing = rendezvous(), finishFallback = rendezvous()
    const starts: {model:string;staged:string;prompt:string}[] = []
    script.exec = async (cwd,model,prompt) => {
      starts.push({model,staged:await git(cwd,'diff','--cached','--','system.txt'),prompt})
      if (model === luna.model) {
        appendFileSync(join(cwd,'system.txt'),'LUNA_'+(outcome==='check-failed' ? 'BAD_CHECK' : 'LOWER')+'\n')
        executing.release()
        await finishFallback.ready
      } else appendFileSync(join(cwd,'system.txt'),model+' attempt '+starts.length+'\n')
      return true
    }
    const reviews: {sha:string;prompt:string}[] = []
    script.answer = async o => {
      if (o.schema !== REVIEW_SCHEMA) return
      const sha = (await git(o.cwd,'rev-parse','HEAD')).trim()
      reviews.push({sha,prompt:o.prompt})
      return {ok:true,value:{pass:ordinaryRepair || (outcome === 'pass' && starts.at(-1)?.model === luna.model),
        feedback:'REVIEW-ASSERT-'+starts.length}}
    }
    const stopped = await settle((await auto()).id), task = stopped.subtasks[0]
    const high = task.attempts.at(-1)!, highSha = high.candidateRevision!
    const pin = 'refs/baton/drafts/'+task.id+'/'+high.n
    const previous = await git(repo,'show',highSha+':system.txt')
    expect(task.attempts.map(a=>a.ref)).toEqual([sol,strong,strong])
    expect(previous).toContain(strong.model+' attempt 3')
    expect((await git(repo,'rev-parse',pin)).trim()).toBe(highSha)
    const key = {jobId:stopped.id,subtaskId:task.id}
    const options = await jobs.getSubtaskFallbacks(key.jobId,key.subtaskId)
    expect(options.choices).toContainEqual(luna)
    expect(options.expectedDraftSha).toBe(highSha)
    const authorized = {retrySubtask:{...key,fallbackRef:luna,expectedDraftSha:highSha}}
    if (outcome === 'conflict') {
      writeFileSync(join(stopped.worktreePath,'system.txt'),'independent integration\n')
      await git(stopped.worktreePath,'add','system.txt')
      await git(stopped.worktreePath,'commit','-qm','independent sibling delivery')
      const before = await git(repo,'rev-parse',stopped.branch)
      await jobs.run(authorized)
      const blocked = await settle(stopped.id), attempts = blocked.subtasks[0].attempts
      expect(blocked.status).toBe('failed')
      expect(attempts).toHaveLength(4)
      expect(attempts[3]).toMatchObject({ref:luna,failureCode:'merge-conflict'})
      expect(starts.map(a=>a.model)).toEqual([sol.model,strong.model,strong.model])
      expect(await git(repo,'rev-parse',blocked.branch)).toBe(before)
      expect(await git(repo,'show',blocked.branch+':system.txt')).toBe('independent integration\n')
      expect((await git(repo,'rev-parse','--verify',pin)).trim()).toBe(highSha)
      expect(await git(repo,'show',pin+':system.txt')).toBe(previous)
      expect(await git(stopped.worktreePath,'status','--porcelain')).toBe('')
      await annotate(JSON.stringify({outcome,pin,highSha,retainedContents:previous,executors:starts.map(a=>a.model),branchRevision:before.trim()}))
      return
    }
    await jobs.run(authorized)
    try {
      await vi.waitFor(()=>expect(starts.at(-1)?.model).toBe(luna.model),{timeout:20_000})
      await executing.ready
      await expect(jobs.run(authorized)).rejects.toThrow()
      expect(starts.at(-1)?.staged).toContain('+'+strong.model+' attempt 3')
      expect(starts.at(-1)?.prompt).toContain('REVIEW-ASSERT-3')
      if (outcome === 'cancelled') jobs.cancel(stopped.id)
    } finally { finishFallback.release() }
    const completed = await settle(stopped.id), after = completed.subtasks[0], low = after.attempts.at(-1)!
    expect(after.ladder).toEqual([sol,strong])
    expect(starts.map(a=>a.model)).toEqual([sol.model,strong.model,strong.model,luna.model])
    expect(low).toMatchObject({ref:luna,selection:{transition:'downgrade',trigger:'manual',auto:false,
      from:strong,fromScore:75.8,score:26,draftFromAttempt:high.n}})
    if (outcome === 'pass' || outcome === 'review-rejected') {
      expect(reviews).toHaveLength(4)
      expect(reviews[3]).toMatchObject({sha:low.candidateRevision,prompt:expect.stringContaining('HOST_VERIFIED '+low.candidateRevision)})
    } else {
      expect(reviews).toHaveLength(3)
      if (outcome === 'check-failed') expect(low).toMatchObject({failureCode:outcome,feedback:expect.stringContaining('LUNA_ASSERTION')})
    }
    if (outcome === 'pass') {
      expect(trace!()).toMatchSnapshot()
      expect(completed.status).toBe('review')
      expect(low.result).toBe('passed')
      expect(await git(repo,'show',completed.branch+':system.txt')).toBe(previous+'LUNA_LOWER\n')
      expect(await git(repo,'for-each-ref','refs/baton/drafts')).toBe('')
      await annotate(JSON.stringify({outcome,pin,highSha,checkedSha:low.checkedRevision,reviewedSha:reviews[3].sha,allDraftRefsReleased:true}))
      return
    }
    expect(completed.status).toBe(outcome === 'cancelled' ? 'cancelled' : 'failed')
    expect((await git(repo,'rev-parse','--verify',pin)).trim()).toBe(highSha)
    expect(await git(repo,'show',pin+':system.txt')).toBe(previous)
    expect(await git(repo,'show',highSha+':system.txt')).toBe(previous)
    restart()
    await expect(jobs.run(authorized)).rejects.toThrow()
    expect((await jobs.getSubtaskFallbacks(key.jobId,key.subtaskId)).choices).not.toContainEqual(luna)
    ordinaryRepair = true
    await jobs.run({retrySubtask:key})
    const resumed = await settle(stopped.id), repairs = resumed.subtasks[0].attempts
    expect(resumed.status).toBe('review')
    expect(repairs.at(-1)).toMatchObject({ref:strong,result:'passed',selection:{draftFromAttempt:high.n}})
    expect(starts.at(-1)?.staged).toContain('+'+strong.model+' attempt 3')
    expect(starts.at(-1)?.staged).not.toContain('LUNA_')
    expect(starts.at(-1)?.prompt).toContain('REVIEW-ASSERT-3')
    expect(await git(repo,'show',resumed.branch+':system.txt')).toBe(previous+strong.model+' attempt 5\n')
    expect(script.calls.filter(c=>c==='exec:'+luna.model)).toHaveLength(1)
    await annotate(JSON.stringify({outcome,pin,highSha,retainedContents:previous,lowerCandidate:low.candidateRevision,
      resumedSource:repairs.at(-1)?.selection?.draftFromAttempt,resumedSha:repairs.at(-1)?.candidateRevision,executors:starts.map(a=>a.model)}))
  })

it('requires fresh lower-tier permission after an ordinary retry creates a different Astra draft', async ({annotate}) => {
  const {refs:[sol,strong,luna],restart} = systemRetryFixture()
  const models: string[] = []
  script.exec = (cwd,model) => {
    models.push(model)
    appendFileSync(join(cwd,'system.txt'),model+' '+models.length+'\n')
    return true
  }
  script.review = () => ({pass:models.length===6,feedback:'FRESH-DRAFT-'+models.length})
  const stopped = await settle((await auto()).id), task = stopped.subtasks[0]
  const key = {jobId:stopped.id,subtaskId:task.id}, original = task.attempts.at(-1)!.candidateRevision!
  const retry = (expectedDraftSha:string) => jobs.run({retrySubtask:{...key,fallbackRef:luna,expectedDraftSha}})
  await retry(original)
  await settle(stopped.id)
  restart()
  await expect(retry(original)).rejects.toThrow()
  await jobs.run({retrySubtask:key})
  const repaired = await settle(stopped.id), latest = repaired.subtasks[0].attempts.at(-1)!
  expect(latest).toMatchObject({ref:strong,result:'failed',selection:{draftFromAttempt:3}})
  const options = await jobs.getSubtaskFallbacks(key.jobId,key.subtaskId)
  expect(options.expectedDraftSha).toBe(latest.candidateRevision)
  expect(options.expectedDraftSha).not.toBe(original)
  expect(options.choices).toContainEqual(luna)
  await expect(retry(original)).rejects.toThrow()
  await retry(latest.candidateRevision!)
  const done = await settle(stopped.id), final = done.subtasks[0].attempts.at(-1)!
  expect(final).toMatchObject({ref:luna,result:'passed',selection:{draftFromAttempt:latest.n,auto:false}})
  expect(models).toEqual([sol.model,strong.model,strong.model,luna.model,strong.model,luna.model])
  expect(await git(repo,'show',done.branch+':system.txt')).toBe(await git(repo,'show',latest.candidateRevision+':system.txt')+luna.model+' 6\n')
  await annotate(JSON.stringify({original,newHigh:latest.candidateRevision,final:final.candidateRevision,models}))
})

it('rejects stale or out-of-scope lower-tier permissions before any executor or reviewer runs', async () => {
  const {refs:[,strong,luna],registry,restart} = systemRetryFixture()
  const foreign = {agent:'other-codex',model:luna.model}
  const local = registry.get('codex')!
  registry.save({...local,id:foreign.agent,name:'other Codex',models:local.models.filter(m=>m.id===luna.model)})
  script.review = () => ({pass:false,feedback:'HOLD-HIGH-DRAFT'})
  const source = await settle((await auto()).id), task = source.subtasks[0]
  const high = task.attempts.at(-1)!, sha = high.candidateRevision!
  const key = {jobId:source.id,subtaskId:task.id}
  const deny = async (ref:ModelRef,expectedDraftSha?:string) => {
    const count = script.calls.length
    await expect(jobs.run({retrySubtask:{...key,fallbackRef:ref,expectedDraftSha}})).rejects.toThrow()
    expect(script.calls).toHaveLength(count)
  }
  const resetRecord = (change:(job:JobInfo)=>void) => {
    const record = structuredClone(source)
    change(record)
    writeFileSync(join(dir,'data','jobs.json'),JSON.stringify([record]))
    restart()
  }
  const allowed = await jobs.getSubtaskFallbacks(key.jobId,key.subtaskId)
  expect(allowed.choices).toContainEqual(luna)
  expect(allowed.choices).not.toContainEqual(foreign)
  const failedSave = vi.spyOn(JobStore.prototype,'save').mockImplementationOnce(() => { throw new Error('retry-save-denied') })
  try {
    await expect(jobs.run({retrySubtask:{...key,fallbackRef:luna,expectedDraftSha:sha}})).rejects.toThrow('retry-save-denied')
    expect(jobs.list().find(j => j.id === source.id)).toEqual(source)
    expect(script.calls).not.toContain('exec:'+luna.model)
  } finally { failedSave.mockRestore() }
  await deny(luna)
  await deny(luna,'0'.repeat(40))
  await deny(strong,sha)
  await deny(foreign,sha)
  await deny({...luna,model:'gpt-6-luna@disabled'},sha)
  for (const change of [
    (j:JobInfo)=>{ j.mode='manual' },
    (j:JobInfo)=>{ j.subtasks[0].type='inspect' },
    (j:JobInfo)=>{ j.strategy!.custom=true },
    (j:JobInfo)=>{ j.strategy!.allowedProvider='google' },
    (j:JobInfo)=>{ j.subtasks[0].attempts.at(-1)!.phase='reviewing' },
    (j:JobInfo)=>{ j.subtasks[0].attempts.at(-1)!.phase='integrating' }
  ]) {
    resetRecord(change)
    expect((await jobs.getSubtaskFallbacks(key.jobId,key.subtaskId)).choices).toEqual([])
    await deny(luna,sha)
  }
  // Both variants are enabled, but the saved strategy explicitly locked this family to xhigh.
  const otherEffort = {...luna,model:'gpt-6-luna@low'}
  registry.save({...local,models:[...local.models,{id:otherEffort.model,label:'Luna low',enabled:true,level:'low',
    reasoning:{model:'gpt-6-luna',effort:'low'}}]})
  resetRecord(j=>{ j.strategy!.ladders.medium.push(luna) })
  expect((await jobs.getSubtaskFallbacks(key.jobId,key.subtaskId)).choices).not.toContainEqual(otherEffort)
  await deny(otherEffort,sha)
  resetRecord(()=>{})
  const pin = 'refs/baton/drafts/'+task.id+'/'+high.n
  await git(repo,'update-ref','-d',pin,sha)
  await deny(luna,sha)
  expect(await git(repo,'show',sha+':system.txt')).toBe('system')
})

it('persists the one automatic self-retry and allows an ordinary manual retry to repair a checked draft after restart', async () => {
  const {refs:[sol,strong],restart} = systemRetryFixture()
  const check = "node -e \"const fs=require('node:fs');if(!fs.readFileSync('system.txt','utf8').includes('fix')){console.error('SYSTEM-CHECK-BLOCKED');process.exit(1)}\""
  settings.save({...settings.get(),repos:{[repo]:{checkCommand:check,linkNodeModules:false}}})
  let calls = 0
  const inherited: {staged:string;prompt:string}[] = []
  script.exec = async (cwd,_model,prompt) => {
    inherited.push({prompt,staged:await git(cwd,'diff','--cached','--','system.txt')})
    appendFileSync(join(cwd,'system.txt'),++calls === 5 ? 'fix\n' : 'check-attempt-'+calls+'\n')
    return true
  }
  const first = await settle((await auto()).id), initial = first.subtasks[0]
  expect(first.status).toBe('failed')
  expect(initial.attempts.map(a=>a.ref)).toEqual([sol,strong,strong])
  expect(initial.attempts.every(a=>a.failureCode==='check-failed')).toBe(true)
  expect(initial.attempts[2]).toMatchObject({pinned:true,selection:{transition:'self-retry',trigger:'quality',auto:true}})
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  restart()
  const retry = {retrySubtask:{jobId:first.id,subtaskId:initial.id}}
  await jobs.run(retry)
  const after = await settle(first.id)
  expect(after.status).toBe('failed')
  expect(after.subtasks[0].attempts).toHaveLength(4)
  expect(after.subtasks[0].attempts[3]).toMatchObject({ref:strong,pinned:true,selection:{transition:'self-retry',auto:false}})
  expect(inherited[3]).toMatchObject({staged:expect.stringContaining('+check-attempt-3'),prompt:expect.stringContaining('SYSTEM-CHECK-BLOCKED')})
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  restart()
  await jobs.run(retry)
  const finished = await settle(first.id)
  expect(finished.status).toBe('review')
  const attempts = finished.subtasks[0].attempts
  expect(attempts).toHaveLength(5)
  expect(attempts[4]).toMatchObject({ref:strong,result:'passed',selection:{transition:'self-retry',auto:false}})
  expect(inherited[4].staged).toContain('+check-attempt-4')
  expect(attempts[4].checkedRevision).toBe(attempts[4].candidateRevision)
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(1)
  expect(callsFor(REVIEW_SCHEMA)[0].prompt).toContain(attempts[4].checkedRevision!)
})

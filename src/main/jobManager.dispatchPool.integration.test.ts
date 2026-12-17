import { db, dir, jobs, repo, reopenManager, rendezvous, script, settings, settle, sonnet, sub, SettingsStore, testState } from './jobManager.integration.kit'
import { ConnectionRegistry } from './connections'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

function connect() {
  const data = join(dir, 'data')
  const registry = new ConnectionRegistry(data, async () => '')
  testState.settings = new SettingsStore(data, registry)
  reopenManager('SQLite', data, registry)
  return registry
}

function optOut(registry: ConnectionRegistry, agent: string) {
  const c = registry.get(agent)!
  registry.save({...c, models:c.models.map(m => ({...m, dispatchable:false}))})
}

it('keeps plain chat and chat goal usable after the last automatic model opts out', async () => {
  const registry = connect()
  for (const c of registry.list()) optOut(registry, c.id)
  await expect(jobs.run({repoPath:repo, mode:'auto', prompt:'自动派单'})).rejects.toThrow('参与自动派单')
  script.exec = () => true
  script.execEvent = (_model, prompt) => ({kind:'text', text:prompt.includes('目标验证') ? 'BATON_GOAL_DONE\n已阅读' : '普通聊天已答复'})
  const turn = {repoPath:repo, mode:'manual' as const, manualChat:true as const, manual:sonnet, permissionMode:'plan' as const}
  expect(await settle((await jobs.run({...turn, prompt:'普通聊天'})).id)).toMatchObject({status:'answered', answer:'普通聊天已答复'})
  expect(await settle((await jobs.run({...turn, prompt:'目标验证', goal:true})).id)).toMatchObject({
    status:'answered', goal:{kind:'chat',status:'answered'}, manual:sonnet
  })
  expect(script.calls.filter(s=>s.startsWith('exec:'))).toEqual(['exec:sonnet','exec:sonnet'])
})

it('does not use an opted-out leader or reviewer, or call it again after a live opt-out', async () => {
  const registry = connect()
  settings.save({...settings.get(),activeStrategyId:'connection-codex'})
  optOut(registry, 'codex')
  expect(settings.get().activeStrategyId).toBe('balanced')
  const disabled = registry.options().codex[0]
  await expect(jobs.run({repoPath:repo, mode:'auto', prompt:'不接受失效的主导', leader:{agent:'codex',model:disabled.id}}))
    .rejects.toThrow('参与自动派单')
  settings.save({...settings.get(),reviewMode:'single',finalReview:false})
  script.plan = {summary:'验证派单可用范围',subtasks:[sub('first'),sub('second',['first'])]}
  const playing = rendezvous(), finish = rendezvous()
  script.exec = async (cwd,_model,prompt) => {
    if (!prompt.includes('write first.txt')) throw new Error('A withdrawn pool must not start a dependent task')
    playing.release()
    await finish.ready
    writeFileSync(join(cwd,'first.txt'),'retained')
    return true
  }
  const turn = await jobs.run({repoPath:repo,mode:'auto',prompt:'写入的回合',strategyId:settings.get().activeStrategyId})
  try {
    await vi.waitFor(()=>expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1),{timeout:15_000})
    await playing.ready
    optOut(registry,'claude')
  } finally { finish.release() }
  const done = await settle(turn.id)
  expect(done.status).toBe('failed')
  expect(done.subtasks[0].attempts.at(-1)?.candidateRevision).toBeTruthy()
  await expect(jobs.run({retrySubtask:{jobId:done.id,subtaskId:done.subtasks[0].id}})).rejects.toThrow()
  expect(script.reads.map(c=>c.agent)).toEqual(['claude'])
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1)
})

it('offers a fresh explicit executor choice when the previous retry override leaves the dispatch pool', async () => {
  const registry=connect()
  optOut(registry,'codex')
  const c=registry.get('claude')!
  registry.save({...c,models:c.models.filter(m=>m.id===sonnet.model)})
  script.plan={summary:'one executor',subtasks:[sub('retry')]}
  script.exec=()=>false
  const turn=await jobs.run({repoPath:repo,mode:'auto',prompt:'test retry eligibility',strategyId:'connection-claude'})
  const first=await settle(turn.id)
  expect(first.status).toBe('failed')
  const saved=db!.loadJobs().find(j=>j.id===turn.id)!
  const task=saved.subtasks[0]
  const original=saved.roleAuthorization?.models.find(row=>row.identity.connection===sonnet.agent && row.identity.optionId===sonnet.model)
  expect(original).toBeTruthy()
  task.roleOverride=original
  db!.saveJobs([saved])
  optOut(registry,'claude')
  reopenManager('SQLite',join(dir,'data'),registry)
  await jobs.recovered
  script.calls.length=0
  const retrySubtask={jobId:turn.id,subtaskId:task.id}
  const offered=jobs.getSubtaskFallbacks(turn.id,task.id).reselect
  const reselect=offered?.choices.find(choice=>choice.target.identity.connection===sonnet.agent && choice.target.identity.optionId===sonnet.model)
  expect(offered?.optional).toBeUndefined()
  expect(reselect?.description).toContain('仅本子任务')
  await expect(jobs.run({retrySubtask})).rejects.toThrow('重新选择')
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual([])
  await jobs.run({retrySubtask:{...retrySubtask,reselect:reselect!}})
  expect((await settle(turn.id)).status).toBe('failed')
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual(['exec:sonnet'])
  expect(registry.dispatchOptions().claude).toEqual([])
  await expect(jobs.run({retrySubtask})).rejects.toThrow('重新选择')
})

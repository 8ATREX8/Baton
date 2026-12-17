import { auto, git, jobs, reopenManager, repo, script, settle, sub, systemRetryFixture } from './jobManager.integration.kit'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import * as agents from './core/agents'

const solSession = 'd61bb69e-5921-4f38-b832-5be77d79e561'
const astraSession = '9277616a-1684-4596-abc4-16f33fe51d2b'
const feedback = 'REVIEW-KEEP-CRLF-EDGE'
const firstUsage = {inputTokens:100,outputTokens:20,cacheReadTokens:23}

afterEach(() => vi.restoreAllMocks())

it('resumes only the rejected executor on a new staged worktree, and starts the next subtask fresh', async () => {
  const {refs:[sol,astra]} = systemRetryFixture()
  script.plan!.subtasks.push(sub('next',['system'],5))
  const requests: agents.AgentRunOptions[] = []
  const staged: string[] = []
  vi.spyOn(agents,'runAgent').mockImplementation(async opts => {
    requests.push(opts)
    staged.push(await git(opts.cwd,'diff','--cached','--','system.txt'))
    const n = requests.length
    writeFileSync(join(opts.cwd,n === 4 ? 'next.txt' : 'system.txt'),'version-' + n)
    return {ok:true,sessionId:n === 1 ? solSession : astraSession}
  })
  script.review = cwd => ({pass:readFileSync(join(cwd,'system.txt'),'utf8') === 'version-3',feedback})
  const result = await settle((await auto(astra)).id)
  expect(result.status).toBe('review')
  expect(requests.map(({agent,model}) => ({agent,model}))).toEqual([sol,astra,astra,astra])
  expect(requests.map(r => r.resumeSessionId)).toEqual([undefined,undefined,astraSession,undefined])
  expect(new Set(requests.map(r => r.cwd)).size).toBe(4)
  expect(staged[1]).toContain('+version-1')
  expect(staged[2]).toContain('+version-2')
  expect(requests[2].prompt).toContain(feedback)
  expect(result.subtasks[0].attempts.map(a=>a.result)).toEqual(['failed','failed','passed'])
})

it.each(['missing','legacy'] as const)('keeps the staged bytes and review when the source session is %s', async source => {
  const {refs:[,astra]} = systemRetryFixture()
  script.plan!.subtasks[0].difficulty = 5
  const requests: agents.AgentRunOptions[] = []
  const drafts: string[] = []
  vi.spyOn(agents,'runAgent').mockImplementation(async opts => {
    requests.push(opts)
    if (requests.length === 1) {
      writeFileSync(join(opts.cwd,'system.txt'),'original candidate')
      return source === 'legacy' ? {ok:true} : {ok:true,sessionId:astraSession,usage:firstUsage,sessionUsageTotal:firstUsage}
    }
    drafts.push(await git(opts.cwd,'diff','--cached','--','system.txt'))
    if (opts.resumeSessionId)
      return {ok:false,resumeUnavailable:true,error:'Session not found',failure:{kind:'protocol',message:'Session not found'}}
    writeFileSync(join(opts.cwd,'system.txt'),'fresh repair')
    return {ok:true}
  })
  script.review = cwd => ({pass:readFileSync(join(cwd,'system.txt'),'utf8') === 'fresh repair',feedback})
  const result = await settle((await auto(astra)).id)
  expect(result.status).toBe('review')
  expect(result.subtasks[0].attempts.map(a=>a.result)).toEqual(['failed','passed'])
  expect(requests.map(r => r.resumeSessionId)).toEqual(source === 'missing' ? [undefined,astraSession,undefined] : [undefined,undefined])
  expect(requests.map(r => r.resumeUsageBaseline)).toEqual(source === 'missing' ? [undefined,firstUsage,undefined] : [undefined,undefined])
  expect(new Set(requests.slice(1).map(r=>r.cwd)).size).toBe(1)
  expect(requests[1].cwd).not.toBe(requests[0].cwd)
  for (const r of requests.slice(1)) expect(r.prompt).toContain(feedback)
  expect(drafts[0]).toContain('+original candidate')
  expect(new Set(drafts).size).toBe(1)
})

it.each(['quota','permission','transport','cancelled'] as const)('does not start a fresh executor after a %s failure during resume', async kind => {
  const {refs:[,astra]} = systemRetryFixture()
  script.plan!.subtasks[0].difficulty = 5
  script.review = () => ({pass:false,feedback})
  const requests: agents.AgentRunOptions[] = []
  vi.spyOn(agents,'runAgent').mockImplementation(async opts => {
    requests.push(opts)
    if (requests.length === 1) {
      writeFileSync(join(opts.cwd,'system.txt'),'rejected candidate')
      return {ok:true,sessionId:astraSession}
    }
    if (kind === 'transport') {
      writeFileSync(join(opts.cwd,'system.txt'),'work happened before the connection dropped')
      opts.onEvent({kind:'text',text:'candidate file changed'})
    }
    if (kind === 'cancelled') jobs.cancel(jobs.list()[0].id)
    return {ok:false,error:'simulated ' + kind,failure:{kind,message:'simulated ' + kind}}
  })
  const result = await settle((await auto(astra)).id)
  expect(result.status).toBe(kind === 'cancelled' ? 'cancelled' : 'failed')
  expect(requests.map(r => r.resumeSessionId)).toEqual([undefined,astraSession])
  expect(result.subtasks[0].attempts).toHaveLength(2)
})

it('reopens a failed SQLite job, refuses an impostor and resumes the original executor on manual retry', async () => {
  const {refs:[,astra],registry} = systemRetryFixture()
  script.plan!.subtasks[0].difficulty = 5
  reopenManager('SQLite',undefined,registry)
  const requests: agents.AgentRunOptions[] = []
  const staged: string[] = []
  const repairUsage = {inputTokens:40,outputTokens:7,cacheReadTokens:19}
  const sessionTotals = [firstUsage,{inputTokens:140,outputTokens:27,cacheReadTokens:42},
    {inputTokens:180,outputTokens:34,cacheReadTokens:61}]
  vi.spyOn(agents,'runAgent').mockImplementation(async opts => {
    requests.push(opts)
    staged.push(await git(opts.cwd,'diff','--cached','--','system.txt'))
    writeFileSync(join(opts.cwd,'system.txt'),'draft-' + requests.length)
    return {ok:true,sessionId:astraSession,usage:requests.length === 1 ? firstUsage : repairUsage,
      sessionUsageTotal:sessionTotals[requests.length-1]}
  })
  script.review = () => ({pass:false,feedback})
  const before = await settle((await auto(astra)).id)
  expect(before.status).toBe('failed')
  const task = before.subtasks[0]
  const candidate = task.attempts.at(-1)!.candidateRevision!
  const retry = {retrySubtask:{jobId:before.id,subtaskId:task.id}}
  reopenManager('SQLite',undefined,registry)

  const original = registry.get(astra.agent)!
  registry.save({...original,models:original.models.map(m => m.id === astra.model ?
    {...m,reasoning:{model:'different-base-model',effort:'xhigh'}} : m)})
  await expect(jobs.run(retry)).rejects.toThrow(/重新选择/)
  expect(requests.map(r => r.resumeSessionId)).toEqual([undefined,astraSession])
  expect(await git(repo,'show',candidate + ':system.txt')).toBe('draft-2')

  registry.save(original)
  script.review = () => ({pass:true,feedback:''})
  await jobs.run(retry)
  const result = await settle(before.id)
  expect(result.status).toBe('review')
  expect(requests.map(r => r.resumeSessionId)).toEqual([undefined,astraSession,astraSession])
  expect(requests.map(r => r.resumeUsageBaseline)).toEqual([undefined,firstUsage,sessionTotals[1]])
  expect(result.subtasks[0].attempts.map(a => a.usage)).toMatchObject([firstUsage,repairUsage,repairUsage])
  expect(requests[2].cwd).not.toBe(requests[1].cwd)
  expect(requests[2].prompt).toContain(feedback)
  expect(staged[2]).toContain('+draft-2')
  expect(result.subtasks[0].attempts.at(-1)?.selection).toMatchObject({transition:'self-retry',auto:false})
})

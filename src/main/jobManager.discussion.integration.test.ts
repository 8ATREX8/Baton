// Final review settings, discussions and planning failures.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { JobManager, SettingsStore, ask, astra, auto, backends, callsFor, dir, enableProtection, exec, git, jobs, opinion, rendezvous, reopenManager, repo, script, settings, settle, sonnet, sub, synthesis, testState } from './jobManager.integration.kit'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { fetchUrlSnapshots } from './core/webSnapshot'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { JobInfo } from '../shared/types'
import { ConnectionRegistry } from './connections'
import { FINAL_REVIEW_SCHEMA, OPINION_SCHEMA, PLAN_SCHEMA, SYNTHESIS_SCHEMA } from './core/router'

it('skips final review when disabled or in manual mode', async () => {
  settings.save({ ...settings.get(), finalReview: false })
  script.plan = { summary: 's', subtasks: [sub('x')] }
  expect((await settle((await auto()).id)).status).toBe('review')
  settings.save({ ...settings.get(), finalReview: true })
  const manual = await jobs.run({ repoPath: repo, prompt: 'write manual.txt', mode: 'manual', manual: astra })
  expect((await settle(manual.id)).status).toBe('review')
  expect(callsFor(FINAL_REVIEW_SCHEMA)).toHaveLength(0)
})

it.each([0, 1, 2])('finishes a read-only discussion with %i unavailable participants and removes its snapshot', async errors => {
  const gate = rendezvous()
  script.answer = async o => {
    if (o.schema !== OPINION_SCHEMA) return
    if (callsFor(OPINION_SCHEMA).length === 2) gate.release()
    await gate.ready
    if (errors === 2 || (errors === 1 && o.agent === 'claude')) return { ok: false, error: '额度用完' }
  }
  const job = await settle((await ask()).id)
  expect(job.status).toBe(errors === 2 ? 'failed' : 'answered')
  expect(job.consensus!.opinions.filter(o => o.status === 'error')).toHaveLength(errors)
  expect(new Set(callsFor(OPINION_SCHEMA).map(c => c.cwd))).toEqual(new Set([job.worktreePath]))
  const synth = callsFor(SYNTHESIS_SCHEMA)
  expect(synth).toHaveLength(errors === 2 ? 0 : 1)
  if (errors === 2) expect(job.error).toContain('额度用完')
  else {
    expect(synth[0]).toMatchObject(astra)
    if (errors) expect(synth[0].prompt).toContain('未作答')
    expect(job.consensus!.synthesis).toEqual(synthesis)
    expect(job.consensus!.synthUsage?.inputTokens).toBe(5)
  }
  expect(await jobs.getDiff(job.id)).toEqual([])
  await expect(jobs.merge(job.id)).rejects.toThrow('讨论模式没有代码改动')
  expect(existsSync(job.worktreePath)).toBe(false)
  expect((await git(repo, 'worktree', 'list')).trim().split('\n')).toHaveLength(1)
  expect((await jobs.discard(job.id)).status).toBe('discarded')
})

it('aborts every participant before cleaning up a cancelled discussion', async () => {
  script.answer = async o => {
    if (o.schema !== OPINION_SCHEMA) return
    await new Promise<void>(resolve => o.signal.addEventListener('abort', () => resolve(), { once: true }))
    return { ok: false, error: '已取消' }
  }
  const job = await ask()
  await vi.waitFor(() => expect(callsFor(OPINION_SCHEMA)).toHaveLength(2))
  jobs.cancel(job.id)
  expect((await settle(job.id)).status).toBe('cancelled')
  expect(callsFor(OPINION_SCHEMA).every(o => o.signal.aborted)).toBe(true)
  expect(callsFor(SYNTHESIS_SCHEMA)).toHaveLength(0)
  expect(existsSync(job.worktreePath)).toBe(false)
  expect((await git(repo, 'worktree', 'list')).trim().split('\n')).toHaveLength(1)
})

it.each(backends)('continues a partially answered round on its original Git snapshot and freezes the evidence for synthesis retries (%s)', async backend => {
  reopenManager(backend)
  script.answer = async o => o.agent === 'claude' ? {ok:false,error:'测试连接未作答'} : undefined
  const first = await settle((await ask()).id)
  const base = first.consensus!.snapshotCommit
  writeFileSync(join(repo,'README.md'), 'unrelated later revision')
  await git(repo, 'commit', '-qam', 'later topic')
  await git(repo, 'checkout', '--detach')
  const versions: string[] = []
  script.answer = async o => {
    versions.push(readFileSync(join(o.cwd,'README.md'),'utf8').trim())
    return o.schema === SYNTHESIS_SCHEMA ? {ok:false,error:'测试主导中断'} : undefined
  }
  const next = await settle((await jobs.continueDiscussion(first.id)).id)
  expect(next.status).toBe('failed')
  expect(next.consensus?.snapshotCommit).toBe(base)
  expect(versions).toEqual(['# demo','# demo','# demo'])
  expect(next.consensus?.opinions.map(o=>o.status)).toEqual(['done','done'])
  script.answer = async o => o.schema === OPINION_SCHEMA ? {ok:true,value:{...opinion,recommendation:'LATE-ANSWER'}} : undefined
  jobs.retryDiscussion(first.id,first.consensus!.opinions[1].streamId)
  await settle(first.id)
  reopenManager(backend)
  const before = script.reads.length
  jobs.retryDiscussion(next.id)
  expect((await settle(next.id)).status).toBe('answered')
  expect(script.reads.slice(before).map(o=>o.schema)).toEqual([SYNTHESIS_SCHEMA])
  expect(script.reads.at(-1)!.prompt).toContain('未作答')
  expect(script.reads.at(-1)!.prompt).not.toContain('LATE-ANSWER')
})

it('retries only the failed participant on the original commit and synthesizes the three saved answers once', async () => {
  const sol = {agent:'codex', model:'gpt-6.2-sol@medium'}
  script.answer = async o => o.agent === 'claude' ? {ok:false, error:'OAuth session expired', usage:{inputTokens:2}} : undefined
  const first = await settle((await ask([astra, sonnet, sol])).id)
  const [a, failed, b] = first.consensus!.opinions
  expect([a.status, failed.status, b.status]).toEqual(['done', 'error', 'done'])
  expect(() => jobs.retryDiscussion(first.id, a.streamId)).toThrow('失败的参与方')
  expect(() => jobs.retryDiscussion(first.id, 'other-stream')).toThrow('失败的参与方')
  expect(() => jobs.retryDiscussion(first.id)).toThrow('没有待汇总')
  const oldSettings = settings.get()
  settings.save({...oldSettings, activeStrategyId:'provider-first', providerOnly:true, preferredProvider:'openai'})
  expect(() => jobs.retryDiscussion(first.id, failed.streamId)).toThrow('仅允许供应商 openai')
  settings.save(oldSettings)

  writeFileSync(join(repo, 'README.md'), 'later commit')
  await git(repo, 'commit', '-qam', 'changed after discussion')
  await git(repo, 'checkout', '--detach')
  const sent = script.reads.length
  let readVersion: string | undefined
  script.answer = async o => {
    if (o.schema === OPINION_SCHEMA) {
      readVersion = readFileSync(join(o.cwd, 'README.md'), 'utf8')
      return {ok:true, value:{...opinion, recommendation:'Claude 补充意见'}, usage:{inputTokens:3}}
    }
    return {ok:true, value:{...synthesis, decision:'三方结论'}, usage:{inputTokens:4}}
  }
  expect(jobs.retryDiscussion(first.id, failed.streamId).status).toBe('running')
  expect(() => jobs.retryDiscussion(first.id, failed.streamId)).toThrow()
  const updated = await settle(first.id)
  expect(script.reads.slice(sent).map(o => [o.schema, o.model])).toEqual([[OPINION_SCHEMA, sonnet.model],[SYNTHESIS_SCHEMA, astra.model]])
  expect(readVersion?.trimEnd()).toBe('# demo')
  expect(script.reads.at(-1)!.prompt).toContain('Claude 补充意见')
  expect(updated.status).toBe('answered')
  expect(updated.consensus!.opinions).toEqual([a, expect.objectContaining({ref:sonnet, status:'done', streamId:failed.streamId}), b])
  expect(updated.consensus!.synthesis?.decision).toBe('三方结论')
  expect(updated.consensus!.needsSynthesis).toBeUndefined()
  expect(updated.consensus!.previousCalls).toEqual([
    expect.objectContaining({role:'opinion', ref:sonnet, usage:{billing:'subscription',inputTokens:2}}),
    expect.objectContaining({role:'synthesis', ref:astra, usage:{billing:'subscription',inputTokens:5}})
  ])
  expect(existsSync(updated.worktreePath)).toBe(false)
})

it('blocks a signed-out Claude before spending on a retry or recording a quota failure', async () => {
  const quota = enableProtection()
  quota.observeError('claude','Failed to authenticate: OAuth session expired and could not be refreshed')
  const first = await settle((await ask()).id)
  const failed = first.consensus!.opinions[1]
  expect(failed).toMatchObject({status:'error', error:expect.stringContaining('登录')})
  expect(failed.quota).toBeUndefined()
  expect(failed.startedAt).toBeUndefined()
  expect(() => jobs.retryDiscussion(first.id, failed.streamId)).toThrow('登录')
  expect(callsFor(OPINION_SCHEMA).map(c => c.agent)).toEqual(['codex'])
  expect(callsFor(SYNTHESIS_SCHEMA)).toHaveLength(1)
  expect(jobs.list()[0].consensus!.previousCalls).toBeUndefined()
})

it('keeps the old decision after failed retries, then retries just the leader after a restart', async () => {
  script.answer = async o => o.agent === 'claude' ? {ok:false, error:'服务暂不可用'} : undefined
  const first = await settle((await ask()).id)
  const failedId = first.consensus!.opinions[1].streamId
  // A historical record has no revision, retry timestamps, or synthesis freshness flag.
  delete first.consensus!.snapshotCommit
  const data = join(dir,'data')
  writeFileSync(join(data,'jobs.json'), JSON.stringify([first]))
  testState.jobs = new JobManager(data,settings,()=>{},()=>{})
  jobs.retryDiscussion(first.id, failedId)
  const stillPartial = await settle(first.id)
  expect(stillPartial).toMatchObject({status:'answered', consensus:{synthesis, opinions:[{status:'done'}, {status:'error'}]}})
  expect(stillPartial.consensus!.opinions[0]).toEqual(first.consensus!.opinions[0])
  expect(stillPartial.consensus!.snapshotCommit).toEqual((await git(repo,'rev-parse','HEAD')).trim())
  expect(callsFor(SYNTHESIS_SCHEMA)).toHaveLength(1)
  script.answer = async o => o.schema === SYNTHESIS_SCHEMA ? {ok:false,error:'主导离线',usage:{inputTokens:7}} : undefined
  jobs.retryDiscussion(first.id, failedId)
  const stale = await settle(first.id)
  expect(stale).toMatchObject({status:'failed',error:expect.stringContaining('主导离线'),
    consensus:{synthesis,needsSynthesis:true,opinions:[{status:'done'}, {status:'done'}]}})
  expect(callsFor(OPINION_SCHEMA)).toHaveLength(4)
  expect(callsFor(SYNTHESIS_SCHEMA)).toHaveLength(2)
  testState.jobs = new JobManager(data,settings,()=>{},()=>{})
  script.answer = async () => ({ok:true,value:{...synthesis,decision:'汇总恢复'},usage:{inputTokens:8}})
  jobs.retryDiscussion(first.id)
  const recovered = await settle(first.id)
  expect(recovered.consensus!.synthesis?.decision).toBe('汇总恢复')
  expect(recovered.consensus!.opinions).toEqual(stale.consensus!.opinions)
  expect(callsFor(OPINION_SCHEMA)).toHaveLength(4)
  expect(callsFor(SYNTHESIS_SCHEMA)).toHaveLength(3)
  expect(recovered.consensus!.previousCalls?.filter(c => c.role === 'synthesis').map(c => c.usage?.inputTokens)).toEqual([5,7])
  expect((await git(repo,'worktree','list')).trim().split('\n')).toHaveLength(1)
})

it('drains a targeted retry on close and preserves successful opinions and the previous synthesis', async () => {
  script.answer = async o => o.agent === 'claude' ? {ok:false,error:'服务暂不可用'} : undefined
  const first = await settle((await ask()).id)
  const data = join(dir, 'data')
  const started = rendezvous()
  script.answer = async o => {
    started.release()
    await new Promise<void>(resolve => o.signal.addEventListener('abort', () => resolve(), {once:true}))
    return {ok:false,error:'已取消'}
  }
  jobs.retryDiscussion(first.id, first.consensus!.opinions[1].streamId)
  await started.ready
  await jobs.interruptDiscussions()
  testState.jobs = new JobManager(data,settings,()=>{},()=>{})
  const [restored] = jobs.list()
  expect(restored).toMatchObject({status:'failed',error:expect.stringContaining('中断'),
    consensus:{synthesis,opinions:[{status:'done'}, {status:'error'}]}})
  expect(restored.consensus!.opinions[0]).toEqual(first.consensus!.opinions[0])
  expect(callsFor(OPINION_SCHEMA)).toHaveLength(3)
  expect(callsFor(SYNTHESIS_SCHEMA)).toHaveLength(1)
  expect(existsSync(first.worktreePath)).toBe(false)
})

it('rejects invalid participants and leaders before creating a worktree', async () => {
  const invalid = { agent: 'codex' as const, model: 'unknown' }
  for (const list of [[astra], [astra, sonnet, astra, sonnet], [astra, astra], [invalid, sonnet]]) {
    await expect(ask(list)).rejects.toThrow('参与模型')
  }
  await expect(auto(invalid)).rejects.toThrow('主导模型无效')
  expect((await git(repo, 'worktree', 'list')).trim().split('\n')).toHaveLength(1)
})

it('loads stage 2 records and recovers an interrupted discussion after restart', async () => {
  const data = join(dir, 'data')
  const snapshot = join(dir, 'interrupted')
  await git(repo, 'worktree', 'add', '-b', 'baton/interrupted', snapshot)
  const old: JobInfo = { id: 'old', title: '旧作业', prompt: 'p', repoPath: repo, mode: 'auto', status: 'merged',
    createdAt: 1, branch: 'baton/old', baseBranch: 'main', worktreePath: join(dir, 'old'), subtasks: [] }
  const interrupted: JobInfo = { ...old, id: 'interrupted', status: 'running', mode: 'consensus', worktreePath: snapshot,
    branch: 'baton/interrupted', consensus: { opinions: [{ ref: sonnet, streamId: 'interrupted-p1', status: 'running' }] } }
  writeFileSync(join(data, 'jobs.json'), JSON.stringify([old, interrupted]))
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ activeStrategyId: 'balanced', maxParallel: 2, repos: {} }))
  testState.settings = new SettingsStore(data)
  testState.jobs = new JobManager(data, settings, () => {}, () => {})
  expect(settings.get()).toMatchObject({ activeStrategyId: 'balanced', maxParallel: 2, reviewMode: 'off', finalReview: true })
  expect(jobs.list().find(j => j.id === 'old')).toEqual(old)
  expect(jobs.list().find(j => j.id === 'interrupted')).toMatchObject({ status: 'failed', consensus: { opinions: [{ status: 'error' }] } })
  await vi.waitFor(async () => expect(await git(repo, 'branch', '--list', 'baton/interrupted')).toBe(''), { timeout: 10000 })
  expect(existsSync(snapshot)).toBe(false)
  const registry = new ConnectionRegistry(data, {isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
  const claude = registry.get('claude')!
  registry.save({...claude,models:claude.models.map(m => m.id === 'sonnet' ? {...m,enabled:false,label:'新名称'} : m)})
  const history = new JobManager(data, new SettingsStore(data,registry), () => {}, () => {}, undefined, registry)
  expect(history.list().find(j => j.id === 'old')?.connectionSnapshot?.claude.models.sonnet).toBe('Sonnet')
  expect(JSON.parse(readFileSync(join(data,'jobs.json'),'utf8')).find((j:JobInfo) => j.id === 'old').connectionSnapshot).toBeUndefined()
})

it('recovers a completed integration when Baton closes during advisory final review', () => {
  const data = join(dir, 'data')
  const job: JobInfo = { id: 'final', title: '终审中', prompt: 'p', repoPath: repo, mode: 'auto', status: 'running',
    leader: astra, createdAt: 1, branch: 'baton/final', baseBranch: 'main', worktreePath: join(dir, 'final'),
    subtasks: [{ ...sub('x'), id: 'final-x', status: 'passed', ladder: [astra], attempts: [] }] }
  writeFileSync(join(data, 'jobs.json'), JSON.stringify([job]))
  const restored = new JobManager(data, settings, () => {}, () => {}).list()[0]
  expect(restored).toMatchObject({ status: 'review', finalReview: { verdict: 'error', ref: astra, summary: expect.stringContaining('中断') } })
  expect(callsFor(FINAL_REVIEW_SCHEMA)).toHaveLength(0)
})

it('drains a discussion before quitting, records the interruption and leaves no live snapshot', async () => {
  script.answer = async o => {
    if (o.schema !== SYNTHESIS_SCHEMA) return
    await new Promise<void>(resolve => o.signal.addEventListener('abort', () => resolve(), { once: true }))
    return { ok: false, error: '已中止' }
  }
  const job = await ask()
  await vi.waitFor(() => expect(callsFor(SYNTHESIS_SCHEMA)).toHaveLength(1))
  await jobs.interruptDiscussions()
  expect(jobs.list()[0]).toMatchObject({ status: 'failed', error: 'Baton 关闭时讨论被中断' })
  expect(existsSync(job.worktreePath)).toBe(false)
  expect((await git(repo, 'branch', '--list', 'baton/*')).trim()).toBe('')
  expect(jobs.interruptDiscussions()).toBeUndefined()
})

it('keeps the old draft and rolls back only the attempted squash when a successor conflicts', async () => {
  script.plan = { summary: 'draft', subtasks: [sub('x')] }
  script.review = () => ({ pass:false, feedback:'retain this change' })
  let executions = 0
  script.exec = cwd => {
    if (++executions > 1) return false
    writeFileSync(join(cwd, 'x.txt'), 'x')
    return true
  }
  const failed = await settle((await auto()).id)
  const task = failed.subtasks[0], draft = task.attempts[0]
  expect(draft).toMatchObject({ phase:'rejected', failureCode:'review-rejected', pinned:true })
  expect(task.attempts.at(-1)?.failureCode).toBe('execution-failed')
  const draftRef = 'refs/baton/drafts/' + task.id + '/' + draft.n
  expect((await git(repo, 'rev-parse', '--verify', draftRef)).trim()).toBe(draft.candidateRevision)
  writeFileSync(join(failed.worktreePath, 'x.txt'), 'integrated by a sibling')
  await git(failed.worktreePath, 'add', 'x.txt')
  await git(failed.worktreePath, 'commit', '-qm', 'concurrent integration')
  const head = await git(failed.worktreePath, 'rev-parse', 'HEAD')
  const calls = script.calls.length
  testState.jobs = new JobManager(join(dir, 'data'), settings, () => {}, () => {})
  await jobs.run({retrySubtask:{jobId:failed.id, subtaskId:task.id}})
  const conflict = await settle(failed.id)
  expect(conflict.subtasks[0].attempts.at(-1)?.failureCode).toBe('merge-conflict')
  expect(await git(failed.worktreePath, 'rev-parse', 'HEAD')).toBe(head)
  expect(await git(failed.worktreePath, 'status', '--porcelain')).toBe('')
  expect((await git(repo, 'rev-parse', '--verify', draftRef)).trim()).toBe(draft.candidateRevision)
  expect(await git(repo, 'show', draftRef + ':x.txt')).toBe('x')
  expect(script.calls).toHaveLength(calls)
  await jobs.discard(failed.id)
  expect(await git(repo, 'for-each-ref', 'refs/baton/drafts')).toBe('')
})

it.each([['protocol','plan-rejected'], ['transport','plan-call-failed']] as const)(
  'passes the structured %s planning failure to the renderer before dispatch', async (kind, code) => {
    script.answer = async o => o.schema === PLAN_SCHEMA
      ? { ok:false, error:'same diagnostic', failure:{ kind, message:'same diagnostic' } } : undefined
    const failed = await settle((await auto()).id)
    expect(failed).toMatchObject({ status:'failed', failureCode:code, subtasks:[] })
    expect(failed.error).toContain('same diagnostic')
    expect(script.calls.filter(c => c.startsWith('exec:'))).toEqual([])
  })

it('passes the full previous synthesis to each participant on a normal follow-up after reopening', async () => {
  const previous = { decision: '决定'.repeat(250), agreement: '同'.repeat(3200), dissent: '异'.repeat(1000),
    nextSteps: ['第一步'.repeat(100), '逐项验证，再交付'.repeat(50)] }
  script.answer = async o => o.schema === SYNTHESIS_SCHEMA ? { ok: true, value: previous } : undefined
  const first = await settle((await ask()).id)
  expect(first.consensus?.synthesis).toEqual(previous)
  reopenManager('SQLite')
  const before = callsFor(OPINION_SCHEMA).length
  const follow = await settle((await jobs.followUp(first.id, '解释最后一步')).id)
  expect(follow.status).toBe('answered')
  const sent = callsFor(OPINION_SCHEMA).slice(before)
  expect(sent).toHaveLength(first.consensus!.opinions.length)
  for (const call of sent) {
    const history = call.prompt.split('本会话之前的消息和实际结果（按时间顺序，仅供理解本次追问）\n')[1].split('\n\n当前用户消息')[0]
    expect(JSON.parse(history)[0].synthesis).toEqual(previous)
  }
})

it('persists one web capture and shares identical bytes with every participant, retries and synthesis after reopening',async () => {
  reopenManager('SQLite')
  const url = 'https://docs.example/article'
  const openPage = vi.fn(async () => {
    const response = new IncomingMessage(new Socket())
    response.statusCode = 200
    response.headers = {'content-type':'text/markdown'}
    response.push(Buffer.from('独立测试资料 😀\n第二段。'))
    response.push(null)
    return response
  })
  const [capture] = await fetchUrlSnapshots([url],0,0,{addresses:async () => ['8.8.8.8'], openPage})
  if (!capture.ok) throw Error(capture.message)
  const bytes = Buffer.from(capture.attachment.data)
  const screenshot = {name:'截图.png', sourceUrl:'https://other.example/source', data:Buffer.from('89504e470d0a1a0a','hex')}
  script.answer = async o => o.agent === 'claude' ? {ok:false,error:'首次未作答'} : undefined
  const participants = [astra,sonnet,{agent:'codex',model:'gpt-6.2-sol@medium'}]
  const job = await settle((await jobs.run({repoPath:repo,prompt:url + '\n' + screenshot.sourceUrl,mode:'consensus',leader:astra,participants,
    attachments:[capture.attachment,screenshot]})).id)
  expect(job.status).toBe('answered')
  expect(callsFor(OPINION_SCHEMA).map(o=>o.model).sort()).toEqual(participants.map(p=>p.model).sort())
  expect(callsFor(SYNTHESIS_SCHEMA)).toHaveLength(1)
  reopenManager('SQLite')
  expect(Buffer.from(await jobs.readAttachment(job.id,job.attachments![0].id))).toEqual(bytes)
  script.answer = async () => undefined
  jobs.retryDiscussion(job.id,job.consensus!.opinions[1].streamId)
  expect((await settle(job.id)).status).toBe('answered')
  expect(callsFor(OPINION_SCHEMA)).toHaveLength(4)
  expect(callsFor(OPINION_SCHEMA).at(-1)?.model).toBe(sonnet.model)
  expect(callsFor(SYNTHESIS_SCHEMA)).toHaveLength(2)
  for (const call of script.reads) {
    expect(call.attachments).toHaveLength(2)
    expect(Buffer.from(call.attachments![0].data)).toEqual(bytes)
    expect(call.attachments![1]).toMatchObject({name:screenshot.name,sourceUrl:screenshot.sourceUrl})
    expect(Buffer.from(call.attachments![1].data)).toEqual(screenshot.data)
  }
  expect(openPage).toHaveBeenCalledTimes(1)
})

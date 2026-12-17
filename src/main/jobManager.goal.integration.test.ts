import { astra, db, dir, git, jobs, pendingPermission, repo, reopenManager, rendezvous, script, settings, settle, sonnet, sub } from './jobManager.integration.kit'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { PLAN_SCHEMA } from './core/router'
import * as host from './core/verify'
import * as agents from './core/agents'
import { JobWorkspaces } from './jobs/workspaces'
import type { JobInfo } from '../shared/types'

afterEach(() => { vi.restoreAllMocks() })

async function configure(source: string, backend: 'SQLite' | 'JSON' = 'SQLite') {
  reopenManager(backend)
  writeFileSync(join(repo, 'verify-goal.cjs'), source)
  await git(repo, 'add', 'verify-goal.cjs')
  await git(repo, 'commit', '-qm', 'goal check')
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: '', finalCheckCommand: 'node verify-goal.cjs', linkNodeModules: false } } })
  script.plan = { summary:'goal', subtasks:[sub('goal')] }
  return git(repo,'rev-parse','HEAD')
}

const goalInput = () => ({ repoPath:repo, mode:'auto' as const, prompt:'实现目标；全部检查通过；不要合并', goal:true as const })
const chatInput = (permissionMode: 'plan' | 'auto' | 'acceptEdits' = 'plan') => ({repoPath:repo, mode:'manual' as const, manualChat:true,
  manual:sonnet, goal:true as const, permissionMode, prompt:'按目标分阶段检查；完成时说明证据及局限。'})

it('runs a read-only chat Goal serially using the same model, with no executable subtasks or shell check', async () => {
  await configure("throw new Error('not a chat command')")
  const calls: Parameters<typeof agents.runAgent>[0][] = []
  let inFlight = 0, peak = 0
  const run = vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    calls.push(options)
    peak = Math.max(peak, ++inFlight)
    await new Promise(resolve=>setTimeout(resolve,20))
    inFlight--
    options.onEvent({kind:'text',text:calls.length === 1 ? 'BATON_GOAL_CONTINUE\n核对了输入，接着核对输出。' : 'BATON_GOAL_DONE\n输入和输出已核对。'})
    return {ok:true,usage:{inputTokens:10,outputTokens:2}}
  })
  const shell = vi.spyOn(host,'runCheck')
  const job = await settle((await jobs.run(chatInput())).id)
  expect(job).toMatchObject({mode:'manual',permissionMode:'plan',status:'answered',answer:'输入和输出已核对。',subtasks:[],
    goal:{kind:'chat',status:'answered',rounds:2,command:''},planUsage:{inputTokens:20,outputTokens:4}})
  expect(run).toHaveBeenCalledTimes(2)
  expect(peak).toBe(1)
  expect(calls.every(o=>o.model===sonnet.model && o.agent===sonnet.agent && o.permissionMode==='plan' && o.readOnlyChat)).toBe(true)
  expect(calls[1].prompt).toContain('核对了输入，接着核对输出。')
  expect(job.finalCheck).toBeUndefined()
  expect(shell).not.toHaveBeenCalled()
  expect(script.reads).toHaveLength(0)
})

it('stops a chat Goal on repeated empty progress and resumes the same read-only snapshot only when asked', async () => {
  const original = (await configure('')).trim()
  let n = 0
  const snapshots: string[] = []
  vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    snapshots.push((await git(options.cwd,'rev-parse','HEAD')).trim())
    const text = ++n <= 2 ? 'BATON_GOAL_CONTINUE\n重复检查。' : 'BATON_GOAL_DONE\n重跑核对完成。'
    options.onEvent({kind:'text',text})
    return {ok:true,usage:{inputTokens:5}}
  })
  const job = await settle((await jobs.run(chatInput())).id)
  expect(job.goal).toMatchObject({status:'blocked',rounds:2,reason:expect.stringContaining('没有看到新进展')})
  await git(repo,'commit','--allow-empty','-qm','new main head')
  reopenManager('SQLite')
  await jobs.recovered
  expect(n).toBe(2)
  await jobs.controlGoal(job.id,'resume')
  expect((await settle(job.id)).goal).toMatchObject({status:'answered',rounds:3})
  expect(snapshots).toEqual([original,original,original])
})

it('latches the chat phase cap instead of auto-looping over different prose', async () => {
  await configure('')
  let n = 0
  vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    options.onEvent({kind:'text',text:'BATON_GOAL_CONTINUE\n已检查内容 ' + ++n})
    return {ok:true,usage:{inputTokens:5}}
  })
  const job = await settle((await jobs.run(chatInput())).id)
  expect(job.goal).toMatchObject({status:'blocked',rounds:3,reason:expect.stringContaining('阶段上限')})
  expect(n).toBe(3)
})

it('runs writable chat phases serially, carries the accepted code into the next phase and verifies the exact integrated candidate', async () => {
  const baseline = await configure("const fs=require('fs'),a=require('assert/strict'); a.equal(fs.readFileSync('first.cjs','utf8'),'first'); a.equal(fs.readFileSync('second.cjs','utf8'),'second')")
  let n = 0, active = 0, peak = 0
  const accepted: boolean[] = []
  const run = vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    const stage = ++n
    peak = Math.max(peak, ++active)
    if (stage > 1) accepted.push(existsSync(join(options.cwd,'first.cjs')))
    if (stage === 3) accepted.push(existsSync(join(options.cwd,'second.cjs')))
    if (stage < 3) writeFileSync(join(options.cwd,stage === 1 ? 'first.cjs' : 'second.cjs'),stage === 1 ? 'first' : 'second')
    await new Promise(resolve=>setTimeout(resolve,10))
    active--
    options.onEvent({kind:'text',text:stage === 3 ? 'BATON_GOAL_DONE\n两个更改完成。' : 'BATON_GOAL_CONTINUE\n本阶段 ' + stage + ' 的实现已更新。'})
    return {ok:true}
  })
  const checked = await settle((await jobs.run(chatInput('auto'))).id)
  expect(checked).toMatchObject({mode:'manual',manualChat:true,permissionMode:'auto',status:'review',goal:{status:'verified',rounds:3},
    finalCheck:{status:'passed',revision:checked.workbench!.head,targetHead:baseline.trim()}})
  expect(checked.subtasks.map(x=>[x.type,x.status])).toEqual([['feature','passed'],['feature','passed'],['inspect','passed']])
  expect(accepted).toEqual([true,true,true])
  expect(run.mock.calls.every(([o])=>o.agent===sonnet.agent && o.model===sonnet.model && o.permissionMode==='auto')).toBe(true)
  expect(peak).toBe(1)
  expect(script.reads).toHaveLength(0)
  expect((await git(repo,'rev-parse','HEAD'))).toBe(baseline)
  expect(existsSync(join(repo,'first.cjs'))).toBe(false)
})

it('adopts only a newly configured project full check on explicit resume, without repeating the writing planner or model', async () => {
  reopenManager('SQLite')
  const command = "node -e \"require('fs').accessSync('retained.cjs')\""
  const model = vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    writeFileSync(join(options.cwd,'retained.cjs'),'candidate')
    options.onEvent({kind:'text',text:'BATON_GOAL_DONE\n候选已经写入。'})
    return {ok:true}
  })
  const job = await settle((await jobs.run(chatInput('auto'))).id)
  expect(job).toMatchObject({status:'review',goal:{status:'blocked',command:'',reason:expect.stringContaining('配置')}})
  expect(job.finalCheck).toBeUndefined()
  expect(model).toHaveBeenCalledTimes(1)
  settings.save({ ...settings.get(), repos:{[repo]:{checkCommand:'',finalCheckCommand:command,linkNodeModules:false}}})
  await jobs.controlGoal(job.id,'resume')
  expect(await settle(job.id)).toMatchObject({status:'review',goal:{status:'verified',command},
    finalCheck:{status:'passed',revision:job.workbench!.head}})
  expect(model).toHaveBeenCalledTimes(1)
})

it('stops a read-only Goal at quota without losing the preceding answer', async () => {
  await configure('')
  let n = 0
  vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    if (++n === 1) {
      options.onEvent({kind:'text',text:'BATON_GOAL_CONTINUE\n已核对工作树；下一步核对产物。'})
      return {ok:true,usage:{inputTokens:5}}
    }
    return {ok:false,error:'Usage limit reached',failure:{kind:'quota',message:'Usage limit reached'}}
  })
  const job = await settle((await jobs.run(chatInput())).id)
  expect(job).toMatchObject({status:'failed',answer:'已核对工作树；下一步核对产物。',goal:{status:'blocked',rounds:2,reason:expect.stringContaining('用量')}})
  expect(n).toBe(2)
})

it('pauses and resumes a writable Goal after the first stage has integrated without replacing that candidate', async () => {
  await configure("require('fs').accessSync('accepted.cjs')")
  const gate = rendezvous(), entered = rendezvous()
  let n = 0
  const kept: boolean[] = []
  vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    ++n
    if (n === 1) {
      writeFileSync(join(options.cwd,'accepted.cjs'),'first')
      options.onEvent({kind:'text',text:'BATON_GOAL_CONTINUE\n已留下可核对的第一阶段。'})
    } else {
      kept.push(existsSync(join(options.cwd,'accepted.cjs')))
      if (n === 2) { entered.release(); await gate.ready }
      else options.onEvent({kind:'text',text:'BATON_GOAL_DONE\n第二阶段核对结束。'})
    }
    return {ok:true}
  })
  try {
    const goal = await jobs.run(chatInput('auto'))
    await entered.ready
    await jobs.controlGoal(goal.id,'pause')
    gate.release()
    const paused = await settle(goal.id)
    const accepted = paused.workbench?.head
    expect(paused.goal).toMatchObject({status:'paused',rounds:2})
    expect(paused.subtasks.map(task=>task.status)).toEqual(['passed','cancelled'])
    expect(accepted).toBeTruthy()
    await jobs.controlGoal(goal.id,'resume')
    const finished = await settle(goal.id)
    expect(finished).toMatchObject({goal:{status:'verified',rounds:2},finalCheck:{status:'passed',revision:accepted}})
    expect(kept).toEqual([true,true])
  } finally { gate.release() }
})

it.each(['exact', 'advanced', 'dirty', 'reset'] as const)('reconciles a second crash after persisting review/paused only for the exact clean chat Goal merge (%s)', async variant => {
  await configure("require('fs').accessSync('recovered.cjs')")
  const checkpoint = JobWorkspaces.prototype.checkpointChat
  let durable: JobInfo | undefined
  vi.spyOn(JobWorkspaces.prototype, 'checkpointChat').mockImplementation(function (this: JobWorkspaces, job, head) {
    durable ??= db!.loadJobs().find(saved => saved.id === job.id)
    return checkpoint.call(this, job, head)
  })
  let calls = 0
  vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    if (++calls === 1) {
      writeFileSync(join(options.cwd,'recovered.cjs'),'integrated stage')
      options.onEvent({kind:'text',text:'BATON_GOAL_CONTINUE\n第一阶段已写入，下一步核对。'})
    } else {
      expect(existsSync(join(options.cwd,'recovered.cjs'))).toBe(true)
      options.onEvent({kind:'text',text:calls === 2 ? 'BATON_GOAL_BLOCKED\n先停在已写入的候选。' : 'BATON_GOAL_DONE\n候选已核对。'})
    }
    return {ok:true}
  })
  const id = (await jobs.run(chatInput('auto'))).id
  const completed = await settle(id)
  const merge = (await git(completed.worktreePath,'rev-parse','HEAD')).trim()
  const saved = durable!, last = saved.subtasks[0].attempts.at(-1)!
  expect(last.phase).toBe('integrating')
  expect(saved.workbench?.head ?? saved.chatWorkspace?.start).not.toBe(merge)
  expect(saved.subtasks).toHaveLength(1)
  Object.assign(last,{phase:'integrated',result:'passed',finishedAt:Date.now()})
  saved.subtasks[0].status = 'passed'
  saved.status = 'review'
  saved.goal!.status = 'paused'
  saved.finishedAt = Date.now()
  db!.saveJobs([saved])
  if (variant === 'advanced') await git(completed.worktreePath,'commit','--allow-empty','-qm','outside the saved integration')
  if (variant === 'dirty') writeFileSync(join(completed.worktreePath,'recovered.cjs'),'uncommitted edit')
  if (variant === 'reset') await git(completed.worktreePath,'reset','--hard',last.baseRevision!)
  const beforeRestart = await git(completed.worktreePath,'rev-parse','HEAD')
  reopenManager('SQLite')
  await jobs.recovered
  expect(calls).toBe(2)
  expect(await git(completed.worktreePath,'rev-parse','HEAD')).toBe(beforeRestart)
  if (variant !== 'exact') {
    expect((await jobs.controlGoal(id,'status')).workbench?.head).toBe(saved.workbench?.head)
    await expect(jobs.controlGoal(id,'resume')).rejects.toThrow('后续改动')
    expect(calls).toBe(2)
    return
  }
  expect(await jobs.controlGoal(id,'status')).toMatchObject({status:'review',workbench:{head:merge},
    goal:{status:'paused'},subtasks:[{status:'passed'}],changedFiles:[{path:'recovered.cjs'}]})
  await jobs.controlGoal(id,'resume')
  expect(await settle(id)).toMatchObject({goal:{status:'verified',rounds:2},finalCheck:{status:'passed',revision:merge}})
  expect(calls).toBe(3)
})

it('blocks chat Goal auto-continuation and verification when a batch edits outside its approved list', async () => {
  await configure('')
  script.answer = async options => options.prompt.includes('现在只读拟定改动清单') ?
    {ok:true,value:{summary:'修改 README',files:[{path:'README.md',change:'更新说明'}],checks:[]}} : undefined
  let calls = 0
  vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    calls++
    writeFileSync(join(options.cwd,'README.md'),'changed')
    writeFileSync(join(options.cwd,'not-approved.cjs'),'outside scope')
    options.onEvent({kind:'text',text:'BATON_GOAL_CONTINUE\n第一阶段完成，继续下一阶段。'})
    return {ok:true}
  })
  const id = (await jobs.run({...chatInput(),permissionMode:'ask',manual:astra})).id
  jobs.approvals.resolve((await pendingPermission('plan_apply')).id,'allow_once')
  const job = await settle(id)
  expect(job).toMatchObject({status:'review',goal:{status:'blocked',rounds:1,reason:expect.stringContaining('清单之外')}})
  expect(job.subtasks[0].attempts.at(-1)?.outOfPlanFiles).toEqual(['not-approved.cjs'])
  expect(job.finalCheck).toBeUndefined()
  expect(existsSync(join(job.worktreePath,'not-approved.cjs'))).toBe(true)
  expect(existsSync(join(repo,'not-approved.cjs'))).toBe(false)
  await expect(jobs.controlGoal(id,'resume')).rejects.toThrow('清单之外')
  expect(calls).toBe(1)
})

it.each(['CONTINUE', 'DONE'] as const)('honors persisted warnings from the adopted chat candidate (%s)', async progress => {
  const baseline = await configure('')
  const model = vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    writeFileSync(join(options.cwd,'README.md'),'previous chat candidate\n')
    options.onEvent({kind:'text',text:'已留下普通聊天草稿。'})
    return {ok:true}
  })
  const previous = await settle((await jobs.run({...chatInput('auto'),goal:undefined})).id)
  const saved = db!.loadJobs().find(job => job.id === previous.id)!
  expect(saved).toMatchObject({status:'review',chatWorkspace:{id:previous.id}})
  // Simulate persisted review metadata without issuing any out-of-scope write.
  saved.chatWorkspace!.outOfPlanFiles = ['README.md']
  db!.saveJobs([saved])
  reopenManager('SQLite')
  await jobs.recovered
  const check = vi.spyOn(host,'runCheck')
  model.mockReset().mockImplementation(async options => {
    expect(existsSync(join(options.cwd,'README.md'))).toBe(true)
    // Only the DONE variant creates a new checkpoint; the other must stop without one.
    if (progress === 'DONE') writeFileSync(join(options.cwd,'goal-stage.cjs'),'// goal stage\n')
    options.onEvent({kind:'text',text:`BATON_GOAL_${progress}\n已核对本轮目标。`})
    return {ok:true}
  })
  const id = jobs.followUp(previous.id,'继续目标',undefined,'auto',undefined,undefined,{goal:true}).id
  const result = await settle(id)
  expect(result).toMatchObject({status:progress === 'DONE' ? 'review' : 'answered',
    chatWorkspace:{id:previous.id,outOfPlanFiles:['README.md']},
    goal:{status:'blocked',rounds:1,reason:expect.stringContaining('清单之外')}})
  expect(result.subtasks).toHaveLength(1)
  expect(check).not.toHaveBeenCalled()
  expect(result.finalCheck).toBeUndefined()
  expect(await git(repo,'rev-parse','HEAD')).toBe(baseline)
  await expect(jobs.controlGoal(id,'resume')).rejects.toThrow('清单之外')
  expect(model).toHaveBeenCalledTimes(1)
})

it('does not run or claim code verification when writable Goal stages revert all new changes', async () => {
  await configure('')
  let calls = 0
  vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    const stage = ++calls
    writeFileSync(join(options.cwd,'README.md'),stage === 1 ? 'temporary edit\n' : '# demo\n')
    options.onEvent({kind:'text',text:stage === 1 ? 'BATON_GOAL_CONTINUE\n先试验修改。' : 'BATON_GOAL_DONE\n已恢复到本轮开始版本。'})
    return {ok:true}
  })
  const check = vi.spyOn(host,'runCheck')
  const job = await settle((await jobs.run(chatInput('auto'))).id)
  expect(job).toMatchObject({status:'review',goal:{status:'blocked',rounds:2,reason:expect.stringContaining('净代码改动')}})
  expect(job.subtasks.map(s=>s.attempts.at(-1)?.phase)).toEqual(['integrated','integrated'])
  expect(job.finalCheck).toBeUndefined()
  expect(check).not.toHaveBeenCalled()
})

it('rejects a Goal flag on legacy manual development and keeps a read-only chat follow-up read-only', async () => {
  await configure('')
  const seen: string[] = []
  vi.spyOn(agents,'runAgent').mockImplementation(async options => {
    seen.push(options.permissionMode ?? 'unset')
    options.onEvent({kind:'text',text:seen.length===1 ? '普通只读答复。' : 'BATON_GOAL_DONE\n继续只读核对。'})
    return {ok:true}
  })
  await expect(jobs.run({...chatInput(),manualChat:false})).rejects.toThrow('聊天')
  const parent = await settle((await jobs.run({...chatInput(),goal:undefined})).id)
  const job = jobs.followUp(parent.id,'继续核对，不改代码',undefined,undefined,undefined,undefined,{goal:true})
  expect(await settle(job.id)).toMatchObject({mode:'manual',manualChat:true,permissionMode:'plan',goal:{status:'answered',kind:'chat'}})
  expect(seen).toEqual(['plan','plan'])
})

it('persists a real exact-candidate check in SQLite without merging into the project', async () => {
  const baseline = await configure("require('assert/strict').equal(require('fs').readFileSync('goal.txt','utf8'),'goal')")
  const admitted = await jobs.run(goalInput())
  const checked = await settle(admitted.id)
  expect(checked).toMatchObject({status:'review',goal:{status:'verified',repairs:0},
    finalCheck:{status:'passed',revision:(await git(checked.worktreePath,'rev-parse','HEAD')).trim(),targetHead:baseline.trim(),command:'node verify-goal.cjs',mode:'full'}})
  expect(await git(repo,'rev-parse','HEAD')).toBe(baseline)
  expect(existsSync(join(repo,'goal.txt'))).toBe(false)
  expect(checked.mergeIntent).toBeUndefined()
  reopenManager('SQLite')
  await jobs.recovered
  expect(await jobs.controlGoal(admitted.id,'status')).toMatchObject({goal:{status:'verified'}})
})

it('does one scoped repair from the accepted candidate, then rechecks the new revision', async () => {
  const baseline = await configure("require('assert/strict').equal(require('fs').readFileSync('value.cjs','utf8'),'valid')")
  script.plan = {summary:'value',subtasks:[{...sub('value'),prompt:'update value.cjs',writePaths:['value.cjs']}]}
  script.exec = (cwd, _model, prompt) => {
    const repair = prompt.includes('仅作为诊断数据')
    writeFileSync(join(cwd,'value.cjs'),repair ? 'valid' : 'broken')
    return true
  }
  const check = vi.spyOn(host,'runCheck')
  const checked = await settle((await jobs.run(goalInput())).id)
  expect(checked.goal).toMatchObject({status:'verified',repairs:1})
  expect(checked.subtasks).toHaveLength(2)
  expect(checked.subtasks.at(-1)).toMatchObject({title:'修复目标的全量检查失败',writePaths:['value.cjs'],status:'passed'})
  expect(check.mock.calls.map(call=>call[1])).toEqual(['node verify-goal.cjs','node verify-goal.cjs'])
  expect(await git(repo,'rev-parse','HEAD')).toBe(baseline)
})

it('pauses a unit of actual host work and manually resumes the same candidate after reopening', async () => {
  const marker = join(dir,'goal-allow-exit'), started = join(dir,'goal-check-started')
  const base = await configure("const fs=require('fs'); fs.writeFileSync(" + JSON.stringify(started) + ",'started'); if (!fs.existsSync(" + JSON.stringify(marker) + ")) setTimeout(()=>{},30000)")
  const goal = await jobs.run(goalInput())
  await vi.waitFor(() => expect(existsSync(started)).toBe(true),{timeout:20000})
  expect(jobs.list()[0].finalCheck).toMatchObject({status:'running'})
  expect(await jobs.controlGoal(goal.id,'pause')).toMatchObject({goal:{status:'paused'}})
  const paused = await settle(goal.id)
  expect(paused.finalCheck?.status).toBe('interrupted')
  const retainedSha = (await git(paused.worktreePath,'rev-parse','HEAD')).trim()
  const runs = script.calls.filter(call=>call.startsWith('exec:')).length
  reopenManager('SQLite')
  await jobs.recovered
  expect(await jobs.controlGoal(goal.id,'status')).toMatchObject({goal:{status:'paused'}})
  writeFileSync(marker,'run')
  await jobs.controlGoal(goal.id,'resume')
  const verified = await settle(goal.id)
  expect(verified).toMatchObject({goal:{status:'verified'},finalCheck:{revision:retainedSha}})
  expect(script.calls.filter(call=>call.startsWith('exec:'))).toHaveLength(runs)
  expect(await git(repo,'rev-parse','HEAD')).toBe(base)
})

it('does not auto-start a persisted active goal after the application restarts', async () => {
  await configure('')
  const id = 'interrupted-queued-goal'
  db!.saveJobs([{id, conversationId:id, title:'goal', prompt:'实现并验收', mode:'auto', repoPath:repo, status:'queued',
    goal:{status:'active',phase:'dispatch',command:'node verify-goal.cjs',linkDeps:false,repairs:0,resumedAt:Date.now()},
    createdAt:Date.now(), branch:'', baseBranch:'', worktreePath:'', subtasks:[]}])
  reopenManager('SQLite')
  await jobs.recovered
  expect(await jobs.controlGoal(id,'status')).toMatchObject({status:'cancelled',goal:{status:'paused',reason:expect.stringContaining('重启')}})
  expect(script.reads).toHaveLength(0)
})

it('parks a persistent failure without a safe bounded repair; cancels only the goal and leaves its candidate', async () => {
  const base = await configure("throw new Error('intentional failure')")
  const job = await settle((await jobs.run(goalInput())).id)
  expect(job).toMatchObject({status:'review',goal:{status:'blocked',repairs:0},finalCheck:{status:'failed'}})
  expect(job.subtasks).toHaveLength(1)
  await expect(jobs.merge(job.id)).rejects.toThrow('目标还未通过本地验收')
  expect(await jobs.controlGoal(job.id,'cancel')).toMatchObject({status:'review',goal:{status:'cancelled'}})
  expect(await git(repo,'rev-parse','HEAD')).toBe(base)
  expect(existsSync(job.worktreePath)).toBe(true)
})

it('rejects an automatic repair that touches a file outside its exact scope before verifying or integrating it', async () => {
  const base = await configure("require('assert/strict').equal(require('fs').readFileSync('value.cjs','utf8'),'valid')")
  script.plan = {summary:'value',subtasks:[{...sub('value'),prompt:'update value.cjs',writePaths:['value.cjs']}]}
  script.exec = (cwd, _model, prompt) => {
    const repair = prompt.includes('仅作为诊断数据')
    writeFileSync(join(cwd,'value.cjs'), repair ? 'valid' : 'broken')
    if (repair) writeFileSync(join(cwd,'verify-goal.cjs'),'// illegally weakened')
    return true
  }
  const check = vi.spyOn(host,'runCheck')
  const job = await settle((await jobs.run(goalInput())).id)
  expect(job.goal).toMatchObject({status:'blocked',repairs:1})
  expect(job.subtasks.at(-1)?.attempts.at(-1)).toMatchObject({failureCode:'permission-denied'})
  expect(check).toHaveBeenCalledTimes(1)
  expect(await git(job.worktreePath,'show','HEAD:value.cjs')).toBe('broken')
  expect(await git(repo,'rev-parse','HEAD')).toBe(base)
})

it('does not certify or repair when the target branch advances while checks are running', async () => {
  const base = await configure('')
  const run = host.runCheck
  const check = vi.spyOn(host,'runCheck').mockImplementationOnce(async (...args) => {
    const result = await run(...args)
    await git(repo,'commit','--allow-empty','-qm','concurrent project change')
    return result
  })
  const job = await settle((await jobs.run(goalInput())).id)
  expect(job.goal).toMatchObject({status:'blocked',repairs:0,reason:expect.stringContaining('目标分支')})
  expect(job.finalCheck).toMatchObject({status:'passed',targetHead:base.trim()})
  expect(check).toHaveBeenCalledTimes(1)
  expect(await git(repo,'rev-parse','HEAD')).not.toBe(base)
})

it('stops at planner quota instead of retrying or falling through to a different model', async () => {
  await configure('')
  script.answer = async request => request.schema === PLAN_SCHEMA ? {
    ok:false, error:'Usage limit reached', failure:{kind:'quota',message:'Usage limit reached'}
  } : undefined
  const job = await settle((await jobs.run(goalInput())).id)
  expect(job).toMatchObject({status:'failed',goal:{status:'blocked',reason:expect.stringContaining('用量')}})
  expect(script.reads.filter(request=>request.schema === PLAN_SCHEMA)).toHaveLength(1)
  expect(script.calls.filter(call=>call.startsWith('exec:'))).toHaveLength(0)
})

it('validates dispatch permission and configuration before letting the planner work', async () => {
  await expect(jobs.run({ ...goalInput(),permissionMode:'plan' })).rejects.toThrow('执行权限')
  await expect(jobs.run(goalInput())).rejects.toThrow('配置并启用全量检查')
  expect(script.reads).toHaveLength(0)
  expect(jobs.list()).toHaveLength(0)
})

it('starts as an explicit follow-up only and will not create a second live goal in the same conversation', async () => {
  await configure('')
  const parent = await settle((await jobs.run({repoPath:repo,mode:'auto',prompt:'常规派单'})).id)
  const gate = rendezvous()
  const original = script.exec
  script.exec = async (...args) => { await gate.ready; return original(...args) }
  try {
    const job = jobs.followUp(parent.id,'目标',undefined,'auto',undefined,undefined,{goal:true})
    expect(job).toMatchObject({conversationId:parent.id,goal:{status:'active'}})
    expect(() => jobs.followUp(parent.id,'第二个目标',undefined,'auto',undefined,undefined,{goal:true})).toThrow('先结束')
    expect(await jobs.controlGoal(parent.id,'pause')).toMatchObject({id:job.id,goal:{status:'paused'}})
    gate.release()
    expect(await settle(job.id)).toMatchObject({goal:{status:'paused'}})
  } finally { gate.release() }
})

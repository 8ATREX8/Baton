// Read-only work: empty snapshots, inspections, partitions, synthesis and manual answers.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { JobManager, SettingsStore, astra, auto, backends, dir, exec, git, inspect, jobs, rendezvous, reopenManager, repo, script, settings, settle, sonnet, sub, synthesis, testState } from './jobManager.integration.kit'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { JobInfo } from '../shared/types'
import { ConnectionRegistry } from './connections'
import { FINDINGS_SCHEMA, PLAN_SCHEMA, REPORT_SCHEMA, REVIEW_SCHEMA } from './core/router'
import { MISSING_EXTERNAL_URL_WARNING } from './core/inspection'
import { buildStats } from './core/stats'
import * as project from './core/projectMerge'

it('stops before dispatch when an existing feature is requested in an empty snapshot, but allows new projects', async () => {
  await git(repo, 'rm', '--', 'README.md')
  await git(repo, 'commit', '-qm', 'empty snapshot')
  let existing = true
  const plans: string[] = []
  script.answer = async o => {
    if (!Object.hasOwn((o.schema as { properties: object }).properties, 'subtasks')) return
    plans.push(o.prompt)
    return { ok: true, value: { requiresExistingFiles: existing, summary: '处理界面', subtasks: [sub('panel')] } }
  }
  const req = { mode: 'auto' as const, prompt: '修改已有界面', repoPath: repo }
  const failed = await settle((await jobs.run(req)).id)
  expect(failed.status).toBe('failed')
  expect(failed.error).toContain(repo)
  expect(failed.error).toContain('没有已提交的文件')
  expect(failed.subtasks).toHaveLength(0)
  expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain(failed.id)
  expect(script.calls).toEqual([])
  expect(plans[0]).toContain('没有已提交的文件')

  existing = false
  const fresh = await settle((await jobs.run({ ...req, prompt: '从零创建界面' })).id)
  expect(fresh.status).toBe('review')
  expect(fresh.subtasks[0].attempts).toHaveLength(1)
})

it('uses saved acceptance history on a fresh automatic dispatch without applying a recommendation', async () => {
  const data=join(dir,'data'), now=Date.now(), strategy=settings.strategy()
  const [first,next]=strategy.ladders.easy, t=sub('code')
  const records:JobInfo[]=Array.from({length:18},(_,i)=>({id:'history-'+i,mode:'auto',repoPath:repo,createdAt:now-4000,
    finishedAt:now-1000,worktreePath:'',branch:'',baseBranch:'main',title:'',prompt:'',status:'merged',strategy,
    subtasks:[{...t,id:'s'+i,status:'passed',ladder:[first,next],attempts:[
      {n:1,ref:first,result:'failed',failureCode:'review-rejected',cause:'quality',startedAt:now-3000,finishedAt:now-2000},
      {n:2,ref:next,result:'passed',startedAt:now-2000,finishedAt:now-1000}
    ]}]}))
  writeFileSync(join(data,'jobs.json'),JSON.stringify(records))
  testState.jobs=new JobManager(data,settings,()=>{},()=>{})
  script.plan={summary:'automatic',subtasks:[t]}
  const completed=await settle((await jobs.run({repoPath:repo,mode:'auto',prompt:'change'})).id)
  expect(completed.status).toBe('review')
  expect(completed.subtasks[0]).toMatchObject({routing:{source:'local'},attempts:[{ref:next,result:'passed'}]})
  expect(settings.strategy().ladders.easy[0]).toEqual(first)
})

it('retains the candidate when review is blocked by the environment and credits the same attempt after review resumes', async () => {
  script.plan={summary:'check',subtasks:[sub('file')]}
  script.review=()=>({pass:false,feedback:'test runner unavailable',blockedByEnvironment:true})
  const j=await settle((await jobs.run({repoPath:repo,mode:'auto',prompt:'change'})).id)
  expect(j.subtasks[0].attempts).toMatchObject([{pinned:true,failureCode:'review-call-failed'}])
  expect(buildStats([j],{},Date.now()).routing?.[0]).toMatchObject({samples:0,excluded:{environment:1}})
  script.review=()=>({pass:true,feedback:'',blockedByEnvironment:false})
  await jobs.run({retrySubtask:{jobId:j.id,subtaskId:j.subtasks[0].id}})
  const done=await settle(j.id)
  expect(done.subtasks[0].attempts.map(a=>a.result)).toEqual(['passed'])
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1)
})

it('limits inspections with missing evidence to one corrective retry and never sends them to a code reviewer', async () => {
  script.plan={summary:'inspect',subtasks:[inspect('check')]}
  script.answer=async o=>o.schema===FINDINGS_SCHEMA ? {ok:true,value:{findings:'done',limitations:'',evidence:[]}} : undefined
  const failed=await settle((await jobs.run({repoPath:repo,mode:'auto',prompt:'inspect'})).id)
  expect(failed.subtasks[0].attempts.map(a=>a.cause)).toEqual(['quality','quality'])
  expect(script.reads.filter(o=>o.schema===FINDINGS_SCHEMA)[1].prompt).toContain('来源')
  expect(script.reads.some(o=>o.schema===REVIEW_SCHEMA)).toBe(false)
})

it('allows direct answers and read-only investigations from an empty project', async () => {
  await git(repo, 'rm', '--', 'README.md')
  await git(repo, 'commit', '-qm', 'empty snapshot')
  script.answer = async o => {
    if (o.schema === FINDINGS_SCHEMA) return { ok: true, value: { findings: '指定目录有 3 个文件', evidence:[{source:'目录清单',observation:'逐项汇总并核对数量'}], limitations: '' } }
    if (o.schema === REPORT_SCHEMA) return { ok: true, value: { answer: '共 3 个文件。' } }
    const tasks = o.prompt.includes('统计目录') ? [inspect('count')] : []
    return { ok: true, value: { summary: '你好。', requiresExistingFiles: false, subtasks: tasks } }
  }
  const request = (prompt: string) => jobs.run({ mode: 'auto', repoPath: repo, prompt })
  expect(await settle((await request('你好')).id)).toMatchObject({ status: 'answered', answer: '你好。', subtasks: [] })
  expect(await settle((await request('统计目录')).id)).toMatchObject({ status: 'answered', answer: '共 3 个文件。',
    subtasks: [{ type: 'inspect', status: 'passed' }] })
})

it('keeps a missing-source report without escalating it, while an independent task can finish', async () => {
  script.plan = { summary: '更新功能和文档', subtasks: [sub('missing'), sub('dependent', ['missing']), sub('notes')] }
  script.exec = (cwd, _model, prompt) => {
    if (prompt.includes('write notes.txt')) writeFileSync(join(cwd, 'notes.txt'), 'done')
    return true
  }
  script.execEvent = (_model, prompt) => ({ kind: 'text', text: prompt.includes('write missing.txt')
    ? 'BATON_NEEDS_PROJECT\n当前项目缺少 existing.ts。' : '已写入 notes.txt。' })
  const job = await settle((await jobs.run({ mode: 'auto', prompt: '更新功能和文档', repoPath: repo })).id)
  const missing = job.subtasks.find(s => s.key === 'missing')!
  expect(missing.attempts).toHaveLength(1)
  expect(missing.attempts[0].feedback).toContain('existing.ts')
  expect(missing.attempts[0].feedback).toContain(repo)
  expect(job.subtasks.find(s => s.key === 'dependent')?.status).toBe('blocked')
  expect(job.subtasks.find(s => s.key === 'notes')?.status).toBe('passed')
})

it('delegates read-only partitions to cheap workers and calls the selected leader once to combine compact evidence', async () => {
  settings.save({...settings.get(),finalReview:false,repos:{[repo]:{checkCommand:'exit 9',linkNodeModules:false}}})
  script.plan = { summary: '两个互不重叠的分区', subtasks: [inspect('one'), inspect('two')] }
  const gap = rendezvous()
  let concurrent = 0
  script.answer = async o => {
    if (o.schema === FINDINGS_SCHEMA) {
      if (++concurrent === 2) gap.release()
      await gap.ready
      o.onEvent({ kind:'tool_result', detail:'RAW_DIRECTORY_LIST' })
      const name = o.prompt.includes('调查 one') ? 'one' : 'two'
      return { ok:true, value:{ findings:name + ' 17 GiB', evidence:[{source:'目录清单',observation:'逐项汇总并核对数量'}], limitations:'有一个目录未授权' }, usage:{ inputTokens:10 } }
    }
    if (o.schema === REPORT_SCHEMA) {
      expect(o.prompt).toContain('one 17 GiB')
      expect(o.prompt).toContain('two 17 GiB')
      expect(o.prompt).toContain('有一个目录未授权')
      expect(o.prompt).not.toContain('RAW_DIRECTORY_LIST')
      return { ok:true, value:{ answer:'已覆盖分区合计 34 GiB，另有目录未授权。' }, usage:{ inputTokens:7 } }
    }
  }
  const id = (await jobs.run({ repoPath:repo, prompt:'只查占用，不删除', mode:'auto', leader:astra })).id
  const job = await settle(id)
  expect(job).toMatchObject({status:'answered',answer:expect.stringContaining('34 GiB'), reportSynthesis:{ref:astra,usage:{inputTokens:7}}})
  expect(script.reads.map(r => [r.schema,r.model])).toEqual([
    [PLAN_SCHEMA,astra.model], [FINDINGS_SCHEMA,'gpt-6-luna@low'], [FINDINGS_SCHEMA,'gpt-6-luna@low'], [REPORT_SCHEMA,astra.model]
  ])
  expect(script.calls).toEqual(['plan'])
  expect(script.reads[0].prompt).toContain('并发上限 3')
  expect(script.reads[0].prompt).toContain('GPT-6 Luna')
  expect(job.finalReview).toBeUndefined()
  expect(job.subtasks.every(s => s.attempts.length === 1 && !s.attempts[0].reviews && s.findings)).toBe(true)
  expect(buildStats([job],{},Date.now()).byModel.find(m => m.role === 'synthesis')).toMatchObject({calls:1,inputTokens:7})
  expect(await jobs.getDiff(id)).toEqual([])
  await expect(jobs.merge(id)).rejects.toThrow()
  expect((await git(repo,'worktree','list')).trim().split('\n')).toHaveLength(1)
})

it('reports successful coverage and names an unavailable partition without offering partial code to merge', async () => {
  script.plan = { summary:'采集两项', subtasks:[inspect('ok'), inspect('denied')] }
  script.answer = async o => {
    if (o.schema === FINDINGS_SCHEMA) return { ok:true, value:o.prompt.includes('调查 denied')
      ? {findings:'',evidence:[],limitations:'源目录拒绝访问'} : {findings:'可读部分 5 GiB',evidence:[{source:'目录清单',observation:'逐项汇总并核对数量'}],limitations:''} }
    if (o.schema === REPORT_SCHEMA) {
      expect(o.prompt).toContain('源目录拒绝访问')
      expect(o.prompt).toContain('可读部分 5 GiB')
      return {ok:true,value:{answer:'可读部分 5 GiB，拒绝访问的部分尚未计入。'}}
    }
  }
  const job = await settle((await jobs.run({repoPath:repo,prompt:'检查覆盖范围',mode:'auto'})).id)
  expect(job).toMatchObject({status:'failed',answer:expect.stringContaining('尚未计入')})
  expect(script.reads.filter(c => c.schema === REPORT_SCHEMA)).toHaveLength(1)
  expect(job.subtasks[1].attempts.at(-1)?.feedback).toContain('源目录拒绝访问')
  expect(job.subtasks[1].attempts).toHaveLength(1)
  expect(await jobs.getDiff(job.id)).toEqual([])
  await expect(jobs.merge(job.id)).rejects.toThrow()
  expect((await git(repo,'worktree','list')).trim().split('\n')).toHaveLength(1)
})

it('passes findings to dependent inspections and code changes, while retaining the ordinary code review', async () => {
  script.plan = {summary:'查清后修复',subtasks:[inspect('source'),inspect('measure',['source']),sub('change',['measure'])]}
  script.answer = async o => {
    if (o.schema !== FINDINGS_SCHEMA) return
    if (o.prompt.includes('调查 measure')) {
      expect(o.prompt).toContain('目录甲 123')
      return {ok:true,value:{findings:'缩小到记录 456',evidence:[{source:'目录清单',observation:'逐项汇总并核对数量'}], limitations:''}}
    }
    return {ok:true,value:{findings:'目录甲 123',evidence:[{source:'目录清单',observation:'逐项汇总并核对数量'}], limitations:''}}
  }
  let executed = ''
  script.exec = (cwd, _model, prompt) => { executed = prompt; writeFileSync(join(cwd,'fix.txt'),'ok'); return true }
  const job = await settle((await jobs.run({repoPath:repo,mode:'auto',prompt:'定位后修复'})).id)
  expect(job.status).toBe('review')
  expect(executed).toContain('缩小到记录 456')
  expect(script.reads.filter(c => c.schema === REVIEW_SCHEMA)).toHaveLength(1)
  expect(script.reads.some(c => c.schema === REPORT_SCHEMA)).toBe(false)
  expect(await jobs.getDiff(job.id)).toHaveLength(1)
  await jobs.merge(job.id)
  expect(readFileSync(join(repo,'fix.txt'),'utf8')).toBe('ok')
})

it('escalates a failed inspection, bounds evidence, and cancels an in-flight synthesis without redispatching it', async () => {
  const started = rendezvous()
  script.plan = {summary:'检索证据',subtasks:[inspect('index')]}
  script.answer = async o => {
    if (o.schema === FINDINGS_SCHEMA) {
      if (o.model === 'gpt-6-luna@low') return {ok:false,error:'资料暂不可读'}
      expect(o.prompt).toContain('资料暂不可读')
      return {ok:true,value:{findings:'分区一' + '表项'.repeat(4000) + '末端原文',evidence:[{source:'目录清单',observation:'逐项汇总并核对数量'}], limitations:'未覆盖只读挂载点'}}
    }
    if (o.schema === REPORT_SCHEMA) {
      expect(o.prompt).not.toContain('末端原文')
      expect(o.prompt).toContain('未覆盖只读挂载点')
      started.release()
      await new Promise<void>(resolve => o.signal.addEventListener('abort',() => resolve(),{once:true}))
      return {ok:false,error:'已取消',usage:{outputTokens:1}}
    }
  }
  const id = (await jobs.run({repoPath:repo,prompt:'检查数据',mode:'auto',leader:astra})).id
  await started.ready
  jobs.cancel(id)
  const job = await settle(id)
  expect(job.status).toBe('cancelled')
  expect(job.answer).toBeUndefined()
  expect(job.subtasks[0].attempts.map(a => a.result)).toEqual(['failed','passed'])
  expect(job.reportSynthesis?.usage).toEqual({outputTokens:1,billing:'subscription'})
  expect(script.reads.filter(c => c.schema === REPORT_SCHEMA)).toHaveLength(1)
  expect((await git(repo,'worktree','list')).trim().split('\n')).toHaveLength(1)
})

it('recovers an interrupted read-only synthesis without a merge action or a second paid call', async () => {
  const data = join(dir,'data')
  const saved: JobInfo = { id:'audit',conversationId:'audit',title:'扫描',prompt:'扫描样本',repoPath:repo,mode:'auto',
    leader:astra,worktreePath:'',branch:'',baseBranch:'main',createdAt:1,status:'running',
    subtasks:[{...inspect('files'),id:'audit-files',status:'passed',ladder:[astra],attempts:[],findings:'14 项'}],
    reportSynthesis:{ref:astra,startedAt:2} }
  writeFileSync(join(data,'jobs.json'),JSON.stringify([saved]))
  testState.jobs = new JobManager(data,settings,()=>{},()=>{})
  const job = jobs.list()[0]
  expect(job).toMatchObject({status:'failed',error:expect.stringContaining('被中断')})
  expect(job.subtasks[0].findings).toBe('14 项')
  expect(job.finalReview).toBeUndefined()
  await expect(jobs.merge(job.id)).rejects.toThrow()
  expect(script.reads).toHaveLength(0)
})

it('answers greetings and serializes follow-ups with the previous actual answer, including a cancelled queued message', async () => {
  const lookup = vi.fn(async () => ({}))
  testState.jobs = new JobManager(join(dir,'data'),settings,()=>{},()=>{},undefined,undefined,lookup)
  const gate = rendezvous()
  let n = 0
  script.answer = async o => {
    if (o.schema !== PLAN_SCHEMA) throw new Error('unexpected execution')
    if (++n === 1) await gate.ready
    return { ok: true, value: { summary: n === 1 ? '我的名字是白桦。' : '我刚刚说的是白桦。', subtasks: [] } }
  }
  const first = await jobs.run({ mode: 'auto', prompt: '你好你是谁', repoPath: repo, leader: astra })
  const skipped = jobs.followUp(first.id, '稍后取消')
  const second = jobs.followUp(first.id, '你刚才的名字是什么？')
  expect(second).toMatchObject({ conversationId: first.id, parentId: skipped.id, status: 'queued', leader: astra })
  expect(skipped.worktreePath).toBe('')
  jobs.cancel(skipped.id)
  expect(jobs.list().find(j => j.id === skipped.id)?.status).toBe('cancelled')
  gate.release()
  expect(await settle(first.id)).toMatchObject({status:'answered', answer:'我的名字是白桦。', subtasks:[]})
  expect(await settle(second.id)).toMatchObject({status:'answered', answer:'我刚刚说的是白桦。'})
  // The turn timer starts when a queued message begins, not when it was sent.
  const [answered, followed] = [first.id, second.id].map(id => jobs.list().find(j => j.id === id)!)
  expect(second.startedAt).toBeUndefined()
  expect(followed.startedAt).toBeGreaterThanOrEqual(answered.finishedAt!)
  expect(script.reads).toHaveLength(2)
  expect(script.reads[1].prompt).toContain('我的名字是白桦。')
  expect(lookup).not.toHaveBeenCalled()
  expect(await jobs.getDiff(first.id)).toEqual([])
  expect((await git(repo, 'worktree','list')).trim().split('\n')).toHaveLength(1)
})

it.each(backends)('restores a proven historical answer, recovers an interrupted turn and executes its queued successor only once (%s)', async backend => {
  const data = join(dir,'data')
  const old: JobInfo = {id:'old',prompt:'你好你是谁',title:'你好你是谁',mode:'auto',status:'failed',repoPath:repo,
    worktreePath:'',branch:'',baseBranch:'main',createdAt:1,subtasks:[],error:'计划必须包含 1 至 8 个子任务'}
  const interrupted: JobInfo = {...old,id:'active',parentId:old.id,conversationId:old.id,status:'planning',createdAt:2,error:undefined}
  const queued: JobInfo = {...interrupted,id:'next',parentId:'active',prompt:'接着说',status:'queued',leader:astra,createdAt:3}
  writeFileSync(join(data,'jobs.json'),JSON.stringify([old,interrupted,queued]))
  writeFileSync(join(data,'events','old.jsonl'), JSON.stringify({taskId:'old',ts:1,event:{kind:'text',text:JSON.stringify({summary:'原始历史回答',subtasks:[]})}})+'\n')
  script.plan={summary:'延续回答',subtasks:[]}
  reopenManager(backend)
  expect(await settle('next')).toMatchObject({answer:'延续回答',status:'answered'})
  expect(jobs.list().find(j=>j.id==='old')).toMatchObject({answer:'原始历史回答',status:'failed'})
  expect(jobs.list().find(j=>j.id==='active')?.status).toBe('failed')
  expect(script.reads[0].prompt).toContain('原始历史回答')
  expect(script.reads.map(call => ({agent:call.agent, model:call.model}))).toEqual([astra])
  reopenManager(backend)
  expect(jobs.list().find(j=>j.id==='next')).toMatchObject({status:'answered', answer:'延续回答'})
  expect((await git(repo, 'worktree', 'list')).trim().split('\n')).toHaveLength(1)
  expect(script.calls).toEqual(['plan'])
})

it('receives pending changes as context while keeping the next turn on its own committed baseline', async () => {
  script.plan = {summary:'第一轮开发',subtasks:[sub('staged')]}
  const original = await settle((await auto()).id)
  expect(original.status).toBe('review')
  script.answer = async o => {
    if (o.schema !== PLAN_SCHEMA) return
    expect(o.prompt).toContain('staged.txt')
    expect(o.prompt).toContain('仅供参考')
    expect(existsSync(join(o.cwd,'staged.txt'))).toBe(false)
    return {ok:true,value:{summary:'了解先前待审改动',subtasks:[]}}
  }
  const answer = await settle(jobs.followUp(original.id,'刚才改了哪个文件？').id)
  expect(answer.status).toBe('answered')
  await jobs.discard(original.id)
  expect(existsSync(join(repo,'staged.txt'))).toBe(false)
})

it('accepts explicitly marked manual answers without a diff but keeps no-change development attempts failed', async () => {
  let mark = true
  let received = ''
  script.exec = (_cwd,_model,prompt) => {received = prompt;return true}
  script.execEvent = () => ({kind:'text',text:mark ? 'BATON_ANSWER\n我读到了问题。':'声称完成但没有改动'})
  const first = await settle((await jobs.run({repoPath:repo,prompt:'能解释吗？',mode:'manual',manual:sonnet})).id)
  expect(first).toMatchObject({status:'answered',answer:'我读到了问题。'})
  expect(received).not.toContain('Antigravity CLI')
  expect(first.subtasks[0].attempts[0].usage?.inputTokens).toBe(10)
  mark = false
  const second = await settle(jobs.followUp(first.id,'请编写这个文件').id)
  expect(second.status).toBe('failed')
  expect(received).toContain('我读到了问题。')
  expect(second.subtasks[0].attempts[0].feedback).toContain('没有产生任何代码改动')
  await jobs.discard(second.id)
})

it.each(backends)('gives manual Antigravity turns workspace read guidance and passes the actual prior failure to follow-ups (%s)', async backend => {
  const data = join(dir, 'data')
  const registry = new ConnectionRegistry(data, {isEncryptionAvailable:()=>false, encryptString:()=>Buffer.alloc(0), decryptString:()=>''})
  const manual = {agent:'local-reader', model:'neon'}
  registry.save({id:manual.agent, name:'本机连接', provider:'google', protocol:'antigravity-cli', tierCount:1,
    models:[{id:manual.model, label:'Neon', enabled:true, level:'single'}]})
  testState.settings = new SettingsStore(data, registry)
  reopenManager(backend,data,registry)
  let prompt = ''
  script.exec = (_cwd, _model, input) => { prompt = input; return false }
  const reason = '命令需要确认，后台无法弹窗'
  script.execEvent = () => ({kind:'error', message:reason})
  const first = await settle((await jobs.run({repoPath:repo, prompt:'列一下项目文件', mode:'manual', manual})).id)
  expect(first.status).toBe('failed')
  expect(prompt).toContain('read_file')
  expect(prompt).toContain(JSON.stringify(repo))
  expect(prompt).toContain('路径位于项目外')
  reopenManager(backend,data,registry)
  script.exec = (_cwd, _model, input) => { prompt = input; return true }
  script.execEvent = () => ({kind:'text', text:'BATON_ANSWER\n' + reason})
  const next = await settle(jobs.followUp(first.id, '上一轮为什么失败？').id)
  expect(prompt).toContain(reason)
  expect(next).toMatchObject({status:'answered', answer:reason})
})

it('retries once for missing bare URLs on external inspections, then delivers substantive findings with an explicit limitation warning', async () => {
  script.plan = {
    summary: '调研外部框架机制',
    subtasks: [{ ...inspect('research'), requiredTools: ['external-read'] }]
  }
  let calls = 0
  script.answer = async o => {
    if (o.schema === FINDINGS_SCHEMA) {
      calls++
      if (calls === 2) expect(o.prompt).toContain('缺少外部资料的来源 URL')
      return {
        ok: true,
        value: {
          findings: 'OMO 框架通过前置钩子队列串联审批与子任务执行',
          evidence: [{ source: 'OMO 技术白皮书与 GitHub 仓库说明', observation: '文档第 3 章描述了钩子执行顺序' }],
          limitations: calls === 1 ? '检索摘要未附直链' : '原始链接未在摘要返回'
        }
      }
    }
    if (o.schema === REPORT_SCHEMA) {
      expect(o.prompt).toContain('OMO 框架通过前置钩子队列串联审批与子任务执行')
      expect(o.prompt).toContain(MISSING_EXTERNAL_URL_WARNING)
      expect(o.prompt).toContain('不将未直连核实的线索包装为已验证事实')
      return { ok: true, value: { answer: '调研结论：OMO 通过钩子队列串联执行。\n提示：' + MISSING_EXTERNAL_URL_WARNING } }
    }
  }
  const job = await settle((await jobs.run({ repoPath: repo, prompt: '调研 OMO 钩子机制', mode: 'auto', leader: astra })).id)
  expect(job.status).toBe('answered')
  expect(job.subtasks[0].status).toBe('passed')
  expect(job.subtasks[0].attempts).toHaveLength(2)
  expect(job.subtasks[0].attempts.map(a => a.result)).toEqual(['failed', 'passed'])
  expect(job.subtasks[0].findings).toContain('OMO 框架通过前置钩子队列串联审批与子任务执行')
  expect(job.subtasks[0].findings).toContain('未覆盖或限制：原始链接未在摘要返回；' + MISSING_EXTERNAL_URL_WARNING)
  expect(job.answer).toContain(MISSING_EXTERNAL_URL_WARNING)
  expect(script.reads.filter(r => r.schema === REPORT_SCHEMA)).toHaveLength(1)
})

it('still blocks external inspections with empty findings, empty evidence, or memory-only refusals', async () => {
  for (const payload of [
    { findings: '', evidence: [], limitations: '无外网访问权限，拒绝用模型记忆作答' },
    { findings: '凭记忆猜测的结果', evidence: [], limitations: '' },
    { findings: '凭记忆猜测的结果', evidence: [{ source: '模型记忆', observation: '未检索任何外部来源' }], limitations: '断网' }
  ]) {
    script.plan = {
      summary: '外部调研护栏测试',
      subtasks: [{ ...inspect('guard'), requiredTools: ['external-read'] }]
    }
    script.answer = async o => o.schema === FINDINGS_SCHEMA ? { ok: true, value: payload } : undefined
    const failed = await settle((await jobs.run({ repoPath: repo, prompt: '查外部资料', mode: 'auto', leader: astra })).id)
    expect(failed.status).toBe('failed')
    expect(failed.subtasks[0].status).toBe('failed')
    expect(failed.subtasks[0].findings).toBeUndefined()
  }
})

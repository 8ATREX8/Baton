import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { JobInfo, TaskEvent } from '../../shared/types'
import { COLD_STREAM_LIMIT } from './eventCache'
import { JobStateSaveError } from './store'
import { LegacyJobStore as JobStore } from '../__fixtures__/legacyStorage'

it('reads indented snapshots, checkpoints compact JSON before notifying, and rolls back failed updates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-compact-'))
  try {
    const job: JobInfo = { id:'old', title:'旧标题', prompt:'保留换行\n与空格  ', repoPath:'repo', mode:'auto',
      status:'answered', createdAt:1, baseBranch:'main', branch:'', worktreePath:'', subtasks:[] }
    const file = join(dir, 'jobs.json')
    writeFileSync(file, JSON.stringify([job], null, 2))
    const published: string[] = []
    const store = new JobStore(dir, () => {}, () => published.push(readFileSync(file, 'utf8')))
    const saved = store.must(job.id)
    expect(saved.prompt).toBe(job.prompt)
    saved.title = '已保存'
    store.touch(saved)
    const compact = JSON.stringify([{ ...job, title:'已保存' }])
    expect(published).toEqual([compact])
    expect(new JobStore(dir, () => {}, () => {}).must(job.id)).toEqual(JSON.parse(compact)[0])
    mkdirSync(file + '.tmp')
    saved.title = '待回滚'
    expect(() => store.touch(saved, () => { saved.title = '已保存' })).toThrow(JobStateSaveError)
    expect(saved.title).toBe('已保存')
    expect(readFileSync(file, 'utf8')).toBe(compact)
    expect(published).toHaveLength(1)
  } finally { rmSync(dir, { recursive:true, force:true }) }
})

it('retains selection evidence, skipped providers, stop reason and check output after reopening a job', () => {
  const dir = mkdtempSync(join(tmpdir(),'baton-selection-report-'))
  try {
    const ref = {agent:'test',model:'Sol'}, backup = {agent:'backup',model:'Other'}
    const job:JobInfo = {id:'job',title:'',prompt:'',mode:'auto',repoPath:'repo',baseBranch:'main',branch:'draft',
      worktreePath:'',status:'failed',createdAt:1,subtasks:[{key:'one',id:'one',title:'实现功能',type:'feature',difficulty:3,
        capability:'interact',prompt:'',acceptance:'',dependsOn:[],status:'failed',ladder:[ref,backup],stopReason:'合格阶梯已耗尽',
        attempts:[{n:1,ref,startedAt:1,result:'failed',failureCode:'check-failed',feedback:'ASSERT-CHECK-1',
          selection:{transition:'initial',tier:'档位 2/3',rank:3,localSamples:0,reason:'本地样本 0（未参与）'}},
        {n:2,ref:backup,startedAt:2,result:'skipped',cause:'quota',feedback:'额度已满'}]}]}
    const open = () => new JobStore(dir,() => {},() => {})
    open().add(job,[])
    const report = readFileSync(open().writeRunReport(job.id),'utf8')
    for (const text of ['合格阶梯 test/Sol → backup/Other','复杂交互应用','本地样本 0','停止原因 合格阶梯已耗尽',
      '首次尝试 · 选人依据 本地样本 0（未参与）','check-failed · ASSERT-CHECK-1','backup/Other · 未执行（跳过）','额度已满']) expect(report).toContain(text)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

it('can inspect an unexecuted auto plan without inventing waits or including payload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-plan-report-'))
  try {
    const store = new JobStore(dir, () => {}, () => {})
    const job: JobInfo = { id:'draft', title:'', prompt:'private-input', mode:'auto', repoPath:'repo',
      baseBranch:'main', branch:'', worktreePath:'', status:'answered', createdAt:1, subtasks:[],
      planProposal:{ summary:'private-plan', subtasks:[{ key:'edit', title:'private-title', prompt:'private-instructions',
        acceptance:'private-acceptance', type:'feature', difficulty:2, dependsOn:[], writePaths:['private-path'] }] } }
    store.add(job, [])
    const report = readFileSync(store.writeRunReport(job.id),'utf8')
    expect(report).toContain('子任务尚未派发，以下为计划草案。')
    expect(report).toContain('最长声明依赖链 1 项')
    expect(report).not.toMatch(/private-|派单等待与重估/)
  } finally { rmSync(dir, { recursive:true, force:true }) }
})

it('bounds cold streams by recency, protects active streams and preserves every JSONL position across eviction', () => {
  const dir = mkdtempSync(join(tmpdir(),'baton-streams-'))
  try {
    const emitted: TaskEvent[] = []
    const store = new JobStore(dir,row => emitted.push(row),() => {})
    const job: JobInfo = { id:'running', title:'', prompt:'', mode:'manual', repoPath:'repo', baseBranch:'main',
      branch:'draft', worktreePath:'', status:'running', createdAt:1, subtasks:[] }
    store.add(job,[])
    const active = store.getEvents(job.id)
    const file = join(dir,'events','cold-0.jsonl')
    const legacy: TaskEvent = { taskId:'cold-0', ts:1, event:{kind:'phase',text:'旧记录'} }
    writeFileSync(file, JSON.stringify(legacy) + '\n')
    const first = store.getEvents('cold-0')
    store.push('cold-0',{kind:'text',text:'实现内容'})
    const other = store.getEvents('cold-1')
    for (let i = 2; i < COLD_STREAM_LIMIT; i++) store.getEvents('cold-' + i)
    expect(store.getEvents('cold-0')).toBe(first)
    store.getEvents('extra')
    expect(store.getEvents('cold-1')).not.toBe(other)
    for (let i = 0; i < COLD_STREAM_LIMIT; i++) store.getEvents('another-' + i)
    expect(store.getEvents(job.id)).toBe(active)
    expect(store.getEvents('cold-0')).not.toBe(first)
    expect(store.getEvents('cold-0')).toEqual([legacy, emitted[0]])
    store.push('cold-0',{kind:'phase',text:'✓ 通过'})
    expect(emitted.map(row => row.sequence)).toEqual([1,2])
    const disk = readFileSync(file,'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    expect(store.getEvents('cold-0')).toEqual(disk)
    expect(store.getStreamSummary('cold-0')).toMatchObject({stepCount:3,workSummary:'实现内容'})
    store.push('cold-0',{kind:'raw',line:'hidden'})
    store.push('cold-0',{kind:'tool',name:'Read',detail:'{"path":"src/file.ts"}'})
    expect(store.getStreamSummary('cold-0')).toEqual({
      stepCount:4, latestStep:{key:4,kind:'tool',verb:'读取',text:'file.ts'}, workSummary:'实现内容', toolCounts:{读取:1}
    })
    job.status = 'answered'
    store.touch(job)
    for (let i = 0; i < COLD_STREAM_LIMIT; i++) store.getEvents('completed-' + i)
    expect(store.getEvents(job.id)).not.toBe(active)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

it('keeps the same sequence and summary when an event append fails before reaching disk', () => {
  const dir = mkdtempSync(join(tmpdir(),'baton-event-write-'))
  try {
    const sent: TaskEvent[] = []
    const store = new JobStore(dir,row => sent.push(row),() => {})
    expect(store.getStreamSummary('retry')).toEqual({stepCount:0,toolCounts:{}})
    const file = join(dir,'events','retry.jsonl')
    mkdirSync(file)
    expect(() => store.push('retry',{kind:'text',text:'failed write'})).toThrow()
    expect(sent).toHaveLength(0)
    expect(store.getStreamSummary('retry')).toEqual({stepCount:0,toolCounts:{}})
    rmSync(file,{recursive:true})
    store.push('retry',{kind:'text',text:'saved'})
    expect(sent.map(row => row.sequence)).toEqual([0])
    expect(store.getEvents('retry')).toEqual(sent)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

it('retains redacted run timings in the local report after reopening, without appending raw events or private fields', () => {
  const dir = mkdtempSync(join(tmpdir(),'baton-model-report-'))
  try {
    const open = () => new JobStore(dir,() => {},() => {})
    const store = open()
    const job: JobInfo = {id:'job',title:'',prompt:'private-prompt',mode:'manual',repoPath:'repo',baseBranch:'main',branch:'draft',
      worktreePath:'',status:'failed',createdAt:1,subtasks:[]}
    store.add(job,[])
    store.push(job.id,{kind:'raw',line:'private-raw'})
    store.push(job.id,{kind:'text',text:'private-answer'})
    const diagnostic = {transport:'cli',outcome:'local-deadline',deadlineScope:'run',startedAt:1,elapsedMs:120000,launchMs:10,
      firstEventMs:19,closeMs:120000,exitCode:null,prompt:'private-extra-field'} as const
    store.push(job.id,{kind:'done',ok:false,summary:'达到本地模型运行时限',diagnostic})
    const report = readFileSync(open().writeRunReport(job.id),'utf8')
    for (const hint of ['达到本地模型运行时限','模型调用诊断 · CLI · 本地运行超时','总耗时 120000ms','启动 10ms','首事件 19ms','结束 120000ms','无退出码'])
      expect(report).toContain(hint)
    for (const excluded of ['首正文','private-prompt','private-answer','private-extra-field','private-raw'])
      expect(report).not.toContain(excluded)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

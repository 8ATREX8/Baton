import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { JobInfo, TaskEvent } from '../../shared/types'
import { JobStateSaveError, JobStore } from '../jobs/store'
import { JobManager } from '../jobManager'
import { JobWorkspaces } from '../jobs/workspaces'
import { SettingsStore } from '../settings'
import { AvailabilityStore } from '../core/quota'
import { BatonDatabase } from './database'

let dir: string
let db: BatonDatabase
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(),'baton-db-store-'))
  db = new BatonDatabase(dir)
})
afterEach(() => {
  vi.useRealTimers()
  db.close()
  rmSync(dir,{recursive:true,force:true})
})
const job = (id: string): JobInfo => ({
  id, title:id, prompt:'', mode:'manual', repoPath:'repo', worktreePath:'', branch:'', baseBranch:'main',
  subtasks:[], status:'answered', createdAt:1
})

it('opens the recovery gate only after the last workspace cleanup is checkpointed', async () => {
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const cleanup = vi.spyOn(JobWorkspaces.prototype,'closeInspectionWorkspace').mockImplementation(async stale => {
    await delayed
    stale.worktreePath = ''
  })
  try {
    db.saveJobs([{...job('stale'), manualChat:true, status:'running', worktreePath:'unfinished'}])
    const manager = new JobManager(dir,new SettingsStore(dir),()=>{},()=>{},undefined,undefined,
      undefined,undefined,db)
    const opened = vi.fn()
    const ready = manager.recovered.then(opened)
    await Promise.resolve()
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(opened).not.toHaveBeenCalled()
    expect(db.loadJobs()[0].worktreePath).toBe('unfinished')
    release()
    await ready
    expect(db.loadJobs()[0]).toMatchObject({id:'stale',status:'failed',worktreePath:''})
  } finally { release(); cleanup.mockRestore() }
})

it('default constructors share the migrated database and leave the legacy files unchanged', () => {
  const profile = join(dir,'defaults')
  mkdirSync(profile)
  const settings = new SettingsStore(profile)
  const snapshot = JSON.stringify([job('old')])
  writeFileSync(join(profile,'jobs.json'),snapshot)
  const writer = new JobStore(profile,()=>{},()=>{})
  try {
    writer.add(job('new'),[])
    writer.push('new',{kind:'text',text:'durable'})
  } finally { writer.close() }
  const reopened = new JobManager(profile,settings,()=>{},()=>{})
  const quota = new AvailabilityStore(profile,()=>settings.get(),now=>reopened.todayAnthropicCost(now))
  try {
    expect(reopened.list().map(row=>row.id)).toEqual(['old','new'])
    expect(reopened.getEvents('new').map(row=>row.event)).toEqual([{kind:'text',text:'durable'}])
    quota.recordAnalystCost('anthropic',.25)
    expect(quota.observeError('codex','429 insufficient_quota')).toBe(true)
    expect(readFileSync(join(profile,'jobs.json'),'utf8')).toBe(snapshot)
    for (const path of ['events/new.jsonl','availability.json','benchmark-analyst-spend.json'])
      expect(existsSync(join(profile,path))).toBe(false)
    const inspect = new BatonDatabase(profile)
    try {
      expect(inspect.readAnalystSpend()?.usd).toBe(.25)
      expect(inspect.readAvailability().codex?.state).toBe('blocked')
    } finally { inspect.close() }
  } finally { quota.dispose(); reopened.closeStorage() }
})

it('commits fragments together before notifying and flushes the last fragment on a checkpoint', () => {
  vi.useFakeTimers()
  const sent: TaskEvent[] = []
  const store = new JobStore(dir, row => sent.push(row), () => {}, db)
  const append = vi.spyOn(db,'appendEvents')
  store.push('a',{kind:'text',text:'开始'})
  store.push('b',{kind:'raw',line:'另一个会话'})
  expect(sent).toHaveLength(0)
  vi.advanceTimersByTime(20)
  expect(append).toHaveBeenCalledTimes(1)
  expect(sent.map(row => row.sequence)).toEqual([0,0])
  store.push('a',{kind:'text',text:'完成'})
  store.add(job('a'),[])
  expect(db.eventCount('a')).toBe(2)
  expect(store.getEvents('a')).toEqual([sent[0],sent[2]])
})

it('bootstraps summaries, hydrates only the chosen conversation and replays committed upserts by cursor', async () => {
  const long = '问题'.repeat(5000) + 'FULL-SEARCH-TAIL'
  const root = {...job('root'), prompt:long, answer:'only in full details：回覆識別'}
  const second = {...job('second'),conversationId:'root',answer:'continued'}
  const other = {...job('other'),answer:'a different conversation'}
  db.saveJobs([root,second,other])
  const send = vi.fn(), changed = vi.fn()
  let watchLegacy = false
  const manager = new JobManager(dir,new SettingsStore(dir),()=>{},send,undefined,undefined,undefined,
    undefined,db,{changed,legacySubscribed:()=>watchLegacy})
  const snapshot = manager.syncJobs()
  expect(snapshot.reset).toBe(true)
  expect(snapshot.summaries.map(j => j.id)).toEqual(['root','second','other'])
  expect(snapshot.details).toEqual([])
  for (const forbidden of [long,'only in full details','a different conversation','"subtasks"'])
    expect(JSON.stringify(snapshot)).not.toContain(forbidden)
  expect(manager.searchJobs('full-search-tail')).toEqual(['root'])
  expect(manager.searchJobs('ONLY IN FULL DETAILS')).toEqual(['root'])
  expect(manager.searchJobs('回覆識別')).toEqual(['root'])
  expect(manager.searchJobs('continued')).toEqual(['second'])
  const opened = manager.syncJobs(snapshot.cursor,second.id,true)
  expect(opened.summaries).toEqual([])
  expect(opened.details).toEqual([root,second])
  manager.renameConversation('root','first rename')
  manager.renameConversation('root','last rename')
  manager.renameConversation('other','other changed')
  expect(changed).toHaveBeenCalledTimes(3)
  expect(send).not.toHaveBeenCalled()
  const delta = manager.syncJobs(opened.cursor,'root')
  expect(delta.reset).toBe(false)
  expect(delta.summaries.map(j => j.title)).toEqual(['last rename','other changed'])
  expect(delta.details.map(j => j.id)).toEqual(['root'])
  expect(manager.syncJobs(delta.cursor,'root').details).toEqual([])
  watchLegacy = true
  manager.renameConversation('other','legacy subscribed')
  expect(send).toHaveBeenCalledWith(expect.objectContaining({id:'other',answer:other.answer}))
  await manager.deleteConversation('second')
  const deleted = manager.syncJobs(delta.cursor,'root')
  expect(deleted.summaries.filter(j => j.deletedAt).map(j => j.id)).toEqual(['root','second'])
  expect(deleted.details).toEqual([])
  expect(manager.searchJobs('full-search-tail')).toEqual([])
  expect(manager.searchJobs('only in full details')).toEqual([])
  expect(manager.searchJobs('continued')).toEqual([])
  const restarted = new JobManager(dir,new SettingsStore(dir),()=>{},()=>{},undefined,undefined,undefined,
    undefined,db)
  const recovered = restarted.syncJobs(deleted.cursor,'other')
  expect(recovered.reset).toBe(true)
  expect(recovered.details.map(j => j.answer)).toEqual([other.answer])
})

it('persists root-only archiving, incremental notifications and restoration without losing history', async () => {
  const root = {...job('root'), prompt:'archive me', answer:'original answer'}
  const child = {...job('child'), conversationId:root.id, parentId:root.id, prompt:'archive follow-up', answer:'later answer'}
  const other = {...job('other'), prompt:'archive keyword in a separate conversation'}
  db.saveJobs([root,child,other])
  const changed = vi.fn()
  const fresh = () => new JobManager(dir,new SettingsStore(dir),()=>{},()=>{},undefined,undefined,
    undefined,undefined,db,{changed,legacySubscribed:()=>false})
  const manager = fresh()
  await manager.recovered
  const before = manager.syncJobs()
  manager.setConversationArchived(child.id,true)
  const archive = manager.syncJobs(before.cursor)
  expect(archive.summaries).toEqual([expect.objectContaining({id:root.id,archivedAt:expect.any(Number)})])
  const archivedAt = archive.summaries[0].archivedAt
  expect(manager.searchJobs('archive')).toEqual([other.id])
  expect(manager.searchJobs('original answer')).toEqual([])
  expect(manager.searchJobs('later answer')).toEqual([])
  expect(changed).toHaveBeenCalledTimes(1)
  expect(db.loadJobs()).toEqual([{...root,archivedAt},child,other])
  manager.setConversationArchived(root.id,true)
  expect(manager.syncJobs(archive.cursor).summaries).toEqual([])
  expect(() => manager.followUp(child.id,'not until restored')).toThrow('请先恢复')

  const reopened = fresh()
  await reopened.recovered
  const recovered = reopened.syncJobs(archive.cursor,root.id)
  expect(recovered.reset).toBe(true)
  expect(recovered.details).toEqual([{...root,archivedAt},child])
  vi.spyOn(db,'saveJobs').mockImplementationOnce(() => { throw new Error('disk full') })
  expect(() => reopened.setConversationArchived(child.id,false)).toThrow(JobStateSaveError)
  expect(reopened.syncJobs(recovered.cursor).summaries).toEqual([])
  expect(reopened.list().find(row => row.id === root.id)?.archivedAt).toBe(archivedAt)
  reopened.setConversationArchived(child.id,false)
  const restored = reopened.syncJobs(recovered.cursor,root.id)
  expect(restored.summaries.map(row => [row.id,row.archivedAt])).toEqual([[root.id,undefined]])
  expect(db.loadJobs()).toEqual([root,child,other])
  expect(reopened.searchJobs('archive')).toEqual([root.id,child.id,other.id])
  expect(reopened.searchJobs('original answer')).toEqual([root.id])
  expect(reopened.searchJobs('later answer')).toEqual([child.id])
})

it('refuses to archive queued or deleted conversations and validates the boolean at runtime', async () => {
  const root = job('root')
  db.saveJobs([root,{...job('queued'),conversationId:root.id,status:'queued'},
    {...job('deleted'),deletedAt:1}])
  const manager = new JobManager(dir,new SettingsStore(dir),()=>{},()=>{},undefined,undefined,undefined,
    undefined,db,undefined,false)
  await manager.recovered
  expect(() => manager.setConversationArchived(root.id,true)).toThrow('对话还在运行')
  expect(() => manager.setConversationArchived('deleted',true)).toThrow('删除')
  expect(() => manager.setConversationArchived('missing',true)).toThrow('找不到')
  expect(() => Reflect.apply(manager.setConversationArchived,manager,[root.id,'true'])).toThrow('参数无效')
  expect(db.loadJobs().every(row => row.archivedAt === undefined)).toBe(true)
})

it('retries a failed SQL event batch without duplicate positions or false notifications', () => {
  const sent: TaskEvent[] = []
  const store = new JobStore(dir, row => sent.push(row), () => {}, db)
  store.push('a',{kind:'text',text:'fragment'})
  vi.spyOn(db,'appendEvents').mockImplementationOnce(() => { throw new Error('full') })
  const done = {kind:'done' as const,ok:true}
  expect(() => store.push('a',done)).toThrow('full')
  expect([db.eventCount('a'),sent.length]).toEqual([0,0])
  store.push('a',done)
  expect(sent.map(row => row.sequence)).toEqual([0,1])
  expect(db.readEvents('a')).toEqual(sent)
})

it('persists related turns atomically before emitting, and rolls back a failed touch', () => {
  const commits: JobInfo[][] = []
  const store = new JobStore(dir, () => {}, () => commits.push(db.loadJobs()), db)
  const root = job('root')
  store.add(root,[])
  const before = store.changes.read(store.jobs,structuredClone).cursor
  root.conversationPermissionMode = 'ask'
  root.conversationModel = { agent:'claude',model:'new selection' }
  const child = {...job('child'),conversationId:root.id}
  store.add(child,[],[root])
  expect(commits.at(-1)).toEqual([root,child])
  const page = store.changes.read(store.jobs,structuredClone,before,root.id)
  expect(page.summaries.map(j => j.id)).toEqual(['child','root'])
  expect(page.details).toEqual([child,root])
  expect(page.details[1]).toMatchObject({conversationPermissionMode:'ask',conversationModel:root.conversationModel})
  vi.spyOn(db,'saveJobs').mockImplementationOnce(() => { throw new Error('disk full') })
  root.title = 'uncommitted'
  expect(() => store.touch(root,() => { root.title = root.id })).toThrow(JobStateSaveError)
  expect(commits).toHaveLength(2)
  expect(store.changes.read(store.jobs,structuredClone,page.cursor,root.id)).toEqual({
    cursor:page.cursor,reset:false,summaries:[],details:[]
  })
  expect(db.loadJobs()).toEqual([root,child])
})

it('persists manual queue mode and reordered queued turns in SQLite and emits syncJobs deltas for all moved items', async () => {
  const root: JobInfo = { ...job('root'), status: 'running', createdAt: 100 }
  const q1: JobInfo = { ...job('q1'), conversationId: 'root', parentId: 'root', status: 'queued', prompt: 'one', createdAt: 101 }
  const q2: JobInfo = { ...job('q2'), conversationId: 'root', parentId: 'q1', status: 'queued', prompt: 'two', createdAt: 102 }
  db.saveJobs([root, q1, q2])
  const manager = new JobManager(dir, new SettingsStore(dir), () => {}, () => {}, undefined, undefined, undefined, undefined, db, undefined, false)
  await manager.recovered
  const before = manager.syncJobs(undefined, 'root', true).cursor

  manager.setQueueMode('root', 'manual')
  manager.updateQueuedJob('q2', 'two edited')
  const reordered = manager.reorderQueuedJobs('root', ['q2', 'q1'])
  expect(reordered.map(j => [j.id, j.prompt, j.parentId])).toEqual([
    ['q2', 'two edited', 'root'],
    ['q1', 'one', 'q2']
  ])
  expect(reordered[0].createdAt).toBeLessThan(reordered[1].createdAt)

  const delta = manager.syncJobs(before, 'root')
  expect(new Set(delta.details.map(j => j.id))).toEqual(new Set(['root', 'q1', 'q2']))

  // Reopen against the same SQLite database: manual mode and new order survive restart.
  const reopened = new JobManager(dir, new SettingsStore(dir), () => {}, () => {}, undefined, undefined, undefined, undefined, db, undefined, false)
  await reopened.recovered
  expect(reopened.getQueueMode('root')).toBe('manual')
  const loaded = reopened.list().filter(j => j.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)
  expect(loaded.map(j => [j.id, j.prompt, j.parentId])).toEqual([
    ['q2', 'two edited', 'root'],
    ['q1', 'one', 'q2']
  ])
})

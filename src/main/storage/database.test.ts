import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { JobInfo, TaskEvent } from '../../shared/types'
import { summarizeStream } from '../../shared/streamSummary'
import { LEGACY_STRATEGIES } from '../core/legacyStrategies'
import { BatonDatabase, DATABASE_FILE } from './database'

let dir: string
let store: BatonDatabase | undefined
const reopen = () => { store?.close(); return store = new BatonDatabase(dir) }
const job = (id: string, extra: Partial<JobInfo> = {}): JobInfo => ({
  id, title:id, prompt:'请检查\n原文  ', answer:'完整回答', mode:'auto', status:'answered', createdAt:100,
  repoPath:'project', worktreePath:'', branch:'', baseBranch:'main', subtasks:[], ...extra
})
const text = (taskId: string, content: string, sequence?: number): TaskEvent => ({
  taskId, ts:100, ...(sequence === undefined ? {} : {sequence}), event:{kind:'text', text:content}
})
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'baton-db-')) })
afterEach(() => { store?.close(); store = undefined; rmSync(dir,{recursive:true,force:true}) })

it('seeds today from the previous usage ledger only once, independent of subsequent job deletion or resave', () => {
  const now = new Date(2026,11,13,15).getTime()
  const until = new Date(now).setHours(24,0,0,0)
  const charge = job('metered', {createdAt:now, planStartedAt:now, planRef:{agent:'custom',model:'same'},
    planUsage:{inputTokens:7, outputTokens:3, costUsd:0.1}})
  const db = reopen()
  db.saveJobs([charge, {...charge, id:'yesterday', createdAt:now-86400000, planStartedAt:now-86400000}])
  expect(db.readConnectionDay(now,until).get('custom')).toEqual({usd:0.1,tokens:10})
  db.saveConnectionDay('custom',until,{usd:0.25,tokens:20})
  db.saveJobs([{...charge,deletedAt:now}])
  expect(reopen().readConnectionDay(now,until).get('custom')).toEqual({usd:0.25,tokens:20})
  expect(reopen().readConnectionDay(until, new Date(until).setHours(24,0,0,0)).size).toBe(0)
})

it('does not re-import a pre-midnight receipt when the enclosing chat ends on the next day', () => {
  const midnight = new Date(2026,11,14).getTime()
  const tomorrow = new Date(midnight).setHours(24,0,0,0)
  const db = reopen()
  db.readConnectionDay(midnight - 1000, midnight)
  db.saveConnectionDay('custom',midnight,{usd:0.1,tokens:5})
  expect(db.readConnectionDay(midnight,tomorrow).size).toBe(0)
  db.saveJobs([job('overnight', {mode:'manual', manualChat:true, manual:{agent:'custom',model:'same'},
    createdAt:midnight-2000, planStartedAt:midnight-2000, planFinishedAt:midnight+1000,
    planUsage:{inputTokens:3,outputTokens:2,costUsd:0.1}})])
  expect(reopen().readConnectionDay(midnight+2000,tomorrow).size).toBe(0)
})

it('atomically imports whole conversations, snapshots, usage, quota owners and event lines; never reimports deleted streams', () => {
  const strategy = LEGACY_STRATEGIES[0]
  const root = {...job('root',{strategy}), futureField:{nested:['旧会话',null,true]}}
  const child = job('child',{parentId:'root',conversationId:'root',strategy,deletedAt:200,
    planRef:{agent:'anthropic-custom',model:'a'}, planUsage:{costUsd:0.25},
    connectionSnapshot:{'anthropic-custom':{name:'别名',provider:'anthropic',models:{}}}, planStartedAt:100})
  const available = { 'anthropic-custom':{agent:'anthropic-custom',state:'blocked',owner:'saved-digest',until:200} }
  const spend = {until:300,usd:.5}
  const rows = [text('old','证'.repeat(23000)), text('old','完成',4)]
  const originalJobs = JSON.stringify([root,child],null,2)
  const eventFile = join(dir,'events','old.jsonl')
  mkdirSync(join(dir,'events'))
  writeFileSync(join(dir,'jobs.json'),originalJobs)
  writeFileSync(join(dir,'availability.json'),JSON.stringify(available))
  writeFileSync(join(dir,'benchmark-analyst-spend.json'),JSON.stringify(spend))
  const lines = [JSON.stringify(rows[0])+'\r','','{truncated',JSON.stringify(rows[1])]
  writeFileSync(eventFile,lines.join('\n'))
  const db = reopen()
  expect(db.loadJobs()).toEqual([root,child])
  expect(db.readAvailability()).toEqual(available)
  expect(db.readAnalystSpend()).toEqual(spend)
  expect(db.todayAnthropicCost(100)).toBe(.25)
  expect(db.readEventLines('old')).toEqual(lines)
  expect(db.readEvents('old')).toEqual(rows)
  expect(db.eventCount('old')).toBe(2)
  expect(db.readStreamSummary('old')).toEqual(summarizeStream(rows))
  const reader = new DatabaseSync(join(dir,DATABASE_FILE),{readOnly:true})
  try {
    expect(reader.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal')
    expect(reader.prepare("SELECT count(*) AS n FROM job_snapshots WHERE field='strategy'").get()?.n).toBe(2)
    expect(reader.prepare('SELECT count(*) AS n FROM snapshots').get()?.n).toBe(2)
    expect(reader.prepare('SELECT count(*) AS n FROM usage_ledger').get()?.n).toBe(1)
  } finally { reader.close() }
  db.deleteEvents('old')
  db.saveAvailability({})
  db.saveAnalystSpend({until:500,usd:.75})
  db.saveJobs([{...root,title:'已更名',strategy:undefined}])
  const restarted = reopen()
  expect(restarted.readEvents('old')).toEqual([])
  expect(restarted.readEventLines('old')).toEqual([])
  expect(restarted.readAvailability()).toEqual({})
  expect(restarted.readAnalystSpend()).toEqual({until:500,usd:.75})
  expect(restarted.loadJobs()[0]).toEqual({...root,title:'已更名',strategy:undefined})
  expect(restarted.loadJobs()[1]).toEqual(child)
  expect(readFileSync(join(dir,'jobs.json'),'utf8')).toBe(originalJobs)
  expect(readFileSync(eventFile,'utf8')).toBe(lines.join('\n'))
})

it('rolls back a late import failure, then safely retries exactly once', () => {
  const before = job('recover')
  writeFileSync(join(dir,'jobs.json'),JSON.stringify([before]))
  mkdirSync(join(dir,'events'))
  writeFileSync(join(dir,'events','recover.jsonl'), JSON.stringify(text('recover','imported')))
  writeFileSync(join(dir,'availability.json'),'{broken')
  expect(() => new BatonDatabase(dir)).toThrow('availability.json')
  const raw = new DatabaseSync(join(dir,DATABASE_FILE))
  try {
    expect(raw.prepare('PRAGMA user_version').get()?.user_version).toBe(0)
    expect(raw.prepare("SELECT name FROM sqlite_schema WHERE name='jobs'").get()).toBeUndefined()
  } finally { raw.close() }
  writeFileSync(join(dir,'availability.json'),'{}')
  expect(reopen().loadJobs()).toEqual([before])
  expect(reopen().eventCount('recover')).toBe(1)
})

it('rejects a newer schema without importing or changing legacy records', () => {
  writeFileSync(join(dir,'jobs.json'),'[]')
  const future = new DatabaseSync(join(dir,DATABASE_FILE))
  try { future.exec('PRAGMA user_version = 99') } finally { future.close() }
  expect(() => new BatonDatabase(dir)).toThrow('99')
  expect(readFileSync(join(dir,'jobs.json'),'utf8')).toBe('[]')
})

it('publishes a multi-job checkpoint and a multi-stream batch only in full; resumes folding across restart', () => {
  const db = reopen()
  db.saveJobs([job('one')])
  const cycle = {parent:{}}
  cycle.parent = cycle
  expect(() => db.saveJobs([job('one',{title:'partial'}),{...job('two'),...cycle}])).toThrow()
  expect(db.loadJobs()).toEqual([job('one')])
  db.appendEvents([text('s','executor'),text('t','unrelated')])
  const bad = {...text('s','bad'), ...cycle}
  expect(() => db.appendEvents([text('t','partial'),bad])).toThrow()
  const restarted = reopen()
  expect(restarted.readEvents('t')).toEqual([text('t','unrelated')])
  const completion: TaskEvent = { taskId:'s',sequence:1,ts:150,event:{kind:'phase',text:'✓ 已接受'} }
  restarted.appendEvents([completion])
  expect(restarted.readStreamSummary('s')).toEqual(summarizeStream([text('s','executor'),completion]))
  expect(restarted.eventCount('s')).toBe(2)
})

it('preserves budget summation order and the finished-job boundary, and replaces the old charge on save', () => {
  const now = +new Date(2026,5,4,12)
  const day = new Date(now).setHours(0,0,0,0)
  const charge = (id:string, usd:number, createdAt:number) => job(id,{planRef:{agent:'claude',model:'a'},
    createdAt,planStartedAt:now,planUsage:{costUsd:usd}})
  const first = charge('big',1e16,day), second = charge('small-a',1,day+1), third = charge('small-b',1,day+1)
  const db = reopen()
  db.saveJobs([first,second,third,{...charge('old',500,day),finishedAt:day-1}])
  expect(db.todayAnthropicCost(now)).toBe(1+1+1e16)
  db.saveJobs([{...first,deletedAt:now,planUsage:{costUsd:.25}}])
  expect(reopen().todayAnthropicCost(now)).toBe(2.25)
  expect(store!.todayAnthropicCost(day-1)).toBe(0)
})

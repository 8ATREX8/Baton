import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { StringDecoder } from 'node:string_decoder'
import { StreamSummaryBuilder } from '../../shared/streamSummary'
import type { AgentAvailability, AgentId, DailyUsage, JobInfo, TaskEvent } from '../../shared/types'
import { addUsage } from '../core/dailyUsage'
import { calls, callTime, providerOf } from '../core/stats'

export const DATABASE_FILE = 'baton.sqlite'
const snapshotFields = ['strategy', 'roleAuthorization', 'capabilityRoutes', 'connectionSnapshot'] as const
type AnalystSpend = { until:number; usd:number }
type AvailabilityRows = Partial<Record<AgentId, AgentAvailability & { owner?: string }>>

const schema = `
  CREATE TABLE jobs(position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
    finished_at INTEGER, body TEXT NOT NULL, usage_hash TEXT NOT NULL);
  CREATE TABLE snapshots(hash TEXT PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE job_snapshots(job_id TEXT NOT NULL REFERENCES jobs(id), field TEXT NOT NULL,
    hash TEXT NOT NULL REFERENCES snapshots(hash), PRIMARY KEY(job_id, field)) WITHOUT ROWID;
  CREATE INDEX snapshot_users ON job_snapshots(hash);
  CREATE TABLE usage_ledger(job_id TEXT NOT NULL REFERENCES jobs(id), position INTEGER NOT NULL,
    role TEXT NOT NULL, provider TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL, at INTEGER NOT NULL,
    cost_usd REAL, usage TEXT NOT NULL, PRIMARY KEY(job_id, position)) WITHOUT ROWID;
  CREATE INDEX usage_by_provider_date ON usage_ledger(provider,at) WHERE cost_usd IS NOT NULL;
  CREATE TABLE stream_meta(id TEXT PRIMARY KEY, line_count INTEGER NOT NULL, event_count INTEGER NOT NULL, fold TEXT NOT NULL);
  CREATE TABLE events(stream TEXT NOT NULL REFERENCES stream_meta(id) ON DELETE CASCADE, position INTEGER NOT NULL,
    line TEXT NOT NULL, valid INTEGER NOT NULL, PRIMARY KEY(stream, position)) WITHOUT ROWID;
  CREATE TABLE availability(id TEXT PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE analyst_spend(id INTEGER PRIMARY KEY CHECK(id = 1), body TEXT NOT NULL);
`

// Missing legacy files mean an empty store. A permissions or I/O error must roll back the import.
function optionalFile<T>(read: () => T): T | undefined {
  try { return read() }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function legacyJson<T>(dir: string, name: string): T | undefined {
  const contents = optionalFile(() => readFileSync(join(dir, name), 'utf8'))
  if (contents === undefined) return
  try { return JSON.parse(contents) as T }
  catch (error) { throw new Error(`无法解析旧记录 ${name}`, { cause:error }) }
}

/** Retain physical line numbers (including internal blank lines), bounded by one record plus one chunk. */
function* legacyLines(path: string) {
  const fd = openSync(path, 'r')
  const buffer = Buffer.alloc(64 * 1024)
  const decoder = new StringDecoder('utf8')
  let remainder = ''
  try {
    for (let bytes; (bytes = readSync(fd, buffer)) > 0;) {
      const lines = (remainder + decoder.write(buffer.subarray(0, bytes))).split('\n')
      remainder = lines.pop()!
      yield* lines
    }
    remainder += decoder.end()
    if (remainder) yield remainder
  } finally { closeSync(fd) }
}

/** Synchronous SQLite operations belong on the one storage worker. No legacy source is modified. */
export class BatonDatabase {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()
  private dailyCost?: { from:number; to:number; version:number; total:number }

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive:true })
    this.db = new DatabaseSync(join(dataDir, DATABASE_FILE))
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON')
      this.version()
      const mode = this.db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode
      if (mode !== 'wal') throw new Error('无法启用 SQLite WAL')
      this.db.exec('PRAGMA synchronous = FULL')
      this.transaction(() => {
        if (this.version() !== 1) {
          this.db.exec(schema)
          this.importLegacy(dataDir)
          this.db.exec('PRAGMA user_version = 1')
        }
        // Additive, no change to the job format. One rolling counter per connection, independent of job deletion.
        this.db.exec('CREATE TABLE IF NOT EXISTS connection_day(agent TEXT PRIMARY KEY, until INTEGER NOT NULL, body TEXT NOT NULL)')
        this.db.exec('CREATE TABLE IF NOT EXISTS data_migrations(name TEXT PRIMARY KEY)')
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private version() {
    const info = this.db.prepare(`SELECT user_version, EXISTS(
      SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'
    ) AS occupied FROM pragma_user_version`).get()!
    const version = info.user_version
    if (version === 1) return version
    if (version !== 0) throw new Error(`不支持此 Baton 数据库版本 ${version}`)
    if (info.occupied) throw new Error('未识别的 Baton 数据库，无法导入旧记录')
    return version
  }

  private statement(sql: string) {
    let statement = this.statements.get(sql)
    if (!statement) {
      statement = this.db.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  private transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try { fn(); this.db.exec('COMMIT') }
    catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error }
  }

  private importLegacy(dir: string) {
    const jobs = legacyJson<JobInfo[]>(dir, 'jobs.json')
    if (jobs !== undefined) {
      if (!Array.isArray(jobs)) throw new Error('旧记录 jobs.json 应是作业列表')
      const seen = new Set<string>()
      for (const job of jobs) {
        if (!job || typeof job.id !== 'string' || !job.id || seen.has(job.id))
          throw new Error('旧记录 jobs.json 含重复或缺少标识的作业')
        seen.add(job.id)
        this.writeJob(job)
      }
    }
    const files = optionalFile(() => readdirSync(join(dir, 'events'), { withFileTypes:true })) ?? []
    for (const file of files) {
      if (!file.name.endsWith('.jsonl')) continue
      const id = file.name.slice(0, -'.jsonl'.length)
      const state = this.streamState(id)
      for (const line of legacyLines(join(dir, 'events', file.name))) {
        let valid = false
        try {
          const event = JSON.parse(line) as TaskEvent
          if (typeof event?.event?.kind === 'string' && typeof event.ts === 'number') {
            state.fold.append(event, state.events)
            valid = true
          }
        } catch { /* Preserve a torn/invalid record verbatim for the diagnostic report. */ }
        this.insertLine(id, state.lines++, line, valid)
        if (valid) state.events++
      }
      this.finishStream(id, state)
    }
    const rows = legacyJson<Record<string, AgentAvailability>>(dir, 'availability.json')
    if (rows !== undefined) {
      if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw new Error('旧记录 availability.json 应是连接状态表')
      this.replaceAvailability(rows)
    }
    const spend = legacyJson<AnalystSpend>(dir, 'benchmark-analyst-spend.json')
    if (spend !== undefined) {
      if (!Number.isFinite(spend?.until) || !Number.isFinite(spend?.usd)) throw new Error('旧记录 benchmark-analyst-spend.json 金额或时间无效')
      this.saveAnalystSpend(spend)
    }
  }

  loadJobs(): JobInfo[] {
    // One read transaction keeps the bodies and their content-addressed snapshots on the same revision.
    this.db.exec('BEGIN')
    try {
      const jobs = new Map<string, JobInfo>()
      for (const row of this.statement('SELECT id, body FROM jobs ORDER BY position').iterate())
        jobs.set(String(row.id), JSON.parse(String(row.body)))
      for (const row of this.statement('SELECT job_id,field,body FROM job_snapshots JOIN snapshots USING(hash)').iterate())
        Object.assign(jobs.get(String(row.job_id))!, { [String(row.field)]:JSON.parse(String(row.body)) })
      this.db.exec('COMMIT')
      return [...jobs.values()]
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  saveJobs(jobs: JobInfo[]) { this.transaction(() => { for (const job of jobs) this.writeJob(job) }) }

  private writeJob(job: JobInfo) {
    const body = { ...job }
    for (const field of snapshotFields) delete body[field]
    const ledger = [...calls(job)].flatMap((call,i) => call.usage ? [[i, call.role, providerOf(job,call.ref),
      call.ref.agent, call.ref.model, callTime(call), call.usage.costUsd ?? null, JSON.stringify(call.usage)]] : [])
    const usageHash = createHash('sha256').update(JSON.stringify(ledger)).digest('hex')
    const prior = this.statement('SELECT created_at,finished_at,usage_hash FROM jobs WHERE id=?').get(job.id)
    this.statement(`INSERT INTO jobs(id,created_at,finished_at,body,usage_hash) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      created_at=excluded.created_at,finished_at=excluded.finished_at,body=excluded.body,usage_hash=excluded.usage_hash`)
      .run(job.id, job.createdAt, job.finishedAt ?? null, JSON.stringify(body), usageHash)
    const previous = this.statement('SELECT field,hash FROM job_snapshots WHERE job_id=?').all(job.id)
    for (const field of snapshotFields) {
      const value = job[field]
      const old = previous.find(row => row.field === field)?.hash
      const json = JSON.stringify(value)
      const hash = json === undefined ? undefined : createHash('sha256').update(json).digest('hex')
      if (hash === old) continue
      if (hash !== undefined) {
        this.statement('INSERT OR IGNORE INTO snapshots(hash,body) VALUES(?,?)').run(hash, json)
        this.statement('INSERT OR REPLACE INTO job_snapshots(job_id,field,hash) VALUES(?,?,?)').run(job.id, field, hash)
      } else this.statement('DELETE FROM job_snapshots WHERE job_id=? AND field=?').run(job.id, field)
      if (old !== undefined)
        this.statement('DELETE FROM snapshots WHERE hash=? AND NOT EXISTS (SELECT 1 FROM job_snapshots WHERE hash=?)').run(old,old)
    }
    if (prior?.usage_hash !== usageHash) {
      this.dailyCost = undefined
      this.statement('DELETE FROM usage_ledger WHERE job_id=?').run(job.id)
      for (const row of ledger) {
        this.statement('INSERT INTO usage_ledger(job_id,position,role,provider,agent,model,at,cost_usd,usage) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(job.id, ...row)
      }
    } else if (ledger.length && (prior.created_at !== job.createdAt || prior.finished_at !== (job.finishedAt ?? null))) {
      this.dailyCost = undefined
    }
  }

  readConnectionDay(now: number, until: number): Map<string, DailyUsage> {
    const totals = new Map<string, DailyUsage>()
    for (const row of this.statement('SELECT agent,body FROM connection_day WHERE until=?').iterate(until))
      totals.set(String(row.agent), JSON.parse(String(row.body)))
    // Seed once on upgrade, even on an empty day. The ledger dates a multi-request chat by its
    // completion, while the meter dates each receipt separately. Never replay it after midnight.
    if (!this.statement("SELECT 1 FROM data_migrations WHERE name='connection_day'").get()) {
      this.transaction(() => {
        const marker = this.statement("INSERT OR IGNORE INTO data_migrations(name) VALUES('connection_day')").run()
        if (!marker.changes || this.statement('SELECT 1 FROM connection_day LIMIT 1').get()) return
        const from = new Date(now).setHours(0, 0, 0, 0)
        const historical = this.statement('SELECT agent,usage FROM usage_ledger WHERE at>=? AND at<?').iterate(from, until)
        for (const row of historical) {
          const id = String(row.agent)
          const usage = JSON.parse(String(row.usage))
          if (usage.costUsd == null && usage.inputTokens == null && usage.outputTokens == null && !usage.incompleteCost) continue
          totals.set(id, addUsage(totals.get(id), usage))
        }
        for (const [id, usage] of totals) this.saveConnectionDay(id, until, usage)
      })
    }
    return totals
  }

  saveConnectionDay(agent: string, until: number, usage: DailyUsage) {
    this.statement('INSERT OR REPLACE INTO connection_day(agent,until,body) VALUES(?,?,?)').run(agent, until, JSON.stringify(usage))
  }

  todayAnthropicCost(now: number): number {
    const version = Number(this.statement('PRAGMA data_version').get()?.data_version)
    const cached = this.dailyCost
    if (cached && now >= cached.from && now < cached.to && cached.version === version) return cached.total
    const day = new Date(now)
    const from = day.setHours(0,0,0,0)
    const to = day.setDate(day.getDate()+1)
    const charges = this.statement(`SELECT u.cost_usd FROM usage_ledger u JOIN jobs j ON j.id=u.job_id
      WHERE u.provider='anthropic' AND u.at>=? AND u.at<? AND u.cost_usd IS NOT NULL
        AND (j.finished_at IS NULL OR j.finished_at>=?)
      ORDER BY j.created_at DESC, j.position, u.position`).iterate(from,to,from)
    // Match the established job/individual-call addition order, including at a floating-point budget boundary.
    let total = 0
    for (const row of charges) total += Number(row.cost_usd)
    this.dailyCost = {from,to,version,total}
    return total
  }

  readEvents(id: string): TaskEvent[] {
    return this.statement('SELECT line FROM events WHERE stream=? AND valid=1 ORDER BY position').all(id)
      .map(row => JSON.parse(String(row.line)))
  }

  readEventLines(id: string): string[] {
    return this.statement('SELECT line FROM events WHERE stream=? ORDER BY position').all(id).map(row => String(row.line))
  }

  eventCount(id: string): number {
    return Number(this.statement('SELECT event_count FROM stream_meta WHERE id=?').get(id)?.event_count ?? 0)
  }

  readStreamSummary(id: string) {
    const row = this.statement('SELECT fold FROM stream_meta WHERE id=?').get(id)
    return new StreamSummaryBuilder(row ? JSON.parse(String(row.fold)) : undefined).result
  }

  private streamState(id: string) {
    const row = this.statement('SELECT line_count,event_count,fold FROM stream_meta WHERE id=?').get(id)
    const fold = new StreamSummaryBuilder(row && JSON.parse(String(row.fold)))
    if (!row) this.statement('INSERT INTO stream_meta(id,line_count,event_count,fold) VALUES(?,0,0,?)')
      .run(id, JSON.stringify(fold.snapshot()))
    return { lines:Number(row?.line_count ?? 0), events:Number(row?.event_count ?? 0), fold }
  }

  private finishStream(id: string, state: ReturnType<BatonDatabase['streamState']>) {
    this.statement('UPDATE stream_meta SET line_count=?,event_count=?,fold=? WHERE id=?')
      .run(state.lines, state.events, JSON.stringify(state.fold.snapshot()), id)
  }

  private insertLine(id: string, position: number, line: string, valid: boolean) {
    this.statement('INSERT INTO events(stream,position,line,valid) VALUES(?,?,?,?)').run(id,position,line,Number(valid))
  }

  appendEvents(events: TaskEvent[]) {
    this.transaction(() => {
      const streams = new Map<string, ReturnType<BatonDatabase['streamState']>>()
      for (const e of events) {
        let state = streams.get(e.taskId)
        if (!state) { state = this.streamState(e.taskId); streams.set(e.taskId, state) }
        this.insertLine(e.taskId, state.lines++, JSON.stringify(e), true)
        state.fold.append(e, state.events++)
      }
      for (const [id, state] of streams) this.finishStream(id, state)
    })
  }

  deleteEvents(id: string) { this.statement('DELETE FROM stream_meta WHERE id=?').run(id) }

  readAvailability(): AvailabilityRows {
    return Object.fromEntries(this.statement('SELECT id,body FROM availability').all().map(row => [row.id, JSON.parse(String(row.body))]))
  }

  private replaceAvailability(rows: AvailabilityRows) {
    this.db.exec('DELETE FROM availability')
    for (const [id, row] of Object.entries(rows)) if (row !== undefined)
      this.statement('INSERT INTO availability(id,body) VALUES(?,?)').run(id,JSON.stringify(row))
  }

  saveAvailability(rows: AvailabilityRows) { this.transaction(() => this.replaceAvailability(rows)) }

  readAnalystSpend(): AnalystSpend | undefined {
    const row = this.statement('SELECT body FROM analyst_spend WHERE id=1').get()
    return row && JSON.parse(String(row.body))
  }

  saveAnalystSpend(row: AnalystSpend) {
    this.statement('INSERT OR REPLACE INTO analyst_spend(id,body) VALUES(1,?)').run(JSON.stringify(row))
  }

  close() { this.db.close() }
}

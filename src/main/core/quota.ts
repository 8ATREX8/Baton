import { createHash } from 'node:crypto'
import type { AgentAvailability, AgentEvent, AgentId, DailyUsage, ModelConnection, Settings, Usage } from '../../shared/types'
import { avoidsOverage, budgetReason, canUseConnection } from '../../shared/connectionBudget'
import { addUsage, nextMidnight } from './dailyUsage'
import { classifyFailure, ModelError, type ModelFailure } from './agents/failure'
import { getDriver } from './agents/registry'
import { ClaudeLogin } from './claudeLogin'
import { BatonDatabase } from '../storage/database'

const hour = 3_600_000
type Limit = Extract<AgentEvent, {kind: 'limit'}>
type Connection = Pick<ModelConnection, 'id' | 'provider' | 'executable' | 'args' | 'baseUrl'> & { protocol?: string; credentialRevision?: string }

/** Plan quota a CLI reports on request (see agents/index.ts). The store only asks; which CLIs can answer is the adapters' business. */
export interface QuotaSource {
  supports(connection: Connection): boolean
  read(connection: Connection, signal: AbortSignal): Promise<Limit | undefined>
}
type Owner = { fingerprint:string; abort:AbortController; startedAt?:number; pending?:Promise<void>; readState?:AgentAvailability['quotaRead'] }
type Saved = AgentAvailability & { owner?:string; throttle?: {until:number; reason:string} }
type QuotaDatabase = Pick<BatonDatabase, 'readAvailability' | 'saveAvailability' | 'readAnalystSpend' | 'saveAnalystSpend'>
  & Partial<Pick<BatonDatabase, 'readConnectionDay' | 'saveConnectionDay'>>
// CLI arguments can select a private profile. Persist only the digest of the configuration that produced a reading.
const ownerOf = (c: Connection) => createHash('sha256').update(JSON.stringify([
  c.provider, c.protocol, c.executable, c.args ?? [], c.baseUrl, c.credentialRevision
])).digest('hex')
const quotaInterval = 60_000

// A full subscription window is a precaution, not proof of paid billing. Antigravity
// has multiple independent pools, so one depleted group cannot disable all the others.
function exhaustedUntil(protocol: string | undefined, now: number, windows: Limit['windows'] = []) {
  if (protocol !== 'codex-cli' && protocol !== 'antigravity-cli') return
  const groups = new Map<string, number>()
  for (const window of windows) {
    const group = window.scope ?? ''
    const until = window.utilization === 1 && window.resetsAt && window.resetsAt > now ? window.resetsAt : 0
    groups.set(group, Math.max(groups.get(group) ?? 0, until))
  }
  if (groups.size && [...groups.values()].every(Boolean)) return Math.min(...groups.values())
}

// Project an instant onto the CLI's wall clock, including any local DST offset.
function wallTime(instant: number, format: Intl.DateTimeFormat) {
  const fields = Object.fromEntries(format.formatToParts(instant).map(p => [p.type, Number(p.value)]))
  return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute)
}

function resetTime(message: string, now: number): number | undefined {
  const epoch = /reset[_ -]?at["']?\s*[:=]\s*(\d{10,13})\b/i.exec(message)
  if (epoch) return Number(epoch[1]) * (epoch[1].length === 10 ? 1000 : 1)
  const iso = /\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?/i.exec(message)
  if (iso && Number.isFinite(Date.parse(iso[0]))) return Date.parse(iso[0])
  const calendar = /(?:try again at|resets? at)\s+([a-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(\d{1,2}:\d\d\s*(?:am|pm)?)/i.exec(message)
  if (calendar) {
    const parsed = Date.parse(calendar[1] + ' ' + calendar[2] + ', ' + calendar[3] + ' ' + calendar[4])
    if (Number.isFinite(parsed)) return parsed
  }
  const relative = /(?:retry[- ]after|(?:try again|retry|resets?) in)\s*:?\s*((?:\d+\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)/i.exec(message)
  if (relative) {
    let delta = 0
    for (const [, amount, unit] of relative[1].toLowerCase().matchAll(/(\d+)\s*([hms])[a-z]*/g)) {
      delta += Number(amount) * (unit === 'h' ? hour : unit === 'm' ? 60_000 : 1000)
    }
    return now + delta
  }
  const retryAfter = /retry-after:\s*(\d+)\b/i.exec(message)
  if (retryAfter) return now + Number(retryAfter[1]) * 1000
  const clock = /(?:resets?(?: at)?|try again at|until)\s+(\d{1,2}):(\d\d)\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(message)
  if (!clock) return
  const h = Number(clock[1]), m = Number(clock[2])
  if (m > 59 || (clock[3] ? h < 1 || h > 12 : h > 23)) return
  try {
    const format = new Intl.DateTimeFormat('en-GB', { timeZone: clock[4], hourCycle: 'h23', year: 'numeric',
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    const localNow = wallTime(now, format)
    const desired = new Date(localNow)
    const hh = clock[3] ? h % 12 + (clock[3].toLowerCase() === 'pm' ? 12 : 0) : h
    desired.setUTCHours(hh, m, 0, 0)
    if (+desired <= localNow) desired.setUTCDate(desired.getUTCDate() + 1)
    let absolute = Math.floor(now / 60_000) * 60_000 + (+desired - localNow)
    absolute += +desired - wallTime(absolute, format)
    return absolute
  } catch { return undefined } // Unknown time zone: use the normal one-hour fallback.
}

function retryAfterTime(value: string | undefined, now: number): number | undefined {
  if (!value) return
  const text = value.trim()
  const until = /^\d+$/.test(text) ? now + Number(text) * 1000 :
    /^[a-z]{3,}, /i.test(text) ? Date.parse(text) : NaN
  return Number.isFinite(new Date(until).getTime()) ? Math.max(now, until) : undefined
}

export function detectQuota(agent: AgentId, error: string | ModelFailure, now = Date.now()): AgentAvailability | undefined {
  const failure = typeof error === 'string' ? classifyFailure(error) : error
  if (failure.kind === 'rate-limit') return {agent, state:'rate-limited', reason:'请求限流 · ' + failure.message,
    until:retryAfterTime(failure.retryAfter, now) ?? now + 30_000}
  if (failure.kind !== 'quota') return
  const message = failure.message
  return { agent, state: 'blocked', reason: message, until: resetTime(message, now) ?? now + hour }
}

export class AvailabilityStore {
  private readonly database: QuotaDatabase
  private owned?: BatonDatabase
  private saved: Partial<Record<AgentId, Saved>>
  private analystSpend?: { until:number; usd:number }
  private day?: { until: number; rows: Map<string, DailyUsage> }
  private previous = ''
  private timer?: ReturnType<typeof setTimeout>
  private wakeAt?: number
  private readonly owners = new Map<string, Owner>()
  readonly claudeLogin: ClaudeLogin

  constructor(dataDir: string, private settings: () => Settings, private jobCost: (now: number) => number,
    private changed?: (rows: AgentAvailability[]) => void, private now = Date.now,
    private connections = (): Connection[] => [{id:'claude',provider:'anthropic',protocol:'claude-cli'}, {id:'codex',provider:'openai',protocol:'codex-cli'}],
    private quota?: QuotaSource, database?: QuotaDatabase) {
    this.claudeLogin = new ClaudeLogin(dataDir, () => this.refresh())
    this.database = database ?? (this.owned = new BatonDatabase(dataDir))
    this.analystSpend = this.database.readAnalystSpend()
    this.saved = this.database.readAvailability()
    this.syncOwners()
  }

  private syncOwners() {
    const connections = this.connections()
    const active = new Set(connections.map(c => c.id))
    for (const [id, owner] of this.owners) if (!active.has(id)) {
      owner.abort.abort()
      this.owners.delete(id)
    }
    for (const c of connections) {
      const fingerprint = ownerOf(c), prior = this.owners.get(c.id)
      if (prior?.fingerprint === fingerprint) continue
      prior?.abort.abort()
      this.owners.set(c.id, { fingerprint, abort:new AbortController() })
    }
    let changed = false
    for (const [id, row] of Object.entries(this.saved)) {
      const owner = this.owners.get(id)
      if (owner && row?.owner === owner.fingerprint) continue
      const c = connections.find(c => c.id === id)
      // Older releases did not bind saved percentages to a login. Keep an active protection for a stock CLI until its reset.
      const driver = getDriver(c?.protocol)
      const stock = driver?.native === id && driver.capabilities.legacyProvider === c?.provider
      if (row && !row.owner && owner && stock && !c?.executable && !c?.args?.length &&
          (row.state === 'blocked' || row.state === 'overage') && (row.until ?? 0) > this.now()) {
        this.saved[id] = { ...row, windows:undefined, owner:owner.fingerprint }
      } else delete this.saved[id]
      changed = true
    }
    if (changed) this.write()
    return connections
  }

  /** Identify an in-flight model call even if its connection is deleted and later recreated with the same settings. */
  captureOwner(agent: AgentId) {
    this.syncOwners()
    return this.owners.get(agent) ?? null
  }

  observe(e: Limit, expected?: Owner | null): boolean {
    const owner = this.captureOwner(e.agent)
    if (!owner || (expected !== undefined && expected !== owner)) return false
    if (e.status === undefined && !e.overage) {
      this.observeWindows(e.agent, e.windows, owner)
      return true
    }
    const state = e.overage ? 'overage' : e.status === 'allowed' ? 'ok' : 'blocked'
    // A verdict can arrive without measurements, e.g. Claude ending an attempt with only an overage notice.
    this.saved[e.agent] = { agent:e.agent, owner:owner.fingerprint, state, throttle:this.saved[e.agent]?.throttle, windows:e.windows.length ? e.windows : this.saved[e.agent]?.windows,
      reason: state === 'overage' ? '正在使用付费额度' : state === 'blocked' ? '额度已用尽' : undefined,
      until: state === 'ok' ? undefined : e.resetsAt ?? this.now() + hour }
    this.persist()
    return true
  }

  // A report without a verdict says nothing about availability: a block recorded from a real failure stays.
  // No windows means unknown, which is stored as absent rather than as an empty reading.
  private observeWindows(agent: AgentId, reported: Limit['windows'], owner: Owner) {
    const windows = reported.length ? reported : undefined
    const prior = this.saved[agent]
    if (JSON.stringify(prior?.windows) === JSON.stringify(windows)) return
    const entry: AgentAvailability = prior ?? { agent, state: 'ok' }
    this.saved[agent] = { ...entry, windows, owner:owner.fingerprint }
    this.persist()
  }

  /** Refresh the plan windows of every connection whose CLI can report them on request. Never rejects. A failed read
   *  keeps what is known; an answer with no windows makes it unknown. Automatic reads are throttled per connection. */
  readQuotas(force = false): Promise<void> {
    const rows = this.syncOwners()
    const source = this.quota
    if (!source) return Promise.resolve()
    const supported = rows.filter(c => source.supports(c))
    return Promise.all(supported.map(c => this.readOne(c, this.owners.get(c.id)!, source, force))).then(() => {})
  }

  private readOne(c: Connection, owner: Owner, source: QuotaSource, force: boolean): Promise<void> {
    if (owner.pending) return owner.pending
    if (!force && owner.startedAt !== undefined && this.now() - owner.startedAt < quotaInterval) return Promise.resolve()
    owner.startedAt = this.now()
    owner.readState = 'loading'
    owner.pending = source.read(c, owner.abort.signal).then(report => {
      if (owner.abort.signal.aborted) return
      owner.readState = report?.windows.length ? undefined : 'empty'
      if (report) this.observe({ ...report, agent:c.id }, owner)
    }, () => { owner.readState = 'failed' }).finally(() => {
      owner.pending = undefined
      if (!owner.abort.signal.aborted) this.refresh()
    })
    this.refresh()
    return owner.pending
  }

  /** Drop what was read for a connection that was deleted or whose CLI was replaced, and stop any read in flight. */
  forgetQuota(id: string, preserveActiveBlock = false) {
    this.owners.get(id)?.abort.abort()
    this.owners.delete(id)
    const row = this.saved[id]
    if (!row) return
    if (preserveActiveBlock && (row.state === 'overage' || row.state === 'blocked') && (row.until ?? 0) > this.now()) {
      this.saved[id] = { ...row, windows:undefined }
    } else delete this.saved[id]
    this.persist()
  }

  /** Stop every read in flight, e.g. on quit, so no CLI process is left behind. */
  closeQuotaReads() {
    for (const owner of this.owners.values()) owner.abort.abort()
    this.owners.clear()
  }

  observeError(agent: AgentId, error: string | ModelFailure, expected?: Owner | null): boolean {
    const owner = this.captureOwner(agent)
    if (!owner || (expected !== undefined && expected !== owner)) return false
    const failure = typeof error === 'string' ? classifyFailure(error) : error
    // A local preflight refusal must not turn into an extra hour-long provider block.
    if (failure.kind === 'quota' && this.unavailable(agent)?.reason === failure.message) return true
    if (failure.kind === 'auth' && failure.requiresCliLogin) {
      const connection = this.connections().find(c => c.id === agent)
      if (connection) this.claudeLogin.requireLogin(connection)
      return false
    }
    const now = this.now()
    const detected = detectQuota(agent, failure, now)
    if (!detected) return false
    const prior = this.saved[agent]
    if (detected.state === 'rate-limited') {
      const until = detected.until!
      if (until > now && until > (prior?.throttle?.until ?? 0)) {
        this.saved[agent] = { ...(prior ?? {agent, state:'ok'}), owner:owner.fingerprint,
          throttle:{until, reason:detected.reason!} }
        this.persist()
      }
      return true
    }
    // The same CLI may follow a precise limit event with a generic exhausted-quota error.
    if (prior?.state === 'blocked' && (prior.until ?? 0) > now && resetTime(failure.message, now) === undefined) return true
    this.saved[agent] = { ...detected, owner:owner.fingerprint, windows:prior?.windows, throttle:prior?.throttle }
    this.persist()
    return true
  }

  clearBlock(agent: AgentId) {
    const connection = this.connections().find(c => c.id === agent)
    if (connection && this.claudeLogin.row(connection)) return this.list()
    const prior = this.saved[agent]
    if (prior?.throttle && this.unavailable(agent)?.state === 'rate-limited') delete prior.throttle
    else if (prior?.windows?.length) this.saved[agent] = { agent, state:'ok', owner:prior.owner, windows:prior.windows }
    else delete this.saved[agent]
    this.persist()
    return this.list()
  }

  private write() {
    this.database.saveAvailability(this.saved)
  }

  private persist() {
    this.write()
    this.refresh()
  }

  recordAnalystCost(provider: string, usd?: number) {
    if (provider !== 'anthropic' || !usd || !Number.isFinite(usd) || usd <= 0) return
    const until = nextMidnight(this.now())
    const prior = this.analystSpend?.until === until ? this.analystSpend.usd : 0
    const next = { until, usd:prior + usd }
    this.database.saveAnalystSpend(next)
    this.analystSpend = next
    this.refresh()
  }

  private currentDay(now: number) {
    const until = nextMidnight(now)
    if (this.day?.until !== until) {
      this.day = { until, rows: this.database.readConnectionDay?.(now, until) ?? new Map() }
    }
    return this.day
  }

  /** Kept outside job snapshots: deleting a chat, resuming, or clearing a throttle cannot refund usage. */
  budgetFor(agent: AgentId) {
    const owner = this.captureOwner(agent)
    return {
      check: () => {
        if (!owner || owner !== this.captureOwner(agent)) {
          throw new ModelError('launch', '连接已变更，请使用当前连接重新发送')
        }
        const block = this.unavailable(agent)
        if (block) throw new ModelError('quota', block.reason ?? '连接不可用')
      },
      record: (usage: Usage, estimated = false) => {
        // Login-specific quota expires on rotation, but already incurred spending belongs to the connection ID.
        const { until, rows } = this.currentDay(this.now())
        const next = addUsage(rows.get(agent), usage, estimated)
        rows.set(agent, next)
        this.database.saveConnectionDay?.(agent, until, next)
        this.refresh()
      }
    }
  }

  list(): AgentAvailability[] {
    const now = this.now()
    const connections = this.syncOwners()
    const settings = this.settings()
    const day = this.currentDay(now)
    const today = connections.some(c => c.provider === 'anthropic') ? this.jobCost(now) + (this.analystSpend?.until === nextMidnight(now) ? this.analystSpend.usd : 0) : 0
    const rows = connections.map((connection): AgentAvailability => {
      const { id:agent, provider } = connection
      const entry = this.saved[agent]
      const windows = entry?.windows?.filter(w => w.resetsAt === undefined || w.resetsAt > now)
      const row: AgentAvailability = entry && (entry.until ?? 0) > now
        ? { agent, state:entry.state, reason:entry.reason, until:entry.until, windows } : { agent, state:'ok', windows }
      const throttle = entry?.throttle
      const avoid = avoidsOverage(settings, agent, connection.protocol)
      if (row.state === 'overage') row.allowOverage = !avoid
      const exhausted = avoid && row.state === 'ok' && exhaustedUntil(connection.protocol, now, entry?.windows)
      if (exhausted) Object.assign(row, {state: 'blocked', until: exhausted, avoidingExhaustion: true, reason: '套餐额度已用尽，按设置自动避开'})
      if (throttle && throttle.until > now && canUseConnection(row)) {
        Object.assign(row, {state:'rate-limited', until:throttle.until, reason:throttle.reason})
      }
      const readState = this.owners.get(agent)?.readState
      if (readState) row.quotaRead = readState
      if (provider === 'anthropic') {
        row.todayCostUsd = today
        row.budgetUsd = settings.claudeDailyBudgetUsd
        if (row.budgetUsd && row.todayCostUsd >= row.budgetUsd) {
          Object.assign(row, { state: 'budget', until: nextMidnight(now), reason: '预算已用完' })
        }
      }
      const usage = day.rows.get(agent)
      const limit = settings.connectionBudgets?.[agent]
      if (usage) row.dailyUsage = usage
      if (limit) {
        row.dailyLimit = limit
        const reason = budgetReason(limit, usage)
        const paused = limit.dailyTokens === 0 || limit.dailyUsd === 0
        if (reason) Object.assign(row, {state: 'budget', until: paused ? undefined : day.until, reason})
      }
      return Object.assign(row, this.claudeLogin.row(connection))
    })
    if (this.changed) {
      const times = rows.flatMap(row => [row.until, ...(row.windows ?? []).map(w => w.resetsAt)])
      if (today || day.rows.size) times.push(day.until)
      const when = Math.min(...times.filter((t): t is number => t !== undefined && t > now))
      if (this.wakeAt !== when) {
        clearTimeout(this.timer)
        this.wakeAt = when
        if (Number.isFinite(when)) {
          this.timer = setTimeout(() => { this.wakeAt = undefined; this.refresh() }, Math.min(when - now, 2_147_483_647))
          this.timer.unref()
        }
      }
    }
    return rows
  }

  availabilitySnapshot(current = this.list()) {
    const rows = new Map(current.map(row => [row.agent, row]))
    const allowOverage = this.settings().avoidClaudeOverage === false
    return (agent: AgentId): AgentAvailability | undefined => {
      const row = rows.get(agent)
      if (!row) return { agent, state: 'blocked', reason: '连接不可用' }
      if (canUseConnection(row, allowOverage)) return
      return row
    }
  }

  unavailable(agent: AgentId): AgentAvailability | undefined {
    return this.availabilitySnapshot()(agent)
  }

  refresh() {
    const rows = this.list()
    const next = JSON.stringify(rows)
    if (this.previous === next) return
    this.previous = next
    this.changed?.(rows)
  }

  dispose() {
    clearTimeout(this.timer)
    this.wakeAt = undefined
    this.closeQuotaReads()
    this.owned?.close()
    this.owned = undefined
  }
}

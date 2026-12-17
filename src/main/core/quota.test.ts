import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentAvailability, AgentEvent, JobInfo, Settings } from '../../shared/types'
import { ConnectionRegistry } from '../connections'
import { todayClaudeCost } from './stats'
import { parseClaude } from './agents/claude'
import { detectQuota } from './quota'
import { LegacyAvailabilityStore as AvailabilityStore } from '../__fixtures__/legacyStorage'

type Limit = Extract<AgentEvent, { kind: 'limit' }>
const limits = readFileSync(new URL('./agents/__fixtures__/claude.limits.jsonl', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => parseClaude(JSON.parse(line))[0] as Limit)
const noCredits = readFileSync(new URL('./agents/__fixtures__/claude.no-credits.txt', import.meta.url), 'utf8').trim()
let dir: string
let now: number
let settings: Settings
let jobs: JobInfo[]
let store: AvailabilityStore
const changed = vi.fn()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'baton-quota-'))
  now = 1795022400000 - 3_600_000
  settings = { activeStrategyId: 'codex-first', maxParallel: 2, repos: {} }
  jobs = []
  changed.mockClear()
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now)
})

afterEach(() => {
  store.dispose()
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

it('includes reported benchmark interpreter spend in the daily budget across restarts', () => {
  settings.claudeDailyBudgetUsd = 1
  store.recordAnalystCost('openai',5)
  expect(store.unavailable('claude')).toBeUndefined()
  store.recordAnalystCost('anthropic',1.25)
  expect(store.unavailable('claude')?.state).toBe('budget')
  store.dispose()
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now)
  expect(store.unavailable('claude')?.todayCostUsd).toBe(1.25)
  now += 86400000
  expect(store.unavailable('claude')).toBeUndefined()
})

it('shares an Anthropic budget across connections, while provider errors block only the affected connection', () => {
  store.dispose()
  const connections = [{ id:'service-a',provider:'anthropic' }, { id:'service-b',provider:'anthropic' }, { id:'other',provider:'third' }]
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now, () => connections)
  const snapshot = Object.fromEntries(connections.map(c => [c.id,{name:c.id,provider:c.provider,models:{x:'X'}}]))
  jobs = connections.map(c => ({id:c.id,title:'任务',prompt:'测试',repoPath:'repo',worktreePath:'work',branch:'task',baseBranch:'main',
    mode:'manual',status:'review',createdAt:now,connectionSnapshot:snapshot,subtasks:[],
    finalReview:{ref:{agent:c.id,model:'x'},startedAt:now,verdict:'pass',summary:'通过',issues:[],usage:{costUsd:.3}}}))
  expect(store.observeError('service-a','429')).toBe(true)
  expect(store.unavailable('service-b')).toBeUndefined()
  settings.claudeDailyBudgetUsd=.5
  expect(store.unavailable('service-b')).toMatchObject({state:'budget',todayCostUsd:.6})
  expect(store.unavailable('other')).toBeUndefined()
  expect(store.unavailable('missing')).toMatchObject({state:'blocked'})
})

it('normalizes three recorded Claude windows and preserves the difference between overage and no credit', () => {
  expect(limits.map(e => [e.kind, e.status, e.overage])).toEqual([
    ['limit', 'allowed', false], ['limit', 'rejected', true], ['limit', 'rejected', false]
  ])
  expect(limits[0]).toEqual({ kind: 'limit', agent: 'claude', status: 'allowed', resetsAt: 1795022400000,
    overage: false, windows: [{ name: 'five_hour', utilization: 0.39, resetsAt: 1795022400000 },
      { name: 'seven_day', utilization: 0.18, resetsAt: 1795176000000 }] })
  expect(limits[1].windows.map(w => w.utilization)).toEqual([1, 0.22])
})

it('parses absolute, relative and local reset times including a CLI reset message', () => {
  expect(detectQuota('claude', noCredits, now)?.until).toBe(Date.parse('2026-11-18T17:20:00Z'))
  expect(detectQuota('codex', '429 Retry-After: 12', now)?.until).toBe(now + 12_000)
  expect(detectQuota('codex', 'Usage limit, try again at Nov 21st, 2026 3:09 AM.', now)?.until).toBe(+new Date(2026, 10, 21, 3, 9))
  expect(detectQuota('codex', 'usage limit, try again in 2h 10m', now)?.until).toBe(now + 7_800_000)
  expect(detectQuota('codex', 'rate_limit, resets at 2026-11-21T03:00:00Z', now)?.until).toBe(now + 30_000)
  expect(detectQuota('claude', '额度已用尽', now)?.until).toBe(now + 3_600_000)
  expect(detectQuota('codex', 'permission denied', now)).toBeUndefined()
})

it('uses a valid Retry-After date or short backoff and preserves paid quota protection across expiry', () => {
  const limit = {kind:'rate-limit' as const, status:429, message:'too many requests'}
  const when = now + 17_000
  expect(detectQuota('codex',{...limit,retryAfter:new Date(when).toUTCString()},now)?.until).toBe(when)
  for (const retryAfter of [undefined,'-1','1.5','not a date']) {
    expect(detectQuota('codex',{...limit,retryAfter},now)?.until).toBe(now+30_000)
  }
  store.observe(limits[1])
  store.observeError('claude',limit)
  expect(store.unavailable('claude')?.state).toBe('overage')
  settings.avoidClaudeOverage = false
  expect(store.unavailable('claude')?.state).toBe('rate-limited')
  store.dispose()
  store = new AvailabilityStore(dir, () => settings, () => 0, changed, () => now)
  expect(store.unavailable('claude')?.until).toBe(now+30_000)
  now += 30_000
  expect(store.unavailable('claude')).toBeUndefined()
  settings.avoidClaudeOverage = true
  expect(store.unavailable('claude')?.state).toBe('overage')
})

it('only blocks a classified quota failure and keeps a routing snapshot stable across later changes', () => {
  const previous = store.availabilitySnapshot()
  expect(store.observeError('codex', { kind: 'protocol', status: 400, message: 'unknown quota option' })).toBe(false)
  expect(store.observeError('codex', { kind: 'transport', status: 503, message: 'rate limit service offline' })).toBe(false)
  expect(store.unavailable('codex')).toBeUndefined()
  expect(store.observeError('codex', { kind: 'quota', status: 429, message: 'slow down' })).toBe(true)
  expect(previous('codex')).toBeUndefined()
  expect(store.unavailable('codex')?.state).toBe('blocked')
})

it('persists limits, notifies only on changes, and recovers automatically', () => {
  vi.useFakeTimers()
  store.observe(limits[0])
  expect(store.unavailable('claude')).toBeUndefined()
  store.observe(limits[1])
  expect(store.unavailable('claude')?.state).toBe('overage')
  settings.avoidClaudeOverage = false
  expect(store.unavailable('claude')).toBeUndefined()
  store.observe(limits[2])
  expect(store.unavailable('claude')?.state).toBe('blocked')
  store.dispose()
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now)
  expect(store.unavailable('claude')?.until).toBe(1795022400000)
  now += 30_000
  expect(store.observeError('claude', 'rate_limit')).toBe(true)
  expect(store.unavailable('claude')?.until).toBe(1795022400000)
  store.refresh()
  changed.mockClear()
  store.refresh()
  expect(changed).not.toHaveBeenCalled()
  now = 1795022400000
  vi.advanceTimersByTime(3_600_000)
  expect(changed.mock.calls.at(-1)?.[0][0].state).toBe('ok')
  expect(store.list()[0].windows?.map(w => w.name)).toEqual(['seven_day'])
  expect(store.observeError('codex', 'quota exceeded')).toBe(true)
  expect(store.unavailable('codex')?.state).toBe('blocked')
  expect(store.clearBlock('codex')[1].state).toBe('ok')
})

it('charges all six Claude roles once on the local call date and resets the daily budget at midnight', () => {
  const claude = {agent: 'claude', model: 'haiku'} as const
  const usage = {costUsd: 0.25}
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const prior = +today - 1
  jobs = [{ mode: 'auto', createdAt: prior, leader: claude, planUsage: usage, planFinishedAt: now,
    finalReview: { ref: claude, usage, finishedAt: now },
    subtasks: [{ attempts: [
      { ref: claude, startedAt: prior, execFinishedAt: now, finishedAt: now, usage, reviewUsage: usage,
        reviews: [{ ref: claude, usage, startedAt: now, finishedAt: now, pass: false }] },
      { ref: claude, startedAt: prior, execFinishedAt: prior, usage },
      { ref: {agent:'codex',model:'gpt-6-luna@low'}, startedAt: now, usage }
    ] }] },
    { mode:'consensus', createdAt: now, leader: claude, subtasks: [], consensus: {
      opinions: [{ ref: claude, usage, finishedAt: now }], synthUsage:usage, synthFinishedAt:now } }
  ] as JobInfo[]
  settings.claudeDailyBudgetUsd = 1.5
  expect(store.unavailable('claude')).toMatchObject({ todayCostUsd: 1.5, state: 'budget' })
  // Clearing a provider block does not change a configured spending cap.
  expect(store.clearBlock('claude')[0].state).toBe('budget')
  const until = store.unavailable('claude')!.until!
  expect(new Date(until).getHours()).toBe(0)
  now = until
  expect(store.list()[0]).toMatchObject({ todayCostUsd: 0, state: 'ok' })
})

// ---- plan quota that a CLI reports on request (the adapters' optional `quota` capability) ----

const reading = (used: number): Limit => ({ kind: 'limit', agent: 'ignored',
  windows: [{ name: 'five_hour', utilization: used, resetsAt: now + 3_600_000 }] })

it('lets a report without a verdict refresh the windows without lifting a recorded block, and keeps missing data unknown', () => {
  expect(store.observeError('codex', 'usage limit, try again in 2h')).toBe(true)
  const five = { name: 'five_hour', utilization: 0.4, resetsAt: now + 3_600_000 }
  store.observe({ kind: 'limit', agent: 'codex', windows: [five] })
  expect(store.unavailable('codex')).toMatchObject({ state: 'blocked', until: now + 7_200_000, windows: [five] })
  store.observe({ kind: 'limit', agent: 'codex', windows: [] })
  expect(store.unavailable('codex')?.windows).toBeUndefined()
  expect(store.list().map(row => row.windows)).toEqual([undefined, undefined])
})

it('reads each quota-capable connection on its own, files the answer under that connection, and leaves other CLIs alone', async () => {
  store.dispose()
  const connections = [
    { id: 'codex-a', provider: 'openai', protocol: 'codex-cli', executable: 'a' },
    { id: 'codex-b', provider: 'openai', protocol: 'codex-cli', executable: 'b' },
    { id: 'gpt-api', provider: 'openai', protocol: 'openai-api' },
    { id: 'wrapper', provider: 'third', protocol: 'jsonl-cli' }
  ]
  const read = vi.fn(async (c: { id: string }) => reading(c.id === 'codex-a' ? 0.1 : 0.9))
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now, () => connections,
    { supports: c => c.protocol === 'codex-cli', read })
  await store.readQuotas()
  expect(read.mock.calls.map(([c]) => c.id)).toEqual(['codex-a', 'codex-b'])
  const used = () => Object.fromEntries(store.list().map(row => [row.agent, row.windows?.map(w => w.utilization)]))
  expect(used()).toEqual({ 'codex-a': [0.1], 'codex-b': [0.9], 'gpt-api': undefined, wrapper: undefined })
  // The adapter's own `agent` ("ignored") is not trusted: the answer belongs to the connection that was asked.
  expect(Object.keys(JSON.parse(readFileSync(join(dir, 'availability.json'), 'utf8')))).toEqual(['codex-a', 'codex-b'])
  expect(changed.mock.calls.at(-1)?.[0].map((row: AgentAvailability) => row.windows?.length)).toEqual([1, 1, undefined, undefined])
  await store.readQuotas()
  expect(read).toHaveBeenCalledTimes(2) // read within the last minute: not asked again
  now += 61_000
  await store.readQuotas()
  expect(read).toHaveBeenCalledTimes(4)
  await store.readQuotas(true)
  expect(read).toHaveBeenCalledTimes(6)
})

it('shares a read in flight, and discards its answer once the program behind the connection was replaced', async () => {
  store.dispose()
  const connection = { id: 'codex', provider: 'openai', protocol: 'codex-cli', executable: 'old' }
  const asked: { signal: AbortSignal; answer: (used: number) => void }[] = []
  const read = vi.fn((_c: unknown, signal: AbortSignal) => new Promise<Limit>(resolve => {
    asked.push({ signal, answer: used => resolve(reading(used)) })
  }))
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now, () => [connection], { supports: () => true, read })
  const first = store.readQuotas()
  const joined = store.readQuotas(true)
  expect(read).toHaveBeenCalledTimes(1)
  expect(store.list()[0].quotaRead).toBe('loading')
  connection.executable = 'new' // another program may mean another login
  const second = store.readQuotas()
  expect(read).toHaveBeenCalledTimes(2)
  expect(asked[0].signal.aborted).toBe(true)
  asked[1].answer(0.5)
  asked[0].answer(0.99)
  await Promise.all([first, joined, second])
  expect(store.list()[0].windows?.map(w => w.utilization)).toEqual([0.5])
})

it('keeps known windows when the CLI cannot be asked, makes them unknown when it answers with none, and forgets a deleted connection', async () => {
  store.dispose()
  const connection = { id: 'codex', provider: 'openai', protocol: 'codex-cli' }
  let answer: () => Promise<Limit | undefined> = async () => reading(0.3)
  const read = vi.fn(() => answer())
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now, () => [connection], { supports: () => true, read })
  const used = () => store.list()[0].windows?.map(w => w.utilization)
  const again = async (next: typeof answer) => { answer = next; now += 61_000; await store.readQuotas() }
  await store.readQuotas()
  expect(used()).toEqual([0.3])
  await again(async () => { throw new Error('offline') })
  expect(used()).toEqual([0.3]) // nothing was learned, so nothing is concluded
  expect(store.list()[0].quotaRead).toBe('failed')
  await again(async () => ({ kind: 'limit', agent: 'codex', windows: [] }))
  expect(used()).toBeUndefined() // the CLI answered: it has nothing to report
  expect(store.list()[0].quotaRead).toBe('empty')
  await again(async () => reading(0.6))
  expect(used()).toEqual([0.6])
  store.forgetQuota('codex')
  expect(used()).toBeUndefined()
  expect(read).toHaveBeenCalledTimes(4)
})

it('keeps the same account’s measured windows when a streamed verdict or clearing a block changes only availability', () => {
  store.observe(limits[0])
  store.observe({ ...limits[1], windows:[] })
  expect(store.unavailable('claude')).toMatchObject({state:'overage',windows:limits[0].windows})
  expect(store.clearBlock('claude')[0]).toMatchObject({state:'ok',windows:limits[0].windows})
})

it('stops reads in flight when asked to close, and discards their answers', async () => {
  store.dispose()
  let release!: () => void
  let signal!: AbortSignal
  const read = vi.fn((_c: unknown, s: AbortSignal) => new Promise<Limit>(resolve => {
    signal = s
    release = () => resolve(reading(0.7))
  }))
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now,
    () => [{ id: 'codex', provider: 'openai', protocol: 'codex-cli' }], { supports: () => true, read })
  const pending = store.readQuotas()
  store.closeQuotaReads()
  expect(signal.aborted).toBe(true)
  release()
  await pending
  expect(store.list()[0].windows).toBeUndefined()
})

it('takes quota from a provider the store has never heard of through the same source, with no change to the store', async () => {
  store.dispose()
  const connections = [{ id: 'gemini', provider: 'google', protocol: 'gemini-cli' }]
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now, () => connections, {
    supports: c => c.protocol === 'gemini-cli',
    read: async c => ({ kind: 'limit', agent: c.id, windows: [{ name: 'daily', utilization: 0.25, resetsAt: now + 3_600_000 }] })
  })
  await store.readQuotas()
  expect(store.list()).toMatchObject([{ agent: 'gemini', state: 'ok', windows: [{ name: 'daily', utilization: 0.25 }] }])
})

it('does not carry streamed quota, blocks or late events across a change of CLI or account', async () => {
  store.dispose()
  const c = { id:'team', provider:'anthropic', protocol:'claude-cli', executable:'launcher', args:['first-private-profile'] }
  const connections = [c]
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now, () => connections)
  const original = store.captureOwner(c.id)
  store.observe({ ...limits[1], agent:c.id }, original)
  expect(store.unavailable(c.id)?.state).toBe('overage')
  expect(readFileSync(join(dir,'availability.json'),'utf8')).not.toContain('first-private-profile')
  c.args = ['next-profile']
  expect(store.list()[0]).toMatchObject({state:'ok'})
  expect(store.list()[0].windows).toBeUndefined()
  expect(store.observeError(c.id,'quota exceeded',original)).toBe(false)
  store.observe({ ...limits[2], agent:c.id },original)
  expect(store.unavailable(c.id)).toBeUndefined()
  const second = store.captureOwner(c.id)
  store.observe({ ...limits[0], agent:c.id },second)
  c.protocol = 'anthropic-api'
  await store.readQuotas()
  expect(store.list()[0].windows).toBeUndefined()
  c.protocol = 'claude-cli'
  store.observe({ ...limits[1], agent:c.id },second)
  expect(store.unavailable(c.id)).toBeUndefined()
  expect(store.list()[0].windows).toBeUndefined()
})

it('compares persisted ownership across restarts and invalidates a running request on delete and recreate', () => {
  store.dispose()
  const c = {id:'tenant',provider:'third',protocol:'jsonl-cli',executable:'first',args:['profile']}
  const connections = [c]
  const open = () => new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now, () => connections)
  store = open()
  store.observe({ ...reading(0.55), agent:c.id })
  store.dispose()
  store = open()
  expect(store.list()[0].windows?.[0].utilization).toBe(0.55)
  store.dispose()
  c.executable = 'next'
  store = open()
  expect(store.list()[0].windows).toBeUndefined()
  const beforeDelete = store.captureOwner(c.id)
  connections.pop()
  store.forgetQuota(c.id)
  connections.push(c)
  store.observe({ ...reading(0.9), agent:c.id },beforeDelete)
  expect(store.list()[0].windows).toBeUndefined()
})

it('keeps quota across display edits and invalidates a saved API block when credentials change at the same endpoint', () => {
  store.dispose()
  const encryption = {isEncryptionAvailable:()=>true,encryptString:(value:string)=>Buffer.from(value),decryptString:vi.fn(()=>{throw Error('quota must not read keys')})}
  let registry = new ConnectionRegistry(dir,encryption)
  registry.save({...registry.get('codex')!,protocol:'openai-api',baseUrl:'https://example.com/v1'},'first-test-key')
  const open = () => new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now, () => registry.quotaConnections())
  store = open()
  const original = store.captureOwner('codex')
  store.observeError('codex','429 retry-after:120',original)
  registry.save({...registry.get('codex')!,name:'renamed'})
  expect(store.captureOwner('codex')).toBe(original)
  expect(store.unavailable('codex')?.state).toBe('rate-limited')
  store.dispose()
  registry.save(registry.get('codex')!,'second-test-key')
  registry = new ConnectionRegistry(dir,encryption)
  store = open()
  expect(store.unavailable('codex')).toBeUndefined()
  expect(encryption.decryptString).not.toHaveBeenCalled()
})

it('keeps a legacy active default CLI restriction to its original reset, and removes unattributable percentages', () => {
  store.dispose()
  const until=now+60_000
  const windows = limits[0].windows
  writeFileSync(join(dir,'availability.json'), JSON.stringify({claude:{agent:'claude',state:'overage',until,windows}, codex:{agent:'codex',state:'blocked',until,windows}}))
  store = new AvailabilityStore(dir, () => settings, at => todayClaudeCost(jobs,at), changed, () => now, () => [
    {id:'claude',provider:'anthropic',protocol:'claude-cli'},{id:'codex',provider:'openai',protocol:'openai-api'}])
  expect(store.unavailable('claude')).toMatchObject({state:'overage',until})
  expect(store.list()[0].windows).toBeUndefined()
  expect(store.unavailable('codex')).toBeUndefined()
  expect(store.list()[1].windows).toBeUndefined()
  now=until
  expect(store.unavailable('claude')).toBeUndefined()
})

it('clears old percentages on reauthentication and preserves a known active block until reset', () => {
  const original=store.captureOwner('claude')
  store.observe(limits[1],original)
  store.forgetQuota('claude',true)
  expect(store.unavailable('claude')).toMatchObject({state:'overage',until:1795022400000})
  expect(store.list()[0].windows).toBeUndefined()
  store.observe(limits[0],original)
  expect(store.unavailable('claude')?.state).toBe('overage')
  now=1795022400000
  expect(store.unavailable('claude')).toBeUndefined()
})

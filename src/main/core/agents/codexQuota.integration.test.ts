import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentEvent, ModelConnection, Settings } from '../../../shared/types'
import { AvailabilityStore } from '../quota'
import { parseCodexRateLimits } from './codexQuota'
import { canReadQuota, readQuota, runAgent } from './index'

vi.setConfig({ testTimeout: 30_000 }) // Several tests start real child processes.

// This payload follows the documented App Server shape of `account/rateLimits/read`. It was constructed for these
// tests; it was NOT recorded from a live Codex CLI.
const bucket = {
  limitId: 'codex', limitName: null, planType: 'pro', credits: null,
  primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1795022400 },
  secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1795176000 }
}
const snapshot = {
  rateLimits: bucket,
  rateLimitsByLimitId: {
    codex: bucket,
    // A model-specific bucket: it does not describe the plan, so it must not reach the connection's windows.
    codex_other: { limitId: 'codex_other', limitName: 'Another model', secondary: null,
      primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1795022400 } }
  }
}
const planWindows = [
  { name: 'five_hour', utilization: 0.42, resetsAt: 1795022400000, windowDurationMins: 300 },
  { name: 'seven_day', utilization: 0.07, resetsAt: 1795176000000, windowDurationMins: 10080 }
]

const now = 1795022400000 - 3_600_000
const settings: Settings = { activeStrategyId: 'codex-first', maxParallel: 2, repos: {} }
const signal = () => new AbortController().signal
let root: string
let store: AvailabilityStore | undefined
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'baton-quota-read-')) })
afterEach(async () => { store?.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 3 }) })

const connection = (protocol: ModelConnection['protocol'], extra: Partial<ModelConnection> = {}): ModelConnection =>
  ({ id: 'test-route', name: '测试', provider: '第三方', protocol, tierCount: 1, models: [], ...extra })

/** A stand-in for `codex app-server`: it records every request and answers account/rateLimits/read with `reply`
 *  (or exits without answering when `reply` is null). It refuses to start under any other arguments. */
async function appServer(reply: { result?: unknown; error?: unknown } | null, id = 'codex-work') {
  const dir = await mkdtemp(join(root, 'server-'))
  const script = join(dir, 'app-server.cjs')
  const log = join(dir, 'requests.log')
  await writeFile(script, [
    "const fs = require('node:fs'), [log, ...argv] = process.argv.slice(2)",
    "if (JSON.stringify(argv) !== JSON.stringify(['app-server', '--listen', 'stdio://'])) process.exit(3)",
    'const reply = ' + JSON.stringify(reply),
    "require('node:readline').createInterface({ input: process.stdin }).on('line', line => {",
    '  const request = JSON.parse(line)',
    "  fs.appendFileSync(log, request.method + ',')",
    "  if (request.method === 'initialize') console.log(JSON.stringify({ id: request.id, result: {} }))",
    "  else if (request.method === 'account/rateLimits/read') {",
    '    if (reply === null) process.exit(0)',
    '    console.log(JSON.stringify({ id: request.id, ...reply }))',
    '  }',
    '})'
  ].join('\n'))
  return {
    connection: connection('codex-cli', { id, executable: process.execPath, args: [script, log] }),
    requests: async () => (await readFile(log, 'utf8')).split(',').filter(Boolean)
  }
}

it('turns the plan snapshot into the unified windows, using only the main codex bucket', () => {
  expect(parseCodexRateLimits(snapshot)).toEqual(planWindows)
  // Without the multi-bucket view, the single-bucket view of the same payload is the plan.
  expect(parseCodexRateLimits({ rateLimits: bucket })).toEqual(planWindows)
  // A single window is still a valid reading.
  expect(parseCodexRateLimits({ rateLimits: { limitId: 'codex', primary: bucket.primary } })).toEqual([planWindows[0]])
})

it('does not confuse a model-scoped, unlabelled or inconsistent bucket with the account plan', () => {
  const other = snapshot.rateLimitsByLimitId.codex_other
  expect(parseCodexRateLimits({ rateLimits: other, rateLimitsByLimitId: { codex_other: other } })).toEqual([])
  expect(parseCodexRateLimits({ rateLimits: bucket, rateLimitsByLimitId: {} })).toEqual([])
  expect(parseCodexRateLimits({ rateLimitsByLimitId: { codex: other } })).toEqual([])
  expect(parseCodexRateLimits({ rateLimits: other })).toEqual([])
  expect(parseCodexRateLimits({ rateLimits: { primary: bucket.primary } })).toEqual([])
  expect(parseCodexRateLimits({ rateLimitsByLimitId: { codex: { primary: bucket.primary } } })).toEqual([planWindows[0]])
  expect(parseCodexRateLimits({ rateLimitsByLimitId: null, rateLimits: bucket })).toEqual(planWindows)
})

it('names windows by duration, preserves genuine zero and drops unusable readings', () => {
  expect(parseCodexRateLimits({ rateLimits: {
    limitId: 'codex', primary: { usedPercent: 0, windowDurationMins: 60, resetsAt: 1795022400 },
    secondary: { usedPercent: 20, windowDurationMins: null, resetsAt: Number.MAX_VALUE }
  } })).toEqual([
    { name: 'primary', utilization: 0, resetsAt: 1795022400000, windowDurationMins: 60 },
    { name: 'secondary', utilization: 0.2 }
  ])
  // Two windows of one length must not share a name, because the sidebar keys on it.
  expect(parseCodexRateLimits({ rateLimits: {
    limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300 }, secondary: { usedPercent: 20, windowDurationMins: 300 }
  } }).map(w => w.name)).toEqual(['five_hour', 'secondary'])
  for (const primary of [null, {}, { usedPercent: '12' }, { usedPercent: -1 }, { usedPercent: 130 }, { usedPercent: null }, 'x']) {
    expect(parseCodexRateLimits({ rateLimits: { limitId:'codex', primary, secondary: null } })).toEqual([])
  }
  for (const payload of [undefined, null, {}, 'x', [], { rateLimits: 'x' }, { rateLimits: [] }, { rateLimitsByLimitId: { codex: 1 } }]) {
    expect(() => parseCodexRateLimits(payload)).toThrow('不兼容')
  }
})

it('reads the plan windows from the connection\'s own app-server without starting a thread or a model turn', async () => {
  const server = await appServer({ result: snapshot })
  expect(await readQuota(server.connection, signal())).toEqual({ kind: 'limit', agent: 'codex-work', windows: planWindows })
  expect(await server.requests()).toEqual(['initialize', 'initialized', 'account/rateLimits/read'])
})

it('keeps quota unknown when the CLI refuses, has nothing to report, or cannot be asked', async () => {
  // Signed out or API key only: the CLI answers with an error. That is a definite "no plan quota", not a failure.
  const refused = await appServer({ error: { code: -32600, message: 'chatgpt authentication required to read rate limits' } })
  expect(await readQuota(refused.connection, signal())).toEqual({ kind: 'limit', agent: 'codex-work', windows: [] })
  const transient = await appServer({ error: { code: -32603, message: 'fetch failed' } })
  await expect(readQuota(transient.connection, signal())).rejects.toThrow('未能读取')
  const empty = await appServer({ result: { rateLimits: { limitId: 'codex', primary: null, secondary: null } } })
  expect(await readQuota(empty.connection, signal())).toEqual({ kind: 'limit', agent: 'codex-work', windows: [] })
  // Not a rate-limit snapshot, no answer, no program, or already cancelled: a failed read, which concludes nothing.
  const foreign = await appServer({ result: {} })
  await expect(readQuota(foreign.connection, signal())).rejects.toThrow('不兼容')
  const silent = await appServer(null)
  await expect(readQuota(silent.connection, signal())).rejects.toThrow('退出码')
  await expect(readQuota(connection('codex-cli', { executable: join(root, 'missing') }), signal())).rejects.toThrow()
  const cancelled = new AbortController()
  cancelled.abort()
  await expect(readQuota(silent.connection, cancelled.signal)).rejects.toMatchObject({ name: 'AbortError' })
})

it('leaves CLIs without the capability running: nothing is started and nothing is reported', async () => {
  for (const protocol of ['gemini-cli', 'jsonl-cli', 'openai-api', 'anthropic-api'] as const) {
    const c = connection(protocol, { executable: join(root, 'must-not-run') })
    expect(canReadQuota(c)).toBe(false)
    expect(await readQuota(c, signal())).toBeUndefined()
  }
  expect(canReadQuota(connection('codex-cli'))).toBe(true)
})

it('cancels an in-flight quota query and stops an unresponsive app-server', async () => {
  const script = join(root,'unresponsive.cjs')
  const ready = join(root,'server.pid')
  await writeFile(script, "process.stdin.resume(); setInterval(()=>{}, 30000); require('node:fs').writeFileSync(process.argv[2], String(process.pid))")
  const c = connection('codex-cli',{executable:process.execPath,args:[script,ready]})
  const controller = new AbortController()
  const reading = readQuota(c,controller.signal)
  let pid = 0
  try {
    await vi.waitFor(async()=>{ pid=Number(await readFile(ready,'utf8')); expect(pid).toBeGreaterThan(0) },{timeout:5000})
  } finally {
    controller.abort()
    await expect(reading).rejects.toThrow('已取消')
  }
  await vi.waitFor(()=>expect(()=>process.kill(pid,0)).toThrow(),{timeout:5000})
})

it('accepts optional quota from an independently configured JSONL CLI and attributes it to the running connection', async () => {
  const script = join(root, 'third.cjs')
  const window = {name:'daily', utilization:0.25, resetsAt:now+3_600_000, windowDurationMins:1440}
  const messages = [
    {type:'quota', agent:'codex', status:'rejected', windows:[window, {name:'bad', utilization:null}]},
    {type:'quota', windows:[]}, {type:'result',value:'完成'}
  ]
  await writeFile(script,"if(JSON.parse(require('node:fs').readFileSync(0,'utf8')).type!=='run')process.exit(2);\n" +
    'for(const m of '+JSON.stringify(messages)+')console.log(JSON.stringify(m))')
  const c = connection('jsonl-cli',{id:'independent-cli',executable:process.execPath,args:[script]})
  store = new AvailabilityStore(root, () => settings, () => 0, undefined, () => now, () => [c])
  const observed: unknown[] = []
  const result = await runAgent({agent:c.id,connection:c,prompt:'测试',cwd:root,signal:signal(),onEvent:event=>{
    if(event.kind==='limit'){
      store!.observe(event)
      const row=store!.list()[0]
      observed.push([event.agent,row.state,row.windows])
    }
  }})
  expect(result.ok).toBe(true)
  expect(observed).toEqual([['independent-cli','ok',[window]],['independent-cli','ok',undefined]])
})

it('carries the recorded Claude windows as limit events filed under the connection that ran', async () => {
  const fixture = await readFile(new URL('./__fixtures__/claude.limits.jsonl', import.meta.url), 'utf8')
  const script = join(root, 'claude.cjs')
  await writeFile(script, "require('node:fs').readFileSync(0); process.stdout.write(" + JSON.stringify(fixture) + ')')
  const claude = connection('claude-cli', { id: 'claude-work', provider: 'anthropic', executable: process.execPath, args: [script] })
  const events: AgentEvent[] = []
  await runAgent({ agent: claude.id, connection: claude, prompt: '任务', cwd: root, signal: signal(), onEvent: event => events.push(event) })
  const limits = events.filter((event): event is Extract<AgentEvent, { kind: 'limit' }> => event.kind === 'limit')
  expect(limits.map(event => [event.agent, event.status])).toEqual([
    ['claude-work', 'allowed'], ['claude-work', 'rejected'], ['claude-work', 'rejected']])
  expect(limits[0].windows).toEqual([
    { name: 'five_hour', utilization: 0.39, resetsAt: 1795022400000 },
    { name: 'seven_day', utilization: 0.18, resetsAt: 1795176000000 }])
  // The same sink that takes a Codex read takes this report.
  store = new AvailabilityStore(root, () => settings, () => 0, undefined, () => now, () => [claude])
  store.observe(limits[0])
  expect(store.list()[0]).toMatchObject({ agent: 'claude-work', state: 'ok', windows: limits[0].windows })
})

it('never derives plan windows from a Codex job\'s token usage or from a rate-limit error', async () => {
  const script = join(root, 'codex-job.cjs')
  await writeFile(script, [
    "require('node:fs').readFileSync(0)",
    "console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 38094, output_tokens: 86 } }))",
    "console.error('429 rate limit, retry after 30 seconds')",
    'process.exitCode = 1'
  ].join('\n'))
  const codex = connection('codex-cli', { id: 'codex-work', provider: 'openai', executable: process.execPath, args: [script] })
  store = new AvailabilityStore(root, () => settings, () => 0, undefined, () => now, () => [codex])
  const events: AgentEvent[] = []
  await runAgent({ agent: codex.id, connection: codex, prompt: '任务', cwd: root, signal: signal(), onEvent: event => {
    events.push(event)
    if (event.kind === 'limit') store!.observe(event)
    if (event.kind === 'error') store!.observeError(codex.id, event.message)
  } })
  expect(events).toContainEqual(expect.objectContaining({ kind: 'usage', inputTokens: 38094, outputTokens: 86 }))
  expect(events.some(event => event.kind === 'limit')).toBe(false)
  // The error blocks the connection for now, which is all it says. The plan's remaining quota stays unknown.
  expect(store.unavailable('codex-work')).toMatchObject({state:'rate-limited', until:now+30_000})
  expect(store.list()[0].windows).toBeUndefined()
})

it('keeps a Claude stream report and a Codex read apart, each under its own connection, and gives other CLIs no windows', async () => {
  const codex = await appServer({ result: snapshot })
  const connections = [
    connection('claude-cli', { id: 'claude-work', provider: 'anthropic', executable: join(root, 'missing-claude') }), codex.connection,
    connection('openai-api', { id: 'gpt-api', provider: 'openai', baseUrl: 'https://api.example.com/v1' }),
    connection('jsonl-cli', { id: 'wrapper', provider: 'third', executable: join(root, 'must-not-run') })
  ]
  store = new AvailabilityStore(root, () => settings, () => 0, undefined, () => now, () => connections,
    { supports: canReadQuota, read: readQuota })
  try {
    store.observe({ kind: 'limit', agent: 'claude-work', status: 'allowed', overage: false, resetsAt: 1795022400000,
      windows: [{ name: 'five_hour', utilization: 0.39, resetsAt: 1795022400000 }] })
    await store.readQuotas()
    const rows = Object.fromEntries(store.list().map(row => [row.agent, row.windows?.map(w => [w.name, w.utilization])]))
    expect(rows).toEqual({
      'claude-work': [['five_hour', 0.39]],
      'codex-work': [['five_hour', 0.42], ['seven_day', 0.07]],
      'gpt-api': undefined, wrapper: undefined
    })
    expect(store.list().map(row => row.state)).toEqual(['ok', 'ok', 'ok', 'ok'])
  } finally {
    store.closeQuotaReads()
    store.dispose()
  }
})

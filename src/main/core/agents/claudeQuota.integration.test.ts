import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parseClaudeQuota, readClaudeQuota } from './claudeQuota'
import { canReadQuota, readQuota } from './index'

const reset = '2026-11-20T12:00:00.445118+00:00'
const report = { rate_limits_available: true, rate_limits: { limits: [
  { kind: 'session', group: 'session', percent: 0, resets_at: null },
  { kind: 'weekly_all', group: 'weekly', percent: 48, resets_at: reset },
  { kind: 'weekly_scoped', group: 'weekly', percent: 100, scope: { model: { display_name: 'One model' } } }
], five_hour: { utilization: 95 }, extra_usage: { utilization: 70 } } }
const windows = [
  { name: 'five_hour', utilization: 0, windowDurationMins: 300 },
  { name: 'seven_day', utilization: 0.48, resetsAt: Date.parse(reset), windowDurationMins: 10080 }
]
let root: string
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }) })

it('reads only the official unscoped meters, including a real zero and an optional reset', () => {
  expect(parseClaudeQuota(report)).toEqual(windows)
  expect(parseClaudeQuota({ rate_limits_available: true, rate_limits: { limits: [
    { kind: 'weekly_all', percent: 100, resets_at: 'now' }, { kind: 'weekly_all', percent: null },
    { kind: 'session', percent: 100, scope: {surface: {display_name: 'Other surface'}} }
  ] } })).toEqual([{name: 'seven_day', utilization: 1, windowDurationMins: 10080}])
})

it('distinguishes explicit no plan from unavailable, obsolete and malformed readings', () => {
  expect(parseClaudeQuota({ rate_limits_available: false, rate_limits: null })).toEqual([])
  expect(parseClaudeQuota({ rate_limits_available: true, rate_limits: { limits: [] } })).toEqual([])
  expect(parseClaudeQuota({ rate_limits_available: true, rate_limits: { limits: [{kind: 'weekly_scoped', percent: 42}] } })).toEqual([])
  for (const value of [null, {}, { session: { total_cost_usd: 0 }, model_usage: {} },
    { rate_limits_available: true, rate_limits: null },
    { rate_limits_available: true, rate_limits: { five_hour: { utilization: 81 }, seven_day: { utilization: 43 } } },
    { rate_limits_available: true, rate_limits: { limits: [{kind: 'weekly_all', percent: 120}] } }]) {
    expect(() => parseClaudeQuota(value)).toThrow()
  }
})

it('requests only initialize and get_usage from the configured CLI, with behavior scans and tools disabled', async () => {
  root = await mkdtemp(join(tmpdir(), 'baton-claude-usage-'))
  const script = join(root, 'claude.cjs'), log = join(root, 'requests.jsonl')
  await writeFile(script, [
    "const fs=require('node:fs'), [log,...args]=process.argv.slice(2)",
    "fs.writeFileSync(log,JSON.stringify(args)+'\\n')",
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    "  const x=JSON.parse(line);fs.appendFileSync(log,line+'\\n')",
    "  if(x.type!=='control_request')process.exit(4)",
    "  const reply=(id,response)=>console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:id,response}}))",
    "  if(x.request.subtype==='initialize'){reply('unrelated',{});reply(x.request_id,{models:[]});reply(x.request_id,{})}",
    "  else if(x.request.subtype==='get_usage')reply(x.request_id," + JSON.stringify(report) + ')',
    '  else process.exit(5)',
    '})'
  ].join('\n'))
  const c = { id: 'team-claude', protocol: 'claude-cli', executable: process.execPath, args: [script, log] }
  expect(canReadQuota(c)).toBe(true)
  expect(await readQuota(c, new AbortController().signal)).toEqual({ kind: 'limit', agent: c.id, windows })
  const [args, ...requests] = (await readFile(log,'utf8')).trim().split('\n').map(row => JSON.parse(row))
  expect(args).toEqual(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--settings', '{"disableAllHooks":true}'])
  expect(requests.map(row => [row.type, row.request])).toEqual([
    ['control_request', { subtype: 'initialize' }], ['control_request', { subtype: 'get_usage', skip_behaviors: true }]
  ])
  await writeFile(script, [
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    "const x=JSON.parse(line);console.log(JSON.stringify({type:'control_response',response:{subtype:'error',request_id:x.request_id,error:'private diagnostic'}}))})"
  ].join('\n'))
  await expect(readClaudeQuota(c, new AbortController().signal)).rejects.toThrow('未能读取套餐额度')
  await expect(readClaudeQuota(c, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
})

it('stops the CLI when an in-flight reading is cancelled', async () => {
  root = await mkdtemp(join(tmpdir(), 'baton-claude-usage-abort-'))
  const script = join(root, 'claude.cjs'), pidFile = join(root, 'pid')
  await writeFile(script, "process.stdin.resume();setInterval(()=>{},30000);require('node:fs').writeFileSync(process.argv[2],String(process.pid))")
  const controller = new AbortController()
  const pending = readClaudeQuota({ executable: process.execPath, args: [script, pidFile] }, controller.signal)
  let pid = 0
  try {
    await vi.waitFor(async () => { pid = Number(await readFile(pidFile, 'utf8')); expect(pid).toBeGreaterThan(0) }, { timeout: 5000 })
  } finally {
    controller.abort()
    await expect(pending).rejects.toThrow('已取消')
  }
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 })
}, 30000)

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentEvent, AgentId } from '../../../shared/types'
import { discoverConnectionModels, MODEL_OPTIONS, runAgent, runStructured, type AgentRunOptions } from './index'
import { codexArgs } from './codex'
import { supportsClaudeApproval } from './claudeApproval'
import { PermissionDeniedError } from '../../../shared/permissionMode'
import * as agentProcess from './spawnAgentProcess'
import { addUsage } from '../dailyUsage'

let dir: string
let bin: string
const packages: Record<string,string> = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' }

beforeEach(async () => {
  const tmp = resolve('.tmp-test')
  await mkdir(tmp, { recursive: true })
  dir = await mkdtemp(join(tmp, 'cli-'))
  bin = join(dir, 'fake npm')
  await mkdir(bin)
  vi.stubEnv('PATH', [bin, dirname(process.execPath)].join(delimiter))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
})

// The fake npm shims cannot run. On Windows the adapter must resolve their bin.
async function installFake(agent: AgentId, script: string) {
  if (process.platform === 'win32') {
    const pkg = join(bin, 'node_modules', packages[agent])
    await mkdir(pkg, { recursive: true })
    await writeFile(join(bin, agent + '.cmd'), '@exit /B 97')
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ bin: { [agent]: './cli.cjs' } }))
    await writeFile(join(pkg, 'cli.cjs'), script)
  } else {
    await writeFile(join(bin, agent), '#!' + process.execPath + '\n' + script, { mode: 0o755 })
  }
}

const prompt = '请创建 "hello & $(echo hi)".txt\n第二行 %PATH% 🐈'
const claudeApprovalHelp = "if(process.argv.includes('--help')){console.log('--permission-mode <mode> choices: \"manual\" --input-format stream-json --permission-prompts --permission-prompt-tool --safe-mode --setting-sources --strict-mcp-config');process.exit(0)}"
async function collect(agent: AgentId, model?: string, abort = new AbortController()) {
  const events: AgentEvent[] = []
  const result = await runAgent({ agent, model, cwd: dir, signal: abort.signal, prompt,
    onEvent: event => events.push(event) })
  expect(events.filter(event => event.kind === 'done')).toEqual([events.at(-1)])
  expect(events.at(-1)).toMatchObject({ kind: 'done', ok: result.ok })
  return events
}

it.each(['allow','deny','outside'] as const)('round-trips a Claude Edit control request with decision %s', async decision => {
  const rows = (await readFile(new URL('./__fixtures__/claude.permission.jsonl',import.meta.url),'utf8')).trim().split('\n').map(s=>JSON.parse(s))
  if (decision === 'outside') rows[0].request.input.file_path = '../beyond.txt'
  const target = join(dir,'receipt.txt')
  await writeFile(target,'alpha')
  await installFake('claude',[
    "const assert = require('node:assert/strict'); const fs=require('node:fs')",
    claudeApprovalHelp,
    "assert(process.argv.includes('stdio')); assert(process.argv.includes('manual'))",
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    "  const r=JSON.parse(line); if(r.type==='user'){console.log(" + JSON.stringify(JSON.stringify(rows[0])) + ");return}",
    "  assert.equal(r.response.request_id,'test-edit');assert.equal(r.response.subtype,'success');",
    decision === 'outside' ? "  assert.equal(r.response.response.behavior,'deny')" :
      '  assert.deepEqual(r,' + JSON.stringify(rows[decision === 'allow' ? 1 : 2]) + ')',
    "  if (r.response.response.behavior==='allow') fs.writeFileSync('receipt.txt','beta')",
    "  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false}))",
    "})"
  ].join('\n'))
  let prompts = 0
  const result = runAgent({agent:'claude',cwd:dir,prompt,permissionMode:'ask',signal:new AbortController().signal,onEvent:()=>{},
    onApproval:async op => { prompts++; expect(op.toolName).toBe('Edit');expect(await readFile(target,'utf8')).toBe('alpha');return decision === 'allow' }})
  if (decision === 'allow') expect(await result).toMatchObject({ok:true})
  else await expect(result).rejects.toBeInstanceOf(PermissionDeniedError)
  expect(prompts).toBe(decision === 'outside' ? 0 : 1)
  expect(await readFile(target,'utf8')).toBe(decision === 'allow' ? 'beta' : 'alpha')
})

it('releases a pending approval when the Claude process exits and keeps the original file',async () => {
  const row = (await readFile(new URL('./__fixtures__/claude.permission.jsonl',import.meta.url),'utf8')).split('\n')[0]
  await writeFile(join(dir,'receipt.txt'),'alpha')
  await installFake('claude',[claudeApprovalHelp,
    'process.stdin.once("data",()=>{ console.log(' + JSON.stringify(row) + ');',
    'setInterval(()=>{if(require("node:fs").existsSync("waiting"))process.exit(1)},10) })'
  ].join('\n'))
  let approvalSignal:AbortSignal | undefined
  await expect(runAgent({agent:'claude',cwd:dir,prompt,permissionMode:'ask',signal:new AbortController().signal,onEvent:()=>{},
    onApproval:async (_op,signal) => {
      approvalSignal = signal
      const decision = new Promise<boolean>(resolve => signal?.addEventListener('abort',() => resolve(false),{once:true}))
      await writeFile(join(dir,'waiting'),'yes')
      return decision
    }
  })).rejects.toBeInstanceOf(PermissionDeniedError)
  expect(approvalSignal?.aborted).toBe(true)
  expect(await readFile(join(dir,'receipt.txt'),'utf8')).toBe('alpha')
})

it('detects missing Claude interactive capability before dispatch and never starts a writable session without batch consent',async () => {
  await installFake('claude',"if(process.argv.includes('--help'))console.log('limited CLI');else require('node:fs').writeFileSync('started','yes')")
  expect(await supportsClaudeApproval()).toBe(false)
  const o = {agent:'claude',cwd:dir,prompt,permissionMode:'ask' as const,signal:new AbortController().signal,onEvent:()=>{}}
  await expect(runAgent(o)).rejects.toBeInstanceOf(PermissionDeniedError)
  await expect(readFile(join(dir,'started'))).rejects.toMatchObject({code:'ENOENT'})
  expect(await runAgent({...o,batchApproved:true})).toMatchObject({ok:true})
  expect(await readFile(join(dir,'started'),'utf8')).toBe('yes')
})

it.each(['claude', 'codex'] as const)('replays the recorded %s JSONL over a child process', async agent => {
  const fixture = await readFile(new URL('./__fixtures__/' + agent + '.jsonl', import.meta.url), 'utf8')
  const model = agent === 'claude' ? 'haiku' : undefined
  const args = agent === 'claude'
    ? ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--permission-mode', 'acceptEdits',
      '--tools', 'Read,Edit,Write,Glob,Grep', '--strict-mcp-config']
    : ['exec', '--json', '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort="low"', '--sandbox', 'workspace-write',
      '-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
      '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '--skip-git-repo-check', '-']
  await installFake(agent, [
    "const assert = require('node:assert/strict')",
    "const input = require('node:fs').readFileSync(0, 'utf8')",
    ...(agent === 'codex' && process.platform === 'win32'
      ? ["assert.match(input, /DOM 单测.*headless/)", 'assert.ok(input.endsWith(' + JSON.stringify('\n\n' + prompt) + '))']
      : ['assert.equal(input, ' + JSON.stringify(prompt) + ')']),
    'assert.deepEqual(process.argv.slice(2), ' + JSON.stringify(args) + ')',
    'process.stdout.write(' + JSON.stringify(fixture.trimEnd()) + ')'
  ].join('\n'))
  const events = await collect(agent, model)
  expect(events).toContainEqual(expect.objectContaining({ kind: 'tool', name: agent === 'claude' ? 'Write' : 'command_execution' }))
  expect(events).toContainEqual(expect.objectContaining({ kind: 'tool_result', ok: true }))
  expect(events).toContainEqual(expect.objectContaining({ kind: 'text', text: expect.stringContaining('hello.txt') }))
  expect(events.filter(event => event.kind === 'usage')).toEqual([agent === 'claude'
    ? { kind:'usage', inputTokens:53265, cacheReadTokens:40293, cacheWriteTokens:12968, cacheWrite1hTokens:12968, outputTokens:172, costUsd:0.0030829300000000002 }
    : { kind:'usage', inputTokens:38094, cacheReadTokens:18816, outputTokens:86, costUsd:undefined }])
  const done = events.at(-1)
  expect(done).toMatchObject({ kind: 'done', ok: true, diagnostic:{lastToolResultMs:expect.any(Number),resultMs:expect.any(Number)} })
  if (done?.kind === 'done') expect(done.diagnostic?.lastToolResultMs).toBeLessThanOrEqual(done.diagnostic!.resultMs!)
})

it('prepends the cached prefix to Codex input and preserves its Windows write guidance', async () => {
  const systemPrompt = 'Stable project rules'
  await installFake('codex', [
    "const input = require('node:fs').readFileSync(0, 'utf8')",
    "require('node:fs').writeFileSync('captured.txt', input)",
    "console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n'))
  expect(await runAgent({agent:'codex',cwd:dir,prompt,systemPrompt,signal:new AbortController().signal,onEvent:()=>{}})).toMatchObject({ok:true})
  const input = await readFile(join(dir,'captured.txt'), 'utf8')
  expect(input.startsWith(systemPrompt + '\n\n')).toBe(true)
  expect(input.endsWith(prompt)).toBe(true)
  if (process.platform === 'win32') expect(input).toMatch(/DOM 单测.*headless/)
})

it.each(MODEL_OPTIONS.codex)('passes an explicit model and reasoning effort for $id', ({ id }) => {
  const [model, effort] = id.split('@')
  expect(codexArgs(id).slice(2, 6)).toEqual(['-m', model, '-c', 'model_reasoning_effort="' + effort + '"'])
})

it.skipIf(process.platform!=='win32')('resumes the explicitly returned Claude session with current workspace instructions', async () => {
  const id='9b8e98d1-400e-44ff-9da2-0b13ad53d607'
  await installFake('claude',[
    "const assert=require('node:assert/strict'), fs=require('node:fs')",
    "const args=process.argv.slice(2), print=row=>console.log(JSON.stringify(row))",
    "if(args[0]==='--version'){console.log('2.1.329 (Claude Code)');process.exit(0)}",
    'const id='+JSON.stringify(id),
    "const prompt=fs.readFileSync(0,'utf8'), resumed=prompt!=='start'",
    "if(prompt.endsWith('repair')) assert.equal(prompt, 'Stable project rules\\n\\nrepair')",
    "assert.equal(args.includes('--resume'),resumed)",
    "assert.equal(args[args.indexOf('--permission-mode')+1],'acceptEdits')",
    "if(resumed) assert.deepEqual(args.slice(-4),['--resume',id,'--system-prompt-snapshot','off'])",
    "print({type:'system',subtype:'init',session_id:id,claude_code_version:'2.1.329'})",
    "const total=prompt==='reset'?.001:resumed?.0285584:.0119136",
    "const increments=prompt==='per-result'?{main:{costUSD:.008},side:{costUSD:.003}}:undefined",
    "print({type:'result',subtype:'success',result:'ok',usage:{input_tokens:resumed?4:2,output_tokens:resumed?245:4},total_cost_usd:total,model_usage_since_last_result:increments})"
  ].join('\n'))
  const options={agent:'claude',model:'sonnet',cwd:dir,signal:new AbortController().signal,onEvent:()=>{}}
  const fresh=await runAgent({...options,prompt:'start'})
  expect(fresh).toMatchObject({ok:true,sessionId:id,sessionUsageTotal:{costUsd:.0119136},usage:{inputTokens:2,outputTokens:4,costUsd:.0119136}})
  const other=join(dir,'another-tree')
  await mkdir(other)
  const events:AgentEvent[]=[]
  const retry={...options,cwd:other,resumeSessionId:fresh.sessionId,resumeUsageBaseline:fresh.sessionUsageTotal}
  const resumed=await runAgent({...retry,prompt:'repair',systemPrompt:'Stable project rules',onEvent:event=>events.push(event)})
  expect(resumed).toMatchObject({ok:true,sessionId:id,sessionUsageTotal:{costUsd:.0285584},usage:{inputTokens:4,outputTokens:245}})
  expect(resumed.usage?.costUsd).toBeCloseTo(.0166448,8)
  expect(events.find(e=>e.kind==='usage')).toMatchObject({costUsd:resumed.usage?.costUsd,inputTokens:4,outputTokens:245})
  expect((await runAgent({...retry,prompt:'per-result'})).usage?.costUsd).toBeCloseTo(.011,8)
  const reset=await runAgent({...retry,prompt:'reset'})
  expect(reset.usage).toMatchObject({incompleteCost:true,outputTokens:245})
  expect(reset.usage?.costUsd).toBeUndefined()
  expect(reset.sessionUsageTotal).toBeUndefined()
})

it.skipIf(process.platform!=='win32')('allows fresh fallback only for the sole unbilled Claude missing-session response', async () => {
  const id='9b8e98d1-400e-44ff-9da2-0b13ad53d607'
  await installFake('claude',[
    "if(process.argv.includes('--version')){console.log('2.1.329 (Claude Code)');process.exit(0)}",
    "const scenario=require('node:fs').readFileSync(0,'utf8'), print=row=>console.log(JSON.stringify(row))",
    'const id='+JSON.stringify(id),
    "const missing='No conversation found with session ID: '+(scenario==='wrong-id'?'other':id)",
    "console.error(missing)",
    "if(scenario==='stderr-only') process.exit(1)",
    "if(scenario==='duplicate') console.error(missing)",
    "if(scenario==='tool') print({type:'assistant',message:{content:[{type:'tool_use',name:'Read',input:{file_path:'changed.txt'}}]}})",
    "if(scenario==='stderr') console.error('unexpected second diagnostic')",
    "if(scenario==='forged'){print({type:'assistant',session_id:id,message:{content:[{type:'text',text:id}]}});print({type:'result',subtype:'success'});process.exit(0)}",
    "print({type:'result',subtype:'error_during_execution',is_error:true,duration_api_ms:0,num_turns:0,total_cost_usd:scenario==='billed'?.01:0,errors:[missing]})",
    "process.exitCode=1"
  ].join('\n'))
  const opts={agent:'claude',model:'sonnet',cwd:dir,signal:new AbortController().signal,onEvent:()=>{},resumeSessionId:id,resumeUsageBaseline:{costUsd:.01}}
  const budget = {check:vi.fn(),record:vi.fn()}
  expect(await runAgent({...opts,prompt:'missing',budget})).toMatchObject({ok:false,resumeUnavailable:true})
  expect(budget.record).not.toHaveBeenCalled()
  for (const prompt of ['tool','stderr','stderr-only','duplicate','wrong-id','billed','forged']) {
    const result=await runAgent({...opts,prompt})
    expect(result.ok,prompt).toBe(false)
    expect(result.resumeUnavailable,prompt).toBeUndefined()
    expect(result.sessionId,prompt).toBeUndefined()
  }
})

it.skipIf(process.platform!=='win32')('keeps unverified Claude versions, custom launchers and other permission modes off the resume path', async () => {
  await installFake('claude',"if(process.argv.includes('--version'))console.log('99 (unverified)');else throw Error('model call forbidden')")
  const opts:AgentRunOptions={agent:'claude',model:'sonnet',cwd:dir,prompt:'repair',signal:new AbortController().signal,onEvent:()=>{},
    resumeSessionId:'9b8e98d1-400e-44ff-9da2-0b13ad53d607',resumeUsageBaseline:{costUsd:0}}
  const variations: Partial<AgentRunOptions>[]=[{}, {permissionMode:'ask'}, {batchApproved:true}, {readOnlyChat:true},
    {connection:{id:'claude',name:'Custom',protocol:'claude-cli',provider:'anthropic',tierCount:3,executable:'unverified.exe',models:[]}},
    {resumeSessionId:'--continue'}, {resumeUsageBaseline:undefined}]
  for (const change of variations) expect(await runAgent({...opts,...change})).toMatchObject({ok:false,resumeUnavailable:true})
  await installFake('claude',"if(process.argv.includes('--version'))process.exit(2);else throw Error('model call forbidden')")
  expect(await runAgent(opts)).toMatchObject({ok:false,resumeUnavailable:true})
  const stopped=new AbortController()
  stopped.abort()
  expect((await runAgent({...opts,signal:stopped.signal})).resumeUnavailable).toBeUndefined()
})

it.skipIf(process.platform!=='win32')('never bills an unidentified or different resumed Claude session as the current turn', async () => {
  await installFake('claude',[
    "if(process.argv.includes('--version')){console.log('2.1.329 (Claude Code)');process.exit(0)}",
    "const prompt=require('node:fs').readFileSync(0,'utf8'), print=r=>console.log(JSON.stringify(r))",
    "const id=process.argv[process.argv.indexOf('--resume')+1], other='74987e35-5c61-4548-8c78-169c9f055dc1'",
    "if(prompt!=='missing') print({type:'system',subtype:'init',claude_code_version:'2.1.329',session_id:prompt==='different'?other:id})",
    "print({type:'result',subtype:'success',session_id:prompt==='conflict'?other:undefined,usage:{input_tokens:120,output_tokens:0},total_cost_usd:.17})"
  ].join('\n'))
  for (const prompt of ['missing','different','conflict']) {
    const events: AgentEvent[]=[]
    const result=await runAgent({agent:'claude',model:'sonnet',cwd:dir,prompt,signal:new AbortController().signal,
      resumeSessionId:'9b8e98d1-400e-44ff-9da2-0b13ad53d607',resumeUsageBaseline:{costUsd:.1},onEvent:e=>events.push(e)})
    expect(result).toMatchObject({ok:false,failure:{kind:'protocol'},usage:{incompleteCost:true,outputTokens:0}})
    expect(result.resumeUnavailable).toBeUndefined()
    expect(result.sessionId).toBeUndefined()
    expect(result.usage?.inputTokens).toBeUndefined()
    expect(result.usage?.costUsd).toBeUndefined()
    const event=events.find(e=>e.kind==='usage')
    expect(event).toMatchObject({incompleteCost:true,outputTokens:0})
    expect(event?.inputTokens).toBeUndefined()
    expect(event?.costUsd).toBeUndefined()
  }
})

it.each(['claude','codex'] as const)('returns only completed ordinary %s chat replies using read-only tools', async agent => {
  const argv = agent === 'claude'
    ? ['-p','--output-format','stream-json','--verbose','--model','test','--permission-mode','plan','--tools','Read,Glob,Grep','--strict-mcp-config']
    : ['exec','--json','-m','test','--sandbox','read-only','--skip-git-repo-check','-']
  const rows = agent === 'claude' ? [{type:'result',subtype:'success',result:'已读。'}] : [
    {type:'item.completed',item:{type:'agent_message',text:'让我找找',phase:'commentary'}},
    {type:'item.completed',item:{type:'agent_message',text:'已读。'}},
    {type:'turn.completed'}
  ]
  await installFake(agent,[
    "const assert = require('node:assert/strict')",
    'assert.deepEqual(process.argv.slice(2),' + JSON.stringify(argv) + ')',
    'assert.equal(require("node:fs").readFileSync(0,"utf8"),' + JSON.stringify(prompt) + ')',
    'for (const row of ' + JSON.stringify(rows) + ') console.log(JSON.stringify(row))'
  ].join('\n'))
  const events: AgentEvent[] = []
  expect(await runAgent({agent,model:'test',cwd:dir,prompt,readOnlyChat:true,permissionMode:'ask',
    signal:new AbortController().signal,onEvent:e=>events.push(e)})).toMatchObject({ok:true})
  expect(events.filter(e=>e.kind==='text')).toEqual([{kind:'text',text:'已读。'}])
})

it('also accepts xhigh reasoning effort', () => {
  expect(codexArgs('gpt-6.2-astra@xhigh')).toContain('model_reasoning_effort="xhigh"')
})

it('runs bare catalog models and passes through effort identifiers supplied by the installed CLI', () => {
  expect(codexArgs('example').slice(2, 5)).toEqual(['-m', 'example', '--sandbox'])
  for (const effort of ['none', 'minimal', 'ultra', 'future-effort']) {
    expect(codexArgs('example@' + effort).slice(2, 6)).toEqual(['-m', 'example', '-c', 'model_reasoning_effort="' + effort + '"'])
  }
  for (const invalid of ['@low', 'example@', 'example@two words', 'example@high@low', 'example@bad"value']) {
    expect(() => codexArgs(invalid)).toThrow('强度无效')
  }
})

it('preserves a plain-text Codex quota diagnostic on failure but allows a successful retry', async () => {
  const diagnostic = '429 rate limit, retry after 30 seconds'
  for (const code of [1, 0]) {
    await installFake('codex', 'console.error(' + JSON.stringify(diagnostic) + '); process.exitCode = ' + code)
    const events = await collect('codex')
    expect(events.filter(e => e.kind === 'error')).toEqual(code ? [{ kind: 'error', message: diagnostic }] : [])
    expect(events.at(-1)).toMatchObject({ ok: code === 0 })
  }
})

it.runIf(process.platform === 'win32')('starts standalone Codex without the desktop identity and retains its sandbox settings during execution and discovery', {timeout:20_000}, async () => {
  vi.stubEnv('CODEX_WINDOWS_REGISTERED_CORE', '1')
  vi.stubEnv('CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY', 'test-family')
  vi.stubEnv('CODEX_SANDBOX_NETWORK_DISABLED', '1')
  vi.stubEnv('CODEX_PERMISSION_PROFILE', 'test-profile')
  const capture = join(dir, 'environments.jsonl')
  await installFake('codex', [
    'const env = process.env, mode = process.argv[2]',
    'const row = { mode, desktop: env.CODEX_WINDOWS_REGISTERED_CORE, family: env.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY, network: env.CODEX_SANDBOX_NETWORK_DISABLED, profile: env.CODEX_PERMISSION_PROFILE }',
    "require('node:fs').appendFileSync(" + JSON.stringify(capture) + ", JSON.stringify(row) + '\\n')",
    "if (mode === 'app-server') require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    '  const r = JSON.parse(line)',
    "  if (r.method === 'initialize') console.log(JSON.stringify({id:r.id,result:{}}))",
    "  if (r.method === 'model/list') console.log(JSON.stringify({id:r.id,result:{data:[{id:'local'}]}}))",
    '})'
  ].join('\n'))
  expect((await collect('codex')).at(-1)).toMatchObject({ok:true})
  await discoverConnectionModels({id:'second-codex',name:'第二个 Codex',provider:'openai',protocol:'codex-cli',tierCount:3,models:[]})
  const rows = (await readFile(capture,'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const retained = {family:'test-family',network:'1',profile:'test-profile'}
  expect(rows).toEqual([{mode:'exec',...retained},{mode:'app-server',...retained}])
  expect(process.env.CODEX_WINDOWS_REGISTERED_CORE).toBe('1')
  await installFake('claude', "require('node:assert/strict').equal(process.env.CODEX_WINDOWS_REGISTERED_CORE, '1')")
  expect((await collect('claude')).at(-1)).toMatchObject({ok:true})
})

it('reports a failed Windows Codex runner even on exit zero, and recognizes a subsequent successful local tool', async () => {
  const output = 'Failed to create unified exec process: registered Core launch requires an installed app'
  const failed = {type:'item.completed',item:{type:'command_execution',exit_code:1,status:'failed',aggregated_output:output}}
  const success = {type:'item.completed',item:{type:'file_change',status:'completed',changes:[{path:'test.txt',kind:'update'}]}}
  const reply = {type:'item.completed',item:{type:'agent_message',text:'Baton 回答：\n本次执行结束。'}}
  for (const recovered of [false,true]) {
    const rows = recovered ? [failed,success,reply] : [failed,reply]
    await installFake('codex', [
      'console.log(' + JSON.stringify(rows.map(row => JSON.stringify(row)).join('\n')) + ')',
      'setTimeout(() => console.error(' + JSON.stringify(output) + '), 30)'
    ].join('\n'))
    const events = await collect('codex')
    expect(events.at(-1)).toMatchObject({kind:'done',ok:recovered})
    const errors = events.filter(e=>e.kind==='error')
    if (recovered) expect(errors).toEqual([])
    else expect(errors).toContainEqual({kind:'error',message:expect.stringContaining('Windows 沙箱')})
  }
  await installFake('codex', 'console.error(' + JSON.stringify(output) + ')')
  expect((await collect('codex')).at(-1)).toMatchObject({kind:'done',ok:false})
})

it.each([
  { agent: 'claude', rows: [
    { type: 'result', usage: { input_tokens: 2, output_tokens: 3 }, total_cost_usd: 0.25 },
    { type: 'result', usage: { input_tokens: 5 }, total_cost_usd: 0.5 },
    { type: 'result', usage: { output_tokens: 7 } }
  ], usage: { inputTokens: 7, outputTokens: 10, costUsd: 0.75 } },
  { agent: 'codex', rows: [
    { type: 'turn.completed', usage: { output_tokens: 0 } }
  ], usage: { outputTokens: 0 } }
] as const)('sums reported $agent usage fields, including zero', async ({ agent, rows, usage }) => {
  await installFake(agent, 'process.stdout.write(' + JSON.stringify(rows.map(row => JSON.stringify(row)).join('\n')) + ')')
  const result = await runAgent({ agent, cwd: dir, signal: new AbortController().signal, prompt, onEvent: () => {} })
  expect(result).toMatchObject({ ok: true, usage })
})

const schema = {
  type: 'object', additionalProperties: false, required: ['files', 'count'],
  properties: { files: { type: 'array', items: { type: 'string' } }, count: { type: 'integer' } }
}

async function collectStructured(agent: AgentId, onEvent?: (e: AgentEvent, abort: AbortController) => void) {
  const temp = join(dir, 'schema temp')
  await mkdir(temp)
  vi.stubEnv('TEMP', temp)
  vi.stubEnv('TMPDIR', temp)
  const events: AgentEvent[] = []
  const abort = new AbortController()
  const result = await runStructured({ agent, model: agent === 'claude' ? 'opus' : 'gpt-6.2-astra@max',
    cwd: dir, signal: abort.signal, prompt, schema, onEvent: event => {
      events.push(event)
      onEvent?.(event, abort)
    } })
  expect(events.filter(event => event.kind === 'done')).toEqual([events.at(-1)])
  expect(events.at(-1)).toMatchObject({ kind: 'done', ok: result.ok })
  expect(await readdir(temp)).toEqual([])
  return { events, result }
}

it.each(['claude', 'codex'] as const)('replays the read-only %s structured fixture', async agent => {
  const fixture = await readFile(new URL('./__fixtures__/' + agent + '.structured.jsonl', import.meta.url), 'utf8')
  const args = agent === 'claude'
    ? ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'opus', '--permission-mode', 'plan',
      '--tools', 'Read,Glob,Grep', '--strict-mcp-config', '--json-schema', JSON.stringify(schema)]
    : ['exec', '--json', '-m', 'gpt-6.2-astra', '-c', 'model_reasoning_effort="max"', '--sandbox', 'read-only',
      '--skip-git-repo-check', '--output-schema', '<file>', '-']
  await installFake(agent, [
    "const assert = require('node:assert/strict'), fs = require('node:fs')",
    "assert.equal(fs.readFileSync(0, 'utf8'), " + JSON.stringify(prompt) + ')',
    'const args = process.argv.slice(2)',
    ...(agent === 'codex' ? [
      "const index = args.indexOf('--output-schema') + 1",
      "assert.ok(args[index].startsWith(require('node:os').tmpdir() + require('node:path').sep))",
      "assert.deepEqual(JSON.parse(fs.readFileSync(args[index], 'utf8')), " + JSON.stringify(schema) + ')',
      "args[index] = '<file>'"
    ] : []),
    'assert.deepEqual(args, ' + JSON.stringify(args) + ')',
    'process.stdout.write(' + JSON.stringify(fixture.trimEnd()) + ')'
  ].join('\n'))
  const { result, events } = await collectStructured(agent)
  expect(result).toMatchObject({ ok: true, value: { files: ['a.txt'], count: 1 }, usage: agent === 'claude'
    ? { inputTokens:26908, cacheReadTokens:17519, cacheWriteTokens:9383, cacheWrite1hTokens:9383, outputTokens:641, costUsd:0.04570590000000001 }
    : { inputTokens:37720, cacheReadTokens:18688, outputTokens:119 } })
  expect(events).toContainEqual(expect.objectContaining({ kind: 'tool' }))
  expect(events).toContainEqual(expect.objectContaining({ kind: 'tool_result', ok: true }))
})

it.each([
  { agent: 'claude', rows: [
    { type: 'result', structured_output: { previous: true }, usage: { input_tokens: 1 } },
    { type: 'result', result: '{}', usage: { input_tokens: 2 } }
  ] },
  { agent: 'codex', rows: [
    { type: 'item.completed', item: { type: 'agent_message', text: '{}' } },
    { type: 'turn.completed', usage: { input_tokens: 1 } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'invalid JSON' } },
    { type: 'turn.completed', usage: { input_tokens: 2 } }
  ] }
] as const)('rejects a missing or invalid final $agent answer and keeps usage', async ({ agent, rows }) => {
  await installFake(agent, 'process.stdout.write(' + JSON.stringify(rows.map(row => JSON.stringify(row)).join('\n')) + ')')
  const { result, events } = await collectStructured(agent)
  const error = '模型没有返回有效的结构化结果'
  expect(result).toMatchObject({ ok: false, error, failure: { kind: 'output', message: error }, usage: { inputTokens: 3 } })
  expect(events.slice(-2)).toMatchObject([{ kind: 'error', message: error }, { kind: 'done', ok: false }])
})

it.each(['claude', 'codex'] as const)('rejects well-formed JSON with the wrong field types from %s', async agent => {
  const value = { files: [], count: 'one' }
  const record = agent === 'claude' ? { type: 'result', structured_output: value } :
    { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(value) } }
  const rows = agent === 'codex' ? [record,{type:'turn.completed'}] : [record]
  await installFake(agent, 'console.log(' + JSON.stringify(rows.map(row=>JSON.stringify(row)).join('\n')) + ')')
  const { result } = await collectStructured(agent)
  expect(result).toMatchObject({ ok: false, failure: { kind: 'output' }, error: expect.stringContaining('契约') })
})

it('removes the Codex schema after cancellation', async () => {
  await installFake('codex', "console.log('ready'); setInterval(() => {}, 1000)")
  const { events } = await collectStructured('codex', (event, abort) => {
    if (event.kind === 'raw' && event.line === 'ready') abort.abort()
  })
  expect(events.at(-1)).toMatchObject({ kind: 'done', ok: false, summary: '已取消' })
})

it('cleans up the schema and finishes the stream when Codex cannot start', async () => {
  vi.stubEnv('PATH', bin)
  const { result, events } = await collectStructured('codex')
  expect(result.ok).toBe(false)
  expect(events).toContainEqual(expect.objectContaining({ kind: 'error' }))
})

it.each([
  ['claude', { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['failed'] }],
  ['codex', { type: 'turn.failed', error: { message: 'failed' } }]
] as const)('honors %s protocol errors even with a zero exit code', async (agent, row) => {
  await installFake(agent, 'console.log(' + JSON.stringify(JSON.stringify(row)) + ')')
  expect(await collect(agent)).toMatchObject([{ kind: 'error', message: 'failed' }, { kind: 'done', ok: false }])
  const { result, events } = await collectStructured(agent)
  expect(result).toMatchObject({ ok: false, error: 'failed' })
  expect(events).toMatchObject([{ kind: 'error', message: 'failed' }, { kind: 'done', ok: false }])
})

it('resolves with error and done when the executable is missing', async () => {
  vi.stubEnv('PATH', bin)
  expect(await collect('claude')).toMatchObject([
    { kind: 'error', message: expect.any(String) }, { kind: 'done', ok: false }
  ])
})

it('honors nonzero exit codes', async () => {
  await installFake('codex', 'process.exitCode = 1')
  expect(await collect('codex')).toMatchObject([{ kind: 'done', ok: false }])
})

it('handles cancellation before spawn', async () => {
  const abort = new AbortController()
  abort.abort()
  expect(await collect('claude', undefined, abort)).toMatchObject([{ kind: 'done', ok: false, summary: '已取消' }])
})

const completedCodexTurn = [
  {type:'item.completed',item:{type:'agent_message',text:'{"s":"OK"}'}},
  {type:'turn.completed',usage:{input_tokens:37,cached_input_tokens:11,output_tokens:7}},
]
const completedUsage = {inputTokens:37,cacheReadTokens:11,outputTokens:7}

it.each([0, 12])('preserves a natural Codex exit %i with fast settlement enabled', async exitCode => {
  await installFake('codex', [
    "require('node:fs').readFileSync(0)",
    'for (const row of ' + JSON.stringify(completedCodexTurn) + ') console.log(JSON.stringify(row))',
    'process.exitCode = ' + exitCode,
  ].join('\n'))
  const events: AgentEvent[] = []
  const result = await runAgent({agent:'codex',cwd:dir,prompt,fastCliExit:true,preview:vi.fn(),
    signal:AbortSignal.timeout(4000),onEvent:event => events.push(event)})
  expect(result).toMatchObject({ok:exitCode === 0,usage:completedUsage,diagnostic:{exitCode}})
  expect(events.filter(event => event.kind === 'text')).toEqual(exitCode === 0 ? [{kind:'text',text:'{"s":"OK"}'}] : [])
})

it('settles a hung Codex turn with exact usage and waits for tree cleanup', async () => {
  await installFake('codex', [
    "const {spawn} = require('node:child_process')",
    "require('node:fs').readFileSync(0)",
    "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })",
    "child.on('spawn', () => {",
    "  require('node:fs').writeFileSync('tree-pids.json',JSON.stringify([process.pid,child.pid]))",
    '  for (const row of ' + JSON.stringify(completedCodexTurn) + ') console.log(JSON.stringify(row))',
    '})',
    'setTimeout(() => { process.exitCode = 12 }, 30000)',
  ].join('\n'))
  const spawn = agentProcess.spawnAgentProcess
  const spy = vi.spyOn(agentProcess,'spawnAgentProcess').mockImplementation((...args) => {
    const {child,killWindows} = spawn(...args)
    if (!killWindows) return {child,killWindows}
    return {child,killWindows:() => {
      child.stdin.emit('error',Object.assign(new Error('broken pipe on shutdown'),{code:'EPIPE'}))
      child.stderr.emit('data',Buffer.from('registered Core launch requires an installed app\n'))
      return killWindows()
    }}
  })
  const events: AgentEvent[] = []
  const abort = new AbortController()
  const readPids = async (): Promise<number[]> => JSON.parse(await readFile(join(dir,'tree-pids.json'),'utf8'))
  try {
    const result = await runAgent({agent:'codex',cwd:dir,prompt,fastCliExit:true,
      signal:AbortSignal.any([abort.signal,AbortSignal.timeout(4000)]),onEvent:event => events.push(event)})
    expect(result).toMatchObject({ok:true,usage:completedUsage,diagnostic:{outcome:'ok'}})
    expect(result.diagnostic?.exitCode).not.toBe(0)
    expect(result.diagnostic!.closeMs! - result.diagnostic!.resultMs!).toBeLessThanOrEqual(1100)
    expect(events.filter(event => event.kind === 'error')).toEqual([])
    expect(events.slice(-3)).toMatchObject([
      {kind:'text',text:'{"s":"OK"}'}, {kind:'usage',...completedUsage}, {kind:'done',ok:true}
    ])
    const pids = await readPids()
    expect(pids).toHaveLength(2)
    for (const pid of pids) expect(() => process.kill(pid,0)).toThrow()
  } finally {
    spy.mockRestore()
    abort.abort()
    for (const pid of await readPids().catch(() => [])) {
      try { process.kill(pid,'SIGKILL') } catch { /* Already gone. */ }
    }
  }
})

it.each([
  ['missing',[], 'CLI 未返回 result 完成记录'],
  ['failed',[{type:'turn.failed',error:{message:'failed before completion'}}], 'failed before completion'],
] as const)('fails on a %s Codex completion with fast settlement enabled', async (_kind, rows, error) => {
  await installFake('codex', [
    "require('node:fs').readFileSync(0)",
    'for (const row of ' + JSON.stringify(rows) + ') console.log(JSON.stringify(row))',
  ].join('\n'))
  const result = await runAgent({agent:'codex',cwd:dir,prompt,fastCliExit:true,
    signal:AbortSignal.timeout(4000),onEvent:() => {}})
  expect(result).toMatchObject({ok:false,error,diagnostic:{exitCode:0}})
  expect(result.diagnostic?.resultMs).toBeUndefined()
})

it.each(['complete','missing usage','invalid schema','batch approval'] as const)(
  'requires a complete structured result and usage before quick CLI exit (%s)',async variant=>{
    const rows = [
      variant==='invalid schema' ? {type:'item.completed',item:{type:'agent_message',text:'{"x":1}'}} : completedCodexTurn[0],
      variant==='missing usage' ? {type:'turn.completed'} : completedCodexTurn[1]
    ]
    await installFake('codex',[
      "require('node:fs').readFileSync(0)",
      'for (const row of '+JSON.stringify(rows)+') console.log(JSON.stringify(row))',
      'setTimeout(()=>{process.exitCode=12},1300)'
    ].join('\n'))
    const result=await runStructured({agent:'codex',cwd:dir,prompt,fastCliExit:true,
      ...(variant==='batch approval' && {batchApproved:true}),
      schema:{type:'object',required:['s'],properties:{s:{type:'string'}}},permissionMode:'plan',
      signal:AbortSignal.timeout(5000),onEvent:()=>{}})
    expect(result.ok).toBe(variant==='complete')
    if (variant==='complete') expect(result).toMatchObject({value:{s:'OK'},usage:completedUsage})
    else expect(result.diagnostic?.exitCode).toBe(12)
  })

it.each(['child','missing completion','commentary','tool preface'] as const)(
  'does not settle a structured Codex result from %s', async variant => {
    const parent = {type:'thread.started',thread_id:'main'}
    const rows = variant==='child' ? [
      parent, {type:'thread.started',thread_id:'child',parent_thread_id:'main'},
      ...completedCodexTurn.map(row=>({...row,thread_id:'child'}))
    ] : variant==='missing completion' ? [parent,completedCodexTurn[0]] :
      variant==='commentary' ? [parent,{type:'item.completed',item:{type:'agent_message',phase:'commentary',text:'{"s":"OK"}'}},completedCodexTurn[1]] :
        [parent,completedCodexTurn[0],{type:'item.started',item:{type:'command_execution',command:'test'}},completedCodexTurn[1]]
    await installFake('codex', [
      "require('node:fs').readFileSync(0)",
      'for (const row of '+JSON.stringify(rows)+') console.log(JSON.stringify(row))',
      variant==='child' ? "setTimeout(()=>console.log(JSON.stringify({type:'turn.failed',thread_id:'main',error:{message:'parent failed'}})),720)" : ''
    ].join('\n'))
    const result=await runStructured({agent:'codex',cwd:dir,prompt,fastCliExit:true,
      schema:{type:'object',required:['s'],properties:{s:{type:'string'}}},permissionMode:'plan',
      signal:AbortSignal.timeout(5000),onEvent:()=>{}})
    expect(result.ok).toBe(false)
    if (variant==='child') {
      expect(result.error).toContain('parent failed')
      expect(result.usage).toBeUndefined()
    }
    if (variant==='missing completion') expect(result.error).toContain('完成记录')
  })

it.each(['no completion','late tool','late message','valid after tool'] as const)(
  'binds a Codex vote to its own final completion without fast exit (%s)',async variant=>{
    // A dispatch in ask mode uses this read-only request, with no fast-exit flag.
    const [message,end] = completedCodexTurn
    const tool = {type:'item.completed',item:{type:'command_execution',command:'test',exit_code:0}}
    const next = {type:'item.completed',item:{type:'agent_message',text:'{"s":"NEW"}'}}
    const rows = variant==='no completion' ? [message] : variant==='late tool' ? [message,tool,end] :
      variant==='late message' ? [message,end,next] : [message,tool,next,end]
    await installFake('codex',[
      "require('node:fs').readFileSync(0)",
      'for (const row of '+JSON.stringify(rows)+') console.log(JSON.stringify(row))'
    ].join('\n'))
    const result=await runStructured({agent:'codex',cwd:dir,prompt,permissionMode:'plan',
      schema:{type:'object',required:['s'],properties:{s:{type:'string'}}},signal:AbortSignal.timeout(5000),onEvent:()=>{}})
    if (variant==='valid after tool') expect(result).toMatchObject({ok:true,value:{s:'NEW'},usage:completedUsage})
    else {
      expect(result.ok).toBe(false)
      expect(result.value).toBeUndefined()
      expect(result.invalidWire).toBeUndefined()
    }
  })

it.each([0,12])('does not let a successful earlier tool mask a later runner error (exit %i)',async exitCode=>{
  const rows=[{type:'item.completed',item:{type:'command_execution',exit_code:0}},...completedCodexTurn]
  await installFake('codex',[
    "require('node:fs').readFileSync(0)",
    'for (const row of '+JSON.stringify(rows)+') console.log(JSON.stringify(row))',
    "console.error('Failed to create unified exec process: registered Core launch requires an installed app')",
    'setTimeout(()=>{process.exitCode='+exitCode+'},850)'
  ].join('\n'))
  const result=await runStructured({agent:'codex',cwd:dir,prompt,permissionMode:'plan',fastCliExit:true,
    schema:{type:'object',required:['s'],properties:{s:{type:'string'}}},signal:AbortSignal.timeout(5000),onEvent:()=>{}})
  expect(result).toMatchObject({ok:false,diagnostic:{exitCode},failure:{kind:'launch'},usage:completedUsage})
  expect(result.value).toBeUndefined()
})

it('does not use the first turn usage for fast exit on a later unbilled receipt',async()=>{
  const rows=[...completedCodexTurn,completedCodexTurn[0],{type:'turn.completed'}]
  await installFake('codex',[
    "require('node:fs').readFileSync(0)",
    'for (const row of '+JSON.stringify(rows)+') console.log(JSON.stringify(row))',
    'setTimeout(()=>{process.exitCode=12},850)'
  ].join('\n'))
  const result=await runStructured({agent:'codex',cwd:dir,prompt,permissionMode:'plan',fastCliExit:true,
    schema:{type:'object',required:['s'],properties:{s:{type:'string'}}},signal:AbortSignal.timeout(5000),onEvent:()=>{}})
  expect(result).toMatchObject({ok:false,diagnostic:{exitCode:12},usage:completedUsage})
})

it('cancels a running child and its descendant', async () => {
  await installFake('codex', [
    "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    "child.on('spawn', () => console.log(child.pid))"
  ].join('\n'))
  const abort = new AbortController()
  const events: AgentEvent[] = []
  let descendant = 0
  try {
    const result = await runAgent({ agent: 'codex', prompt, signal: abort.signal, cwd: dir, onEvent: event => {
      events.push(event)
      if (event.kind === 'raw' && /^\d+$/.test(event.line)) {
        descendant = Number(event.line)
        abort.abort()
      }
    } })
    expect(result.ok).toBe(false)
    expect(events.filter(event => event.kind === 'done')).toMatchObject([{ kind: 'done', ok: false, summary: '已取消' }])
    expect(events.at(-1)?.kind).toBe('done')
    expect(descendant).toBeGreaterThan(0)
    await vi.waitFor(() => expect(() => process.kill(descendant, 0)).toThrow(), { timeout: 2000 })
  } finally {
    abort.abort()
    if (descendant) {
      try { process.kill(descendant, 'SIGKILL') } catch { /* Already gone. */ }
    }
  }
})

it.each(['start','new message','complete','crash','missing','partial','gap'] as const)('does not transfer an old receipt to a new Codex worker turn (%s)', async variant=>{
  const start = {type:'turn.started'}
  const next = {type:'item.completed',item:{type:'agent_message',text:'new answer'}}
  const missing = {type:'turn.completed'}
  const tail = {
    start:[start],
    'new message':[next],
    complete:[start,next,completedCodexTurn[1]],
    crash:[start,next],
    missing:[start,next,missing],
    partial:[start,next,{type:'turn.completed',usage:{input_tokens:2}}],
    gap:[start,next,missing,start,next,completedCodexTurn[1]]
  }[variant]
  await installFake('codex',[
    "require('node:fs').readFileSync(0)",
    'for (const row of '+JSON.stringify([...completedCodexTurn,...tail])+') console.log(JSON.stringify(row))',
    variant==='crash' ? 'process.exitCode=1' : '',
  ].join('\n'))
  const events:AgentEvent[]=[]
  const budget = {check:vi.fn(),record:vi.fn()}
  const result = await runAgent({agent:'codex',cwd:dir,prompt,fastCliExit:true,preview:vi.fn(),budget,model:'demo',
    connection:{id:'codex',name:'Codex',protocol:'codex-cli',provider:'openai',tierCount:1,models:[],
      prices:{demo:{input:1,output:2,cacheRead:1}}},
    signal:AbortSignal.timeout(5000),onEvent:e=>events.push(e)})
  const complete = ['complete','missing','partial','gap'].includes(variant)
  expect(result.ok).toBe(complete)
  const inputs = variant==='complete' || variant==='gap' ? 74 : variant==='partial' ? 39 : 37
  expect(result.usage?.inputTokens).toBe(inputs)
  expect(events.filter(e=>e.kind==='text')).toEqual(complete ? [{kind:'text',text:'new answer'}] : [])
  expect(budget.record).toHaveBeenCalledTimes(1)
  const [metered, estimated] = budget.record.mock.calls[0]
  const daily = addUsage(undefined,metered,estimated)
  expect(daily.tokens).toBe(inputs + (inputs === 74 ? 14 : 7))
  expect(daily.usd).toBeCloseTo(inputs === 74 ? 0.000102 : 0.000051, 10)
  expect(daily.estimated).toBe(true)
  expect(!!daily.unknownUsd).toBe(variant!=='complete')
  expect(!!daily.unknownTokens).toBe(variant!=='complete')
  if (variant!=='complete') expect(metered).toMatchObject({incompleteCost:true,incompleteTokens:true})
})

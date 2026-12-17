import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ConnectionProtocol, McpServerConfig, ModelConnection } from '../../../shared/types'
import { checkMcpEnvPresence } from './mcpConfig'
import { runAgent, runStructured, type AgentRunOptions } from './index'

const schema = {type:'object',required:['ok'],properties:{ok:{type:'boolean'}},additionalProperties:false}
const fixture = String.raw`
const fs = require('node:fs')
const [protocol, behavior, ...args] = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('--permission-mode <mode> "manual" --input-format stream-json --permission-prompts --permission-prompt-tool --safe-mode --setting-sources --strict-mcp-config')
  process.exit(0)
}
const index = args.indexOf('--mcp-config')
const file = index < 0 ? undefined : args[index+1]
const settings = args.indexOf('--settings')
const policy = settings >= 0 && fs.existsSync(args[settings+1]) ? JSON.parse(fs.readFileSync(args[settings+1],'utf8')) : undefined
const data = {args, file, config:file ? JSON.parse(fs.readFileSync(file,'utf8')) : undefined,
  mode:file ? fs.statSync(file).mode & 0o777 : undefined, policy,
  allowlist:process.env.CLAUDE_CODE_MCP_ALLOWLIST_ENV, connectors:process.env.ENABLE_CLAUDEAI_MCP_SERVERS,
  fixtureEnv:process.env.MCP_TEST_TOKEN === 'sample-mcp'}
console.log(JSON.stringify({type:'fixture_ready'}))
fs.writeFileSync('receipt.json',JSON.stringify(data))
function answer() {
  if (behavior === 'cancel') {setInterval(()=>{},1000); return}
  if (behavior === 'fail') {process.exitCode = 7; return}
  if (protocol === 'claude-cli') console.log(JSON.stringify({type:'result',subtype:'success',result:'done',structured_output:{ok:true}}))
  if (protocol === 'codex-cli') {
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{"ok":true}'}}))
    console.log(JSON.stringify({type:'turn.completed'}))
  }
  if (protocol === 'antigravity-cli') console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'done',structured_output:{ok:true}}}))
}
if (args.includes('--permission-prompt-tool')) process.stdin.once('data',answer)
else {process.stdin.resume();process.stdin.on('end',answer)}
`

let root: string, temp: string, script: string
const servers: McpServerConfig[] = [
  {id:'writer',name:'writer',transport:'stdio',command:process.execPath,args:['--version'],envKeys:['MCP_TEST_TOKEN'],enabled:true},
  {id:'reader',name:'reader',transport:'stdio',command:process.execPath,args:['--version'],enabled:true,readOnly:true},
  {id:'remote',name:'remote',transport:'http',url:'https://example.invalid/mcp',envKeys:['MCP_TEST_TOKEN'],enabled:true,readOnly:true},
  {id:'disabled',name:'disabled',transport:'stdio',command:'nonexistent-disabled-server',envKeys:['MCP_TEST_UNSET'],enabled:false,readOnly:true}
]

beforeEach(async () => {
  const scratch = resolve('.tmp-test')
  await mkdir(scratch,{recursive:true})
  root = await mkdtemp(join(scratch,'mcp-'))
  temp = join(root,'tmp')
  await mkdir(temp)
  script = join(root,'probe.cjs')
  await writeFile(script,fixture)
  for (const name of ['HOME','USERPROFILE']) vi.stubEnv(name,root)
  for (const name of ['TEMP','TMP','TMPDIR']) vi.stubEnv(name,temp)
  vi.stubEnv('MCP_TEST_TOKEN','sample-mcp')
  vi.stubEnv('MCP_TEST_UNSET',undefined)
  vi.stubEnv('CLAUDE_CODE_MCP_ALLOWLIST_ENV',undefined)
  vi.stubEnv('ENABLE_CLAUDEAI_MCP_SERVERS',undefined)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root,{recursive:true,force:true,maxRetries:3})
})

function options(protocol:ConnectionProtocol = 'claude-cli', behavior = 'ok'): AgentRunOptions {
  const connection: ModelConnection = {id:'fixture',name:'fixture',provider:'fixture',protocol,tierCount:1,
    executable:process.execPath,args:[script,protocol,behavior],models:[{id:'demo',label:'demo',enabled:true,level:'single'}]}
  return {agent:connection.id,model:'demo',connection,cwd:root,prompt:'fixture',signal:new AbortController().signal,
    permissionMode:'auto',mcpServers:servers,onEvent:()=>{}}
}
async function receipt() {
  return JSON.parse(await readFile(join(root,'receipt.json'),'utf8'))
}
async function clean() {
  expect((await readdir(temp)).filter(name=>name.startsWith('baton-mcp-'))).toEqual([])
}

it.each(['write','chat-plan','chat-auto','structured-plan','structured-auto'] as const)('passes only eligible servers for %s and removes the invocation file', async mode => {
  const opts = {...options(),...(mode==='chat-plan' && {permissionMode:'plan' as const,readOnlyChat:true}),
    ...(mode==='chat-auto' && {readOnlyChat:true}),
    ...(mode==='structured-plan' && {permissionMode:'plan' as const})}
  const result = mode.startsWith('structured') ? await runStructured({...opts,schema}) : await runAgent(opts)
  expect(result.ok).toBe(true)
  const data = await receipt()
  expect(data.args).toContain('--strict-mcp-config')
  expect(data.args.slice(-2)).toEqual(['--mcp-config',data.file])
  expect(data.file).toMatch(/baton-mcp-.*[\\/]mcp\.json$/)
  expect(Object.keys(data.config.mcpServers)).toEqual(mode==='write' ? ['writer','reader','remote'] : ['reader','remote'])
  expect(data.config.mcpServers.reader).toMatchObject({type:'stdio',args:['--version']})
  if (mode==='write') expect(data.config.mcpServers.writer.env).toEqual({MCP_TEST_TOKEN:'${MCP_TEST_TOKEN}'})
  expect(data.config.mcpServers.remote).toEqual({type:'http',url:'https://example.invalid/mcp',headers:{Authorization:'Bearer ${MCP_TEST_TOKEN}'}})
  expect(JSON.stringify(data.config)).not.toContain('sample-mcp')
  expect(data.args.join(' ')).not.toContain('sample-mcp')
  expect(data.allowlist).toBe('1')
  expect(data.connectors).toBe('false')
  expect(data.fixtureEnv).toBe(true)
  if (process.platform !== 'win32') expect(data.mode).toBe(0o600)
  expect(existsSync(data.file)).toBe(false)
  expect(existsSync(dirname(data.file))).toBe(false)
  await clean()
})

it.each(['omitted','disabled','write-only-plan','manual-approval','batch-approval'] as const)('keeps the original launch contract when MCP is unavailable in %s', async mode => {
  const opts = options()
  if (mode==='omitted') delete opts.mcpServers
  if (mode==='disabled') opts.mcpServers = [servers[3]]
  if (mode==='write-only-plan') { opts.mcpServers = [servers[0]]; opts.permissionMode='plan'; opts.readOnlyChat=true }
  if (mode==='manual-approval' || mode==='batch-approval') {
    opts.permissionMode='ask'; opts.onApproval=async()=>false; opts.batchApproved=mode==='batch-approval'
  }
  expect((await runAgent(opts)).ok).toBe(true)
  const data = await receipt()
  expect(data.args).toContain('--strict-mcp-config')
  expect(data.args).not.toContain('--mcp-config')
  expect(data.allowlist).toBeUndefined()
  expect(data.config).toBeUndefined()
  if (mode==='manual-approval') expect(data.args).toContain('--permission-prompt-tool')
  await clean()
})

it.each(['codex-cli','antigravity-cli'] as const)('does not reinterpret MCP settings as %s flags or weaken read-only policy', async protocol => {
  const result = await runStructured({...options(protocol),schema,permissionMode:'plan'})
  expect(result.ok).toBe(true)
  const data = await receipt()
  expect(data.args).not.toContain('--mcp-config')
  expect(data.config).toBeUndefined()
  if (protocol==='antigravity-cli') {
    expect(data.policy.permissions.deny).toContain('mcp(*)')
    expect(data.args).toContain('plan')
  } else expect(data.args).toContain('read-only')
  await clean()
})

it.each(['fail','cancel'] as const)('cleans the config after CLI %s', async behavior => {
  const controller = new AbortController()
  const pending = runAgent({...options('claude-cli',behavior),signal:controller.signal})
  if (behavior==='cancel') {
    try {
      await vi.waitFor(async()=>expect((await receipt()).file).toBeTruthy(),{timeout:10000})
      expect(existsSync((await receipt()).file)).toBe(true)
    } finally { controller.abort() }
  }
  const result = await pending
  expect(result.ok).toBe(false)
  const data = await receipt()
  expect(existsSync(dirname(data.file))).toBe(false)
  await clean()
}, 20000)

it('cleans up on a launch error and refuses a missing enabled credential before any process starts', async () => {
  const opts = options()
  opts.connection = {...opts.connection!,executable:join(root,'absent.exe')}
  expect((await runAgent(opts)).ok).toBe(false)
  await clean()
  expect(existsSync(join(root,'receipt.json'))).toBe(false)
  const missing = options()
  missing.mcpServers = [{...servers[0],envKeys:['MCP_TEST_UNSET']}]
  const result = await runAgent(missing)
  expect(result.ok).toBe(false)
  expect(result.error).toContain('writer')
  expect(result.error).toContain('MCP_TEST_UNSET')
  expect(result.error).toContain('设置 → MCP 工具')
  expect(existsSync(join(root,'receipt.json'))).toBe(false)
  await clean()
})

it('reports only boolean presence for requested MCP environment variables without exposing values or dropping keys above 128', () => {
  const status = checkMcpEnvPresence(['MCP_TEST_TOKEN', 'MCP_TEST_UNSET', 'EMPTY_VAR', 'bad name', '__proto__', 'MCP_TEST_TOKEN'], {
    MCP_TEST_TOKEN: 'sample-mcp',
    EMPTY_VAR: ''
  })
  expect(status).toEqual({ MCP_TEST_TOKEN: true, MCP_TEST_UNSET: false, EMPTY_VAR: false })
  expect(JSON.stringify(status)).not.toContain('sample-mcp')
  expect(checkMcpEnvPresence('not-an-array')).toEqual({})

  // Verify the cap covers the full MCP configuration budget (50 servers * 32 keys = 1600), not stopping at 128.
  const manyKeys = Array.from({ length: 200 }, (_, i) => `MCP_KEY_${i}`)
  const manyStatus = checkMcpEnvPresence(manyKeys, { MCP_KEY_0: 'set', MCP_KEY_199: 'set' })
  expect(Object.keys(manyStatus)).toHaveLength(200)
  expect(manyStatus.MCP_KEY_0).toBe(true)
  expect(manyStatus.MCP_KEY_150).toBe(false)
  expect(manyStatus.MCP_KEY_199).toBe(true)
})

it('rejects a pre-existing caller MCP override and cleans the generated file', async () => {
  const opts = options()
  opts.connection = {...opts.connection!,args:[...opts.connection!.args!,'--mcp-config','other.json']}
  expect((await runAgent(opts)).ok).toBe(false)
  expect(existsSync(join(root,'receipt.json'))).toBe(false)
  await clean()
})

it('resolves a configured bare executable through absolute PATH entries rather than the worktree', async () => {
  const program = basename(process.execPath)
  await writeFile(join(root,program),'fixture shadow, must never be selected')
  vi.stubEnv('PATH',['.',dirname(process.execPath),process.env.PATH ?? ''].join(delimiter))
  const opts = options()
  opts.mcpServers = [{...servers[1],command:program}]
  expect((await runAgent(opts)).ok).toBe(true)
  expect((await receipt()).config.mcpServers.reader.command).toBe(await realpath(process.execPath))
  await clean()
})

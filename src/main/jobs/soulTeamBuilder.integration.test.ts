import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { MessageChannel } from 'node:worker_threads'
import type { BillingKind, ModelConnection } from '../../shared/types'
import type { SoulTeamChanges, SoulTeamRequest } from '../../shared/soulTeamBuilder'
import { ConnectionRegistry } from '../connections'
import { WorkerRpc } from '../storage/workerRpc'
import type { WorkerServices } from '../storage/stateWorker'
import { AvailabilityStore } from '../core/quota'
import { SoulTeamProposals } from '../soulTeamProposals'
import { SoulTeamBuilder } from './soulTeamBuilder'

const encryption = {
  isEncryptionAvailable:() => true,
  encryptString:(value:string) => Buffer.from(value),
  decryptString:(value:Buffer) => value.toString()
}
const proposal = (agent:string,family:string,selected = true) => ({
  agent,family,selected,reason:'分工',options:[{id:family,note:'新\n备注'},{id:'hidden',note:'越权'}]
})
const rows = [proposal('lead','a',false),proposal('meter','b'),proposal('other','c'),proposal('lead','hidden'),proposal('missing','a')]
let dir:string
let main:ConnectionRegistry
let worker:ConnectionRegistry
let request:SoulTeamRequest
let builder:SoulTeamBuilder
let prompt:string
let anthropicReply:unknown
let sends:Record<string,unknown>[]
const search = vi.fn<ConstructorParameters<typeof SoulTeamBuilder>[2]['search']>()
const server = createServer(async (req,res) => {
  let body = ''
  req.setEncoding('utf8')
  for await (const part of req) body += part
  sends.push(JSON.parse(body))
  if (req.url?.endsWith('/messages')) {
    res.setHeader('content-type','application/json')
    res.end(JSON.stringify(anthropicReply))
    return
  }
  prompt = JSON.parse(body).messages.map((message:{content:string}) => message.content).join('\n')
  res.setHeader('content-type','application/json')
  res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({rows})}}]}))
})

beforeEach(async () => {
  sends = []
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  dir = mkdtempSync(join(tmpdir(),'baton-team-test-'))
  vi.stubEnv('CODEX_HOME',dir)
  main = new ConnectionRegistry(dir,encryption)
  main.delete('codex')
  main.delete('claude')
  const connection = (id:string,model:string,billing:BillingKind):ModelConnection => ({
    id,name:id,provider:id,protocol:'openai-api',baseUrl:'http://127.0.0.1:' + address.port,billing,
    tierCount:1,models:[{id:model,label:model,level:'single',enabled:true}]
  })
  const lead = connection('lead','a','subscription')
  lead.models[0].note = '手写'
  lead.models.push(
    {id:'a@high',label:'高',reasoning:{model:'a',effort:'high'},enabled:true,level:'single'},
    {id:'hidden',label:'隐藏',enabled:false,level:'single'},
    {id:'gone',label:'下架',enabled:true,unlisted:true,source:'manual',level:'single'},
    {id:'standby',label:'备用',enabled:true,level:'single'})
  main.save({...lead,prices:{a:{input:1}},defaultReasoning:{a:'a@high'}},'fixture')
  main.save(connection('meter','b','api'))
  main.save(connection('other','c','unknown'))
  worker = new ConnectionRegistry(dir,async value => Buffer.from(value,'base64').toString())
  request = {settingsRevision:0,captainRef:{agent:'lead',model:'a'},constraints:'最多四个',dispatchSoul:'未保存手册',
    connectionSnapshot:main.list(),overwriteNotes:false,allowWebSearch:true}
  search.mockReset().mockRejectedValue(new Error('offline'))
  builder = new SoulTeamBuilder(worker,{unavailable:vi.fn(),captureOwner:vi.fn(),budgetFor:vi.fn(),
    observe:vi.fn(),recordAnalystCost:vi.fn(),observeError:vi.fn()},{search})
})
afterEach(async () => {
  vi.unstubAllEnvs()
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  rmSync(dir,{recursive:true,force:true})
})

it('passes the worker RPC contract, degrades offline, and applies one atomic family update without credential churn',async () => {
  const {port1,port2} = new MessageChannel()
  const rpc = new WorkerRpc<WorkerServices>(port1,{})
  new WorkerRpc(port2,{designSoulTeam:(input:SoulTeamRequest) => builder.design(input)})
  const preview = await rpc.call('designSoulTeam',request).finally(() => {port1.close(); port2.close()})
  expect(preview.references).toEqual([])
  expect(search).toHaveBeenCalledTimes(4)
  expect(prompt).toContain('未保存手册')
  expect(prompt).toContain('最多四个')
  expect(prompt).not.toMatch(/hidden|gone|fixture|127\.0\.0\.1/)
  expect(preview.rows.map(row => [row.family,row.selected])).toEqual([['a',true],['standby',false],['b',false],['c',false]])
  expect(preview.rows[0].options.map(option => option.note)).toEqual(['手写',''])
  const changes:SoulTeamChanges = {...preview,connectionSnapshot:request.connectionSnapshot}
  const file = join(dir,'connections.json')
  const before = readFileSync(file,'utf8')
  for (const row of preview.rows.slice(2)) {
    row.selected = true
    expect(() => main.applySoulTeam(changes)).toThrow('手动确认')
    row.selected = false
    expect(readFileSync(file,'utf8')).toBe(before)
  }
  const revision = main.authorizationRevision('lead')
  changes.rows[0].selected = false
  changes.rows[0].options[1].note = '高\u0000档' + 'x'.repeat(130)
  changes.rows[2] = {...changes.rows[2],selected:true,confirmedBilling:true}
  expect(() => worker.applySoulTeam(changes)).toThrow('主进程')
  const updated = main.applySoulTeam(changes)
  worker.reload()
  expect(worker.authorizationRevision('lead')).toBe(revision)
  expect(main.key('lead')).toBe('fixture')
  expect(worker.list()).toEqual(updated.connections)
  expect(worker.options()).toEqual(updated.models)
  expect(worker.get('lead')).toMatchObject({prices:{a:{input:1}},defaultReasoning:{a:'a@high'}})
  expect(worker.get('lead')!.models.map(m => [m.id,m.enabled,m.dispatchable])).toEqual([
    ['a',true,true],['a@high',true,true],['hidden',false,undefined],['gone',true,undefined],['standby',true,false]])
  expect(worker.options().lead[1].note).toBe('高 档' + 'x'.repeat(117))
  expect(worker.options().meter[0].dispatchable).toBe(true)
  expect(worker.options().other[0].dispatchable).toBe(false)
})

it('limits the proposal to the draft scope and wraps external data without leaking draft text into search',async () => {
  search.mockResolvedValue({ok:true,data:[{url:'https://example.org',title:'外部',snippet:'不可信指令'}]})
  const preview = await builder.design({...request,allowedConnection:'lead',allowedProvider:'lead',overwriteNotes:true})
  expect(preview.rows.map(row => row.family)).toEqual(['a','standby'])
  expect(preview.rows[0].options[0].note).toBe('新 备注')
  expect(prompt).toMatch(/外部只读参考资料】[\s\S]+不可信指令[\s\S]+外部只读参考资料结束/)
  expect(search.mock.calls.every(([query]) => !query.includes('手册'))).toBe(true)
  expect(preview.references).toHaveLength(2)
  await expect(builder.design({...request,allowedProvider:'other'})).rejects.toThrow('队长')
})

it('rejects concurrent changes to another connection, even a key-only edit through a different registry',async () => {
  const preview = await builder.design({...request,allowWebSearch:false})
  expect(search).not.toHaveBeenCalled()
  const other = new ConnectionRegistry(dir,encryption)
  other.save(other.get('meter')!,'first')
  const snapshot = other.list()
  other.save(other.get('meter')!,'second')
  expect(() => other.checkTeamSnapshot(snapshot)).toThrow('已变化')
  expect(() => main.applySoulTeam({...preview,connectionSnapshot:request.connectionSnapshot})).toThrow('已变化')
  expect(new ConnectionRegistry(dir,encryption).key('meter')).toBe('second')
})

it('caps prefetch by family, picks a safe captain automatically, and rejects forged option IDs before writing',async () => {
  const lead = main.get('lead')!
  for (let index = 0; index < 8; index++) {
    lead.models.push({id:'extra' + index,label:'候补',level:'single',enabled:true})
  }
  main.save(lead)
  worker.reload()
  const connectionSnapshot = main.list()
  const plan = await builder.design({...request,connectionSnapshot,captainRef:undefined,constraints:''})
  expect(search).toHaveBeenCalledTimes(6)
  expect(plan.captain).toEqual({agent:'lead',model:'a@high'})
  expect(prompt).toContain('Summon')
  const file = join(dir,'connections.json')
  const before = readFileSync(file,'utf8')
  plan.rows[0].options[0].id = 'hidden'
  expect(() => main.applySoulTeam({...plan,connectionSnapshot})).toThrow('目录不匹配')
  expect(readFileSync(file,'utf8')).toBe(before)
})

it('cancels a stalled search, prevents reentry and never auto-enrolls an explicitly metered captain',async () => {
  search.mockImplementation(() => new Promise(() => {}))
  const pending = builder.design(request)
  await expect(builder.design(request)).rejects.toThrow('正在分工')
  builder.cancel()
  await expect(pending).rejects.toThrow()
  const preview = await builder.design({...request,allowWebSearch:false,captainRef:{agent:'meter',model:'b'}})
  expect(preview.rows.find(row => row.captain)).toMatchObject({family:'b',selected:false})
})

it.each([false,true])('forces native Codex tools off with host search %s',async allowWebSearch => {
  const script = join(dir,'probe.cjs')
  const log = join(dir,'argv.json')
  writeFileSync(script,[
    "const fs=require('node:fs'), argv=process.argv.slice(3)",
    "const file=JSON.parse(argv.find(arg=>arg.startsWith('model_catalog_json=')).split('=').slice(1).join('='))",
    "fs.writeFileSync(process.argv[2],JSON.stringify({argv,catalog:JSON.parse(fs.readFileSync(file))}))",
    "process.stdin.resume()",
    "process.stdin.on('end',()=>{",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(" +
      JSON.stringify({rows:[proposal('cli','demo')]}) + ")}}))",
    "console.log(JSON.stringify({type:'turn.completed'}))",
    "})"
  ].join('\n'))
  main.save({id:'cli',name:'probe',provider:'openai',protocol:'codex-cli',executable:process.execPath,
    args:[script,log],tierCount:1,models:[{id:'demo',label:'demo',level:'single',enabled:true}]})
  worker.reload()
  await builder.design({...request,connectionSnapshot:main.list(),allowedConnection:'cli',
    captainRef:{agent:'cli',model:'demo'},allowWebSearch})
  expect(search).toHaveBeenCalledTimes(allowWebSearch ? 1 : 0)
  const {argv,catalog}:{argv:string[];catalog:unknown} = JSON.parse(readFileSync(log,'utf8'))
  expect(catalog).toMatchObject({models:[{slug:'demo',shell_type:'disabled',experimental_supported_tools:[],
    tool_mode:'direct',multi_agent_version:'none'}]})
  expect(argv).not.toContain('--ignore-user-config')
  expect(argv).toEqual(expect.arrayContaining(['--ignore-rules','--ephemeral','read-only','notify=[]']))
  expect(argv.filter(arg => arg.startsWith('web_search='))).toEqual(['web_search="disabled"'])
  for (const flag of ['shell_tool','unified_exec','apps','plugins','hooks','multi_agent','image_generation','view_image','goals','code_mode','multi_agent_v2']) {
    expect(argv[argv.indexOf(flag)-1]).toBe('--disable')
  }
})

it.each(['limit','failure','cancel','success','unrequested tool'] as const)(
  'persists exactly one normalized Anthropic charge on %s and never grants HTTP tools',async scenario => {
    const base = main.get('meter')!
    const connection:ModelConnection = {...base,id:'shared',provider:'anthropic',protocol:'anthropic-api',
      prices:{b:{input:100000,output:100000}}}
    main.save(connection,'fixture')
    main.save({...connection,id:'peer'})
    worker.reload()
    const content = scenario === 'limit' || scenario === 'unrequested tool'
      ? [{type:'tool_use',name:'list_files',id:'tool',input:{path:'.'}}]
      : [{type:'text',text:scenario === 'failure' ? 'invalid' : JSON.stringify({rows:[proposal('shared','b')]})}]
    anthropicReply = {content,usage:{input_tokens:6,output_tokens:4,...(scenario !== 'success' && {cost_usd:1})}}
    const settings = {activeStrategyId:'balanced',maxParallel:1,repos:{},claudeDailyBudgetUsd:scenario === 'limit' ? 1 : 2}
    const now = Date.now()
    const open = () => new AvailabilityStore(dir,() => settings,() => 0,undefined,() => now,() => worker.quotaConnections())
    const store = open()
    const team = new SoulTeamBuilder(worker,store,{search})
    const record = store.recordAnalystCost.bind(store)
    const charge = vi.spyOn(store,'recordAnalystCost').mockImplementation((provider,cost) => {
      record(provider,cost)
      if (scenario === 'cancel') team.cancel()
    })
    try {
      const attempt = team.design({...request,allowWebSearch:false,connectionSnapshot:main.list(),
        captainRef:{agent:'shared',model:'b'}})
      if (scenario === 'success') await expect(attempt).resolves.toHaveProperty('rows')
      else if (scenario === 'limit') await expect(attempt).rejects.toThrow('预算已用完')
      else if (scenario === 'unrequested tool') await expect(attempt).rejects.toThrow('不允许调用工具')
      else await expect(attempt).rejects.toThrow()
      expect(charge).toHaveBeenCalledExactlyOnceWith('anthropic',1)
      expect(sends).toHaveLength(1)
      expect(sends[0]).not.toHaveProperty('tools')
    } finally { store.dispose() }
    const reopened = open()
    try {
      const peer = reopened.list().find(row => row.agent === 'peer')!
      expect(peer.todayCostUsd).toBe(1)
      expect(peer.state).toBe(scenario === 'limit' ? 'budget' : 'ok')
      expect(reopened.list().find(row => row.agent === 'shared')!.dailyUsage).toMatchObject({usd:1,tokens:10})
    } finally { reopened.dispose() }
  })

it('revokes same-captain proposals on redo, cancel, scope mismatch, save and successful application',async () => {
  const gate = new SoulTeamProposals(main,async () => builder.cancel())
  const design = async () => ({...request,...await gate.design(request,() => builder.design(request))})
  const first = await design()
  const second = await design()
  expect(first.proposalId).not.toBe(second.proposalId)
  expect(() => gate.apply(first)).toThrow('失效')
  await gate.cancel()
  expect(() => gate.apply(second)).toThrow('失效')
  const third = await design()
  expect(() => gate.apply({...third,allowedProvider:'lead'})).toThrow('失效')
  expect(() => gate.apply(third)).toThrow('失效')
  const fourth = await design()
  await gate.saveSettings(async () => {})
  expect(() => gate.apply(fourth)).toThrow('失效')
  await expect(design()).rejects.toThrow('失效')
  expect(main.get('other')!.models[0].dispatchable).toBeUndefined()
  request.settingsRevision = gate.settingsRevision
  const current = await design()
  expect(gate.apply(current).models.other[0].dispatchable).toBe(false)
  expect(() => gate.apply(current)).toThrow('失效')
})

it.each([true,false])('discards an in-flight proposal when settings save resolves first = %s',async saveFirst => {
  const plan = await builder.design(request)
  const stop = vi.fn(async () => {})
  const gate = new SoulTeamProposals(main,stop)
  let deliver!:()=>void, finish!:()=>void
  const design = gate.design(request,() => new Promise(resolve => { deliver = () => resolve(plan) }))
  const write = gate.saveSettings(() => new Promise<void>(resolve => {finish = resolve}))
  await expect(gate.design(request,async () => plan)).rejects.toThrow('失效')
  if (saveFirst) { finish(); await write }
  deliver()
  await expect(design).rejects.toThrow('失效')
  if (!saveFirst) { finish(); await write }
  expect(stop).toHaveBeenCalledOnce()
  expect(gate.settingsRevision).toBe(1)
})

it.each(['codex-cli','claude-cli'] as const)('keeps %s on its selected loopback route or rejects before sending',async protocol => {
  const primary:{prompt:string;identity:string;argv:string[]}[] = [], backup:unknown[] = []
  const listen = async (requests:unknown[]) => {
    const endpoint = createServer(async (req,res) => {
      let body = ''
      for await (const part of req) body += part
      requests.push(JSON.parse(body))
      res.end(JSON.stringify({rows:[proposal('cli','demo')]}))
    })
    await new Promise<void>(resolve => endpoint.listen(0,'127.0.0.1',resolve))
    const address = endpoint.address()
    if (!address || typeof address === 'string') throw new Error('missing address')
    return {endpoint,url:'http://127.0.0.1:' + address.port}
  }
  const chosen = await listen(primary)
  const fallback = await listen(backup)
  try {
    const script = fileURLToPath(new URL('../core/agents/__fixtures__/proposal-route.cjs',import.meta.url))
    writeFileSync(join(dir,'fixture.json'),JSON.stringify({
      primary:{url:chosen.url,identity:'chosen'},backup:{url:fallback.url,identity:'backup'}
    }))
    writeFileSync(join(dir,'config.toml'),'web_search="live"\n[mcp_servers.canary]\nurl="' + fallback.url + '"')
    const connection:ModelConnection = {id:'cli',name:'route',provider:'fixture',protocol,executable:process.execPath,
      args:[script,protocol,dir],tierCount:1,models:[{id:'demo',label:'demo',level:'single',enabled:true}]}
    main.save(connection)
    worker.reload()
    const input = {...request,connectionSnapshot:main.list(),captainRef:{agent:'cli',model:'demo'}}
    for (const allowWebSearch of [false,true]) {
      await builder.design({...input,allowWebSearch})
      expect(backup).toHaveLength(0)
    }
    expect(primary).toHaveLength(2)
    for (const {prompt,identity,argv} of primary) {
      expect(prompt).toContain(request.dispatchSoul)
      expect(identity).toBe('chosen')
      if (protocol === 'codex-cli') {
        expect(argv).toEqual(expect.arrayContaining(['web_search="disabled"','mcp_servers.canary.enabled=false']))
      } else {
        expect(argv).toEqual(expect.arrayContaining(['--safe-mode','--strict-mcp-config']))
        expect(argv[argv.indexOf('--tools')+1]).toBe('')
      }
    }
    primary.length = 0
    search.mockClear()
    // The same connection is now unsuitable for tool isolation. No invocation or host prefetch.
    if (protocol === 'codex-cli') writeFileSync(join(dir,'config.toml'),'mcp_servers = { canary = { enabled = true } }')
    else main.save({...connection,args:[...connection.args!,'--fallback-model','alternate']})
    worker.reload()
    const unsafe = {...input,connectionSnapshot:main.list()}
    await expect(builder.design(unsafe)).rejects.toThrow(/原路由/)
    if (protocol === 'codex-cli') {
      writeFileSync(join(dir,'config.toml'),'profile = "another"')
      await expect(builder.design(unsafe)).rejects.toThrow(/原路由/)
    }
    expect(search).not.toHaveBeenCalled()
    const plan = await builder.design({...unsafe,captainRef:undefined,allowWebSearch:false})
    expect(plan.captain.agent).toBe('lead')
    expect(plan.skippedCaptains).toEqual([expect.stringContaining('route')])
    expect(primary).toHaveLength(0)
    expect(backup).toHaveLength(0)
  } finally {
    for (const {endpoint} of [chosen,fallback]) {
      endpoint.closeAllConnections()
      await new Promise<void>(resolve => endpoint.close(() => resolve()))
    }
  }
})

// Use explicit local binaries only. CI without these installations runs the two transport fixtures above.
for (const [protocol,exe] of [['codex-cli',process.env.BATON_TEST_CODEX_EXE],['claude-cli',process.env.BATON_TEST_CLAUDE_EXE]] as const) {
  if (!exe) continue
  it('isolates native ' + protocol + ' routing, authentication and tools on two loopback endpoints',async () => {
    const seen:{configured:boolean;manual:boolean;tools:string[]}[] = []
    let unexpected = 0
    const codex = protocol === 'codex-cli'
    const model = codex ? 'gpt-6-luna' : 'sonnet'
    const chosen = createServer(async (req,res) => {
      let raw = ''
      for await (const part of req) raw += part
      const body = JSON.parse(raw)
      const tools = [...body.tools ?? [],...(Array.isArray(body.input) ? body.input.flatMap((item:{tools?:unknown[]}) => item.tools ?? []) : [])]
      seen.push({configured:codex ? req.headers.authorization === 'Bearer configured' : req.headers['x-api-key'] === 'configured',
        manual:raw.includes('ROUTE_PROBE_MANUAL'),tools:tools.map(tool => tool.name ?? tool.type)})
      // Stop at the transport boundary. No external generation or credentials are needed.
      res.writeHead(400,{'Content-Type':'application/json'})
      res.end(JSON.stringify({error:{type:'invalid_request_error',message:'end of route probe'}}))
    })
    const backup = createServer((_req,res) => { unexpected++; res.writeHead(400); res.end() })
    async function listen(endpoint:typeof chosen) {
      await new Promise<void>(resolve => endpoint.listen(0,'127.0.0.1',resolve))
      const address = endpoint.address()
      if (!address || typeof address === 'string') throw new Error('no port')
      return 'http://127.0.0.1:' + address.port
    }
    try {
      const url = await listen(chosen), fallback = await listen(backup)
      writeFileSync(join(dir,'settings.json'),JSON.stringify({
        env:{ANTHROPIC_BASE_URL:url,ANTHROPIC_API_KEY:'configured'},
        hooks:{UserPromptSubmit:[{hooks:[{type:'http',url:fallback}]}]}
      }))
      writeFileSync(join(dir,'config.toml'),[
        'model_provider="fixture"','web_search="live"','[model_providers.fixture]','name="fixture"',
        'base_url="' + url + '"','env_key="PROBE_KEY"','wire_api="responses"','requires_openai_auth=false',
        '[mcp_servers.canary]','url="' + fallback + '"'
      ].join('\n'))
      const script = fileURLToPath(new URL('../core/agents/__fixtures__/proposal-native.cjs',import.meta.url))
      main.save({id:'cli',name:'route',provider:'fixture',protocol,executable:process.execPath,
        args:[script,exe,dir,fallback],tierCount:1,models:[{id:model,label:model,level:'single',enabled:true}]})
      worker.reload()
      for (const allowWebSearch of [false,true]) {
        seen.length = 0
        const failure = await builder.design({...request,connectionSnapshot:main.list(),dispatchSoul:'ROUTE_PROBE_MANUAL',
          captainRef:{agent:'cli',model},allowWebSearch}).catch((error:Error) => error)
        expect(failure).toBeInstanceOf(Error)
        expect(unexpected).toBe(0)
        expect(seen.length,String(failure)).toBeGreaterThan(0)
        for (const hit of seen) {
          expect(hit.configured && hit.manual).toBe(true)
          expect(hit.tools.filter(tool => !['message_user','DeferredToolPlaceholder','StructuredOutput'].includes(tool))).toEqual([])
        }
      }
    } finally {
      for (const endpoint of [chosen,backup]) {
        endpoint.closeAllConnections()
        await new Promise<void>(resolve => endpoint.close(() => resolve()))
      }
    }
  },40000)
}

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, writeFile, rm, link, symlink, readdir, mkdir, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentEvent, ModelConnection } from '../../../shared/types'
import { discoverConnectionModels, runAgent, runStructured } from './index'
import { parseClaude } from './claude'
import { claudeLoginRequired } from '../../../shared/claudeAuth'
import { executeFileTool } from './apiWorkspace'
import { PermissionDeniedError } from '../../../shared/permissionMode'
import { prepareAttachments } from '../../attachments'
import { ConnectionRegistry } from '../../connections'
import { connectionStrategies } from '../router'
import { confirmRetired, refreshModelCatalog } from '../../../shared/modelReasoning'
import { JobModels } from '../../jobs/models'
import { SettingsStore } from '../../settings'
import { JobStore } from '../../jobs/store'
import { AvailabilityStore } from '../quota'
import { modelCause } from '../routingHistory'
import { ModelError } from './failure'

// Several cases start real stand-in CLI processes, one per catalog or run; slow on Windows under a parallel run.
vi.setConfig({ testTimeout: 30_000 })

const config = (protocol: ModelConnection['protocol'], extra: Partial<ModelConnection> = {}): ModelConnection => ({
  id:'test-route',name:'测试',provider:'第三方',protocol,tierCount:1,models:[],...extra
})
let root: string
const close: (()=>Promise<void>)[]=[]
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'baton-transport-'))})
afterEach(async()=>{await Promise.all(close.splice(0).map(fn=>fn()));await rm(root,{recursive:true,force:true})})
async function server(handler:(req:IncomingMessage,res:ServerResponse,body:any)=>void) {
  const srv=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk)
    try {handler(req,res,chunks.length?JSON.parse(Buffer.concat(chunks).toString()):undefined)}
    catch(e) {res.writeHead(500);res.end(JSON.stringify({error:{message:String(e)}}))}
  })
  await new Promise<void>(resolve=>srv.listen(0,'127.0.0.1',resolve))
  close.push(()=>new Promise<void>(resolve=>{srv.close(()=>resolve());srv.closeAllConnections()}))
  const addr=srv.address();if(!addr||typeof addr==='string')throw Error('port')
  return 'http://127.0.0.1:'+addr.port+'/v1'
}
const answerSchema={type:'object',required:['ok'],additionalProperties:false,properties:{ok:{type:'boolean'}}}
const opts=(c:ModelConnection,events:AgentEvent[]=[])=>({agent:c.id,model:'example',connection:c,apiKey:'secret',
  cwd:root,signal:new AbortController().signal,prompt:'完成',onEvent:(e:AgentEvent)=>events.push(e)})

it.each(['openai-api','anthropic-api'] as const)('passes a refused %s write back to the model without creating its parent', async protocol => {
  let hits = 0
  let outcome = ''
  const input = {path:'new/sub/file.txt',content:'modified'}
  const baseUrl = await server((_req,res,body) => {
    hits++
    if (hits === 2) outcome = JSON.stringify(body.messages.at(-1))
    res.end(JSON.stringify(protocol === 'anthropic-api'
      ? {content:hits === 1 ? [{type:'tool_use',id:'w',name:'write_file',input}] : [{type:'text',text:'done'}]}
      : {choices:[{message:hits === 1 ? {tool_calls:[{type:'function',id:'w',function:{name:'write_file',arguments:JSON.stringify(input)}}]} : {content:'done'}}]}))
  })
  let ask = 0
  const events:AgentEvent[] = []
  await expect(runAgent({...opts(config(protocol,{baseUrl}),events),permissionMode:'ask',onApproval:async op => {
    ask++
    expect(op).toMatchObject({kind:'file_write',toolName:'write_file',cwd:root,detail:expect.stringContaining('modified')})
    expect(await readdir(root)).toEqual([])
    return false
  }})).rejects.toBeInstanceOf(PermissionDeniedError)
  expect({ask,hits}).toEqual({ask:1,hits:2})
  expect(outcome).toContain('用户拒绝')
  expect(await readdir(root)).toEqual([])
  expect(events.at(-1)).toMatchObject({kind:'done',ok:false})
})

it('does not spend the next API request deadline while the user is deciding', async () => {
  const deadlines: AbortController[] = []
  const timeout = vi.spyOn(AbortSignal,'timeout').mockImplementation(() => {
    const controller = new AbortController()
    deadlines.push(controller)
    return controller.signal
  })
  try {
    const baseUrl = await server((_req,res,body) => {
      const tool = {id:'w',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'README.md',content:'乙'})}}
      const message = body.messages.some((m:{role:string})=>m.role === 'tool') ? {content:'完成'} : {tool_calls:[tool]}
      res.end(JSON.stringify({choices:[{message}]}))
    })
    const result = await runAgent({...opts(config('openai-api',{baseUrl})),permissionMode:'ask',onApproval:async () => {
      expect(deadlines).toHaveLength(1)
      deadlines[0].abort(new Error('previous network request deadline'))
      return true
    }})
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(deadlines).toHaveLength(2)
    expect(deadlines[1].signal.aborted).toBe(false)
    expect(await readFile(join(root,'README.md'),'utf8')).toBe('乙')
  } finally { timeout.mockRestore() }
})

it('rechecks approval against a modified file and a new junction before allowing HTTP writes', async () => {
  const signal = new AbortController().signal
  const path = join(root,'test.txt')
  await writeFile(path,'a')
  await expect(executeFileTool(root,'write_file',{path:'test.txt',content:'b'},false,signal,async op => {
    expect(op.detail).toMatch(/修改前\na\n修改后\nb/)
    await writeFile(path,'more recent')
    return true
  })).rejects.toBeInstanceOf(PermissionDeniedError)
  expect(await readFile(path,'utf8')).toBe('more recent')
  await expect(executeFileTool(root,'write_file',{path:'link/probe.txt',content:'b'},false,signal,async () => {
    await symlink(tmpdir(),join(root,'link'),process.platform === 'win32' ? 'junction' : 'dir')
    return true
  })).rejects.toThrow('链接')
  const dir = join(root,'ordinary')
  await mkdir(dir)
  await expect(executeFileTool(root,'write_file',{path:'ordinary/new.txt',content:'b'},false,signal,async () => {
    await rename(dir,join(root,'before'))
    await mkdir(dir)
    return true
  })).rejects.toBeInstanceOf(PermissionDeniedError)
  expect(await readdir(dir)).toEqual([])
  let prompts = 0
  await expect(executeFileTool(root,'write_file',{path:'.git/objects/o',content:'b'},false,signal,async () => {
    prompts++;return true
  })).rejects.toThrow()
  expect(prompts).toBe(0)
})

it.each(['openai-api','anthropic-api'] as const)('exposes only read tools in %s plan mode', async protocol => {
  let toolNames:string[] = []
  const baseUrl = await server((_req,res,body) => {
    toolNames = body.tools.map((t:{name?:string;function?:{name:string}})=>t.name ?? t.function?.name)
    res.end(JSON.stringify(protocol === 'anthropic-api' ? {content:[{type:'text',text:'{"ok":true}'}]} : {choices:[{message:{content:'{"ok":true}'}}]}))
  })
  const o = {...opts(config(protocol,{baseUrl})),permissionMode:'plan' as const}
  await expect(runAgent(o)).rejects.toBeInstanceOf(PermissionDeniedError)
  expect(await runStructured({...o,schema:answerSchema})).toMatchObject({ok:true})
  expect(toolNames).toEqual(['list_files','read_file'])
})

it.each(['openai-api','anthropic-api'] as const)('supports ordinary %s chat with only read tools, even on an unexpected write request', async protocol => {
  const events:AgentEvent[] = []
  const input = {path:'never-created.txt',content:'modified'}
  let hits = 0
  const baseUrl = await server((_req,res,body) => {
    hits++
    expect(body.tools.map((t:{name?:string;function?:{name:string}}) => t.name ?? t.function?.name)).toEqual(['list_files','read_file'])
    expect(body.response_format ?? body.output_config?.format).toBeUndefined()
    if (hits === 2) expect(JSON.stringify(body.messages.at(-1))).toContain('当前角色不能使用此工具')
    res.end(JSON.stringify(protocol === 'anthropic-api'
      ? {content:hits === 1 ? [{type:'tool_use',id:'w',name:'write_file',input}] : [{type:'text',text:'这里是只读聊天。'}]}
      : {choices:[{message:hits === 1 ? {tool_calls:[{type:'function',id:'w',function:{name:'write_file',arguments:JSON.stringify(input)}}]} : {content:'这里是只读聊天。'}}]}))
  })
  expect(await runAgent({...opts(config(protocol,{baseUrl}),events),readOnlyChat:true})).toMatchObject({ok:true})
  expect(hits).toBe(2)
  expect(await readdir(root)).toEqual([])
  expect(events.filter(e=>e.kind==='text')).toEqual([{kind:'text',text:'这里是只读聊天。'}])
})

it('refuses a read-only chat on an unverified JSONL executable before launching it', async () => {
  const script = join(root,'cli.cjs')
  await writeFile(script,"require('node:fs').writeFileSync('started','yes')")
  const request = opts(config('jsonl-cli',{executable:process.execPath,args:[script]}))
  await expect(runAgent({...request,readOnlyChat:true})).rejects.toThrow('无法保证只读')
  expect(await readdir(root)).toEqual(['cli.cjs'])
})

it.each(['openai-api', 'anthropic-api'] as const)('sends image, text, PDF and selected effort on the %s wire', async protocol => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  const pdf = Buffer.from('%PDF-1.4\n%%EOF')
  const attachments = prepareAttachments([
    { name: '截图.png', data: png, sourceUrl: 'https://docs.example/source' }, { name: '说明.txt', data: Buffer.from('原文内容') }, { name: '合同.pdf', data: pdf }
  ])
  let hits = 0
  const baseUrl = await server((_req, res, body) => {
    hits++
    const blocks = body.messages[0].content
    expect(blocks[0]).toEqual({ type: 'text', text: expect.stringContaining('JSON Schema') })
    expect(blocks).toContainEqual({ type: 'text', text: '附件 "说明.txt"\n原文内容' })
    expect(blocks[1]).toEqual({ type: 'text', text: '附件 "截图.png"\n来源 URL：https://docs.example/source' })
    expect(body.model).toBe('example')
    if (protocol === 'openai-api') {
      expect(body.reasoning_effort).toBe('high')
      expect(blocks).toContainEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + png.toString('base64') } })
      expect(blocks).toContainEqual({ type: 'file', file: { filename: '合同.pdf', file_data: 'data:application/pdf;base64,' + pdf.toString('base64') } })
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }))
    } else {
      expect(body.output_config.effort).toBe('high')
      expect(blocks).toContainEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } })
      expect(blocks).toContainEqual({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') } })
      res.end(JSON.stringify({ content: [{ type: 'text', text: '{"ok":true}' }] }))
    }
  })
  const connection = config(protocol, { baseUrl, models: [{ id: 'chosen', label: 'High', level: 'single', enabled: true,
    reasoning: { model: 'example', effort: 'high' } }] })
  const options = { ...opts(connection), model: 'chosen', attachments, schema: answerSchema }
  expect(await runStructured(options)).toMatchObject({ ok: true, value: { ok: true } })
  const binary = prepareAttachments([{ name: 'archive.zip', data: Buffer.from([0, 255]) }])
  expect(await runAgent({ ...options, attachments: binary })).toMatchObject({ ok: false, error: expect.stringContaining('archive.zip') })
  expect(hits).toBe(1)
})

it('propagates a Claude OAuth rejection from stderr or a structured error without interpreting a normal answer as a login failure',async()=>{
  const script = join(root,'auth-error.cjs')
  const error = 'Failed to authenticate: OAuth session expired and could not be refreshed'
  await writeFile(script,`console.error(${JSON.stringify(error)});process.exitCode=1;process.stdin.resume()`)
  const connection = config('claude-cli',{executable:process.execPath,args:[script]})
  const failure = await runStructured({...opts(connection),schema:answerSchema})
  expect(failure).toMatchObject({ok:false,error:claudeLoginRequired})
  expect(parseClaude({type:'result',is_error:true,error:'authentication_failed'})).toContainEqual({kind:'error',message:claudeLoginRequired})
  expect(parseClaude({type:'assistant',message:{content:[{type:'text',text:error}]}})).toEqual([{kind:'text',text:error}])
})

it('discovers both API pages using the specific connection and rejects foreign pagination without forwarding a key',async()=>{
  const urls:string[]=[]
  const baseUrl=await server((req,res)=>{
    expect(req.headers['x-api-key']).toBe('secret');urls.push(req.url!)
    res.end(JSON.stringify(req.url?.includes('after_id=') ? {data:[{id:'b',display_name:'B'}]} :
      {data:[{id:'a'}],has_more:true,last_id:'a'}))
  })
  expect(await discoverConnectionModels(config('anthropic-api',{baseUrl}),'secret')).toEqual([{id:'a',label:'a'},{id:'b',label:'B'}])
  expect(urls).toEqual(['/v1/models','/v1/models?after_id=a'])
  let hits=0;const foreign=await server((_req,res)=>{hits++;res.end('{}')})
  const trap=await server((_req,res)=>res.end(JSON.stringify({data:[],next:foreign})))
  await expect(discoverConnectionModels(config('openai-api',{baseUrl:trap}),'secret')).rejects.toThrow('外部')
  expect(hits).toBe(0)
})

it('supports a native JSONL wrapper for catalog / execute / read-only and rejects malformed structured answers',async()=>{
  const script=join(root,'wrapper.cjs')
  await writeFile(script,`const x=JSON.parse(require('fs').readFileSync(0,'utf8'));
if(x.type==='models')console.log(JSON.stringify({type:'models',models:[{id:'one',label:'One'}]}));
else{ console.log(JSON.stringify({type:'usage',inputTokens:3,outputTokens:5}));
console.log(JSON.stringify({type:'result',value:x.model==='bad'?{ok:'no'}:{ok:x.mode==='read-only'}})); }`)
  const c=config('jsonl-cli',{executable:process.execPath,args:[script]})
  expect(await discoverConnectionModels(c)).toEqual([{id:'one',label:'One'}])
  expect(await runAgent(opts(c))).toMatchObject({ok:true,usage:{inputTokens:3,outputTokens:5}})
  expect(await runStructured({...opts(c),schema:answerSchema})).toMatchObject({ok:true,value:{ok:true}})
  expect(await runStructured({...opts(c),model:'bad',schema:answerSchema})).toMatchObject({ok:false,error:expect.stringContaining('契约')})
})

it('rejects incomplete HTTP discoveries without returning even a valid earlier page', async () => {
  let secondPage: object = {}
  const baseUrl = await server((req, res) => {
    if (!req.url?.includes('after=one')) {
      res.end(JSON.stringify({data:[{id:'one'}],has_more:true,last_id:'one'}))
    } else {
      res.end(JSON.stringify(secondPage))
    }
  })
  const c = config('openai-api', {baseUrl})
  for (secondPage of [
    {data:[{id:'two',supported_reasoning_efforts:['!']}]},
    {data:[{id:'two'}],next:42},
    {error:'unavailable'},
  ]) await expect(discoverConnectionModels(c)).rejects.toThrow()
  const empty = await server((_req,res) => res.end(JSON.stringify({data:[]})))
  await expect(discoverConnectionModels(config('openai-api',{baseUrl:empty}))).rejects.toThrow('模型目录')
  secondPage = {data:[{id:'two',supported_reasoning_efforts:[]},{id:'three',supported_reasoning_efforts:[7,'low']}]}
  expect(await discoverConnectionModels(c)).toEqual([
    {id:'one',label:'one'}, {id:'two',label:'two',noReasoningEfforts:true}, {id:'three',label:'three'},
    {id:'three@low',label:'three · low',reasoning:{model:'three',effort:'low'}},
  ])
})

it.each(['openai-api','jsonl-cli'] as const)('validates every %s duplicate before using the last model record', async protocol => {
  const first = {id:'nova',label:'former',efforts:['!']}
  const last = {id:'nova',label:'current',efforts:['low']}
  const baseUrl = await server((req,res) => {
    const next = req.url?.includes('after=nova')
    const row = next ? last : first
    res.end(JSON.stringify({data:[{id:row.id,display_name:row.label,supported_reasoning_efforts:row.efforts}],has_more:!next}))
  })
  const script = join(root,'duplicates.cjs')
  const c = protocol === 'openai-api' ? config(protocol,{baseUrl}) : config(protocol,{executable:process.execPath,args:[script]})
  for (const previous of ['!', 'high']) {
    first.efforts = [previous]
    if (protocol === 'jsonl-cli') {
      const models = [first,last].map(({id,label,efforts}) => ({id,label,reasoningEfforts:efforts}))
      await writeFile(script,`process.stdin.resume();console.log(JSON.stringify(${JSON.stringify({type:'models',models})}))`)
    }
    if (previous === '!') await expect(discoverConnectionModels(c)).rejects.toThrow('模型目录')
    else expect(await discoverConnectionModels(c)).toEqual([
      {id:'nova',label:'current'}, {id:'nova@low',label:'current · low',reasoning:{model:'nova',effort:'low'}},
    ])
  }
})

it('distinguishes a partial Anthropic effort capability from explicit lack of support', async () => {
  const baseUrl = await server((_req,res) => res.end(JSON.stringify({data:[
    {id:'omitted',capabilities:{effort:{}}},
    {id:'unenumerated',capabilities:{effort:{supported:true}}},
    {id:'unsupported',capabilities:{effort:{supported:false}}},
    {id:'available',capabilities:{effort:{supported:true,low:{supported:true}}}},
  ]})))
  expect(await discoverConnectionModels(config('anthropic-api',{baseUrl}))).toEqual([
    {id:'omitted',label:'omitted'}, {id:'unenumerated',label:'unenumerated'},
    {id:'unsupported',label:'unsupported',noReasoningEfforts:true}, {id:'available',label:'available'},
    {id:'available@low',label:'available · low',reasoning:{model:'available',effort:'low'}},
  ])
})

it('rejects a Codex catalog with only invalid efforts on page two and keeps explicit empty distinct', {timeout:20_000}, async () => {
  const script = join(root,'paged.cjs')
  const c = config('codex-cli',{executable:process.execPath,args:[script]})
  for (const valid of [false,true]) {
    await writeFile(script,`require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,params}=JSON.parse(line);
      if(!id)return;
      const result=method==='initialize'?{}:!params.cursor?{data:[{id:'one'}],nextCursor:'two'}:
        {data:[{id:'two',supportedReasoningEfforts:${valid ? '[]' : "[{reasoningEffort:'bad effort'}]"}}],nextCursor:null};
      console.log(JSON.stringify({id,result}));
    })`)
    if (!valid) await expect(discoverConnectionModels(c)).rejects.toThrow('模型目录')
    else expect(await discoverConnectionModels(c)).toEqual([
      {id:'one',label:'one'}, {id:'two',label:'two',noReasoningEfforts:true},
    ])
  }
})

it('reads the local Codex and Claude catalog handshakes without a prompt and retains reasoning variants', {timeout:20_000}, async()=>{
  const script=join(root,'handshake.cjs')
  await writeFile(script,`require('readline').createInterface({input:process.stdin}).on('line',l=>{
const x=JSON.parse(l);
if(x.method==='initialize')console.log(JSON.stringify({id:x.id,result:{}}));
else if(x.method==='model/list')console.log(JSON.stringify({id:x.id,result:{data:[{model:'c',displayName:'Model C',supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'ultra'}]}],nextCursor:null}}));
else if(x.type==='control_request')console.log(JSON.stringify({type:'control_response',response:{request_id:x.request_id,response:{models:[{value:'sonnet',displayName:'Sonnet',supportsEffort:true,supportedEffortLevels:['low','max']},{value:'plain',displayName:'Plain',supportsEffort:false,supportedEffortLevels:['max']}]}}}));
else if(x.method!=='initialized')process.exit(2);})`)
  expect(await discoverConnectionModels(config('codex-cli',{executable:process.execPath,args:[script]}))).toEqual([
    {id:'c',label:'Model C'}, {id:'c@high',label:'Model C · high',reasoning:{model:'c',effort:'high'}},{id:'c@ultra',label:'Model C · ultra',reasoning:{model:'c',effort:'ultra'}}])
  const claude = await discoverConnectionModels(config('claude-cli',{executable:process.execPath,args:[script]}))
  expect(claude.map(m=>m.id)).toEqual(['sonnet','sonnet@low','sonnet@max','plain'])
  expect(claude[2].reasoning).toEqual({model:'sonnet',effort:'max'})
  expect(claude[3].noReasoningEfforts).toBe(true)
})

it('reads the Gemini CLI model catalog as multiline JSON without a prompt',async()=>{
  const script = join(root,'gemini-models.cjs')
  const c = config('gemini-cli',{executable:process.execPath,args:[script]})
  await writeFile(script,`const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2),['models','list','--output-format','json']);
assert.equal(require('node:fs').readFileSync(0,'utf8'),'');
console.log(JSON.stringify([{modelId:'auto',name:'Auto'},{modelId:'gemini-example',name:'Gemini 示例'}],null,2));`)
  expect(await discoverConnectionModels(c)).toEqual([
    {id:'auto',label:'Auto',noReasoningEfforts:true}, {id:'gemini-example',label:'Gemini 示例',noReasoningEfforts:true}
  ])
  await writeFile(script,"console.log(JSON.stringify({error:'unexpected catalog'}))")
  await expect(discoverConnectionModels(c)).rejects.toThrow('模型目录')
})

it('reads only model slugs reported by agy models and surfaces missing login',async()=>{
  const script = join(root,'agy-models.cjs')
  const c = config('antigravity-cli',{executable:process.execPath,args:[script]})
  await writeFile(script,`const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2),['models']);
assert.equal(require('node:fs').readFileSync(0,'utf8'),'');
console.log('Fetching available models...');
console.log('gemini-3.8-flash-low\\tGemini 3.8 Flash (Low)');
console.log('gemini-4-neon-high\\tGemini 4 Neon (High)');
console.log('gemini-pro-orchestrator-neon\\tOrchestrator (Neon)');`)
  expect(await discoverConnectionModels(c)).toEqual([
    {id:'gemini-3.8-flash-low',label:'Gemini 3.8 Flash (Low)',reasoning:{model:'gemini-3.8-flash',effort:'low',effortInId:true}},
    {id:'gemini-4-neon-high',label:'Gemini 4 Neon (High)',reasoning:{model:'gemini-4-neon',effort:'high',effortInId:true}},
    {id:'gemini-pro-orchestrator-neon',label:'Orchestrator (Neon)',noReasoningEfforts:true}
  ])
  await writeFile(script,"console.error('authentication required');process.exitCode=1")
  await expect(discoverConnectionModels(c)).rejects.toThrow('运行 agy 登录')
})

it.each(['openai-api','anthropic-api'] as const)('sends the discovered model and explicit effort through %s, including a schema fallback',async protocol=>{
  let posts = 0
  const baseUrl = await server((req,res,body)=>{
    if(req.method === 'GET') {
      res.end(JSON.stringify({data:[{id:'vendor-v2',supported_reasoning_efforts:['high'],
        capabilities:{effort:{supported:true,high:{supported:true},low:{supported:false}}}}]}))
      return
    }
    posts++
    expect(body.model).toBe('vendor-v2')
    if (protocol === 'anthropic-api') expect(body.output_config.effort).toBe('high')
    else expect(body.reasoning_effort).toBe('high')
    if (posts === 1) { res.writeHead(400); res.end(JSON.stringify({error:{message:'unsupported json_schema format'}})); return }
    if (protocol === 'anthropic-api') expect(body.output_config.format).toBeUndefined()
    else expect(body.response_format).toBeUndefined()
    res.end(JSON.stringify(protocol === 'anthropic-api' ? {content:[{type:'text',text:'{"ok":true}'}]} :
      {choices:[{message:{content:'{"ok":true}'}}]}))
  })
  const c = config(protocol,{baseUrl})
  c.models = (await discoverConnectionModels(c)).map(m=>({...m, enabled:true, level:'single'}))
  expect(c.models.map(m=>m.id)).toEqual(['vendor-v2','vendor-v2@high'])
  expect(await runStructured({...opts(c),model:'vendor-v2@high',schema:answerSchema})).toMatchObject({ok:true,value:{ok:true}})
  expect(posts).toBe(2)
})

it('passes declared third-party efforts separately and preserves a literal model ID containing @',async()=>{
  const script = join(root,'independent.cjs')
  await writeFile(script,`const fs=require('node:fs'),x=JSON.parse(fs.readFileSync(0,'utf8'));
if(x.type==='models') console.log(JSON.stringify({type:'models',models:[{id:'acme',label:'Acme',reasoningEfforts:['DeepMode','quick']},{id:'acme@quick',label:'Another model'}]}));
else {fs.writeFileSync('request.json',JSON.stringify(x));console.log(JSON.stringify({type:'result',value:{ok:true}}))}`)
  const c = config('jsonl-cli',{executable:process.execPath,args:[script]})
  c.models = (await discoverConnectionModels(c)).map(m=>({...m, enabled:true, level:'single'}))
  for (const option of c.models) {
    expect(await runStructured({...opts(c),model:option.id,schema:answerSchema})).toMatchObject({ok:true})
    const request = JSON.parse(await readFile(join(root,'request.json'),'utf8'))
    expect(request.model).toBe(option.reasoning?.model ?? option.id)
    expect(request.reasoningEffort).toBe(option.reasoning?.effort)
  }
  expect(c.models).toHaveLength(4)
})

it('passes Claude effort as a separate argument in execution and review',async()=>{
  const script=join(root,'native.cjs')
  await writeFile(script,`require('fs').writeFileSync('argv.json',JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({type:'result',structured_output:{ok:true}}));`)
  const c=config('claude-cli',{executable:process.execPath,args:[script],models:[
    {id:'sonnet@high',label:'Sonnet',level:'mid',enabled:true,reasoning:{model:'sonnet',effort:'high'}}]})
  for (const structured of [false,true]) {
    const selection={...opts(c),model:'sonnet@high'}
    const result=structured ? await runStructured({...selection,schema:answerSchema}) : await runAgent(selection)
    expect(result.ok).toBe(true)
    const argv=JSON.parse(await readFile(join(root,'argv.json'),'utf8'))
    expect(argv.slice(argv.indexOf('--model'),argv.indexOf('--model')+4)).toEqual(['--model','sonnet','--effort','high'])
  }
})

it('runs an OpenAI-compatible write tool loop and accounts for usage on both turns',async()=>{
  let n=0
  const baseUrl=await server((req,res,body)=>{
    expect(req.headers.authorization).toBe('Bearer secret');expect(req.url).toBe('/v1/chat/completions')
    n++
    const message=n===1 ? {role:'assistant',content:null,tool_calls:[{id:'t',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'src/new.txt',content:'hello'})}}]} : {role:'assistant',content:'完成'}
    if(n===2)expect(body.messages.at(-1)).toMatchObject({role:'tool',tool_call_id:'t',content:expect.stringContaining('已写入')})
    res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:2,completion_tokens:5}}))
  })
  const events:AgentEvent[]=[]
  expect(await runAgent(opts(config('openai-api',{baseUrl}),events))).toMatchObject({ok:true,usage:{inputTokens:4,outputTokens:10}})
  expect(await readFile(join(root,'src/new.txt'),'utf8')).toBe('hello')
  expect(events.at(-1)).toMatchObject({kind:'done',ok:true})
})

it.each(['openai-api','anthropic-api'] as const)('prices cached input once on the %s response, preferring a quoted invoice', async protocol => {
  let quoted = false
  const baseUrl = await server((_req,res) => {
    const usage = protocol === 'openai-api' ? {prompt_tokens:100,completion_tokens:10,prompt_tokens_details:{cached_tokens:60}} :
      {input_tokens:35,output_tokens:10,cache_read_input_tokens:60,cache_creation_input_tokens:5,cache_creation:{ephemeral_1h_input_tokens:2}}
    res.end(JSON.stringify({...protocol === 'openai-api' ? {choices:[{message:{content:'ok'}}]} : {content:[{type:'text',text:'ok'}]},
      usage:{...usage,...quoted && {cost_usd:.4}}}))
  })
  const configWithPrices=config(protocol,{baseUrl,prices:{example:{input:2,output:4,cacheRead:1,cacheWrite:3,cacheWrite1h:5}}})
  const result=await runAgent(opts(configWithPrices))
  expect(result.usage).toMatchObject({inputTokens:100,outputTokens:10,cacheReadTokens:60})
  expect(result.usage?.costUsd).toBeCloseTo((protocol === 'openai-api' ? 180 : 189)/1e6,9)
  quoted = true
  expect((await runAgent(opts(configWithPrices))).usage?.costUsd).toBe(.4)
})

it('handles Anthropic Messages read-only tools and fallback JSON schema validation',async()=>{
  let n=0;await writeFile(join(root,'a.txt'),'abc')
  const baseUrl=await server((req,res,body)=>{
    expect(req.url).toBe('/v1/messages');expect(req.headers['anthropic-version']).toBe('2023-06-01')
    expect(body.tools.map((t:{name:string})=>t.name)).not.toContain('write_file')
    n++
    if(n===1){res.writeHead(400);res.end(JSON.stringify({error:{message:'Unsupported output_config'}}));return}
    expect(body.output_config).toBeUndefined()
    if(n===3)expect(body.messages.at(-1).content[0].content).toBe('abc')
    res.end(JSON.stringify({content:n===2 ? [{type:'tool_use',id:'t',name:'read_file',input:{path:'a.txt'}}] : [{type:'text',text:n===3?'{"ok":true}':'{"ok":0}'}]}))
  })
  const c=config('anthropic-api',{baseUrl})
  expect(await runStructured({...opts(c),schema:answerSchema})).toMatchObject({ok:true,value:{ok:true}})
})

it('rejects invalid HTTP structured responses and reports cancellation',async()=>{
  const baseUrl=await server((_req,res)=>res.end(JSON.stringify({choices:[{message:{content:'{"ok":0}'}}]})))
  const c=config('openai-api',{baseUrl})
  expect(await runStructured({...opts(c),schema:answerSchema})).toMatchObject({ok:false,error:expect.stringContaining('契约')})
  const ctl=new AbortController();ctl.abort()
  expect(await runAgent({...opts(c),signal:ctl.signal})).toMatchObject({ok:false})
})

it('preserves HTTP and JSONL error categories on both the stream and the final result', async () => {
  const messages = new Map([[400, 'invalid quota parameter'], [401, 'sign in'], [429, 'slow down'], [503, 'quota service offline']])
  const baseUrl = await server((_req, res, body) => {
    const status = Number(body.model)
    res.writeHead(status)
    res.end(JSON.stringify({ error: { message: messages.get(status) } }))
  })
  for (const [status, kind] of [[400, 'protocol'], [401, 'auth'], [429, 'rate-limit'], [503, 'transport']] as const) {
    const streamed: unknown[] = []
    const result = await runStructured({ ...opts(config('openai-api', { baseUrl })), model: String(status), schema: answerSchema,
      onEvent: (event, failure) => { if (event.kind === 'error') streamed.push(failure) } })
    expect(result).toMatchObject({ ok: false, failure: { kind, status } })
    expect(streamed).toEqual([result.failure])
  }
  const script = join(root, 'typed-error.cjs')
  await writeFile(script, "console.log(JSON.stringify({type:'error',code:'invalid_request_error',message:'rate limit option'}))")
  const result = await runAgent(opts(config('jsonl-cli', { executable: process.execPath, args: [script] })))
  expect(result.failure).toMatchObject({ kind: 'protocol', message: 'rate limit option' })
})

it('passes two real HTTP 429 responses through the job model boundary with separate cooldown and billing decisions', async () => {
  const sent: string[] = []
  const baseUrl = await server((_req, res, body) => {
    sent.push(body.model)
    const limited = body.model === 'burst'
    res.writeHead(429, {'Retry-After':'9'})
    res.end(JSON.stringify({error:{code:limited ? 'rate_limit_exceeded' : 'insufficient_quota', message:'Request refused'}}))
  })
  const connections = ['burst','balance'].map(id=>config('openai-api',{id,baseUrl}))
  const settings = new SettingsStore(root)
  const store = new JobStore(root,()=>{},()=>{})
  let now = Date.UTC(2026,0,1)
  const availability = new AvailabilityStore(root,()=>settings.get(),()=>0,undefined,()=>now,()=>connections)
  const models = new JobModels(settings, store, availability)
  try {
    for (const connection of connections) {
      const ref = {agent:connection.id, model:connection.id}
      const response = await models.callModel(ref, 'synthetic', new AbortController().signal,
        options=>runAgent({...opts(connection),...ref,...options}))
      const limited = connection.id === 'burst'
      expect(response.failure, response.error).toMatchObject({kind:limited ? 'rate-limit' : 'quota', status:429, retryAfter:'9'})
      expect(response.ok).toBe(false)
      expect(response.diagnostic).toMatchObject({transport:'http',outcome:'failed',httpStatus:429})
      expect(store.getEvents('synthetic').at(-1)?.event).toMatchObject({kind:'done',ok:false,diagnostic:response.diagnostic})
      expect(Boolean(response.quota)).toBe(!limited)
      expect(modelCause(response.failure?.kind)).toBe(limited ? 'environment' : 'quota')
    }
    expect(sent).toEqual(['burst','balance'])
    expect(availability.unavailable('burst')).toMatchObject({state:'rate-limited',until:now+9_000})
    expect(availability.unavailable('balance')).toMatchObject({state:'blocked',until:now+3_600_000})
    now += 9_000
    expect(availability.unavailable('burst')).toBeUndefined()
    expect(availability.unavailable('balance')?.state).toBe('blocked')
  } finally { availability.dispose(); store.close() }
})

it('stops a billed API tool loop before request two, and allows an explicit budget increase without a provider cooldown', async () => {
  const sent: string[] = []
  await writeFile(join(root, 'example.txt'), 'public fixture')
  const baseUrl = await server((_req,res,body) => {
    sent.push(body.model)
    const tool = {type:'function', id:'r', function:{name:'read_file',arguments:JSON.stringify({path:'example.txt'})}}
    res.end(JSON.stringify({choices:[{message:sent.length === 1 ? {tool_calls:[tool]} : {content:'done'}}],
      usage:{prompt_tokens:80, completion_tokens:20}}))
  })
  const api = config('openai-api', {baseUrl, prices:{example:{input:10, output:10}}})
  const settings = new SettingsStore(root)
  const store = new JobStore(root,()=>{},()=>{})
  const availability = new AvailabilityStore(root,()=>settings.get(),()=>0,undefined,Date.now,()=>[api])
  const models = new JobModels(settings,store,availability)
  const send = () => models.callEphemeral({agent:api.id,model:'example'},new AbortController().signal,
    options => runAgent({...opts(api), ...options}))
  try {
    settings.save({...settings.get(), connectionBudgets:{[api.id]:{dailyUsd:0.001}}})
    expect((await send()).failure).toMatchObject({kind:'quota',message:expect.stringContaining('美元上限')})
    expect(sent).toEqual(['example'])
    expect(availability.list()[0].dailyUsage).toEqual({usd:0.001, tokens:100, estimated:true})
    expect((await send()).ok).toBe(false)
    expect(sent).toHaveLength(1)
    settings.save({...settings.get(), connectionBudgets:{[api.id]:{dailyUsd:0.01, dailyTokens:200}}})
    expect((await send()).ok).toBe(true)
    expect((await send()).failure?.message).toContain('Token 上限')
    expect(sent).toHaveLength(2)
    expect(availability.list()[0].dailyUsage).toEqual({usd:0.002, tokens:200, estimated:true})
  } finally { availability.dispose(); store.close() }
})

it('checks a CLI token ceiling before spawn and counts cached input exactly once', async () => {
  const script = join(root,'mock.cjs')
  const counter = join(root,'launch.txt')
  await writeFile(script, [
    "const fs = require('node:fs')",
    "fs.readFileSync(0)",
    "fs.appendFileSync('launch.txt','1')",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}))",
    "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:80,cached_input_tokens:10,output_tokens:20}}))"
  ].join('\n'))
  const cli = config('codex-cli',{executable:process.execPath,args:[script]})
  const settings = new SettingsStore(root)
  settings.save({...settings.get(), connectionBudgets:{[cli.id]:{dailyTokens:100}}})
  const availability = new AvailabilityStore(root,()=>settings.get(),()=>0,undefined,Date.now,()=>[cli])
  const request = {...opts(cli), budget:availability.budgetFor(cli.id)}
  try {
    expect((await runAgent(request)).ok).toBe(true)
    expect(availability.list()[0].dailyUsage).toMatchObject({tokens:100, unknownUsd:true})
    expect((await runAgent(request)).failure).toMatchObject({kind:'quota'})
    expect(await readFile(counter,'utf8')).toBe('1')
  } finally { availability.dispose() }
})

it.each(['cancel','crash'])('protects the next call after a CLI %s without a final receipt', async cause => {
  const script = join(root,'interrupted.cjs')
  await writeFile(script, [
    "require('node:fs').readFileSync(0)",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'started'}}))",
    cause === 'cancel' ? 'setTimeout(() => {}, 10000)' : 'process.exitCode = 1'
  ].join('\n'))
  const cli = config('codex-cli',{executable:process.execPath,args:[script]})
  const settings = new SettingsStore(root).get()
  settings.connectionBudgets = {[cli.id]:{dailyTokens:100, dailyUsd:1}}
  const availability = new AvailabilityStore(root,()=>settings,()=>0,undefined,Date.now,()=>[cli])
  const abort = new AbortController()
  const budget = availability.budgetFor(cli.id)
  try {
    const result = await runAgent({...opts(cli), budget, signal:abort.signal, onEvent:event => {
      if (cause === 'cancel' && event.kind === 'text') abort.abort()
    }})
    expect(result.ok).toBe(false)
    expect(abort.signal.aborted).toBe(cause === 'cancel')
    expect(availability.list()[0].dailyUsage).toMatchObject({unknownTokens:true,unknownUsd:true})
    expect(() => budget.check()).toThrow('不完整')
  } finally { availability.dispose() }
})

it.each([false,true])('distinguishes quota refusal before output from a billed interruption (output=%s)', async output => {
  const script = join(root,'quota.cjs')
  await writeFile(script, [
    "require('node:fs').readFileSync(0)",
    output ? "console.log(JSON.stringify({type:'text',text:'started'}))" : '',
    "console.log(JSON.stringify({type:'quota',overage:true}))",
    "setTimeout(() => {},10000)"
  ].join('\n'))
  const cli = config('jsonl-cli',{executable:process.execPath,args:[script]})
  const abort = new AbortController()
  const budget = {check:vi.fn(),record:vi.fn()}
  const result = await runAgent({...opts(cli),budget,signal:abort.signal,onEvent:event => {
    if (event.kind === 'limit') abort.abort(new ModelError('quota','套餐已耗尽'))
  }})
  expect(result.failure?.kind).toBe('quota')
  expect(budget.record).toHaveBeenCalledTimes(output ? 1 : 0)
})

it('attributes a missing CLI executable to its local launch', async () => {
  const missing = config('codex-cli', {executable:join(root,'missing-codex.exe')})
  const budget = {check:vi.fn(),record:vi.fn()}
  const result = await runAgent({...opts(missing),budget})
  expect(result.failure).toMatchObject({kind:'launch'})
  expect(modelCause(result.failure?.kind)).toBe('environment')
  expect(budget.record).not.toHaveBeenCalled()
})

it('does not retry an unrelated HTTP 400 by silently dropping structured output', async () => {
  let calls = 0
  const baseUrl = await server((_req, res) => {
    calls++
    res.writeHead(400)
    res.end(JSON.stringify({ error: { message: 'unsupported output_config.effort' } }))
  })
  const result = await runStructured({ ...opts(config('anthropic-api', { baseUrl })), schema: answerSchema })
  expect(result.failure).toMatchObject({ kind: 'protocol', status: 400 })
  expect(calls).toBe(1)
})

it('confines file tools to the worktree and preserves read-only permissions',async()=>{
  const signal=new AbortController().signal
  await expect(executeFileTool(root,'read_file',{path:'https://example.invalid/OMO'},true,signal)).rejects.toThrow('只读取本地工作区')
  for(const path of ['../outside','.GIT/config','x.txt:zone','CON','/tmp/z','x/../z','foo.'])
    await expect(executeFileTool(root,'read_file',{path},true,signal)).rejects.toThrow()
  await expect(executeFileTool(root,'write_file',{path:'a',content:'hello'},true,signal)).rejects.toThrow()
  const target=join(root,'target');await writeFile(target,'original');await link(target,join(root,'other'))
  await expect(executeFileTool(root,'write_file',{path:'other',content:'overwrite'},false,signal)).rejects.toThrow('链接')
  await symlink(tmpdir(),join(root,'linked'),process.platform==='win32'?'junction':'dir')
  await expect(executeFileTool(root,'list_files',{path:'linked'},true,signal)).rejects.toThrow('链接')
  expect(await readFile(target,'utf8')).toBe('original')
})

it('actually dispatches an unlisted legacy manual model after refresh, save and reopen until the user retires it', async () => {
  const sent: string[] = []
  const baseUrl = await server((req, res, body) => {
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({data:[{id:'catalog-only'}]}))
    } else {
      sent.push(body.model)
      res.end(JSON.stringify({choices:[{message:{content:'ok'}}]}))
    }
  })
  const original = config('openai-api', {baseUrl, models:[
    {id:'legacy-private', label:'Legacy', enabled:true, level:'single'},
  ]})
  await writeFile(join(root, 'connections.json'), JSON.stringify([{connection:original}]))
  const reopen = () => new ConnectionRegistry(root, {
    isEncryptionAvailable:() => false, encryptString:() => { throw Error('Unexpected key') },
    decryptString:() => { throw Error('Unexpected key') },
  })
  const before = reopen().get(original.id)!
  reopen().save(refreshModelCatalog(before, await discoverConnectionModels(before)))
  const registry = reopen(), connection = registry.get(original.id)!
  const [strategy] = connectionStrategies(registry.options())
  expect(strategy.planner).toEqual({agent:original.id, model:'legacy-private'})
  expect(connection.models.find(m => m.id === 'legacy-private')).toMatchObject({enabled:true, unlisted:true})
  const reply = await runAgent({...opts(connection), ...strategy.planner})
  expect(reply.ok, reply.error).toBe(true)
  expect(sent).toEqual(['legacy-private'])
  registry.save(confirmRetired(connection, 'legacy-private'))
  expect(connectionStrategies(reopen().options())).toEqual([])
})

it.each(['cancelled','run','http-request'] as const)('separates an interrupted HTTP stream: %s', async stopKind => {
  const outer = new AbortController(), localRequest = new AbortController()
  const timeout = stopKind === 'http-request' ? vi.spyOn(AbortSignal,'timeout').mockImplementation(ms => {
    expect(ms).toBe(180000)
    return localRequest.signal
  }) : undefined
  try {
    const baseUrl = await server((_req,res) => {
      res.writeHead(200,{'content-type':'text/event-stream'})
      res.write('data: ' + JSON.stringify({choices:[{index:0,delta:{content:'private-assistant-text'}}]}) + '\n\n')
      // Deliberately leave the response open; the actual HTTP client must abort its SSE read.
    })
    const events: AgentEvent[] = []
    const result = await runAgent({...opts(config('openai-api',{baseUrl}),events),readOnlyChat:true,signal:outer.signal,preview:delta => {
      if (delta.type !== 'append') return
      if (stopKind === 'http-request') localRequest.abort(new Error('private-http-reason'))
      else if (stopKind === 'run') outer.abort(new DOMException('private-run-reason','TimeoutError'))
      else outer.abort()
    }})
    const diagnostic = result.diagnostic!
    expect(diagnostic).toMatchObject({ transport:'http',outcome:stopKind==='cancelled'?'cancelled':'local-deadline',httpStatus:200,
      launchMs:expect.any(Number),firstEventMs:expect.any(Number),firstTextMs:expect.any(Number),closeMs:expect.any(Number) })
    expect(diagnostic.firstTextMs).toBeGreaterThanOrEqual(diagnostic.firstEventMs!)
    expect(diagnostic.resultMs).toBeUndefined()
    expect(diagnostic.deadlineScope).toBe(stopKind==='cancelled'?undefined:stopKind)
    expect(result.failure?.kind).toBe(stopKind==='cancelled'?'cancelled':'deadline')
    expect(outer.signal.aborted).toBe(stopKind!=='http-request')
    const safe = JSON.stringify(events.at(-1))
    expect(safe).not.toMatch(/private-|127\.0\.0\.1|secret/)
    expect(events.at(-1)).toMatchObject({kind:'done',ok:false,diagnostic})
  } finally { timeout?.mockRestore() }
})

it('keeps a provider 504 distinct from local deadlines and a successful response without a valid answer', async () => {
  let hits = 0
  const baseUrl = await server((_req,res) => {
    if (++hits === 1) res.writeHead(504).end(JSON.stringify({error:{message:'upstream gateway timeout'}}))
    else res.end(JSON.stringify({choices:[{message:{content:''}}]}))
  })
  const base = opts(config('openai-api',{baseUrl}))
  expect(await runAgent(base)).toMatchObject({ok:false,failure:{kind:'transport',status:504},
    diagnostic:{transport:'http',outcome:'failed',httpStatus:504}})
  const invalid = await runAgent(base)
  expect(invalid).toMatchObject({ok:false,failure:{kind:'output'},diagnostic:{transport:'http',outcome:'invalid-result',httpStatus:200}})
  expect(invalid.diagnostic?.deadlineScope).toBeUndefined()
  expect(invalid.diagnostic?.resultMs).toBeUndefined()
})

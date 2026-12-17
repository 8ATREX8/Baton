import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentEvent, ModelConnection } from '../../../shared/types'
import { runAgent, runStructured } from './index'

let root: string, profile: string, script: string, capture: string
const schema = {type:'object', required:['ok'], properties:{ok:{type:'boolean'}}}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'baton-gemini-'))
  profile = join(root, 'profile')
  script = join(root, 'cli.cjs')
  capture = join(root, 'request.json')
  await mkdir(join(profile, '.gemini'), {recursive:true})
  await writeFile(join(profile, '.gemini','settings.json'), '{// OAuth account\n"security":{"auth":{"selectedType":"oauth-personal"}}}')
  vi.stubEnv('GEMINI_CLI_HOME', profile)
  vi.stubEnv('GEMINI_CLI_SYSTEM_SETTINGS_PATH', join(root,'system.json'))
  vi.stubEnv('GEMINI_CLI_SYSTEM_DEFAULTS_PATH', join(root,'defaults.json'))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, {recursive:true,force:true})
})

function options(events: AgentEvent[]) {
  const connection: ModelConnection = {id:'my-google',name:'Gemini',provider:'google',protocol:'gemini-cli',
    tierCount:1,models:[],executable:process.execPath,args:[script]}
  return {agent:connection.id,connection,model:'gemini-test',prompt:'你好',cwd:root,
    signal:new AbortController().signal,onEvent:(e:AgentEvent)=>events.push(e)}
}
async function fixture(rows: object[]) {
  await writeFile(script, [
    "let prompt=''; process.stdin.setEncoding('utf8').on('data', c => prompt += c).on('end', () => {",
    "const env=process.env;require('node:fs').writeFileSync("+JSON.stringify(capture)+", JSON.stringify({",
    " args:process.argv.slice(2),prompt,gca:env.GOOGLE_GENAI_USE_GCA,key:!!env.GEMINI_API_KEY,token:!!env.GOOGLE_CLOUD_ACCESS_TOKEN,vertex:!!env.GOOGLE_GENAI_USE_VERTEXAI}));",
    'for(const row of '+JSON.stringify(rows)+') console.log(JSON.stringify(row));',
    '});'
  ].join('\n'))
}

it('uses the native CLI account, preserves tools and joins fragmented manual answers', async () => {
  vi.stubEnv('GEMINI_API_KEY','unused-test-key')
  vi.stubEnv('GOOGLE_CLOUD_ACCESS_TOKEN','unused-test-access-token')
  vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI','true')
  await fixture([
    {type:'message',role:'user',content:'不要回显'},
    {type:'tool_use',tool_name:'read_file',parameters:{file_path:'hello.txt'}},
    {type:'tool_result',status:'success',output:'hello'},
    {type:'message',role:'assistant',content:'BATON_',delta:true},
    {type:'message',role:'assistant',content:'ANSWER\n你好',delta:true},
    {type:'result',status:'success',stats:{input_tokens:7,output_tokens:3}}
  ])
  const events:AgentEvent[]=[]
  expect(await runAgent(options(events))).toMatchObject({ok:true,usage:{inputTokens:7,outputTokens:3}})
  expect(JSON.parse(await readFile(capture,'utf8'))).toEqual({args:['--output-format','stream-json','--approval-mode','auto_edit','--model','gemini-test'],
    prompt:'你好',gca:'true',key:false,token:false,vertex:false})
  expect(events.map(e=>e.kind)).toEqual(['tool','tool_result','text','usage','done'])
  expect(events).toContainEqual({kind:'text',text:'BATON_ANSWER\n你好'})
})

it('selects a published tier through its callable ID and refuses a model@effort option it cannot honor', async () => {
  await fixture([{type:'result',status:'success'}])
  const events:AgentEvent[]=[]
  const base = options(events)
  const tier = (effort: string) => ({id:'gemini-3-flash-'+effort,label:'Gemini 3 Flash ('+effort+')',enabled:true,level:'single' as const,
    reasoning:{model:'gemini-3-flash',effort,effortInId:true as const}})
  const connection: ModelConnection = {...base.connection,models:[tier('low'),tier('high'),
    {id:'gemini-3-flash@high',label:'Legacy high',enabled:true,level:'single',reasoning:{model:'gemini-3-flash',effort:'high'}}]}
  for (const model of ['gemini-3-flash-low','gemini-3-flash-high']) {
    expect(await runAgent({...base,connection,model})).toMatchObject({ok:true})
    expect(JSON.parse(await readFile(capture,'utf8')).args.slice(-2)).toEqual(['--model',model])
  }
  await rm(capture)
  expect(await runAgent({...base,connection,model:'gemini-3-flash@high'})).toMatchObject({ok:false,error:expect.stringContaining('不能单独指定推理强度')})
  await expect(readFile(capture,'utf8')).rejects.toMatchObject({code:'ENOENT'})
})

it.each(['subscription','api'] as const)('prices effort-in-ID options by family while sending the exact CLI ID (%s)', async billing => {
  await fixture([{type:'result',status:'success',stats:{input_tokens:1000,output_tokens:500}}])
  const base = options([])
  const model = 'gemini-3.8-flash-high'
  const connection:ModelConnection = {...base.connection, billing,
    models:[{id:model,label:'Flash (High)',enabled:true,level:'single',
      reasoning:billing === 'api' ? {model:'gemini-3.8-flash',effort:'high',effortInId:true} : undefined}],
    prices:{'gemini-3.8-flash':{input:1,output:2},[model]:{input:20,output:20}}}
  const budget = {check:vi.fn(),record:vi.fn()}
  expect(await runAgent({...base,connection,model,budget})).toMatchObject({ok:true})
  expect(JSON.parse(await readFile(capture,'utf8')).args.slice(-2)).toEqual(['--model',model])
  expect(budget.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({costUsd:0.002}),true)
})

it('sets read-only plan mode and validates the final structured answer', async () => {
  const events:AgentEvent[]=[]
  await fixture([{type:'message',role:'assistant',content:'{"ok":',delta:true},{type:'message',role:'assistant',content:'true}',delta:true},{type:'result',status:'success'}])
  expect(await runStructured({...options(events),schema})).toMatchObject({ok:true,value:{ok:true}})
  const request=JSON.parse(await readFile(capture,'utf8'))
  expect(request.args).toContain('plan')
  expect(request.prompt).toContain(JSON.stringify(schema))
  await fixture([{type:'message',role:'assistant',content:'{"ok":42}'},{type:'result',status:'success'}])
  expect(await runStructured({...options(events),schema})).toMatchObject({ok:false,error:expect.stringContaining('契约')})
})

it('passes the original chat prompt in plan mode and returns only the final prose', async () => {
  await fixture([
    {type:'message',role:'assistant',content:'我去看一下。'},
    {type:'tool_use',tool_name:'read_file',parameters:{file_path:'README.md'}},
    {type:'tool_result',status:'success',output:'notes'},
    {type:'message',role:'assistant',content:'读完',delta:true},
    {type:'message',role:'assistant',content:'了。',delta:true},
    {type:'result',status:'success'}
  ])
  const events:AgentEvent[] = [], opts = options(events)
  expect(await runAgent({...opts,readOnlyChat:true})).toMatchObject({ok:true})
  expect(events.filter(e=>e.kind==='text')).toEqual([{kind:'text',text:'读完了。'}])
  const req = JSON.parse(await readFile(capture,'utf8'))
  expect(req.args[req.args.indexOf('--approval-mode')+1]).toBe('plan')
  expect(req.prompt).toBe(opts.prompt)
})

it('fails before starting a prompt with a conflicting login and requires a successful result',async()=>{
  const events:AgentEvent[]=[]
  await mkdir(join(root,'.gemini'))
  const conflicting=join(root,'.gemini','settings.json')
  await writeFile(conflicting,JSON.stringify({security:{auth:{selectedType:'gemini-api-key'}}}))
  await fixture([])
  expect(await runAgent(options(events))).toMatchObject({ok:false})
  expect(events).toContainEqual({kind:'error',message:expect.stringContaining('Sign in with Google')})
  await expect(readFile(capture)).rejects.toMatchObject({code:'ENOENT'})
  await rm(conflicting)
  expect(await runAgent(options(events))).toMatchObject({ok:false})
  expect(events).toContainEqual({kind:'error',message:expect.stringContaining('完成记录')})
  await fixture([{type:'result',status:'error',error:{message:'Gemini rejected this model'}}])
  expect(await runAgent(options(events))).toMatchObject({ok:false})
  expect(events).toContainEqual({kind:'error',message:'Gemini rejected this model'})
})

it('cancels a live Gemini process and emits one final cancellation', async () => {
  const abort = new AbortController(), events: AgentEvent[] = []
  await writeFile(script, [
    "require('node:fs').writeFileSync("+JSON.stringify(capture)+",String(process.pid));",
    "console.log(JSON.stringify({type:'tool_use',tool_name:'read_file'}));",
    "setInterval(() => {}, 1000);"
  ].join('\n'))
  const run=runAgent({...options(events),signal:abort.signal,onEvent:e=>{
    events.push(e)
    if (e.kind === 'tool') abort.abort()
  }})
  expect(await run).toMatchObject({ok:false})
  expect(events.filter(e=>e.kind==='done')).toMatchObject([{kind:'done',ok:false,summary:'已取消'}])
  const pid=Number(await readFile(capture,'utf8'))
  expect(()=>process.kill(pid,0)).toThrow()
},30_000)

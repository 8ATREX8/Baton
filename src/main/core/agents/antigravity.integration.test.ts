import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentEvent, ModelConnection } from '../../../shared/types'
import { familySettings } from '../../../shared/modelReasoning'
import { EMPTY_PROJECT_PLAN_SCHEMA, OPINION_SCHEMA, PLAN_SCHEMA } from '../router'
import { command } from './command'
import { runAgent, runStructured } from './index'
import { antigravityParser } from './antigravity'

let root: string, script: string, capture: string, cliSettings: string, accountSettings: string
const schema = { type:'object', properties:{ok:{type:'boolean'}}, required:['ok'] }
const result = (fields: object) => ({event:'result', result:{status:'SUCCESS', ...fields}})
const init = {event:'init', conversation_id:'main'}
const stepEvent = (index: number, type: string, state: string, text: string, extra = {}) => ({event:'step_update',
  step_update:{conversation_id:'main',step_index:index,step_type:type,state,text_delta:text,...extra}})
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'baton-agy-'))
  script = join(root, 'fixture.cjs')
  capture = join(root, 'capture.json')
  cliSettings = join(root, '.gemini', 'antigravity-cli', 'settings.json')
  accountSettings = join(root, '.gemini', 'config', 'config.json')
  await mkdir(join(root, '.gemini', 'antigravity-cli'), {recursive:true})
  await mkdir(join(root, '.gemini', 'config'), {recursive:true})
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('HOME', root)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, {recursive:true, force:true})
})
function options(events: AgentEvent[]) {
  const connection: ModelConnection = {id:'google',name:'Gemini',provider:'google',protocol:'antigravity-cli',
    tierCount:1, models:[], executable:process.execPath,args:[script]}
  return {agent:connection.id, connection, prompt:'你好\n第二行 "带引号"', model:'gemini-test', cwd:root,
    signal:new AbortController().signal, onEvent:(e: AgentEvent)=>events.push(e)}
}
async function fixture(rows: object[], code=0) {
  await writeFile(script, [
    "let input=''; process.stdin.setEncoding('utf8').on('data', v => input+=v).on('end', () => {",
    " const fs=require('node:fs'), args=process.argv.slice(2), policy=args[args.indexOf('--settings')+1];",
    " const schema=args.includes('--json-schema') ? args[args.indexOf('--json-schema')+1] : null;",
    " const authVars=['AGY_ADC_AUTH','GEMINI_API_KEY','GOOGLE_GEMINI_BASE_URL','GOOGLE_APPLICATION_CREDENTIALS'];",
    " fs.writeFileSync("+JSON.stringify(capture)+", JSON.stringify({args, input:JSON.parse(input),",
    "  policy: JSON.parse(policy.startsWith('{') ? policy : fs.readFileSync(policy,'utf8')), schema: schema && JSON.parse(fs.readFileSync(schema,'utf8')),",
    "  authVars:authVars.filter(key => process.env[key])}));",
    " for (const row of "+JSON.stringify(rows)+") console.log(JSON.stringify(row));",
    " process.exitCode="+code+";",
    "});"
  ].join('\n'))
}

it('sends one private stdin turn, uses the selected model/effort, and counts only the final usage', async () => {
  for (const key of ['AGY_ADC_AUTH','GEMINI_API_KEY','GOOGLE_GEMINI_BASE_URL','GOOGLE_APPLICATION_CREDENTIALS']) vi.stubEnv(key,'unused')
  const step = {step_index:2, step_type:'tool', tool_name:'read_file'}
  await fixture([
    {event:'init',init:{cwd:root}},
    {event:'step_update',step_update:{...step,state:'ACTIVE',tool_info:{parameters:{file:'readme.txt'}}}},
    {event:'step_update',step_update:{...step,state:'DONE',tool_info:{output:'readme'}}},
    {event:'step_update',step_update:{step_type:'agent_response',state:'ACTIVE',text_delta:'BATON_',usage:{input_tokens:9}}},
    result({response:'BATON_ANSWER\n你好！\n',usage:{input_tokens:30,output_tokens:5}})
  ])
  const events: AgentEvent[] = [], opts = options(events)
  opts.connection.models.push({id:'test-high',label:'High',enabled:true,level:'single',reasoning:{model:'gemini-test',effort:'high'}})
  expect(await runAgent({...opts,model:'test-high'})).toMatchObject({ok:true,usage:{inputTokens:30,outputTokens:5}})
  const request = JSON.parse(await readFile(capture,'utf8'))
  expect(request.args).toEqual(['--input-format','stream-json','--output-format','stream-json','--disable-slash-commands',
    '--sandbox','--mode','accept-edits','--model','gemini-test','--effort','high','--settings',expect.any(String)])
  expect(request).toMatchObject({authVars:[],input:{event:'user',message:{content:opts.prompt}},
    policy:{modelProvider:'',allowNonWorkspaceAccess:false,permissions:{allow:['command(*)']}}})
  await expect(readFile(request.args[request.args.indexOf('--settings')+1])).rejects.toMatchObject({code:'ENOENT'})
  expect(events.map(event=>event.kind)).toEqual(['tool','tool_result','usage','text','done'])
  expect(events).toContainEqual({kind:'text',text:'BATON_ANSWER\n你好！'})
})

it.each(['plan', 'acceptEdits'] as const)('keeps the same %s sandbox and policy when the host provides web search', async mode => {
  await fixture([result({ response:'有公开资料' })])
  const base = options([])
  const opts = { ...base, connection:{ ...base.connection, hostChatSearch:true as const },
    permissionMode:mode, readOnlyChat:mode === 'plan' }
  expect(await runAgent(opts)).toMatchObject({ ok:true })
  const offline = JSON.parse(await readFile(capture, 'utf8'))
  const prompt = '【外部只读参考资料】\n来自宿主的摘要\n【外部只读参考资料结束】\n\n' + opts.prompt
  expect(await runAgent({ ...opts, prompt, webSearch:'live' })).toMatchObject({ ok:true })
  const live = JSON.parse(await readFile(capture, 'utf8'))
  expect(live.args.slice(0, -1)).toEqual(offline.args.slice(0, -1))
  expect(live.args).toContain('--sandbox')
  expect(live.policy).toEqual(offline.policy)
  expect(live.policy.allowNonWorkspaceAccess).toBe(false)
  expect(live.input.message.content).toBe(prompt)
})

it('allows sandboxed commands in write turns via private policy file while preserving user ask/deny rules', async () => {
  const current = {
    toolPermission:'always-proceed',
    permissions:{allow:['read_file(docs/)'],ask:['command(git push*)'],deny:['command(rm -rf *)','read_file(.env)']}
  }
  await writeFile(cliSettings, JSON.stringify(current))
  await fixture([result({response:'ok'})])
  expect(await runAgent({...options([]), permissionMode:'auto'})).toMatchObject({ok:true})
  const req = JSON.parse(await readFile(capture,'utf8'))
  const settingsArg = req.args[req.args.indexOf('--settings')+1]
  expect(settingsArg.startsWith('{')).toBe(false)
  expect(req.args.join(' ')).not.toContain('git push')
  expect(req.args.join(' ')).not.toContain('.env')
  expect(req.policy).toEqual({
    modelProvider:'',
    allowNonWorkspaceAccess:false,
    toolPermission:'request-review',
    permissions:{
      allow:['read_file(docs/)','command(*)'],
      ask:['command(git push*)'],
      deny:['command(rm -rf *)','read_file(.env)']
    }
  })
  await expect(readFile(settingsArg)).rejects.toMatchObject({code:'ENOENT'})
  expect(JSON.parse(await readFile(cliSettings,'utf8'))).toEqual(current)

  // Does not duplicate command(*) when already present in user's allow list.
  await writeFile(cliSettings, JSON.stringify({permissions:{allow:['command(*)']}}))
  expect(await runAgent({...options([]), permissionMode:'auto'})).toMatchObject({ok:true})
  expect(JSON.parse(await readFile(capture,'utf8')).policy.permissions.allow).toEqual(['command(*)'])
})

it('sends the selected catalog slug unchanged for a model with a baked-in effort', async () => {
  await fixture([result({response:'fixture'})])
  const opts = options([])
  const id = 'gemini-3.8-flash-high'
  opts.connection.models = familySettings([{id, label:'Gemini 3.8 Flash (High)', enabled:true, level:'single'}], 'antigravity-cli')
  expect(await runAgent({...opts, model:id})).toMatchObject({ok:true})
  const {args} = JSON.parse(await readFile(capture,'utf8'))
  expect(args[args.indexOf('--model') + 1]).toBe(id)
  expect(args).not.toContain('--effort')
})

it('reads the project and returns ordinary chat text with the private read-only policy', async () => {
  const events:AgentEvent[] = []
  const opts = options(events)
  await fixture([init, stepEvent(1,'tool','DONE','',{tool_name:'read_file',tool_info:{output:'project notes'}}),
    result({conversation_id:'main',response:'我读到了项目说明。'})])
  expect(await runAgent({...opts,readOnlyChat:true})).toMatchObject({ok:true})
  expect(events.filter(e=>e.kind === 'text')).toEqual([{kind:'text',text:'我读到了项目说明。'}])
  const req = JSON.parse(await readFile(capture,'utf8'))
  expect(req.args).toContain('--sandbox')
  expect(req.args[req.args.indexOf('--mode')+1]).toBe('plan')
  expect(req.args).not.toContain('--json-schema')
  expect(req.input.message.content).toBe(opts.prompt)
  expect(req.policy).toMatchObject({allowNonWorkspaceAccess:false,permissions:{deny:expect.arrayContaining(['command(*)','write_file(*)'])}})
  await expect(readFile(req.args[req.args.indexOf('--settings')+1])).rejects.toMatchObject({code:'ENOENT'})
})

it('recovers only the completed parent response after tools when the successful terminal response is empty', async () => {
  const rows = [init,
    stepEvent(1,'agent_response','DONE','正在读取'),
    stepEvent(2,'tool','DONE','工具私有文本',{tool_name:'read_file',tool_info:{output:'文件内容'}}),
    stepEvent(3,'thinking','DONE','内部推理'),
    stepEvent(4,'agent_response','ACTIVE','BATON_'), stepEvent(4,'agent_response','ACTIVE','ANSWER\n可'),
    stepEvent(8,'agent_response','DONE','别的对话',{conversation_id:'child'}),
    stepEvent(4,'agent_response','DONE','以'), stepEvent(5,'checkpoint','DONE','内部检查点')]
  for (const response of [' ', '最终正文优先']) {
    await fixture([...rows,result({conversation_id:'main',response,usage:{output_tokens:6}})])
    const events:AgentEvent[]=[]
    const preview = vi.fn()
    expect(await runAgent({...options(events), preview})).toMatchObject({ok:true,usage:{outputTokens:6}})
    const deltas = preview.mock.calls.map(([delta]) => delta)
    expect(deltas[0]).toEqual({type:'append',text:'正在读取'})
    expect(deltas[1]).toEqual({type:'replace',text:''})
    expect(deltas).toContainEqual({type:'thinking',text:'内部推理'})
    expect(deltas).toContainEqual({type:'append',text:'BATON_'})
    expect(JSON.stringify(deltas)).not.toContain('别的对话')
    expect(events.filter(e=>e.kind==='text')).toEqual([{kind:'text',text:response.trim() || 'BATON_ANSWER\n可以'}])
    expect(events.at(-1)).toMatchObject({kind:'done',ok:true})
  }
})

it('does not recover pending, pre-tool or foreign responses, thinking, or a failed or structured turn', () => {
  const complete = stepEvent(1,'agent_response','DONE','一份正文')
  const terminal = {event:'result',result:{conversation_id:'main',status:'SUCCESS',response:''}}
  for (const steps of [
    [complete, stepEvent(2,'tool','DONE','工具输出'),complete],
    [complete, stepEvent(2,'agent_response','ACTIVE','半截')],
    [stepEvent(1,'thinking','DONE','内部思考')],
    [stepEvent(1,'agent_response','DONE','子代理正文',{conversation_id:'child'})],
    [stepEvent(1,'agent_response','DONE','子代理正文',{subagent_info:{}})]
  ]) {
    const parse=antigravityParser()
    for (const row of [init,...steps]) parse(row)
    expect(parse(terminal)).toEqual([expect.objectContaining({kind:'error'})])
  }
  const parse = antigravityParser()
  const preamble = antigravityParser()
  preamble(init); preamble(complete); preamble(stepEvent(2,'tool','DONE',''))
  expect(preamble(result({conversation_id:'main',response:'一份正文'}))).toEqual([expect.objectContaining({kind:'error'})])
  parse(init); parse(complete)
  expect(parse({...terminal,result:{...terminal.result,status:'ERROR',error:'失败'}})).toEqual([{kind:'error',message:'失败'}])
  const structured = antigravityParser(schema)
  structured(init); structured(stepEvent(1,'agent_response','DONE','{"ok":true}'))
  expect(structured(terminal)).toEqual([{kind:'error',errorKind:'output',message:expect.stringContaining('契约')}])
})

it('releases no recovered answer on nonzero exit or cancellation', async () => {
  for (const abortAtResult of [false, true]) {
    await fixture([init,stepEvent(2,'agent_response','DONE','不可发布'),
      result({conversation_id:'main',response:'',usage:{output_tokens:1}})],abortAtResult ? 0 : 1)
    const abort = new AbortController(), events:AgentEvent[]=[]
    const preview = vi.fn()
    expect(await runAgent({...options(events),preview,signal:abort.signal,onEvent:e=>{
      events.push(e)
      if (abortAtResult && e.kind==='usage') abort.abort()
    }})).toMatchObject({ok:false})
    expect(events.some(e=>e.kind==='text')).toBe(false)
    expect(preview).toHaveBeenCalledWith({type:'append',text:'不可发布'})
  }
})

it('limits structured runs to reading, retains existing permission rules and removes temporary schemas and policy', async () => {
  const current = {toolPermission:'strict',permissions:{ask:['read_file(private/)'],deny:['read_file(.env)']}}
  await writeFile(cliSettings, JSON.stringify(current))
  await fixture([result({structured_output:{ok:true},response:'{"ok":true}'})])
  const events: AgentEvent[] = []
  expect(await runStructured({...options(events),schema})).toMatchObject({ok:true,value:{ok:true}})
  const req = JSON.parse(await readFile(capture,'utf8'))
  expect(req.args).toContain('plan')
  expect(req.schema).toEqual(schema)
  expect(req.policy).toMatchObject({allowNonWorkspaceAccess:false,permissions:{ask:current.permissions.ask,
    deny:expect.arrayContaining(['read_file(.env)','write_file(*)','command(*)','mcp(*)','execute_url(*)'])}})
  expect(req.policy.toolPermission).toBeUndefined() // CLI keeps the profile's strict setting.
  for (const flag of ['--json-schema','--settings']) await expect(readFile(req.args[req.args.indexOf(flag)+1])).rejects.toMatchObject({code:'ENOENT'})
  expect(JSON.parse(await readFile(cliSettings,'utf8'))).toEqual(current)
  await fixture([result({structured_output:{ok:0},response:'{"ok":true}'})])
  expect(await runStructured({...options(events),schema})).toMatchObject({ok:false,error:expect.stringContaining('契约')})
})

it('sends a bounded integer difficulty to Gemini for both planner contracts and keeps string enums', async () => {
  const task = {key:'notes', title:'清点文件', prompt:'列出文件', type:'inspect', difficulty:2, acceptance:'列全', dependsOn:[], capability:'general',outcomes:[]}
  for (const contract of [PLAN_SCHEMA, EMPTY_PROJECT_PLAN_SCHEMA]) {
    const value = {summary:'清点', subtasks:[task], ...(contract === EMPTY_PROJECT_PLAN_SCHEMA && {requiresExistingFiles:false})}
    await fixture([result({structured_output:value})])
    expect(await runStructured({...options([]), schema:contract})).toMatchObject({ok:true,value})
    const {schema:wire} = JSON.parse(await readFile(capture,'utf8'))
    const fields = wire.properties.subtasks.items.properties
    expect(fields.difficulty).toEqual({type:'integer', minimum:1, maximum:5})
    expect(fields.type).toEqual(PLAN_SCHEMA.properties.subtasks.items.properties.type)
    expect(wire.required).toEqual(contract.required)
  }
  expect(PLAN_SCHEMA.properties.subtasks.items.properties.difficulty.enum).toEqual([1,2,3,4,5])
})

it('sends discussion confidence as an integer range and rejects invalid ratings from the CLI', async () => {
  const opinion = {recommendation:'先核对文件', reasoning:'避免重复', confidence:5}
  await fixture([result({structured_output:opinion})])
  expect(await runStructured({...options([]), schema:OPINION_SCHEMA})).toMatchObject({ok:true,value:opinion})
  const {schema:wire} = JSON.parse(await readFile(capture,'utf8'))
  expect(wire.properties.confidence).toEqual({type:'integer', minimum:1, maximum:5})
  for (const confidence of [0,6,2.5,'3']) {
    await fixture([result({structured_output:{...opinion,confidence}})])
    expect(await runStructured({...options([]),schema:OPINION_SCHEMA})).toMatchObject({ok:false,error:expect.stringContaining('契约')})
  }
})

it('refuses account settings which opt in to keys or ADC before starting the process',async()=>{
  const events:AgentEvent[]=[]
  await fixture([result({response:'no'})])
  for (const [path, setup] of [[cliSettings,{modelProvider:'gemini'}],[accountSettings,{userSettings:{enableAdc:true}}]] as const) {
    await writeFile(path,JSON.stringify(setup))
    expect(await runAgent(options(events))).toMatchObject({ok:false})
    expect(events).toContainEqual({kind:'error',message:expect.stringContaining('本机 Google 登录')})
    await expect(readFile(capture)).rejects.toMatchObject({code:'ENOENT'})
    await rm(path)
  }
  expect(() => command('antigravity',[],{executable:'agy.exe',args:['--settings={"modelProvider":"gemini"}']})).toThrow()
  expect(command('antigravity',[],{executable:'agy.exe',args:['--log-file','test.log']})).toMatchObject({args:['--log-file','test.log']})
})

it('requires both a successful final event and a successful exit',async()=>{
  const events: AgentEvent[]=[]
  await fixture([])
  expect(await runAgent(options(events))).toMatchObject({ok:false})
  expect(events).toContainEqual({kind:'error',message:expect.stringContaining('完成记录')})
  await fixture([result({status:'ERROR',error:'model is unavailable'})])
  expect(await runAgent(options(events))).toMatchObject({ok:false})
  expect(events).toContainEqual({kind:'error',message:'model is unavailable'})
  await fixture([result({response:'done'})],1)
  expect(await runAgent(options(events))).toMatchObject({ok:false})
})

it('reports failed parent read targets to discussion approval without attributing commands or completed reads',async()=>{
  const read = (index:number,state:string,path:string,extra = {}) => stepEvent(index,'tool',state,'',{
    tool_name:'read_file',tool_info:{parameters:{AbsolutePath:path}},...extra})
  await fixture([init,read(1,'ACTIVE','docs/notes'),stepEvent(1,'tool','ERROR','',{tool_name:'read_file'}),
    read(2,'DONE','unrelated.md'),read(3,'ERROR','child.md',{subagent_info:{id:'child'}}),
    result({conversation_id:'main',denied_actions:[{action:'read_file'}]})])
  const response = await runStructured({...options([]),schema,discussionReads:true})
  expect(response.failure).toMatchObject({kind:'permission',readPaths:['docs/notes']})
  expect(JSON.parse(await readFile(capture,'utf8')).args).toContain('plan')
})

it('reports a headless tool denial when the CLI exits successfully with no answer', async () => {
  const denied = stepEvent(2,'tool','ERROR','',{
    tool_name:'run_command', tool_info:{parameters:{CommandLine:'private-target'},error:{message:'permission check failed for command "private-target": user denied permission to run command: private-target'}}
  })
  await fixture([init, stepEvent(1,'agent_response','DONE','执行前的文字'), denied,
    result({conversation_id:'main',response:'',denied_actions:[{action:'command',display_name:'private-target'}],usage:{output_tokens:5}})])
  const events: AgentEvent[] = []
  expect(await runAgent(options(events))).toMatchObject({ok:false,usage:{outputTokens:5},failure:{kind:'permission'}})
  expect(events).toContainEqual({kind:'tool_result',ok:false,detail:expect.stringContaining('未获授权')})
  expect(events).toContainEqual({kind:'error',message:'本轮的命令请求未获授权，Antigravity 未返回完整答复。'})
  expect(events.at(-1)).toMatchObject({kind:'done',ok:false})
  expect(events.some(e=>e.kind==='text')).toBe(false)
  expect(JSON.stringify(events)).not.toContain('private-target')
})

it('uses only current-turn permission evidence and preserves replies and unrelated errors', () => {
  const deniedTool = {tool_name:'run_command',tool_info:{error:{message:'permission check failed for command "sample": user denied permission to run command: sample'}}}
  const denied = stepEvent(2,'tool','ERROR','',deniedTool)
  const terminal = {conversation_id:'main',response:''}
  const confirm = (steps: ReturnType<typeof stepEvent>[], fields: object = {}) => {
    const parse = antigravityParser()
    for (const row of [init,...steps]) parse(row)
    return parse(result({...terminal,...fields}))
  }
  expect(confirm([denied])).toEqual([{kind:'error',errorKind:'permission',message:expect.stringContaining('命令请求未获授权')}])
  expect(confirm([], {denied_actions:[{action:'read_file'},{action:'command'},{action:'command'}]}))
    .toEqual([{kind:'error',errorKind:'permission',message:expect.stringContaining('文件读取、命令请求未获授权')}])
  for (const steps of [
    [stepEvent(2,'tool','ERROR','',{...deniedTool,conversation_id:'child'})],
    [stepEvent(2,'tool','ERROR','',{...deniedTool,subagent_info:{}})],
    [stepEvent(2,'tool','ERROR','',{tool_info:{error:{message:'file not found'}}})],
    [denied,stepEvent(3,'tool','DONE','',{tool_name:'read_file',tool_info:{output:'ordinary result'}})]
  ]) expect(confirm(steps)).toEqual([{kind:'error',errorKind:'output',message:expect.stringContaining('没有返回完整')}])
  expect(confirm([denied], {status:'ERROR',error:'连接被关闭'})).toEqual([{kind:'error',message:'连接被关闭'}])
  expect(confirm([denied], {denied_actions:[{action:'command'}],response:'已取得结果'})).toEqual([{kind:'text',text:'已取得结果'}])
  const structured=antigravityParser(schema), answer=vi.fn()
  structured(init); structured(denied)
  expect(structured(result(terminal))).toEqual([{kind:'error',errorKind:'permission',message:expect.stringContaining('命令请求未获授权')}])
  expect(structured(result({...terminal,denied_actions:[{action:'command'}],structured_output:{ok:'invalid'}})))
    .toEqual([{kind:'error',errorKind:'output',message:expect.stringContaining('契约')}])
  expect(structured(result({...terminal,denied_actions:[{action:'command'}],structured_output:{ok:true}}),answer)).toEqual([])
  expect(answer).toHaveBeenCalledWith({ok:true})
})

it('cancels the spawned agent and emits a single terminal event',async()=>{
  await writeFile(script,[
    "require('node:fs').writeFileSync("+JSON.stringify(capture)+",String(process.pid));",
    "console.log(JSON.stringify({event:'step_update',step_update:{step_index:1,state:'ACTIVE',step_type:'tool',tool_name:'read_file'}}));",
    "setInterval(()=>{},1000);"
  ].join('\n'))
  const abort = new AbortController(), events: AgentEvent[]=[]
  expect(await runAgent({...options(events),signal:abort.signal,onEvent:e=>{
    events.push(e)
    if(e.kind === 'tool') abort.abort()
  }})).toMatchObject({ok:false})
  expect(events.filter(e=>e.kind==='done')).toMatchObject([{kind:'done',ok:false,summary:'已取消'}])
  const pid = Number(await readFile(capture,'utf8'))
  expect(()=>process.kill(pid,0)).toThrow()
},30_000)

it('records startup and JSONL without mistaking a local deadline for a model, tool or login error', async () => {
  const tool = stepEvent(1,'tool','ACTIVE','', {tool_name:'read_file',tool_info:{parameters:{path:'private-fixture-filename'}}})
  await writeFile(script, "process.stdin.resume(); process.stdin.once('end',()=>{const rows=" +
    JSON.stringify([init,tool]) + ";for(const row of rows) console.log(JSON.stringify(row));setInterval(()=>{},1000)})")
  const events: AgentEvent[] = [], controller = new AbortController()
  const verdict = await runStructured({...options(events),schema,signal:controller.signal,onEvent(event) {
    events.push(event)
    if (event.kind === 'tool') controller.abort(new DOMException('private-timeout-text','TimeoutError'))
  }})
  expect(verdict).toMatchObject({ok:false,failure:{kind:'deadline'},error:expect.stringContaining('已收到 CLI 事件')})
  const diagnostic = verdict.diagnostic!
  expect(diagnostic).toMatchObject({outcome:'local-deadline',transport:'cli',deadlineScope:'run',
    launchMs:expect.any(Number),firstOutputMs:expect.any(Number),firstEventMs:expect.any(Number),closeMs:expect.any(Number)})
  expect(diagnostic.firstEventMs).toBeGreaterThanOrEqual(diagnostic.launchMs!)
  expect(diagnostic.closeMs).toBeGreaterThanOrEqual(diagnostic.firstEventMs!)
  expect(diagnostic.firstTextMs).toBeUndefined()
  expect(diagnostic.resultMs).toBeUndefined()
  expect(JSON.stringify(diagnostic)).not.toMatch(/private-|gemini-test|conversation_id|read_file/)
  expect(events.filter(e=>e.kind==='error')).toEqual([])
  expect(events.at(-1)).toMatchObject({kind:'done',ok:false,diagnostic})
})

it('classifies a clean CLI exit with no completion record as an invalid result, not a timeout', async () => {
  const events: AgentEvent[] = []
  await fixture([init])
  const verdict = await runStructured({...options(events),schema})
  expect(verdict).toMatchObject({ok:false,failure:{kind:'protocol'},error:'CLI 未返回 result 完成记录',
    diagnostic:{transport:'cli',outcome:'invalid-result',exitCode:0,firstEventMs:expect.any(Number)}})
  expect(verdict.diagnostic?.resultMs).toBeUndefined()
  expect(verdict.diagnostic?.deadlineScope).toBeUndefined()
})

import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ConnectionProtocol, ModelConnection, PermissionMode } from '../../../shared/types'
import { PermissionDeniedError } from '../../../shared/permissionMode'
import { runAgent, runStructured } from './index'

const cli = ['claude-cli','codex-cli','gemini-cli','antigravity-cli','jsonl-cli'] as const
const api = ['openai-api','anthropic-api'] as const
const modes: PermissionMode[] = ['auto','ask','acceptEdits','plan']
const scenarios = modes.flatMap(mode => [false,true].map(chat => ({mode,chat})))
const prompt = '核对 "原样" & %VAR%\n第二行 🧪'
const attachment = { id:'fixture', name:'样图.png', kind:'image' as const, mimeType:'image/png', size:4 }
const image = Buffer.from([0,0x89,0x50,0xff])
const schema = { type:'object', required:['ok'], properties:{ok:{type:'boolean'}}, additionalProperties:false }
const fixture = fileURLToPath(new URL('./__fixtures__/launch-probe.cjs',import.meta.url))
const codexPrefix = 'Baton 的 Windows 后台执行环境没有交互桌面。验证界面时运行项目的 DOM 单测，' +
  'Vitest 无法启动进程时可用 --pool=threads。实际画面使用已连接的浏览器工具验证；没有可用工具时，' +
  '在结果中标明待实机核对的项目。请勿从命令行启动 Edge、Chrome 或 Electron 探测界面，包括 headless 模式。\n\n'
const googleEnv = ['GEMINI_API_KEY','GOOGLE_API_KEY','GOOGLE_GENAI_USE_VERTEXAI','GOOGLE_CLOUD_ACCESS_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS','GEMINI_CLI_AUTH_OVERRIDE','GOOGLE_GEMINI_BASE_URL','GEMINI_CLI_USE_COMPUTE_ADC']
const fixtureEnv = Object.fromEntries(['CODEX_PERMISSION_PROFILE','CODEX_WINDOWS_REGISTERED_CORE','GOOGLE_GENAI_USE_GCA',
  'AGY_ADC_AUTH',...googleEnv].map(key => [key,'synthetic']))
let root: string
beforeEach(async () => {
  const tmp = resolve('.tmp-test')
  await mkdir(tmp,{recursive:true})
  root = await mkdtemp(join(tmp,'launch-'))
  for (const [key,value] of Object.entries(fixtureEnv)) vi.stubEnv(key,value)
  for (const name of ['GEMINI_CLI_HOME','USERPROFILE','HOME','TEMP','TMP','TMPDIR']) vi.stubEnv(name,root)
  vi.stubEnv('GEMINI_CLI_SYSTEM_SETTINGS_PATH',join(root,'system.json'))
  vi.stubEnv('GEMINI_CLI_SYSTEM_DEFAULTS_PATH',join(root,'defaults.json'))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root,{recursive:true,force:true,maxRetries:3})
})

function options(protocol:ConnectionProtocol, mode:PermissionMode, chat:boolean) {
  const model = protocol === 'gemini-cli' ? 'demo-high' : 'demo@high'
  const connection: ModelConnection = { id:'fixture', name:'local', provider:'fixture', protocol, tierCount:1,
    executable:process.execPath, args:[fixture,protocol], models:[{id:model,label:model,enabled:true,level:'single',
      reasoning:{model:'demo',effort:'high',...(protocol === 'gemini-cli' ? {effortInId:true} : {})}}] }
  return { agent:connection.id, connection, model, prompt, cwd:root, signal:new AbortController().signal,
    permissionMode:mode, readOnlyChat:chat, onEvent:()=>{}, onApproval:async()=>true, attachments:[{...attachment,data:image}] }
}

function expectedEnv(protocol:ConnectionProtocol) {
  const env = {...fixtureEnv}
  if (protocol === 'codex-cli' && process.platform === 'win32') delete env.CODEX_WINDOWS_REGISTERED_CORE
  if (protocol === 'gemini-cli') {
    for (const key of googleEnv) env[key] = ''
    env.GOOGLE_GENAI_USE_GCA = 'true'
  }
  if (protocol === 'antigravity-cli') {
    for (const key of [...googleEnv,'AGY_ADC_AUTH'])
      if (key !== 'GEMINI_CLI_AUTH_OVERRIDE' && key !== 'GEMINI_CLI_USE_COMPUTE_ADC') delete env[key]
  }
  return env
}

type Cli = typeof cli[number]
interface Receipt { argv:string[]; env:Record<string,string>; stdin:string; folder:string; files:Record<string,string>; image:string }

function expectedArgs(protocol:Cli, r:Receipt, readOnly:boolean, plan:boolean, interactive:boolean) {
  const schemaJson = JSON.stringify(schema)
  const schemaPath = (flag:string) => {
    const path = r.argv[r.argv.indexOf(flag)+1]
    expect(isAbsolute(path)).toBe(true)
    expect(basename(path)).toBe('schema.json')
    expect(r.files[flag]).toBe(schemaJson)
    return path
  }
  switch (protocol) {
    case 'claude-cli': {
      const tools = ['Read','Glob','Grep','Edit','Write']
      if (interactive) return ['-p','--output-format','stream-json','--input-format','stream-json','--verbose',
        '--permission-mode','manual','--permission-prompts','host','--permission-prompt-tool','stdio','--safe-mode',
        '--setting-sources','','--settings',JSON.stringify({permissions:{ask:tools}}),'--strict-mcp-config','--tools',
        tools.join(','),'--model','demo','--effort','high','--add-dir',r.folder]
      return ['-p','--output-format','stream-json','--verbose','--model','demo','--effort','high','--permission-mode',
        readOnly ? 'plan' : 'acceptEdits','--tools',readOnly ? 'Read,Glob,Grep' : 'Read,Edit,Write,Glob,Grep','--strict-mcp-config',
        ...plan ? ['--json-schema',schemaJson] : [],'--add-dir',r.folder]
    }
    case 'codex-cli': return ['exec','--image',join(r.folder,'1.png'),'--json','-m','demo','-c','model_reasoning_effort="high"',
      '--sandbox',...readOnly ? ['read-only'] : ['workspace-write','-c','sandbox_workspace_write.writable_roots=[]',
        '-c','sandbox_workspace_write.exclude_tmpdir_env_var=true','-c','sandbox_workspace_write.exclude_slash_tmp=true'],
      '--skip-git-repo-check',...plan ? ['--output-schema',schemaPath('--output-schema')] : [],'-']
    case 'gemini-cli': return ['--output-format','stream-json','--approval-mode',readOnly ? 'plan' : 'auto_edit',
      '--model','demo-high','--include-directories',r.folder]
    case 'antigravity-cli': {
      const policy = {modelProvider:'',allowNonWorkspaceAccess:false}
      const settings = r.argv[r.argv.indexOf('--settings')+1]
      expect(isAbsolute(settings)).toBe(true)
      expect(basename(settings)).toBe('settings.json')
      expect(r.files['--settings']).toBe(JSON.stringify({
        ...policy,
        permissions: readOnly
          ? {deny:['write_file(*)','command(*)','mcp(*)','execute_url(*)']}
          : {allow:['command(*)']}
      }))
      return ['--input-format','stream-json','--output-format','stream-json','--disable-slash-commands','--sandbox','--mode',
        readOnly ? 'plan' : 'accept-edits',...plan ? ['--json-schema',schemaPath('--json-schema')] : [],
        '--model','demo','--effort','high','--add-dir',r.folder,'--settings',settings]
    }
    case 'jsonl-cli': return []
  }
}

for (const protocol of cli) {
  it.each(scenarios)(protocol + ' launch bytes in $mode, readOnlyChat=$chat', async ({mode,chat}) => {
    const opts = options(protocol,mode,chat)
    const capture = join(root,'wire.json')
    const plan = mode === 'plan' && !chat
    const readOnly = plan || chat
    const interactive = protocol === 'claude-cli' && mode === 'ask' && !chat
    const run = () => plan ? runStructured({...opts,schema}) : runAgent(opts)
    if (plan) await expect(runAgent(opts)).rejects.toBeInstanceOf(PermissionDeniedError)
    if (protocol === 'jsonl-cli' && (readOnly || mode === 'ask')) {
      await expect(run()).rejects.toBeInstanceOf(PermissionDeniedError)
      await expect(readFile(capture)).rejects.toMatchObject({code:'ENOENT'})
      return
    }
    if (mode === 'ask' && !chat && !interactive) {
      await expect(run()).rejects.toBeInstanceOf(PermissionDeniedError)
      await expect(readFile(capture)).rejects.toMatchObject({code:'ENOENT'})
      expect(await runAgent({...opts,batchApproved:true})).toMatchObject({ok:true})
    } else expect(await run()).toMatchObject(plan ? {ok:true,value:{ok:true}} : {ok:true})
    const r:Receipt = JSON.parse(await readFile(capture,'utf8'))
    const external = ['claude-cli','gemini-cli','antigravity-cli'].includes(protocol)
    expect(isAbsolute(r.folder)).toBe(external)
    if (external) expect(dirname(r.folder)).toBe(root)
    expect(basename(r.folder)).toMatch(external ? /^baton-attachments-\w+$/ : /^\.baton-attachments-\w+$/)
    expect(r.image).toBe(image.toString('base64'))
    expect(r.env).toEqual(expectedEnv(protocol))
    expect(r.argv).toEqual(expectedArgs(protocol,r,readOnly,plan,interactive))
    const path = join(r.folder,'1.png')
    const text = (protocol === 'codex-cli' && !readOnly && process.platform === 'win32' ? codexPrefix : '') + prompt +
      '\n\n用户附件（只读参考，请按所列路径读取）：\n' + JSON.stringify([{name:attachment.name,path}])
    let input = text
    if (interactive) input = JSON.stringify({type:'user',message:{role:'user',content:text},parent_tool_use_id:null})+'\n'
    if (protocol === 'antigravity-cli') input = JSON.stringify({event:'user',message:{content:text}})+'\n'
    if (protocol === 'gemini-cli' && plan) input += '\n\n最终只返回满足以下 JSON Schema 的 JSON：\n'+JSON.stringify(schema)
    if (protocol === 'jsonl-cli') input = JSON.stringify({type:'run',model:'demo',reasoningEffort:'high',prompt:text,
      attachments:[{...attachment,path}],mode:'workspace-write'})+'\n'
    expect(r.stdin).toBe(Buffer.from(input).toString('base64'))
  })
}

it.each(['read-only','ask','structured'] as const)('Claude chat preview keeps the %s launch contract', async kind => {
  const chat = kind === 'read-only', plan = kind === 'structured'
  const opts = {...options('claude-cli',plan ? 'plan' : chat ? 'auto' : 'ask',chat),preview:vi.fn()}
  const result = plan ? await runStructured({...opts,schema}) : await runAgent(opts)
  expect(result.ok).toBe(true)
  const receipt:Receipt = JSON.parse(await readFile(join(root,'wire.json'),'utf8'))
  const expected = expectedArgs('claude-cli',receipt,plan || chat,plan,kind === 'ask')
  if (!plan) expected.splice(expected.indexOf('--add-dir'),0,'--include-partial-messages')
  expect(receipt.argv).toEqual(expected)
  expect(receipt.env).toEqual(expectedEnv('claude-cli'))
  if (plan) expect(opts.preview).not.toHaveBeenCalled()
})

it('enables native live web search only on the requesting Codex investigation with the shell still read-only', async () => {
  const opts = options('codex-cli','plan',false)
  for (const external of [false,true]) {
    const requiredInspectTools = external ? ['workspace-read','external-read'] as const : ['workspace-read'] as const
    expect(await runStructured({...opts,schema,requiredInspectTools})).toMatchObject({ok:true,value:{ok:true}})
    const {argv} = JSON.parse(await readFile(join(root,'wire.json'),'utf8'))
    expect(argv[argv.indexOf('--sandbox')+1]).toBe('read-only')
    expect(argv.includes('web_search="live"')).toBe(external)
    expect(argv).not.toContain('workspace-write')
    expect(argv.join(' ')).not.toMatch(/network_access|danger-full-access/)
  }
})

it.each(['claude-cli','gemini-cli','antigravity-cli'] as const)('applies the isolated proposal policy to %s',async protocol => {
  const opts = options(protocol,'plan',false)
  expect(await runStructured({...opts,schema,disableTools:true})).toMatchObject({ok:true,value:{ok:true}})
  const {argv,files} = JSON.parse(await readFile(join(root,'wire.json'),'utf8'))
  if (protocol === 'claude-cli') {
    expect(argv).toContain('--tools')
    expect(argv[argv.indexOf('--tools')+1]).toBe('')
    expect(argv).toEqual(expect.arrayContaining(['--strict-mcp-config','--safe-mode']))
    expect(argv).not.toContain('--mcp-config')
  } else if (protocol === 'gemini-cli') {
    expect(files['--admin-policy']).toContain('toolName = "*"\ndecision = "deny"\npriority = 999')
    expect(argv[argv.indexOf('--extensions')+1]).toBe('none')
  } else {
    const policy = JSON.parse(files['--settings'])
    expect(policy.permissions.allow).toEqual([])
    expect(policy.permissions.deny).toEqual(expect.arrayContaining(['*','command(*)','mcp(*)','search_web(*)','execute_url(*)']))
  }
})

it('refuses an unfulfillable external-read investigation before starting the CLI', async () => {
  const opts = options('codex-cli','plan',false)
  opts.connection.args!.push('--oss')
  const result = await runStructured({...opts,schema,requiredInspectTools:['workspace-read','external-read']})
  expect(result).toMatchObject({ok:false,failure:{kind:'protocol',message:expect.stringContaining('只读工具')}})
  await expect(readFile(join(root,'wire.json'))).rejects.toMatchObject({code:'ENOENT'})
})

const toolSpecs = [['list_files','列出工作区某目录的直接子项，根目录用 .'],['read_file','读取工作区相对路径的 UTF-8 文本文件，最大 256 KiB'],
  ['write_file','创建或覆盖工作区内的 UTF-8 文件，content 为完整内容']]
for (const protocol of api) {
  it.each(scenarios)(protocol + ' request bytes in $mode, readOnlyChat=$chat', async ({mode,chat}) => {
    const opts = options(protocol,mode,chat)
    const anthropic = protocol === 'anthropic-api'
    const plan = mode === 'plan' && !chat
    const requests: {url?:string;method?:string;headers:Record<string,unknown>;body:Buffer}[] = []
    const server = createServer(async (req,res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const {authorization,'x-api-key':key,'anthropic-version':version,'content-type':type,accept} = req.headers
      requests.push({url:req.url,method:req.method,headers:{authorization,key,version,type,accept},body:Buffer.concat(chunks)})
      res.end(JSON.stringify(anthropic ? {content:[{type:'text',text:'{"ok":true}'}]} : {choices:[{message:{content:'{"ok":true}'}}]}))
    })
    await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('Expected a loopback port')
      opts.connection.baseUrl = 'http://127.0.0.1:'+address.port+'/v1'
      const request = {...opts,apiKey:'sample-key'}
      if (plan) await expect(runAgent(request)).rejects.toBeInstanceOf(PermissionDeniedError)
      expect(await (plan ? runStructured({...request,schema}) : runAgent(request))).toMatchObject(plan ? {ok:true,value:{ok:true}} : {ok:true})
      const text = prompt + (plan ? '\n最终回答只输出符合以下 JSON Schema 的 JSON：\n'+JSON.stringify(schema) : '')
      const content = [{type:'text',text},{type:'text',text:'附件 "样图.png"'},anthropic ?
        {type:'image',source:{type:'base64',media_type:'image/png',data:image.toString('base64')}} :
        {type:'image_url',image_url:{url:'data:image/png;base64,'+image.toString('base64')}}]
      const tools = toolSpecs.slice(0,chat || plan ? 2 : 3).map(([name,description]) => {
        const required = name === 'write_file' ? ['path','content'] : ['path']
        const parameters = {type:'object',additionalProperties:false,properties:Object.fromEntries(required.map(k=>[k,{type:'string'}])),required}
        return anthropic ? {name,description,input_schema:parameters} : {type:'function',function:{name,description,parameters}}
      })
      const common = {model:'demo',messages:[{role:'user',content}]}
      const body = anthropic ? {...common,max_tokens:8192,tools,output_config:{effort:'high',...(plan ? {format:{type:'json_schema',schema}} : {})}} :
        {...common,reasoning_effort:'high',tools,...(plan ? {response_format:{type:'json_schema',json_schema:{name:'baton_result',strict:true,schema}}} : {})}
      expect(requests).toEqual([{url:anthropic ? '/v1/messages' : '/v1/chat/completions',method:'POST',
        headers:{accept:'application/json',type:'application/json',authorization:anthropic ? undefined : 'Bearer sample-key',
          version:anthropic ? '2023-06-01' : undefined,key:anthropic ? 'sample-key' : undefined},body:Buffer.from(JSON.stringify(body))}])
    } finally {
      await new Promise<void>(resolve => { server.close(()=>resolve()); server.closeAllConnections() })
    }
  })
}

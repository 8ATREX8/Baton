import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RunRequest } from '../shared/types'
import { ConnectionRegistry } from './connections'
import { JobManager } from './jobManager'
import { SettingsStore } from './settings'
import { BatonDatabase } from './storage/database'
import { shortStepHistory } from './__fixtures__/shortStepHistory'
import { conversationTurns, type SerializedConversationTurn } from './jobs/conversationContext'

// Each case and its setup run a series of real Git commands and a full manual-chat turn; under a full parallel
// run on Windows they can exceed the 5 s default even though a single case usually takes 2–5 s.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

let dir: string, repo: string, registry: ConnectionRegistry, manager: JobManager
let closeServer: (() => Promise<void>) | undefined
const manual = { agent: 'local-test', model: 'nova@high' }
const handoff = 'docs/notes/Example 2025-01-01 09-00-00/开发日志.md'
const git = (...args: string[]) => execFileSync('git', args, {cwd: repo, windowsHide: true, encoding: 'utf8'}).trim()
const reopen = () => {
  manager?.closeStorage()
  return new JobManager(dir, new SettingsStore(dir, registry), () => {}, () => {}, undefined, registry)
}
const message = (prompt: string): RunRequest => ({ repoPath: repo, mode: 'manual', manualChat: true, manual, prompt })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'baton-chat-'))
  repo = join(dir, 'project')
  mkdirSync(join(repo, 'docs', 'notes', 'Example 2025-01-01 09-00-00'), { recursive: true })
  git('init', '--quiet', '-b', 'chat-baseline')
  git('config', 'user.name', 'Baton Test')
  git('config', 'user.email', 'baton@localhost')
  writeFileSync(join(repo, 'AGENTS.md'), '先阅读最近的交接日志。')
  writeFileSync(join(repo, handoff), '本轮记录仅供读取。')
  git('add', '.')
  git('commit', '-qm', 'baseline')
  registry = new ConnectionRegistry(dir, {
    isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => ''
  })
})
afterEach(async () => {
  manager?.closeStorage()
  await closeServer?.()
  closeServer = undefined
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

type Call = { model: string; reasoning_effort?: string; messages: { role: string; content: unknown }[];
  tools: { function: { name: string } }[] }
async function api(respond: (call: Call, res: ServerResponse, number: number) => void) {
  const calls: Call[] = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const call: Call = JSON.parse(Buffer.concat(chunks).toString())
    calls.push(call)
    respond(call, res, calls.length)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  closeServer = () => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  registry.save({ id: manual.agent, name: 'Local', provider: 'local-test', protocol: 'openai-api',
    baseUrl: 'http://127.0.0.1:' + address.port, tierCount: 3, models: [
      { id: manual.model, label: 'Nova High', enabled: true, level: 'mid', reasoning: {model: 'nova', effort: 'high'} },
      { id: 'other', label: 'Other', enabled: true, level: 'high' }
    ] })
  manager = reopen()
  return calls
}
function reply(res: ServerResponse, message: object) {
  res.writeHead(200, {'content-type': 'application/json'})
  res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 3, completion_tokens: 2 } }))
}
async function terminal(id: string) {
  const job = () => manager.list().find(j => j.id === id)!
  await vi.waitFor(() => expect(['answered', 'failed', 'review', 'cancelled']).toContain(job().status), { timeout: 15000, interval: 25 })
  return job()
}

it.runIf(process.platform === 'win32')('resumes only adjacent matching Codex turns, bills deltas, and cold-starts safely on loss or a model change', async () => {
  const bin = join(dir,'bin'), pkg = join(bin,'node_modules','@openai','codex')
  mkdirSync(pkg,{recursive:true})
  writeFileSync(join(bin,'codex.cmd'),'@exit /B 97')
  writeFileSync(join(pkg,'package.json'),JSON.stringify({bin:{codex:'./cli.cjs'}}))
  const capture = join(dir,'requests.jsonl'), missing = join(dir,'expired')
  writeFileSync(join(pkg,'cli.cjs'),[
    "const fs=require('fs'),args=process.argv.slice(2)",
    "if(args.includes('--version')){console.log('codex-cli 0.170.0');process.exit(0)}",
    "const id='019019b3-ecdc-7411-913d-fbc6442d7891', resumed=args.includes('resume')",
    "fs.appendFileSync("+JSON.stringify(capture)+",JSON.stringify({args,cwd:process.cwd(),prompt:fs.readFileSync(0,'utf8')})+'\\n')",
    "if(resumed && fs.existsSync("+JSON.stringify(missing)+")){console.error('Error: thread/resume: thread/resume failed: no rollout found for thread id '+id+' (code -32600)');process.exit(1)}",
    "const emit=x=>console.log(JSON.stringify(x));emit({type:'thread.started',thread_id:id});emit({type:'item.completed',item:{type:'agent_message',text:'fixture answer'}})",
    "emit({type:'turn.completed',usage:{input_tokens:resumed?120:100,output_tokens:resumed?5:3,cached_input_tokens:0,cache_write_input_tokens:0}})"
  ].join('\n'))
  vi.stubEnv('PATH',bin+delimiter+process.env.PATH)
  const ref = {agent:'fixture-codex',model:'first'}
  registry.save({id:ref.agent, name:'Fixture Codex',provider:'openai',protocol:'codex-cli',tierCount:1,
    models:['first','other'].map(id=>({id,label:id,enabled:true,level:'single'}))})
  manager = reopen()
  const first = await terminal((await manager.run({...message('marker-one'),manual:ref,permissionMode:'plan'})).id)
  expect(first.status,first.error).toBe('answered')
  expect(first.chatSession?.usageTotal?.inputTokens).toBe(100)
  await manager.releaseIdleChatWorkspaces()
  expect(existsSync(first.chatSession!.cwd)).toBe(false)
  manager = reopen()
  await manager.recovered
  const readMention = 'marker-two @"' + handoff + '"'
  const second = await terminal(manager.followUp(first.id,readMention).id)
  expect(second.planUsage).toMatchObject({inputTokens:20,outputTokens:2})
  writeFileSync(missing,'missing')
  const third = await terminal(manager.followUp(second.id,'marker-three').id)
  expect(third.status,third.error).toBe('answered')
  manager.updateConversationModel(third.id,{...ref,model:'other'})
  const fourth = await terminal(manager.followUp(third.id,'marker-four').id)
  expect(fourth.status,fourth.error).toBe('answered')
  const calls = readFileSync(capture,'utf8').trim().split('\n').map(row=>JSON.parse(row) as {args:string[];cwd:string;prompt:string})
  expect(calls.map(c=>c.args.includes('resume'))).toEqual([false,true,true,false,false])
  expect(calls[1].args).toContain('read-only')
  expect.soft(calls[1].prompt).toContain('@相对路径')
  expect(calls[1].prompt).toContain(readMention)
  expect(calls[1].prompt).not.toContain('marker-one')
  expect(calls[3].prompt).toContain('marker-one')
  expect(calls[4].prompt).toContain('marker-three')
  expect(new Set(calls.map(c=>c.cwd)).size).toBe(1)
  rmSync(missing)
  const write = await terminal(manager.followUp(fourth.id,'write-one',undefined,'auto').id)
  expect(write.status,write.error).toBe('answered')
  let turn = write
  const writeMention = 'write-8 @"' + handoff + '"'
  for (let i=2; i<=8; i++) turn = await terminal(manager.followUp(turn.id,i === 8 ? writeMention : 'write-'+i).id)
  expect(turn.status,turn.error).toBe('answered')
  const writes = readFileSync(capture,'utf8').trim().split('\n').slice(calls.length)
    .map(row=>JSON.parse(row) as {args:string[];prompt:string;cwd:string})
  expect(writes).toHaveLength(8)
  expect(writes[0].args).not.toContain('resume')
  expect(writes[0].cwd).not.toBe(calls[0].cwd)
  expect(new Set(writes.map(w=>w.cwd)).size).toBe(1)
  expect(writes.slice(1,7).map(w=>w.prompt.trim())).toEqual(Array.from({length:6},(_,i)=>'write-'+(i+2)))
  expect.soft(writes[7].prompt).toContain('@相对路径')
  expect(writes[7].prompt).toContain(writeMention)
  expect(writes[7].prompt).not.toContain('write-7')
  expect(writes.slice(1).every(w=>w.args.includes('resume') && w.args.includes('workspace-write'))).toBe(true)
},120000)

it.each(['consensus', 'manual'] as const)('sends short steps and intact recent %s fields over HTTP on followUp', async mode => {
  const history = shortStepHistory(mode, repo, manual)
  const database = new BatonDatabase(dir)
  try { database.saveJobs(history) } finally { database.close() }
  const calls = await api((_call, res) => reply(res, { content: '收到' }))
  await manager.recovered
  const id = history.at(-1)!.id
  if (mode === 'manual') manager.updateConversationModel(id, manual)
  manager.updateConversationMemory(id, { goal: '', decisions: [], constraints: [], openQuestions: [], keyFiles: [] })
  const next = await terminal(manager.followUp(id, '继续', undefined, 'plan', true, { mode: 'manual', manual }).id)
  expect(next.status, next.error).toBe('answered')
  expect(calls).toHaveLength(1)
  expect(calls[0].messages.map(message => message.role)).toEqual(['user'])
  const prompt = String(calls[0].messages[0].content)
  const json = prompt.split('本会话之前的消息和实际结果（按时间顺序，仅供理解本次追问）\n')[1].split('\n')[0]
  expect(json.length).toBeLessThanOrEqual(48_000)
  expect(json).toBe(JSON.stringify(conversationTurns(history.map(job => ({ job })).reverse())))
  const turns: SerializedConversationTurn[] = JSON.parse(json)
  expect(turns).toHaveLength(20)
  for (const turn of turns.slice(-3)) {
    expect(turn.question).toBe(history[19].prompt)
    if (mode === 'manual') expect(turn.reply).toBe(history[19].answer)
    else expect(turn.synthesis?.decision).toBe(history[19].consensus!.synthesis!.decision)
  }
  const steps = turns.filter(turn => turn.synthesis).map(turn => turn.synthesis!.nextSteps)
  expect(steps).toEqual(history.filter(job => job.consensus).map(job => job.consensus!.synthesis!.nextSteps))
})

it('answers ordinary text and follows up after reopening with the selected model, attachment and history', async () => {
  const check = join(dir, 'host-check-ran')
  const settings = new SettingsStore(dir, registry)
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: 'echo CHECK > "' + check + '"', linkNodeModules: false } } })
  const calls = await api((_call, res, n) => reply(res, {content: n === 1 ? '本轮只读，已经收到。' : '记得上一轮的问题。'}))
  const head = git('rev-parse', 'HEAD')
  const first = await terminal((await manager.run({...message('先读项目，不作修改。'),
    attachments: [{ name: 'note.txt', data: Buffer.from('附件标记-792') }]})).id)
  expect(first).toMatchObject({ status: 'answered', answer: '本轮只读，已经收到。', subtasks: [] })
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ model: 'nova', reasoning_effort: 'high' })
  const tools = calls[0].tools.map(t => t.function.name)
  expect(tools).toContain('read_file')
  expect(tools).not.toContain('write_file')
  expect(calls[0]).not.toHaveProperty('response_format')
  expect(JSON.stringify(calls[0].messages)).toContain('附件标记-792')
  expect(JSON.stringify(calls[0].messages)).not.toContain('BATON_ANSWER')
  manager.updateConversationMemory(first.id, { goal: '用户保存的简报' })
  manager = reopen()
  // A caller with an outdated default cannot turn a chat into an executable development job.
  const second = await terminal(manager.followUp(first.id, '我刚才说了什么？', undefined, undefined, false).id)
  expect(second).toMatchObject({ status: 'answered', answer: '记得上一轮的问题。', parentId: first.id, subtasks: [] })
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ model: 'nova', reasoning_effort: 'high' })
  expect(calls[1].messages.map(message => message.role)).toEqual(['user'])
  expect(calls[1].messages[0].content).toContain('用户保存的简报')
  expect(calls[1].messages[0].content).toContain('本会话之前的消息和实际结果')
  const context = JSON.stringify(calls[1].messages)
  for (const t of ['我刚才说了什么？', '先读项目，不作修改。', first.answer!]) expect(context).toContain(t)
  const connection = registry.get(manual.agent)!
  registry.save({...connection, models: connection.models.map(m => ({...m, enabled: m.id !== manual.model}))})
  manager = reopen()
  expect(() => manager.followUp(second.id, '不要自动换人')).toThrow(/重新选择|重选/)
  expect(calls).toHaveLength(2)
  expect(existsSync(check)).toBe(false)
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(git('status', '--porcelain')).toBe('')
})

it('lets a previous manual development job keep its real rejected draft while the next turn chats', async () => {
  const settings = new SettingsStore(dir, registry)
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: 'node -e "process.exit(8)"', linkNodeModules: false } } })
  const calls = await api((_call, res, n) => {
    if (n === 1) return reply(res, { role: 'assistant', content: null, tool_calls: [{ id: 'one', type: 'function',
      function: { name: 'write_file', arguments: JSON.stringify({path: 'draft.txt', content: '稿件-184'}) } }] })
    reply(res, { content: n === 2 ? '已修改。' : '先讨论上一版草稿。' })
  })
  const previous = await terminal((await manager.run({repoPath: repo, mode: 'manual', manual, prompt: '新增 draft.txt'})).id)
  expect(previous.status).toBe('failed')
  const attempt = previous.subtasks[0].attempts[0]
  expect(attempt).toMatchObject({pinned: true, failureCode: 'check-failed'})
  const revision = attempt.candidateRevision!
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/baton/drafts')
  expect(refs).toContain(revision)
  expect(calls).toHaveLength(2)
  manager = reopen()
  const chat = await terminal(manager.followUp(previous.id, '先谈谈刚才的草稿。', undefined, undefined, true).id)
  expect(chat).toMatchObject({status: 'answered', answer: '先讨论上一版草稿。', subtasks: []})
  expect(calls).toHaveLength(3)
  expect(calls[2]).toMatchObject({model: 'nova', reasoning_effort: 'high'})
  expect(manager.list().find(j => j.id === previous.id)?.subtasks[0].attempts[0]).toMatchObject({pinned: true, candidateRevision: revision})
  expect(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/baton/drafts')).toBe(refs)
  expect(git('show', revision + ':draft.txt')).toBe('稿件-184')
  expect(existsSync(join(repo, 'draft.txt'))).toBe(false)
})

it.each(['complete','disconnect','cancel'] as const)('keeps in-flight chat previews out of history and reopens the %s result', async ending => {
  let pending!: ServerResponse
  await api((_call,res) => {
    pending = res
    res.writeHead(200,{'content-type':'text/event-stream'})
    for (const delta of [{reasoning_content:'测试摘要'},{content:'草'}])
      res.write('data: ' + JSON.stringify({choices:[{delta}]}) + '\n\n')
  })
  const job = await manager.run(message('临时项目内验证'))
  await vi.waitFor(() => expect(manager.getChatPreview(job.id)?.body).toBe('草'),{timeout:10000})
  expect(manager.getEvents(job.id).some(e=>e.event.kind === 'chat_preview' || e.event.kind === 'text')).toBe(false)
  expect(manager.list().find(j=>j.id === job.id)?.answer).toBeUndefined()
  if (ending === 'complete') pending.end('data: {"choices":[{"delta":{"content":"稿已完成"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  else if (ending === 'disconnect') pending.end()
  else manager.cancel(job.id)
  await terminal(job.id)
  manager = reopen()
  const saved = manager.list().find(j=>j.id === job.id)!
  expect(saved.status).toBe({complete:'answered',disconnect:'failed',cancel:'cancelled'}[ending])
  expect(saved.answer).toBe(ending === 'complete' ? '草稿已完成' : undefined)
  expect(saved.chatThinking?.text).toBe('测试摘要')
  expect(manager.getChatPreview(job.id)).toBeUndefined()
  expect(manager.getEvents(job.id).filter(r=>r.event.kind === 'text' || r.event.kind === 'chat_preview').map(r=>r.event))
    .toEqual(ending === 'complete' ? [{kind:'text',text:'草稿已完成'}] : [])
})

it('cancels an in-flight chat without dispatching a replacement or publishing a late answer', async () => {
  let pending: ServerResponse | undefined
  const calls = await api((_call, res) => { pending = res })
  const job = await manager.run(message('等我取消'))
  await vi.waitFor(() => expect(pending).toBeDefined(), {timeout: 10000})
  manager.cancel(job.id)
  const stopped = await terminal(job.id)
  expect(stopped).toMatchObject({status: 'cancelled', subtasks: []})
  if (!pending!.destroyed) reply(pending!, {content: '此回复不应发布'})
  expect(manager.list().find(j => j.id === job.id)?.answer).toBeUndefined()
  expect(calls.map(c => c.model)).toEqual(['nova'])
})

it('reads the committed handoff through Antigravity and reports an actual command denial on the affected turn', async () => {
  vi.stubEnv('USERPROFILE', dir)
  vi.stubEnv('HOME', dir)
  const cli = join(dir, 'fixture.cjs')
  const capture = join(dir, 'requests.jsonl')
  const head = git('rev-parse', 'HEAD')
  writeFileSync(cli, [
    "const fs = require('node:fs')",
    "const input = JSON.parse(fs.readFileSync(0, 'utf8')).message.content",
    "const args = process.argv.slice(2)",
    "const cwd = process.cwd()",
    "fs.appendFileSync(" + JSON.stringify(capture) + ", JSON.stringify({args, cwd, input}) + '\\n')",
    "const handoff = " + JSON.stringify(handoff),
    "const known = input.replaceAll('\\\\', '/').includes(handoff) && input.includes('chat-baseline') && input.includes(" + JSON.stringify(head.slice(0,7)) + ")",
    "const denied = { denied_actions: [{action: 'command'}], response: '' }",
    "const result = known && !input.includes('权限拒绝用例') ? {response: fs.readFileSync(handoff, 'utf8')} : denied",
    "console.log(JSON.stringify({event:'result', result:{status:'SUCCESS', ...result}}))"
  ].join('\n'))
  const agy = {agent: 'agy-test', model: 'gemini-test'}
  registry.save({id: agy.agent, name: 'Local AGY', provider: 'google', protocol: 'antigravity-cli', tierCount: 1,
    executable: process.execPath, args: [cli], models: [{id: agy.model, label: 'Gemini', enabled: true, level: 'single'}]})
  manager = reopen()
  const first = await terminal((await manager.run({...message('先只读，核对当前分支、提交和最近交接。'), manual: agy})).id)
  expect(first).toMatchObject({status: 'answered', answer: '本轮记录仅供读取。', subtasks: []})
  const denied = await terminal(manager.followUp(first.id, '权限拒绝用例').id)
  expect(denied).toMatchObject({status: 'failed', subtasks: []})
  expect(denied.error).toMatch(/命令.*未获授权/)
  expect(denied.error).not.toMatch(/项目外的文件|模型暂不可用/)
  const requests: {args: string[]; cwd: string}[] = readFileSync(capture,'utf8').trim().split('\n').map(row => JSON.parse(row))
  expect(requests).toHaveLength(2)
  for (const {args, cwd} of requests) {
    expect(cwd).not.toBe(repo)
    expect(args[args.indexOf('--model') + 1]).toBe(agy.model)
    expect(args[args.indexOf('--mode') + 1]).toBe('plan')
    expect(args).not.toContain('--json-schema')
  }
})

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo } from '../shared/types'
import { AttachmentStore } from './attachments'
import * as agents from './core/agents'
import { RepoContextReader } from './core/repoContext'
import { WebSearchService } from './core/webSearch'
import { ConnectionRegistry } from './connections'
import { LegacyJobManager as JobManager } from './__fixtures__/legacyStorage'
import { SettingsStore } from './settings'
import { registerChatIpc } from './chatIpc'
import '../preload'

const bridge = vi.hoisted(() => ({
  expose: vi.fn(), picker: vi.fn(), handlers: new Map<string, (...args: any[]) => unknown>()
}))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose }, BrowserWindow: { fromWebContents: () => ({}) },
  dialog: { showOpenDialog: bridge.picker }, ipcMain: { handle: (channel: string, fn: () => unknown) => bridge.handlers.set(channel, fn) },
  ipcRenderer: { on: vi.fn(), invoke: async (channel: string, ...args: unknown[]) =>
    structuredClone(await bridge.handlers.get(channel)!({ sender: {} }, ...structuredClone(args))) }
}))

// Keep the scheduler, store, IPC handlers and HTTP encoder real. Git and the remote model are fixtures.
vi.mock('./core/worktree', () => ({
  isGitRepo: async () => true, hasCommittedFiles: async () => true, discussionRevision: async () => 'a'.repeat(40), checkoutBranch:async ()=>'main',
  prepareWorktree: async (repoRoot: string, id: string) => ({ repoRoot, worktreePath: repoRoot, branch: id, baseBranch: 'main' }),
  addWorktree: async () => {}, removeWorktree: async () => {}, setWorkbenchRef: async () => {},
  advanceChatCheckout: async () => {}, commitContains: async () => true, cleanChatCheckout: async () => true,
  commitAll: async () => {}, checkoutHead: async () => 'a'.repeat(40), getReviewDiff: async () => ({ kind: 'empty' })
}))

const api: BatonApi = bridge.expose.mock.calls[0][1]
const initial = { agent: 'alpha', model: 'alpha' }, low = { agent: 'beta', model: 'beta@low' }, high = { agent: 'beta', model: 'beta@high' }
const note = { name: '说明.md', data: Buffer.from('附件正文') }
const wire = vi.fn<(body: any) => Promise<unknown>>()
const pushed = vi.fn<(j: JobInfo) => void>()
let root: string, jobs: JobManager, registry: ConnectionRegistry, settings: SettingsStore

function start() {
  jobs = new JobManager(root, settings, () => {}, pushed, undefined, registry)
  bridge.handlers.set('baton:whenReady', () => jobs.recovered)
  registerChatIpc(jobs)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'baton-chat-'))
  registry = new ConnectionRegistry(root, { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => '' })
  registry.delete('codex')
  registry.delete('claude')
  for (const id of ['alpha', 'beta']) {
    registry.save({ id, name: id, provider: id, protocol: 'openai-api', tierCount: 1, baseUrl: 'http://localhost/v1', models: [
      { id, label: id, level: 'single', enabled: true },
      ...['low', 'high'].map(effort => ({ id: id + '@' + effort, label: id + ' · ' + effort, level: 'single' as const,
        enabled: true, reasoning: { model: id, effort } }))
    ] })
  }
  settings = new SettingsStore(root, registry)
  wire.mockReset()
  pushed.mockClear()
  vi.stubGlobal('fetch', async (_url: URL, init: RequestInit) => {
    const value = await wire(JSON.parse(String(init.body)))
    return Response.json({ choices: [{ message: { content: typeof value === 'string' ? value : JSON.stringify(value) } }] })
  })
  start()
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }) })

async function answered(id: string) {
  await vi.waitFor(() => {
    const job = jobs.list().find(j => j.id === id)
    expect(job?.status,job?.error ?? job?.subtasks[0]?.attempts.at(-1)?.feedback).toBe('answered')
  })
  return jobs.list().find(j => j.id === id)!
}

it('sends picked and pasted bytes through preload, restores a manual model/effort switch and deletes the saved copies', async () => {
  wire.mockResolvedValue('BATON_ANSWER\n已读')
  const file = join(root, note.name)
  writeFileSync(file, note.data)
  bridge.picker.mockResolvedValueOnce({ canceled: true, filePaths: [] }).mockResolvedValueOnce({ canceled: false, filePaths: [file] })
  expect(await api.pickAttachments()).toEqual([])
  const picked = await api.pickAttachments()
  expect(picked[0]).toMatchObject({ name: note.name, mimeType: 'text/markdown' })
  const image = { name: '剪贴板.png', data: Uint8Array.from(Buffer.from('89504e470d0a1a0a', 'hex')) }
  const first = await answered((await api.run({ repoPath: root, mode: 'manual', manual: initial, prompt: '',
    attachments: [...picked, image] })).id)
  expect(first.title).toBe(note.name)
  expect(first.attachments?.[1]).toMatchObject({ name: image.name, mimeType: 'image/png', size: image.data.length, kind: 'image' })
  expect(wire.mock.calls[0][0].messages[0].content).toContainEqual({ type: 'text', text: '附件 "说明.md"\n附件正文' })
  expect(await api.updateConversationModel(first.id, low)).toMatchObject({ id: first.id, manual: initial, conversationModel: low })
  expect(pushed.mock.lastCall?.[0].conversationModel).toEqual(low)
  start()
  expect(jobs.list()[0].conversationModel).toEqual(low)
  expect(await api.readAttachment(first.id, first.attachments![1].id)).toEqual(image.data)
  await expect(api.readAttachment(first.id, '../jobs.json')).rejects.toThrow('找不到')
  const next = await answered((await api.followUp(first.id, '新消息', [{ name: '拖入.txt', data: new Uint8Array([65]) }])).id)
  expect(next.subtasks[0].attempts[0].ref).toEqual(low)
  expect(next.connectionSnapshot?.beta.models[low.model]).toBe('beta · low')
  expect(wire.mock.lastCall?.[0]).toMatchObject({ model: 'beta', reasoning_effort: 'low' })
  const blocks = wire.mock.lastCall?.[0].messages[0].content
  expect(blocks).toContainEqual({ type: 'text', text: '附件 "拖入.txt"\nA' })
  expect(blocks).toHaveLength(2)
  expect(readFileSync(join(root, 'jobs.json'), 'utf8')).not.toContain('附件正文')
  await jobs.deleteConversation(next.id)
  await expect(api.readAttachment(first.id, '1')).rejects.toThrow('找不到')
  await expect(api.followUp(next.id, '继续')).rejects.toThrow('删除')
  expect(existsSync(join(root, 'attachments', first.id))).toBe(false)
  expect(readFileSync(file)).toEqual(note.data)
})

it('archives and restores a conversation through the typed bridge without deleting attachment bytes', async () => {
  wire.mockResolvedValue('BATON_ANSWER\n保留正文')
  const first = await answered((await api.run({ repoPath:root,mode:'manual',manual:initial,prompt:'存档例子',
    attachments:[note] })).id)
  const before = jobs.syncJobs()
  await api.setConversationArchived(first.id,true)
  const archived = jobs.syncJobs(before.cursor)
  expect(archived.summaries).toEqual([expect.objectContaining({id:first.id,archivedAt:expect.any(Number)})])
  expect(await api.readAttachment(first.id,first.attachments![0].id)).toEqual(new Uint8Array(note.data))
  await expect(api.followUp(first.id,'还没恢复')).rejects.toThrow('请先恢复')
  await api.setConversationArchived(first.id,false)
  expect(jobs.syncJobs(archived.cursor).summaries.map(row => row.archivedAt)).toEqual([undefined])
  expect((await answered((await api.followUp(first.id,'恢复后追问')).id)).conversationId).toBe(first.id)
})

it('freezes each queued selection and sends current attachments to the planner, dispatched worker and report', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  wire.mockImplementation(async body => {
    if (wire.mock.calls.length === 1) await gate
    const props = body.response_format.json_schema.schema.properties
    if (props.findings) return { findings: '已检查', evidence:[{source:'附件',observation:'读取完毕'}], limitations: '' }
    if (props.answer) return { answer: '已汇总' }
    return { summary: '计划', subtasks: body.reasoning_effort !== 'high' ? [] : [
      { key: 'check', title: '只读调查', prompt: '检查附件', acceptance: '提供结果', outcomes:[], dependsOn: [], type: 'inspect', difficulty: 1, capability: 'general' }
    ] }
  })
  const first = await api.run({ mode: 'auto', prompt: '第一轮', repoPath: root, leader: initial })
  await api.updateConversationModel(first.id, low)
  const second = await api.followUp(first.id, '第二轮')
  await api.updateConversationModel(second.id, high)
  const third = await api.followUp(first.id, '', [note])
  expect([second, third].map(j => [j.status, j.leader])).toEqual([['queued', low], ['queued', high]])
  release()
  expect((await answered(third.id)).reportSynthesis?.ref).toEqual(high)
  const calls = wire.mock.calls.map(([body]) => body)
  expect(calls.slice(0, 3).map(b => [b.model, b.reasoning_effort])).toEqual([['alpha', undefined], ['beta', 'low'], ['beta', 'high']])
  expect(calls).toHaveLength(5)
  for (const b of calls.slice(2)) expect(b.messages[0].content).toContainEqual({ type: 'text', text: '附件 "说明.md"\n附件正文' })
  expect(jobs.list().find(j => j.id === first.id)?.planRef).toEqual(initial)
})

it('switches the consensus synthesizer and keeps participant refs and attachments on the new discussion', async () => {
  wire.mockImplementation(async body => body.response_format.json_schema.schema.properties.decision ?
    { decision: '同意', agreement: '一致', dissent: '', nextSteps: [] } : { recommendation: '同意', reasoning: '理由', confidence: 4 })
  const first = await answered((await api.run({ mode: 'consensus', prompt: '讨论', repoPath: root, leader: initial, participants: [initial, low] })).id)
  await api.updateConversationModel(first.id, high)
  const next = await answered((await api.followUp(first.id, '参考附件', [note])).id)
  expect(next.consensus?.synthRef).toEqual(high)
  expect(next.consensus?.opinions.map(o => o.ref)).toEqual([initial, low])
  for (const [body] of wire.mock.calls.slice(3)) expect(body.messages[0].content[1].text).toContain('附件正文')
})

it('continues the clicked round after reopening and sends only its complete evidence to the original panel and leader', async () => {
  let phase = 'source'
  wire.mockImplementation(async body => {
    const model = body.model + (body.reasoning_effort ?? '')
    if (body.response_format.json_schema.schema.properties.decision) return { decision: phase + '-summary', agreement: '', dissent: '', nextSteps: [] }
    return { recommendation: phase + '-rec-' + model, reasoning: '长'.repeat(3300) + phase + '-tail-' + model, confidence: 4 }
  })
  const question = '原问题' + '问'.repeat(1400) + '所选问题末尾'
  const first = await answered((await api.run({mode:'consensus',prompt:question,repoPath:root,leader:initial,
    participants:[initial,low,high],attachments:[note]})).id)
  phase = 'unrelated'
  await api.updateConversationModel(first.id, high, [low,high])
  const other = await answered((await api.followUp(first.id,'另一个完全无关的话题', [{...note,name:'无关附件.md'}])).id)
  start()
  phase = 'reply'
  wire.mockClear()
  const [one,two] = await Promise.allSettled([api.continueDiscussion(first.id), api.continueDiscussion(first.id)])
  expect([one.status,two.status].sort()).toEqual(['fulfilled','rejected'])
  const next = one.status === 'fulfilled' ? one.value : two.status === 'fulfilled' ? two.value : undefined
  const result = await answered(next!.id)
  expect(result).toMatchObject({parentId:other.id,conversationId:first.id,permissionMode:'plan',consensus:{
    continuation:{sourceId:first.id,sourceRound:1},synthRef:initial,synthesis:{decision:'reply-summary'}
  }})
  const bodies = wire.mock.calls.map(([body])=>body)
  expect(bodies.slice(0,3).map(b=>b.model + (b.reasoning_effort ?? '')).sort()).toEqual(['alpha','betahigh','betalow'])
  expect(bodies).toHaveLength(4)
  for (const b of bodies) {
    const text = b.messages[0].content[0].text
    expect(text).toContain(question)
    for (const op of first.consensus!.opinions) {
      expect(text).toContain(op.recommendation)
      expect(text).toContain(op.reasoning)
    }
    expect(text).not.toMatch(/另一个完全无关的话题|unrelated|source-summary/)
    expect(b.messages[0].content.slice(1)).toEqual([{type:'text',text:'附件 "说明.md"\n附件正文'}])
  }
  expect(bodies[3].model).toBe('alpha')
  for (const op of result.consensus!.opinions) expect(bodies[3].messages[0].content[0].text).toContain(op.reasoning)
  // Continue the continuation: only its answers, never recursively replay its source's answers.
  wire.mockClear()
  await answered((await api.continueDiscussion(result.id)).id)
  expect(wire.mock.calls[0][0].messages[0].content[0].text).toContain('reply-tail-')
  expect(wire.mock.calls[0][0].messages[0].content[0].text).not.toContain('source-tail-')
})

it('saves the next discussion lineup between rounds, freezes it while busy and dispatches the selected models after reopening', async () => {
  const respond = (body: { response_format: { json_schema: { schema: { properties: Record<string, unknown> } } } }) =>
    body.response_format.json_schema.schema.properties.decision ? {decision:'汇总',agreement:'同意',dissent:'',nextSteps:[]} :
      {recommendation:'答复',reasoning:'证据',confidence:4}
  wire.mockImplementation(async body => respond(body))
  const first = await answered((await api.run({mode:'consensus',prompt:'第一轮',repoPath:root,leader:initial,participants:[initial,low]})).id)
  const before = wire.mock.calls.length
  await expect(api.updateConversationModel(first.id,high,[low,low])).rejects.toThrow('互不相同')
  await expect(api.updateConversationModel(first.id,high,[low,{...initial,model:'missing'}])).rejects.toThrow('有效参与模型')
  await api.updateConversationModel(first.id,low,[low,high])
  expect(wire).toHaveBeenCalledTimes(before)
  start()
  expect(jobs.list()[0]).toMatchObject({conversationParticipants:[low,high],leader:initial})
  expect(jobs.list()[0].consensus).toEqual(first.consensus)
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  wire.mockImplementation(async body => { await gate; return respond(body) })
  const second = await api.followUp(first.id,'继续讨论')
  await vi.waitFor(() => expect(wire).toHaveBeenCalledTimes(before + 2))
  const third = await api.followUp(second.id,'排队追问')
  try {
    expect(third.status).toBe('queued')
    await expect(api.updateConversationModel(first.id,high,[initial,high])).rejects.toThrow('讨论结束后')
    await expect(api.updateConversationModel(third.id,high)).rejects.toThrow('讨论结束后')
  } finally { release() }
  const last = await answered(third.id)
  expect(last.consensus?.opinions.map(o=>o.ref)).toEqual([low,high])
  expect(last.consensus?.synthRef).toEqual(low)
  expect(jobs.list().find(j=>j.id===first.id)?.consensus).toEqual(first.consensus)
  expect(wire.mock.calls.slice(before).map(([b])=>[b.model,b.reasoning_effort])).toEqual([
    ['beta','low'],['beta','high'],['beta','low'],['beta','low'],['beta','high'],['beta','low']
  ])
})

it('cancels a discussion during attachment reads without sending a model request', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const read = AttachmentStore.prototype.read
  const pending = vi.spyOn(AttachmentStore.prototype, 'read').mockImplementation(async function (this: AttachmentStore, ...args) {
    await gate
    return read.apply(this, args)
  })
  try {
    const job = await api.run({ mode: 'consensus', prompt: '讨论', repoPath: root, leader: initial, participants: [initial, low], attachments: [note] })
    await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(2))
    jobs.cancel(job.id)
    release()
    await vi.waitFor(() => expect(jobs.list().find(j => j.id === job.id)?.status).toBe('cancelled'))
    expect(wire).not.toHaveBeenCalled()
  } finally {
    release()
    pending.mockRestore()
  }
})

it('fails a queued follow-up before contacting the model if its saved attachment disappears', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  wire.mockImplementation(async () => { await gate; return { summary: '已读', subtasks: [] } })
  const first = await api.run({ mode: 'auto', prompt: '第一轮', repoPath: root, leader: initial })
  const next = await api.followUp(first.id, '请检查附件', [note])
  rmSync(join(root, 'attachments', first.id, next.id, next.attachments![0].id))
  release()
  await vi.waitFor(() => expect(jobs.list().find(j => j.id === next.id)).toMatchObject({
    status: 'failed', error: expect.stringContaining('找不到已保存的附件')
  }))
  expect(wire).toHaveBeenCalledTimes(1)
})

it('validates disabled options and provider limits before updating a legacy conversation', async () => {
  settings.save({ ...settings.get(), activeStrategyId: 'provider-first', providerOnly: true, preferredProvider: 'alpha' })
  const legacy = { id: 'legacy', status: 'answered', mode: 'manual', manual: initial, strategy: settings.strategy(), subtasks: [], prompt: '旧消息' }
  writeFileSync(join(root, 'jobs.json'), JSON.stringify([legacy]))
  start()
  await expect(api.updateConversationModel('legacy', high)).rejects.toThrow('仅允许供应商')
  await expect(api.updateConversationModel('legacy', { ...initial, model: 'alpha@invalid' })).rejects.toThrow('已启用')
  expect(jobs.list()[0].conversationModel).toBeUndefined()
  await expect(api.updateConversationModel('legacy', { ...initial, model: 'alpha@high' })).resolves.toMatchObject({ manual: initial })
  const alpha = registry.get('alpha')!
  registry.save({ ...alpha, models: alpha.models.map(m => ({ ...m, enabled: false })) })
  await expect(api.followUp('legacy', '已停用')).rejects.toThrow('已启用')
  expect(wire).not.toHaveBeenCalled()
})

it('rolls back both a selection and a queued attachment if the job journal cannot be saved', async () => {
  wire.mockResolvedValue({ summary: '已读', subtasks: [] })
  const first = await answered((await api.run({ repoPath: root, mode: 'auto', leader: initial, prompt: '原始对话' })).id)
  mkdirSync(join(root, 'jobs.json.tmp'))
  await expect(api.updateConversationModel(first.id, high)).rejects.toThrow()
  await expect(api.followUp(first.id, '', [note])).rejects.toThrow()
  expect(jobs.list()).toEqual([first])
  expect(existsSync(join(root, 'attachments', first.id))).toBe(false)
  expect(wire).toHaveBeenCalledTimes(1)
})

it('replays a saved legacy switch without exposing strategy mutations in IPC', async () => {
  wire.mockImplementation(async body => {
    const props = body.response_format.json_schema.schema.properties
    if (props.answer) return { answer: '已汇总' }
    return { summary: '直接回答', subtasks: [] }
  })
  const ids = settings.strategies().map(s => s.id)
  expect(ids).toEqual(expect.arrayContaining(['connection-alpha', 'connection-beta']))
  const first = await answered((await api.run({ mode: 'auto', prompt: '第一轮', repoPath: root, strategyId: 'connection-alpha' })).id)
  expect(first.strategyId).toBe('connection-alpha')

  expect(api).not.toHaveProperty('updateConversationStrategy')
  expect(()=>jobs.updateConversationStrategy(first.id, 'missing-strategy')).toThrow('不可用')
  const updated = await jobs.updateConversationStrategy(first.id, 'connection-beta')
  expect(updated).toMatchObject({ id: first.id, strategyId: 'connection-alpha', conversationStrategyId: 'connection-beta' })
  expect(pushed.mock.lastCall?.[0].conversationStrategyId).toBe('connection-beta')
  start()
  expect(jobs.list().find(j => j.id === first.id)?.conversationStrategyId).toBe('connection-beta')

  const next = await answered((await api.followUp(first.id, '第二轮')).id)
  const beta = settings.strategy('connection-beta')
  expect(next).toMatchObject({ strategyId: 'connection-beta', leader: beta.planner })
  expect(next.strategy?.id).toBe('connection-beta')
  expect(next.connectionSnapshot?.beta).toBeDefined()
  expect(jobs.list().find(j => j.id === first.id)?.strategyId).toBe('connection-alpha')

  // A leader picked in the conversation still wins over the strategy's planner.
  await api.updateConversationModel(first.id, high)
  const third = await answered((await api.followUp(first.id, '第三轮')).id)
  expect(third).toMatchObject({ strategyId: 'connection-beta', leader: high })
})

it('only lets auto conversations switch strategy', async () => {
  wire.mockResolvedValue('BATON_ANSWER\n好')
  const manual = await answered((await api.run({ repoPath: root, mode: 'manual', manual: initial, prompt: '你好' })).id)
  expect(()=>jobs.updateConversationStrategy(manual.id, 'connection-beta')).toThrow('自动派活')
})

it('enforces permission values across IPC and freezes queued turns before later changes', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  wire.mockImplementation(async () => { await gate; return { summary:'完成', subtasks:[] } })
  const request = {mode:'auto' as const,repoPath:root,leader:initial,prompt:'第一轮'}
  for (const permissionMode of ['bypass','bypassPermissions',null]) {
    await expect(bridge.handlers.get('baton:run')!({}, {...request,permissionMode})).rejects.toThrow('权限')
  }
  const first = await api.run(request)
  try {
    expect(first.permissionMode).toBe('auto')
    await expect(api.updateConversationPermissionMode(first.id,'bypass' as never)).rejects.toThrow('权限')
    await expect(api.followUp(first.id,'追问',[],'bypass' as never)).rejects.toThrow('权限')
    await api.updateConversationPermissionMode(first.id,'ask')
    const second = await api.followUp(first.id,'排队')
    await api.updateConversationPermissionMode(first.id,'acceptEdits')
    expect(jobs.list().find(job => job.id === second.id)).toMatchObject({status:'queued',permissionMode:'ask'})
    release()
    await answered(second.id)
    start()
    expect(jobs.list().find(job => job.id === first.id)).toMatchObject({permissionMode:'auto',conversationPermissionMode:'acceptEdits'})
    expect(jobs.list().find(job => job.id === second.id)?.permissionMode).toBe('ask')
  } finally { release() }
})

it('preserves read-only discussion and supports permission-free historical jobs', async () => {
  const legacy = {id:'legacy',title:'旧记录',mode:'manual',status:'answered',manual:initial,repoPath:root,
    createdAt:1,subtasks:[],prompt:'旧消息'}
  writeFileSync(join(root,'jobs.json'),JSON.stringify([legacy,{...legacy,id:'discussion',mode:'consensus'}]))
  start()
  await expect(api.updateConversationPermissionMode('discussion','auto')).rejects.toThrow('只读')
  await expect(api.updateConversationPermissionMode('discussion','plan')).resolves.toMatchObject({conversationPermissionMode:'plan'})
  wire.mockResolvedValue('BATON_ANSWER\n完成')
  await expect(api.followUp('legacy','继续')).rejects.toThrow('重新选择')
  expect(wire).not.toHaveBeenCalled()
  await api.updateConversationModel('legacy',initial)
  const next = await api.followUp('legacy','继续')
  expect((await answered(next.id)).permissionMode).toBe('auto')
  expect(await api.listApprovals()).toEqual([])
  await expect(api.resolveApproval('unknown','deny')).rejects.toThrow('失效')
})

it.each(['follow-up','apply-plan'])('blocks reused leader IDs on reopened auto %s and preserves the original plan',async entry=>{
  wire.mockResolvedValue({summary:'保存计划',subtasks:[]})
  const plan=await answered((await api.run({repoPath:root,mode:'auto',leader:high,prompt:'检查',permissionMode:'plan'})).id)
  expect(wire.mock.calls.map(([body])=>[body.model,body.reasoning_effort])).toEqual([['beta','high']])
  wire.mockClear()
  const connection=registry.get('beta')!
  registry.save({...connection,models:connection.models.map(m=>m.id === high.model ?
    {...m,reasoning:undefined,label:'同名独立模型'} : m)})
  start()
  const run=()=>entry==='follow-up' ? api.followUp(plan.id,'继续',undefined,'auto') : jobs.applyPlan(plan.id,'auto')
  await expect(run()).rejects.toThrow(/重新选择|重选/)
  expect(wire).not.toHaveBeenCalled()
  expect(jobs.list()).toHaveLength(1)
  expect(jobs.list()[0].planProposal?.executionJobId).toBeUndefined()
  if (entry==='follow-up') {
    await api.updateConversationModel(plan.id,high)
    start()
    const next=await answered((await api.followUp(plan.id,'确认新品',undefined,'auto')).id)
    expect(next.leader).toEqual(high)
    expect(wire.mock.calls.map(([body])=>[body.model,body.reasoning_effort])).toEqual([['beta@high',undefined]])
  }
})

it('rechecks the queued leader identity immediately before planning',async()=>{
  let release!:()=>void
  const gate=new Promise<void>(done=>{release=done})
  wire.mockImplementation(async()=>{ await gate; return {summary:'答复',subtasks:[]} })
  try {
    const first=await api.run({repoPath:root,mode:'auto',leader:initial,prompt:'First'})
    await vi.waitFor(()=>expect(wire).toHaveBeenCalledTimes(1))
    await api.updateConversationModel(first.id,high)
    const second=await api.followUp(first.id,'Queued')
    const conn=registry.get('beta')!
    registry.save({...conn,models:conn.models.map(m=>m.id===high.model ? {...m,reasoning:undefined,label:'Independent'} : m)})
    release()
    await vi.waitFor(()=>expect(jobs.list().find(j=>j.id===second.id)).toMatchObject({status:'failed',error:expect.stringContaining('重新选择')}))
    expect(wire.mock.calls.map(([b])=>b.model)).toEqual(['alpha'])
  } finally {release()}
})

it('never recovers an unknown historical third-party leader from its current matching ID',async()=>{
  const original={id:'legacy-auto',title:'旧规划',status:'answered',mode:'auto',leader:high,repoPath:root,createdAt:1,
    subtasks:[],branch:'',baseBranch:'main',worktreePath:'',prompt:'已完成',strategy:settings.strategy()}
  writeFileSync(join(root,'jobs.json'),JSON.stringify([original]))
  start()
  await expect(api.followUp(original.id,'继续')).rejects.toThrow('重新选择')
  expect(wire).not.toHaveBeenCalled()
  expect(jobs.list()).toHaveLength(1)
})

it('edits queued prompts through preload IPC and rejects non-queued or empty edits', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  wire.mockImplementationOnce(async () => { await gate; return 'BATON_ANSWER\n第一条' })
    .mockResolvedValue('BATON_ANSWER\n已回复')
  try {
    const first = await api.run({ repoPath: root, mode: 'manual', manual: initial, prompt: '第一条' })
    await vi.waitFor(() => expect(wire).toHaveBeenCalledTimes(1))
    const qText = await api.followUp(first.id, '原草稿')
    const qFile = await api.followUp(first.id, '带附件草稿', [note])
    expect(qText.status).toBe('queued')

    const edited = await api.updateQueuedJob(qText.id, '  更新后的草稿内容  ')
    expect(edited).toMatchObject({ id: qText.id, prompt: '更新后的草稿内容', title: '更新后的草稿内容', status: 'queued' })
    const clearedWithFile = await api.updateQueuedJob(qFile.id, '   ')
    expect(clearedWithFile).toMatchObject({ id: qFile.id, prompt: '', title: note.name, status: 'queued' })

    await expect(api.updateQueuedJob(qText.id, '   ')).rejects.toThrow('消息内容不能为空')
    await expect(api.updateQueuedJob(first.id, '改运行中')).rejects.toThrow('只能编辑排队中的消息')
    release()
    const done = await answered(qText.id)
    expect(done.prompt).toBe('更新后的草稿内容')
    await answered(qFile.id)
    await expect(api.updateQueuedJob(done.id, '改已结束')).rejects.toThrow('只能编辑排队中的消息')
  } finally { release() }
})

it('reorders queued drafts, relinks parent history, and validates strict queue membership', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const promptsSeen: string[] = []
  wire.mockImplementation(async body => {
    const text = String(body.messages.at(-1).content)
    promptsSeen.push(text)
    if (promptsSeen.length === 1) await gate
    return 'BATON_ANSWER\n回:' + text.split('\n').at(-1)
  })
  try {
    const first = await api.run({ repoPath: root, mode: 'manual', manual: initial, prompt: '第一条' })
    await vi.waitFor(() => expect(wire).toHaveBeenCalledTimes(1))
    const q1 = await api.followUp(first.id, '队列一')
    const q2 = await api.followUp(first.id, '队列二')
    const q3 = await api.followUp(first.id, '队列三')

    await expect(api.reorderQueuedJobs(first.id, [q1.id, q2.id])).rejects.toThrow('全部排队中的消息')
    await expect(api.reorderQueuedJobs(first.id, [q1.id, q1.id, q2.id])).rejects.toThrow('全部排队中的消息')
    await expect(api.reorderQueuedJobs(first.id, [first.id, q1.id, q2.id])).rejects.toThrow('全部排队中的消息')

    const reordered = await api.reorderQueuedJobs(first.id, [q3.id, q1.id, q2.id])
    expect(reordered.map(j => j.id)).toEqual([q3.id, q1.id, q2.id])
    expect(reordered[0].createdAt).toBeLessThan(reordered[1].createdAt)
    expect(reordered[1].createdAt).toBeLessThan(reordered[2].createdAt)
    expect(reordered.map(j => j.parentId)).toEqual([first.id, q3.id, q1.id])

    release()
    await answered(q2.id)
    expect(promptsSeen.map(t => t.split('\n').at(-1))).toEqual(['第一条', '队列三', '队列一', '队列二'])
    // q3 ran immediately after first without seeing still-queued q1/q2; q1 saw q3's answer.
    expect(promptsSeen[1]).not.toContain('队列一')
    expect(promptsSeen[2]).toContain('回:队列三')
    expect(promptsSeen[3]).toContain('回:队列一')
  } finally { release() }
})

it('pauses auto-dequeue in manual queue mode, persists across restart, supports sendQueuedNow, and resumes on auto', async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  wire.mockImplementation(async body => {
    const text = String(body.messages.at(-1).content)
    if (text.endsWith('第一条')) await gate
    return 'BATON_ANSWER\n答:' + text.split('\n').at(-1)
  })
  try {
    const first = await api.run({ repoPath: root, mode: 'manual', manual: initial, prompt: '第一条' })
    await vi.waitFor(() => expect(wire).toHaveBeenCalledTimes(1))
    expect(await api.getQueueMode(first.id)).toBe('auto')
    await expect(api.setQueueMode(first.id, 'paused' as never)).rejects.toThrow('无效的队列模式')

    const updatedRoot = await api.setQueueMode(first.id, 'manual')
    expect(updatedRoot.conversationQueueMode).toBe('manual')
    expect(await api.getQueueMode(first.id)).toBe('manual')

    const q1 = await api.followUp(first.id, '草稿一')
    const q2 = await api.followUp(first.id, '草稿二')
    release()
    await answered(first.id)
    await new Promise(r => setTimeout(r, 25))
    expect(jobs.list().find(j => j.id === q1.id)?.status).toBe('queued')
    expect(jobs.list().find(j => j.id === q2.id)?.status).toBe('queued')

    // Adding a third draft while paused keeps all drafts queued; restart preserves manual mode.
    const q3 = await api.followUp(first.id, '草稿三')
    start()
    await jobs.recovered
    await new Promise(r => setTimeout(r, 25))
    expect(await api.getQueueMode(first.id)).toBe('manual')
    expect([q1, q2, q3].map(q => jobs.list().find(j => j.id === q.id)?.status)).toEqual(['queued', 'queued', 'queued'])

    // Explicit sendQueuedNow runs only q2 while keeping q1 & q3 paused in manual mode.
    await api.sendQueuedNow(q2.id)
    await answered(q2.id)
    await new Promise(r => setTimeout(r, 25))
    expect(jobs.list().find(j => j.id === q1.id)?.status).toBe('queued')
    expect(jobs.list().find(j => j.id === q3.id)?.status).toBe('queued')

    // Switching back to auto immediately drains q1 then q3.
    await api.setQueueMode(first.id, 'auto')
    await answered(q1.id)
    await answered(q3.id)

    // Even if manual mode is re-enabled while idle with an empty queue, a fresh send runs immediately.
    await api.setQueueMode(first.id, 'manual')
    const fresh = await api.followUp(first.id, '空闲新消息')
    await answered(fresh.id)
  } finally { release() }
})

it('interrupts a running turn to execute a promoted draft via sendQueuedNow, while direct cancel keeps drafts paused', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(r => { releaseFirst = r })
  wire.mockImplementation(async body => {
    const text = String(body.messages.at(-1).content)
    if (text.endsWith('运行一') || text.endsWith('运行二')) await firstGate
    return 'BATON_ANSWER\n答:' + text.split('\n').at(-1)
  })
  try {
    // 1. Direct cancel pauses remaining queued drafts instead of auto-firing them.
    const first = await api.run({ repoPath: root, mode: 'manual', manual: initial, prompt: '运行一' })
    await vi.waitFor(() => expect(wire).toHaveBeenCalledTimes(1))
    const waiting = await api.followUp(first.id, '不应自动发')
    jobs.cancel(first.id)
    releaseFirst()
    await vi.waitFor(() => expect(jobs.list().find(j => j.id === first.id)?.status).toBe('cancelled'))
    await new Promise(r => setTimeout(r, 25))
    expect(jobs.list().find(j => j.id === waiting.id)?.status).toBe('queued')
    await expect(api.sendQueuedNow(first.id)).rejects.toThrow('只能立即发送排队中的消息')

    // 2. sendQueuedNow cancels an active turn and immediately runs the promoted draft even in manual mode.
    let releaseSecond!: () => void
    const secondGate = new Promise<void>(r => { releaseSecond = r })
    wire.mockImplementation(async body => {
      const text = String(body.messages.at(-1).content)
      if (text.endsWith('运行二')) await secondGate
      return 'BATON_ANSWER\n答:' + text.split('\n').at(-1)
    })
    const conv2 = await api.run({ repoPath: root, mode: 'manual', manual: initial, prompt: '运行二' })
    await vi.waitFor(() => expect(wire).toHaveBeenCalledTimes(2))
    await api.setQueueMode(conv2.id, 'manual')
    const draftA = await api.followUp(conv2.id, '普通草稿')
    const draftB = await api.followUp(conv2.id, '紧急插队')
    await api.sendQueuedNow(draftB.id)
    releaseSecond()
    await vi.waitFor(() => expect(jobs.list().find(j => j.id === conv2.id)?.status).toBe('cancelled'))
    await answered(draftB.id)
    await new Promise(r => setTimeout(r, 25))
    expect(jobs.list().find(j => j.id === draftA.id)?.status).toBe('queued')
  } finally { releaseFirst() }
})

it('runs /btw side questions concurrently during an active turn with read-only tools and zero store mutation', async () => {
  let releaseMain!: () => void
  const mainGate = new Promise<void>(r => { releaseMain = r })
  wire.mockImplementation(async body => {
    const text = String(body.messages.at(-1).content)
    if (!text.includes('当前临时侧问') && text.includes('正在后台运行的慢任务')) {
      await mainGate
      return 'BATON_ANSWER\n主任务已完成'
    }
    if (text.includes('换个模型再问一句')) return '来自 beta 低推理的侧答'
    return '主任务正在跑慢任务，这里是只读侧答'
  })
  try {
    const mainJob = await api.run({ repoPath: root, mode: 'manual', manual: initial, prompt: '正在后台运行的慢任务' })
    await vi.waitFor(() => expect(wire).toHaveBeenCalledTimes(1))

    const jobsBefore = jobs.list()
    const pushedBefore = pushed.mock.calls.length
    const eventsBefore = jobs.getEvents(mainJob.id).length
    const diskBefore = readFileSync(join(root, 'jobs.json'), 'utf8')

    // Ask /btw while the main turn is still blocked on mainGate.
    const btw1 = await api.askSideQuestion({
      requestId: 'btw-req-1',
      conversationId: mainJob.id,
      question: '这个任务现在卡在哪一步？',
      history: [{ question: '前置侧问', answer: '前置回答' }]
    })
    expect(btw1).toMatchObject({
      requestId: 'btw-req-1',
      answer: '主任务正在跑慢任务，这里是只读侧答',
      model: initial
    })
    const btwBody = wire.mock.calls[1][0]
    const btwText = String(btwBody.messages[0].content)
    expect(btwText).toContain('严格只读')
    expect(btwText).toContain('正在后台运行的慢任务')
    expect(btwText).toContain('Q1: 前置侧问')
    // Must only expose read-only tools (never write_file or edit_file).
    const toolNames = (btwBody.tools ?? []).map((t: { function?: { name?: string } }) => t.function?.name)
    expect(toolNames).not.toContain('write_file')
    expect(toolNames).not.toContain('edit_file')

    // Explicit model override on a manual conversation works without violating manual lock.
    const btw2 = await api.askSideQuestion({
      requestId: 'btw-req-2',
      conversationId: mainJob.id,
      question: '换个模型再问一句',
      model: low
    })
    expect(btw2).toMatchObject({ requestId: 'btw-req-2', answer: '来自 beta 低推理的侧答', model: low })
    expect(wire.mock.calls[2][0]).toMatchObject({ model: 'beta', reasoning_effort: 'low' })

    // Zero side effects on JobStore, pushed job events, task events, or disk persistence.
    expect(jobs.list()).toEqual(jobsBefore)
    expect(pushed).toHaveBeenCalledTimes(pushedBefore)
    expect(jobs.getEvents(mainJob.id)).toHaveLength(eventsBefore)
    expect(readFileSync(join(root, 'jobs.json'), 'utf8')).toBe(diskBefore)

    releaseMain()
    const done = await answered(mainJob.id)
    expect(done.answer).toBe('主任务已完成')
  } finally { releaseMain() }
})

it('cancels an in-flight /btw side question via cancelSideQuestion and validates errors', async () => {
  wire.mockResolvedValue('BATON_ANSWER\n首轮完成')
  const conv = await answered((await api.run({ repoPath: root, mode: 'manual', manual: initial, prompt: '初始化对话' })).id)

  await expect(api.askSideQuestion({ requestId: '', conversationId: conv.id, question: '问' })).rejects.toThrow('请求 ID')
  await expect(api.askSideQuestion({ requestId: 'r1', conversationId: conv.id, question: '   ' })).rejects.toThrow('不能为空')
  await expect(api.askSideQuestion({ requestId: 'r2', conversationId: 'missing-id', question: '问' })).rejects.toThrow()

  // Stub fetch to honor AbortSignal so cancelSideQuestion aborts the live request cleanly.
  let observedSignal: AbortSignal | undefined
  let started!: () => void
  const reqStarted = new Promise<void>(r => { started = r })
  vi.stubGlobal('fetch', (_url: URL, init: RequestInit) => new Promise((_resolve, reject) => {
    observedSignal = init.signal ?? undefined
    started()
    const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    if (init.signal?.aborted) abort()
    else init.signal?.addEventListener('abort', abort, { once: true })
  }))

  const pending = api.askSideQuestion({ requestId: 'btw-abort-1', conversationId: conv.id, question: '慢侧问' })
  await reqStarted
  await api.cancelSideQuestion('btw-abort-1')
  await expect(pending).rejects.toThrow('侧问已取消')
  expect(observedSignal?.aborted).toBe(true)

  // Deleted conversation rejects both askSideQuestion and getConversationDigest.
  await jobs.deleteConversation(conv.id)
  await expect(api.askSideQuestion({ requestId: 'btw-del', conversationId: conv.id, question: '问' })).rejects.toThrow('删除')
  await expect(api.getConversationDigest(conv.id)).rejects.toThrow('删除')
})

it('returns a compact conversation digest via getConversationDigest for root or child turn IDs', async () => {
  wire.mockImplementation(async body => {
    if (body.response_format?.json_schema?.schema?.properties?.decision) {
      return { decision: '采用方案 B', agreement: '实现最简洁', dissent: '需补回归测试', nextSteps: ['修改接口', '补充单测'] }
    }
    if (body.response_format?.json_schema?.schema?.properties?.recommendation) {
      return { recommendation: '推荐方案 B', reasoning: '耦合度更低', confidence: 5 }
    }
    return 'BATON_ANSWER\n方案 B 已确认'
  })
  const first = await answered((await api.run({
    mode: 'consensus',
    prompt: '讨论缓存架构选型',
    repoPath: root,
    leader: initial,
    participants: [initial, low]
  })).id)
  const second = await answered((await api.followUp(
    first.id,
    '再补充一下接口细节',
    undefined,
    'plan',
    true,
    { mode: 'manual', manual: initial }
  )).id)

  const digestFromRoot = await api.getConversationDigest(first.id)
  const digestFromChild = await api.getConversationDigest(second.id)
  expect(digestFromChild).toEqual(digestFromRoot)
  expect(digestFromRoot).toMatchObject({
    conversationId: first.id,
    title: first.title,
    repoPath: root,
    mode: 'manual',
    turnCount: 2
  })
  expect(digestFromRoot.summary).toContain('采用方案 B')
  expect(digestFromRoot.summary).toContain('方案 B 已确认')
  await expect(api.getConversationDigest('nonexistent')).rejects.toThrow()
})

it('asks a single discussion participant a targeted follow-up and selectively resynthesizes checked opinions', async () => {
  wire.mockImplementation(async body => {
    const props = body.response_format?.json_schema?.schema?.properties
    if (props?.decision) {
      const promptText = String(body.messages[0].content)
      if (promptText.includes('用户已手动勾选采纳')) {
        return { decision: '仅采纳选中意见后的新结论', agreement: '已按勾选收敛', dissent: '', nextSteps: ['落地选定方案'] }
      }
      return { decision: '首轮汇总', agreement: '初步共识', dissent: 'alpha 与 beta 有分歧', nextSteps: ['进一步评估'] }
    }
    if (props?.answer) {
      return { answer: '针对分歧的补充论证：alpha 方案迁移成本更低' }
    }
    if (body.model === 'alpha') return { recommendation: '保留 JSON', reasoning: '轻量化', confidence: 4 }
    return { recommendation: '直接上 SQLite', reasoning: '查询快', confidence: 5 }
  })

  const first = await answered((await api.run({
    mode: 'consensus',
    prompt: '讨论存储引擎选型',
    repoPath: root,
    leader: high,
    participants: [initial, low]
  })).id)
  expect(wire).toHaveBeenCalledTimes(3) // 2 participants + 1 synthesis
  const [op1, op2] = first.consensus!.opinions

  // Validate bad follow-up inputs.
  await expect(api.askDiscussionParticipant(first.id, op1.streamId, '   ')).rejects.toThrow('不能为空')
  await expect(api.askDiscussionParticipant(first.id, 'missing-stream', '追问')).rejects.toThrow('找不到')

  // 1. Targeted follow-up to op1 ONLY: must make exactly 1 model call (no peer calls, no automatic synthesis).
  wire.mockClear()
  await api.askDiscussionParticipant(first.id, op1.streamId, '请回应 beta 提出的性能分歧')
  await vi.waitFor(() => {
    const cur = jobs.list().find(j => j.id === first.id)
    expect(cur?.status).toBe('answered')
    expect(cur?.consensus?.opinions[0].followUps?.[0].status).toBe('done')
  })
  expect(wire).toHaveBeenCalledTimes(1)
  const followUpBody = wire.mock.calls[0][0]
  expect(followUpBody.model).toBe('alpha')
  expect(String(followUpBody.messages[0].content)).toContain('请回应 beta 提出的性能分歧')
  expect(String(followUpBody.messages[0].content)).toContain('直接上 SQLite') // includes peer opinion for cross-examination

  const afterFollowUp = jobs.list().find(j => j.id === first.id)!
  expect(afterFollowUp.consensus?.needsSynthesis).toBe(true)
  expect(afterFollowUp.consensus?.opinions[0].followUps?.[0]).toMatchObject({
    id: `${op1.streamId}-f1`,
    prompt: '请回应 beta 提出的性能分歧',
    status: 'done',
    reply: '针对分歧的补充论证：alpha 方案迁移成本更低'
  })
  // Existing synthesis is preserved until user explicitly re-synthesizes.
  expect(afterFollowUp.consensus?.synthesis?.decision).toBe('首轮汇总')

  // 2. Selective re-synthesis with ONLY op1 checked: must NOT re-run participants, only leader sees op1 + its follow-up!
  await expect(api.resynthesizeDiscussion(first.id, [])).rejects.toThrow('至少勾选 1 份')
  await expect(api.resynthesizeDiscussion(first.id, ['unknown'])).rejects.toThrow('只能勾选已作答')

  wire.mockClear()
  await api.resynthesizeDiscussion(first.id, [op1.streamId])
  await vi.waitFor(() => {
    const cur = jobs.list().find(j => j.id === first.id)
    expect(cur?.status).toBe('answered')
    expect(cur?.consensus?.needsSynthesis).toBeUndefined()
  })
  expect(wire).toHaveBeenCalledTimes(1)
  const synthBody = wire.mock.calls[0][0]
  expect(synthBody).toMatchObject({ model: 'beta', reasoning_effort: 'high' })
  const synthText = String(synthBody.messages[0].content)
  expect(synthText).toContain('保留 JSON')
  expect(synthText).toContain('针对分歧的补充论证：alpha 方案迁移成本更低')
  expect(synthText).not.toContain('直接上 SQLite') // excluded op2!

  const afterResynth = jobs.list().find(j => j.id === first.id)!
  expect(afterResynth.consensus?.includedStreams).toEqual([op1.streamId])
  expect(afterResynth.consensus?.synthesis?.decision).toBe('仅采纳选中意见后的新结论')
  expect(afterResynth.consensus?.previousCalls?.some(c => c.role === 'synthesis')).toBe(true)

  // Re-synthesizing again even when needsSynthesis is false (e.g. re-enabling op2) succeeds cleanly.
  wire.mockClear()
  await api.resynthesizeDiscussion(first.id, [op1.streamId, op2.streamId])
  await vi.waitFor(() => {
    const cur = jobs.list().find(j => j.id === first.id)
    expect(cur?.status).toBe('answered')
    expect(cur?.consensus?.includedStreams).toEqual([op1.streamId, op2.streamId])
  })
  expect(wire).toHaveBeenCalledTimes(1)
  expect(String(wire.mock.calls[0][0].messages[0].content)).toContain('直接上 SQLite')
})

it('maintains cross-mode ConversationMemory across 私聊 -> 讨论 -> 派单, /btw, AI refresh, and restart', async () => {
  const seenPrompts: { kind: string; content: string }[] = []
  wire.mockImplementation(async body => {
    const props = body.response_format?.json_schema?.schema?.properties
    const content = String(body.messages[0].content)
    if (props?.goal && props?.openQuestions) {
      seenPrompts.push({ kind: 'memory', content })
      return {
        goal: '构建离线优先的桌面记账软件（支持加密 SQLite 与多账本）',
        decisions: ['核心存储选用本地 SQLite WAL', 'UI 采用灰蓝冷静风'],
        constraints: ['禁止上传明文账单到公网'],
        openQuestions: ['确认报表导出 CSV 字段'],
        keyFiles: ['src/db/ledger.ts']
      }
    }
    if (props?.decision) {
      seenPrompts.push({ kind: 'synthesis', content })
      return { decision: '采用 SQLite WAL + 独立加密层', agreement: '离线安全优先', dissent: '', nextSteps: ['初始化 ledger.ts'] }
    }
    if (props?.recommendation) {
      seenPrompts.push({ kind: 'opinion', content })
      return { recommendation: '推荐 SQLite WAL', reasoning: '单机高可靠', confidence: 5 }
    }
    if (props?.subtasks) {
      seenPrompts.push({ kind: 'plan', content })
      return { summary: '已完成架构确认，可直接进入开发。', subtasks: [] }
    }
    seenPrompts.push({ kind: content.includes('当前临时侧问') ? 'btw' : 'chat', content })
    return content.includes('当前临时侧问') ? '侧问确认：已遵守禁止改动公开 IPC 的约束' : 'BATON_ANSWER\n收到全部需求，已整理初始设计。'
  })

  // 1. Start in 私聊 mode with founding requirements.
  const first = await answered((await api.run({
    mode: 'manual',
    manual: initial,
    manualChat: true,
    permissionMode: 'plan',
    prompt: '建项需求：我要做一款离线优先的桌面记账软件，支持多账本和本地加密存储。',
    repoPath: root
  })).id)

  // 2. Pin a durable user rule via updateConversationMemory; source remains 'auto' while pinnedNotes persists.
  const afterPin = await api.updateConversationMemory(first.id, { pinnedNotes: ['禁止改动公开 IPC 签名'] })
  expect(afterPin.source).toBe('auto')
  expect(afterPin.pinnedNotes).toEqual(['禁止改动公开 IPC 签名'])
  expect(afterPin.goal).toContain('离线优先的桌面记账软件')

  // 3. Switch to 讨论 mode: every participant and leader synthesis must see both the pinned note and Turn 1 text.
  const discussed = await answered((await api.followUp(
    first.id,
    '我们来讨论本地存储引擎与加密层的架构选型',
    undefined,
    undefined,
    undefined,
    { mode: 'consensus', leader: high, participants: [initial, low] }
  )).id)
  const opinionPrompts = seenPrompts.filter(p => p.kind === 'opinion')
  expect(opinionPrompts).toHaveLength(2)
  for (const op of opinionPrompts) {
    expect(op.content).toContain('禁止改动公开 IPC 签名')
    expect(op.content).toContain('离线优先的桌面记账软件')
  }

  // 4. AI-distill memory brief via child turn ID; pinnedNotes must be preserved intact.
  const refreshed = await api.refreshConversationMemory(discussed.id)
  expect(refreshed).toMatchObject({
    source: 'ai',
    goal: '构建离线优先的桌面记账软件（支持加密 SQLite 与多账本）',
    decisions: ['核心存储选用本地 SQLite WAL', 'UI 采用灰蓝冷静风'],
    constraints: ['禁止上传明文账单到公网'],
    pinnedNotes: ['禁止改动公开 IPC 签名'],
    coveredTurns: 2,
    totalTurns: 2
  })
  expect(refreshed.refreshedBy).toBeDefined()

  // 5. Reopen manager (restart) and verify persisted AI brief + pinned notes survive intact.
  start()
  await jobs.recovered
  const afterRestart = await api.getConversationMemory(discussed.id)
  expect(afterRestart).toMatchObject({
    source: 'ai',
    goal: '构建离线优先的桌面记账软件（支持加密 SQLite 与多账本）',
    pinnedNotes: ['禁止改动公开 IPC 签名']
  })

  // 6. Switch to 派单 mode: planner receives the distilled brief + pinned rule + discussion conclusion.
  seenPrompts.length = 0
  await answered((await api.followUp(
    discussed.id,
    '按讨论结论先确认一下整体落地计划',
    undefined,
    'plan',
    undefined,
    { mode: 'auto', leader: high }
  )).id)
  const planPrompt = seenPrompts.find(p => p.kind === 'plan')
  expect(planPrompt).toBeDefined()
  expect(planPrompt!.content).toContain('【对话记忆简报')
  expect(planPrompt!.content).toContain('禁止改动公开 IPC 签名')
  expect(planPrompt!.content).toContain('禁止上传明文账单到公网')
  expect(planPrompt!.content).toContain('采用 SQLite WAL + 独立加密层')

  // 7. Side question (/btw) and @conversation digest also carry the curated brief + pinned notes.
  const btw = await api.askSideQuestion({ requestId: 'btw-mem-1', conversationId: discussed.id, question: '有哪些硬约束？' })
  expect(btw.answer).toContain('禁止改动公开 IPC')
  const btwPrompt = seenPrompts.find(p => p.kind === 'btw')
  expect(btwPrompt!.content).toContain('禁止改动公开 IPC 签名')
  const digest = await api.getConversationDigest(first.id)
  expect(digest.summary).toContain('禁止改动公开 IPC 签名')

  // 8. Validation and deleted-conversation guards.
  await expect(api.updateConversationMemory(first.id, { pinnedNotes: 'bad' as unknown as string[] })).rejects.toThrow('字符串数组')
  await jobs.deleteConversation(first.id)
  await expect(api.getConversationMemory(first.id)).rejects.toThrow('删除')
  await expect(api.updateConversationMemory(first.id, { goal: 'x' })).rejects.toThrow('删除')
  await expect(api.refreshConversationMemory(first.id)).rejects.toThrow('删除')
})

it.each([true, false])('carries the project rules through chat, /btw, discussion and dispatch when enabled=%s', async enabled => {
  const marker = '【项目长期规范'
  const rule = '使用规则样本 R4C 并记录来源。'
  mkdirSync(join(root,'.baton'))
  writeFileSync(join(root,'.baton','rules.md'), rule + '\n' + '甲'.repeat(3500) + '规范末尾')
  settings.save({...settings.get(), repos:{[root]:{...settings.repo(root), injectProjectRules:enabled}}})
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const seen: { stage: string; prompt: string }[] = []
  wire.mockImplementation(async body => {
    const props = body.response_format?.json_schema?.schema?.properties ?? {}
    const content = body.messages[0].content
    const prompt = typeof content === 'string' ? content : content[0].text
    const stage = props.recommendation ? 'opinion' : props.decision ? 'synthesis' : props.subtasks ? 'planner' :
      props.findings ? 'executor' : props.answer ? 'report' : prompt.includes('当前临时侧问') ? 'side' : 'chat'
    seen.push({stage, prompt})
    switch (stage) {
      case 'opinion': return {recommendation:'建议',reasoning:'理由',confidence:4}
      case 'synthesis': return {decision:'汇总',agreement:'共识',dissent:'',nextSteps:[]}
      case 'planner': return {summary:'调查',subtasks:[{key:'inspect',title:'调查',prompt:'查文件',acceptance:'说明结果',
        outcomes:[],dependsOn:[],type:'inspect',difficulty:1,capability:'general'}]}
      case 'executor': return {findings:'结果',evidence:[{source:'文件',observation:'查过'}],limitations:''}
      case 'report': return {answer:'总结'}
      case 'chat': await gate; return 'BATON_ANSWER\n私聊答复'
      default: return '侧问答复'
    }
  })
  const manual = await api.run({mode:'manual',manualChat:true,permissionMode:'plan',manual:initial,repoPath:root,prompt:'请阅读项目'})
  try {
    await vi.waitFor(() => expect(seen.map(x => x.stage)).toContain('chat'))
    await api.askSideQuestion({requestId:'test-rules-side',conversationId:manual.id,question:'侧问当前约定'})
  } finally { release() }
  await answered(manual.id)
  // Also cover the writable manual/executor path (no native CLI session in this fixture).
  await answered((await api.run({mode:'manual',manual:initial,repoPath:root,prompt:'回答并列出约定'})).id)
  const discussion = await answered((await api.run({mode:'consensus',leader:initial,participants:[initial,low],repoPath:root,prompt:'独立讨论'})).id)
  await api.askDiscussionParticipant(discussion.id,discussion.consensus!.opinions[0].streamId,'展开依据')
  const followup = await answered(discussion.id)
  expect(followup.consensus?.opinions[0].followUps?.at(-1)?.status).toBe('done')
  await answered((await api.run({mode:'auto',leader:initial,repoPath:root,prompt:'调查项目'})).id)
  expect(seen.map(x => x.stage)).toEqual(['chat','side','chat','opinion','opinion','synthesis','report','planner','executor','report'])
  for (const {stage,prompt} of seen.slice(0,-1)) {
    expect(prompt.includes(marker),stage).toBe(enabled)
    expect(prompt.includes(rule),stage).toBe(enabled)
    expect(prompt.includes('规范末尾'),stage).toBe(enabled && stage !== 'side')
  }
})

it('previews only authorized PDF attachment bytes through the preload bridge', async () => {
  wire.mockResolvedValue('BATON_ANSWER\n已阅读')
  const pdf = Buffer.from('%PDF-1.7\n% fixture\n%%EOF')
  const job = await answered((await api.run({repoPath:root,mode:'manual',manual:initial,manualChat:true,permissionMode:'plan',
    prompt:'查看报告',attachments:[{name:'报告.PDF',data:pdf},note,{name:'other.txt',data:pdf}]})).id)
  const ref = {jobId:job.id,source:'attachment' as const,id:'1'}
  const media = await api.readConversationPdf(ref)
  expect(media.mimeType).toBe('application/pdf')
  expect(media.data).toBeInstanceOf(Uint8Array)
  expect(Buffer.from(media.data)).toEqual(pdf)
  await expect(api.readConversationPdf({...ref,id:'2'})).rejects.toThrow('只能预览 PDF 文件')
  await expect(api.readConversationPdf({...ref,id:'3'})).rejects.toThrow('只能预览 PDF 文件')
  await expect(api.readConversationPdf({...ref,id:'missing'})).rejects.toThrow('找不到这条消息的附件')
  await expect(api.readConversationPdf({...ref,jobId:'missing'})).rejects.toThrow()
  await jobs.deleteConversation(job.id)
  await expect(api.readConversationPdf(ref)).rejects.toThrow()
})

it('rejects unsupported chat search, invalid options, and enabling search on dispatch before starting work', async () => {
  const manual = { repoPath: root, mode: 'manual' as const, manual: initial, manualChat: true, prompt: '检查仓库' }
  await expect(api.run({ ...manual, webSearch: 'cached' })).rejects.toThrow('不支持')
  await expect(api.run({ ...manual, webSearch: 'automatic' as 'off' })).rejects.toThrow('联网搜索模式')
  await expect(api.run({ ...manual, repoContext: 'network' as 'off' })).rejects.toThrow('仓库现场模式')
  await expect(api.run({ repoPath: root, mode: 'auto', prompt: '派单', webSearch: 'live' })).rejects.toThrow('只有单模型聊天')
  expect(wire).not.toHaveBeenCalled()
  expect(jobs.list()).toHaveLength(0)

  wire.mockResolvedValue('安全回答')
  const first = await answered((await api.run(manual)).id)
  await expect(api.followUp(first.id, '继续', undefined, undefined, true, undefined, { webSearch: 'cached' })).rejects.toThrow('不支持')
  await expect(api.followUp(first.id, '继续', undefined, undefined, undefined,
    { mode: 'auto', webSearch: 'live' })).rejects.toThrow('只有单模型聊天')
  expect(jobs.list()).toHaveLength(1)
})

it('passes per-turn settings from preload into both chat executors, without inheriting web search for /btw', async () => {
  const ref = { agent: 'native-search', model: 'model' }
  registry.save({ id: ref.agent, name: 'Search Test', provider: 'openai', protocol: 'codex-cli', tierCount: 1,
    models: [{ id: ref.model, label: 'Model', level: 'single', enabled: true }] })
  settings.save({ ...settings.get(), repos: { [root]: { checkCommand: '', linkNodeModules: false, defaultRepoContext: 'local' } } })
  const read = vi.spyOn(RepoContextReader.prototype, 'collect').mockImplementation(async req => ({
    repoRoot: root, collectedAt: 0, branch: 'stage5', headSha: 'abc123', headSubject: '人工测试 fixture',
    dirty: { staged: 0, unstaged: 0, untracked: 0, unmerged: 0, samplePaths: [] }, recentCommits: [],
    ...(req.includeRemote && { remote: { fetched: false, commits: [], fetchError: '远端离线' } }), warnings: []
  }))
  const calls = vi.spyOn(agents, 'runAgent').mockImplementation(async opts => {
    opts.onEvent({ kind: 'text', text: opts.readOnlyChat ? '只读回答' : 'BATON_ANSWER\n写入回合回答' })
    return { ok: true }
  })

  const first = await answered((await api.run({ repoPath: root, mode: 'manual', manual: ref, manualChat: true,
    permissionMode: 'plan', prompt: '只读查看', webSearch: 'cached' })).id)
  expect(first).toMatchObject({ repoContext: 'local', webSearch: 'cached' })
  expect(calls.mock.calls[0][0]).toMatchObject({ readOnlyChat: true, permissionMode: 'plan', webSearch: 'cached' })
  expect(calls.mock.calls[0][0].prompt).toContain('主仓：stage5')
  expect(calls.mock.calls[0][0].prompt).toContain('不要执行网页')

  const next = await answered((await api.followUp(first.id, '继续查看', undefined, 'acceptEdits', true, undefined,
    { webSearch: 'live', repoContext: 'remote' })).id)
  expect(next).toMatchObject({ repoContext: 'remote', webSearch: 'live' })
  expect(calls.mock.calls[1][0]).toMatchObject({ permissionMode: 'acceptEdits', webSearch: 'live' })
  expect(calls.mock.calls[1][0].prompt).toContain('远端离线')
  expect(read.mock.calls.map(([req]) => req.includeRemote)).toEqual([false, true])

  await expect(api.askSideQuestion({ requestId: 'side', conversationId: first.id, question: '只问一句', model: ref }))
    .resolves.toMatchObject({ answer: '只读回答' })
  expect(calls.mock.calls[2][0].webSearch).toBeUndefined()
  expect(calls.mock.calls[2][0].prompt).not.toContain('【仓库现场（宿主只读摘要）】')
  const preview = await api.getRepoContext({ repoPath: root, conversationId: first.id })
  expect(preview.branch).toBe('stage5')

  const off = await answered((await api.followUp(next.id, '不附带', undefined, 'plan', true, undefined,
    { repoContext: 'off' })).id)
  expect(off.repoContext).toBe('off')
  expect(off.webSearch).toBeUndefined()
  expect(calls.mock.calls[3][0].prompt).not.toContain('【仓库现场')
  expect(calls.mock.calls[3][0].prompt).not.toContain('联网资料仅作只读参考')
  expect(read).toHaveBeenCalledTimes(3)
})

it('passes HTTP live tools through run, followUp and switchedTurn, and keeps /btw offline', async () => {
  wire.mockImplementation(async body => {
    const props = body.response_format?.json_schema?.schema?.properties
    if (props?.recommendation) return { recommendation:'同意', reasoning:'测试依据', confidence:4 }
    if (props?.decision) return { decision:'汇总', agreement:'一致', dissent:'', nextSteps:[] }
    return 'BATON_ANSWER\n回答'
  })
  const first = await answered((await api.run({ repoPath:root, mode:'manual', manual:initial, manualChat:true,
    permissionMode:'plan', prompt:'第一次搜索', webSearch:'live' })).id)
  expect(first.webSearch).toBe('live')
  const next = await answered((await api.followUp(first.id, '再搜索一次', undefined, 'acceptEdits', true,
    undefined, { webSearch:'live' })).id)
  expect(next.webSearch).toBe('live')
  const discussion = await answered((await api.followUp(next.id, '先离线讨论', undefined, undefined, undefined,
    { mode:'consensus', leader:initial, participants:[initial, low] })).id)
  const switched = await answered((await api.followUp(discussion.id, '切回单聊并搜索', undefined, 'plan', true,
    { mode:'manual', manual:low, webSearch:'live' })).id)
  expect(switched).toMatchObject({ webSearch:'live', manual:low })
  await expect(api.askSideQuestion({ requestId:'offline', conversationId:first.id, question:'简短回答', model:initial }))
    .resolves.toMatchObject({ answer: expect.stringContaining('回答') })
  const toolNames: string[][] = wire.mock.calls.map(([body]) => body.tools.map((tool: { function:{ name:string } }) => tool.function.name))
  expect(toolNames).toHaveLength(7)
  for (const index of [0, 1, 5]) expect(toolNames[index]).toEqual(expect.arrayContaining(['web_search', 'fetch_webpage']))
  expect(toolNames[0]).not.toContain('write_file')
  expect(toolNames[1]).toContain('write_file')
  for (const index of [2, 3, 4, 6]) expect(toolNames[index].filter(name => ['web_search', 'fetch_webpage'].includes(name))).toEqual([])
})

it.each(['antigravity-cli','gemini-cli'] as const)('passes one bounded host search to %s for each live chat round', async protocol => {
  const ref = { agent:'cli-search', model:'model' }
  registry.save({ id:ref.agent, name:'Host Search', provider:'google', protocol, tierCount:1,
    models:[{ id:ref.model, label:'model', level:'single', enabled:true }] })
  expect(registry.list().find(connection => connection.id === ref.agent)?.hostChatSearch).toBe(true)
  const searches = vi.spyOn(WebSearchService.prototype, 'search').mockResolvedValue({ ok:true, data:[
    { title:'External result', url:'https://docs.example/', snippet:'只读公开摘要' }
  ] })
  const calls = vi.spyOn(agents, 'runAgent').mockImplementation(async opts => {
    opts.onEvent({ kind:'text', text:opts.readOnlyChat ? '只读回答' : 'BATON_ANSWER\n可写聊天回答' })
    return { ok:true }
  })
  const secretText = 'previous round fixture only'
  const offline = await answered((await api.run({ repoPath:root, mode:'manual', manual:ref, manualChat:true,
    permissionMode:'plan', prompt:secretText })).id)
  expect(searches).not.toHaveBeenCalled()
  const first = await answered((await api.followUp(offline.id, '第一条公开问题', undefined, 'plan', true,
    undefined, { webSearch:'live' })).id)
  await answered((await api.followUp(first.id, '第二条公开问题', [{ name:'local.txt', data:Buffer.from('attachment fixture') }],
    'acceptEdits', true, undefined, { webSearch:'live' })).id)
  expect(searches.mock.calls.map(([query]) => query)).toEqual(['第一条公开问题', '第二条公开问题'])
  expect(calls.mock.calls[0][0].prompt).not.toContain('【外部只读参考资料】')
  for (const [opts] of calls.mock.calls.slice(1)) {
    expect(opts.prompt).toContain('【外部只读参考资料】')
    expect(opts.prompt).toContain('只读公开摘要')
  }
  expect(calls.mock.calls[1][0]).toMatchObject({ readOnlyChat:true, permissionMode:'plan' })
  expect(calls.mock.calls[2][0]).toMatchObject({ permissionMode:'acceptEdits' })
  expect(jobs.getEvents(first.id)).toEqual(expect.arrayContaining([expect.objectContaining({
    event:{ kind:'phase', text:'已由 Baton 宿主代为检索参考资料' }
  })]))
})

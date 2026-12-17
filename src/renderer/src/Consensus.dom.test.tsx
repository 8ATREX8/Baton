// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, ConsensusInfo, JobInfo, TaskEvent } from '../../shared/types'
import { AvailabilityContext } from './AvailabilityBar'
import ConsensusView from './ConsensusView'
import ConversationPane from './ConversationPane'
import Workbench from './Workbench'

const astra = { agent: 'codex', model: 'astra' }, sol = { agent: 'codex', model: 'sol' }, sonnet = { agent: 'claude', model: 'sonnet' }
const snapshot = { codex: { name: 'Codex', provider: 'openai', models: { astra: 'GPT Astra · 高推理', sol: 'GPT Sol · 低推理' } },
  claude: { name: 'Claude', provider: 'anthropic', models: { sonnet: 'Sonnet' } } }
const consensus = (over: Partial<ConsensusInfo> = {}): ConsensusInfo => ({
  snapshotCommit: 'abcdef1234567890',
  opinions: [
    { streamId: 'p1', ref: astra, status: 'done', confidence: 4, startedAt: 1000, finishedAt: 61000, recommendation: '## 保留 JSON\n\n**先**加原子写入。\n第二行说明\n第三行不显示', reasoning: '写入少', usage: { inputTokens: 1200, outputTokens: 300 } },
    { streamId: 'p2', ref: sol, status: 'done', confidence: 3, startedAt: 1000, finishedAt: 91000, recommendation: '迁移到 SQLite', reasoning: '数据增长快' },
    { streamId: 'p3', ref: sonnet, status: 'error', startedAt: 1000, finishedAt: 5000, error: '进程退出：spawn EPERM' }
  ],
  synthesis: { decision: '暂时保留 JSON', agreement: '都要原子写入', dissent: 'Sol 想现在迁移', nextSteps: ['改 store.ts', '一千个作业时再评估'] },
  ...over
})
const job = (over: Partial<JobInfo> = {}): JobInfo => ({ id: 'd1', title: '要不要用 SQLite', prompt: '要不要用 SQLite', repoPath: 'C:/work/shop', mode: 'consensus',
  leader: astra, status: 'answered', createdAt: 1, startedAt: 1, finishedAt: 120000, baseBranch: 'main', branch: 'b', worktreePath: '', subtasks: [],
  connectionSnapshot: snapshot, consensus: consensus(), ...over })

let host: HTMLDivElement, root: Root, api: Record<string, ReturnType<typeof vi.fn>>, events: Record<string, TaskEvent[]>
beforeEach(() => {
  events = {}
  api = {
    getEvents: vi.fn(async (id: string) => events[id] ?? []),
    onTaskEvent: vi.fn(() => () => {}),
    retryDiscussion: vi.fn(async () => {}),
    openRunReport: vi.fn(async () => {}),
    getDiff: vi.fn(async () => []),
    workbenchFiles: vi.fn(async () => ({ entries: [], truncated: false })),
    workbenchRead: vi.fn(async (_scope: unknown, path: string) => ({ text: '// ' + path, truncated: false })),
    workbenchChanges: vi.fn(async () => ({ files: [], truncated: false }))
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

const availability = { rows: [], checked: true, connections: [], error: '' } as never
const render = (node: ReactNode) => act(async () => { root.render(<AvailabilityContext.Provider value={availability}>{node}</AvailabilityContext.Provider>) })
const settle = () => act(async () => {})
const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T & HTMLElement>(sel)
const $$ = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)]
const button = (text: string) => $$('button').find(b => b.textContent?.trim().startsWith(text))!
const click = (el: HTMLElement) => act(async () => el.click())
const key = (el: HTMLElement, k: string) => act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })) })
const view = (j: JobInfo, props: Partial<Parameters<typeof ConsensusView>[0]> = {}) =>
  <ConsensusView job={j} models={null} conversationBusy={false} onExecute={vi.fn()} onRetry={vi.fn()} {...props}/>

it('continues the selected past round, opens the new turn and locks the button while busy', async () => {
  const first = job(), last = job({id:'other',prompt:'另一个主题',createdAt:2})
  const next = job({id:'continued',status:'queued',consensus:consensus({continuation:{sourceId:first.id,sourceRound:1,answeredStreams:['p1','p2']}})})
  api.continueDiscussion = vi.fn(async () => next)
  const onSent = vi.fn()
  const pane = (turns: JobInfo[]) => <ConversationPane turns={turns} location={null} models={null} strategies={[]} workbenchTab={null}
    onWorkbenchTab={vi.fn()} onSent={onSent} onJump={vi.fn()}/>
  const control = () => $$('#turn-d1 button').find(b => b.textContent === '继续讨论这一轮') as HTMLButtonElement
  await render(pane([first,last]))
  await click(control())
  expect(api.continueDiscussion.mock.calls).toEqual([[first.id]])
  expect(onSent).toHaveBeenCalledWith(next)
  await render(pane([first,last,next]))
  expect(control().disabled).toBe(true)
  expect($('#turn-continued .turn-question')?.textContent).toContain('继续讨论第 1 轮')
})

it('已结束的讨论可保存下轮模型，运行、汇总和排队期间锁定入口', async () => {
  const turn = job()
  api.updateConversationModel = vi.fn(async () => turn)
  const pane = (turns: JobInfo[]) => <ConversationPane turns={turns} location={null} models={null} strategies={[]}
    workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>
  await render(pane([turn]))
  await click(button('讨论模型'))
  expect($('dialog[open]')?.textContent).toContain('下轮讨论模型')
  await click($('button[aria-label^="移除 "]:last-of-type')!)
  await click(button('保存选择'))
  expect(api.updateConversationModel).toHaveBeenCalledWith(turn.id, astra, [sol,sonnet])
  expect(api.retryDiscussion).not.toHaveBeenCalled()
  expect($('dialog[open]')).toBeNull()
  for (const status of ['running','planning','queued'] as const) {
    await render(pane([turn,job({id:'next',status})]))
    expect($<HTMLButtonElement>('button[aria-label="讨论模型"]')!.disabled).toBe(true)
  }
})

it('讨论的读取请求始终在本轮回合里授权，面板开合都不移动，也不再出现在输入栏上方',async()=>{
  const turn = job({status:'running'})
  const approval = {id:'read-id',jobId:turn.id,taskId:'p1',...astra,kind:'file_read' as const,toolName:'read_file',
    title:'讨论模型请求读取项目快照',path:'docs/notes',detail:'',similarKey:'',createdAt:1}
  const pane = (tab:'tasks' | null) => <ConversationPane turns={[turn]} location={null} models={null} strategies={[]}
    workbenchTab={tab} approvals={[approval]} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>
  for (const tab of ['tasks', null] as const) {
    await render(pane(tab))
    expect($$('.approval-card')).toHaveLength(1)
    expect($('#turn-' + turn.id + ' .turn-response .approval-card')?.textContent).toContain('允许读取一次')
    expect($('#conversation-workbench .approval-card, .chat-footer .approval-card')).toBeNull()
    // The strip counts it and brings it into view.
    expect($('.status-strip .strip-approvals')?.textContent).toContain('1 项待授权')
  }
})

it('opens 各方意见 as equal summary cards over one reader, starting on the participant that can answer again', async () => {
  await render(view(job()))
  expect(button('各方意见').textContent).toContain('2 个已答、1 个失败')
  await click(button('各方意见'))
  const cards = $$('.op-strip [role=tab]')
  expect($('.op-strip')!.getAttribute('role')).toBe('tablist')
  expect(cards).toHaveLength(3)
  expect(cards[0].querySelector('.op-name')!.textContent).toBe('Codex GPT Astra')
  expect(cards[0].querySelector('.op-name')!.getAttribute('title')).toBe('Codex GPT Astra · 高推理')
  expect(cards[0].querySelector('.op-effort')!.textContent).toBe('高推理')
  expect(cards[0].querySelector('.op-card-meta')!.textContent).toContain('已答')
  expect(cards[0].querySelector('.tt-time')!.textContent).toBe('1:00')
  expect(cards[0].textContent).toContain('信心 4/5')
  expect(cards[0].querySelector('.op-preview')!.textContent).toBe('保留 JSON 先加原子写入。')
  expect(cards[2].querySelector('.op-card-meta')!.textContent).toContain('失败')
  // The failed participant opens first, so its retry is in view.
  expect(cards[2].getAttribute('aria-selected')).toBe('true')
  expect($('[role=tabpanel]')!.textContent).toContain('进程退出：spawn EPERM')
  expect($('.opinion-retry-hint')).not.toBeNull()
  await click(button('仅让 Claude 补答'))
  expect(api.retryDiscussion).toHaveBeenCalledWith('d1', 'p3')
  // No double frame: the old turn-panel/opinion cards are gone.
  expect($('.turn-panel.opinions, .opinion')).toBeNull()
})

it('moves with arrow keys, Home and End, and keeps the reader’s choice when another answer arrives', async () => {
  const running = job({ status: 'running', finishedAt: undefined, consensus: consensus({ synthesis: undefined, opinions: [
    { streamId: 'p1', ref: astra, status: 'done', confidence: 4, recommendation: '甲方案', reasoning: '甲' },
    { streamId: 'p2', ref: sol, status: 'running', startedAt: Date.now() - 5000 },
    { streamId: 'p3', ref: sonnet, status: 'running', startedAt: Date.now() - 5000 }] }) })
  events.p2 = [{ taskId: 'p2', ts: 1, event: { kind: 'tool', name: 'Read', detail: 'src/store.ts' } }]
  await render(view(running))
  await click(button('各方意见'))
  const selected = () => $('.op-strip [aria-selected=true]')!.id
  expect(selected()).toBe('op-tab-p1')
  await key($('#op-tab-p1')!, 'ArrowRight')
  expect(selected()).toBe('op-tab-p2')
  expect(document.activeElement?.id).toBe('op-tab-p2')
  await settle()
  // A running participant shows its live activity, not just "正在作答…".
  expect($('[role=tabpanel] .activity')).not.toBeNull()
  expect($('[role=tabpanel]')!.textContent).toContain('src/store.ts')
  await key($('#op-tab-p2')!, 'End')
  expect(selected()).toBe('op-tab-p3')
  await key($('#op-tab-p3')!, 'Home')
  expect(selected()).toBe('op-tab-p1')
  await key($('#op-tab-p1')!, 'ArrowLeft')
  expect(selected()).toBe('op-tab-p3')
  // Sol finishes: the selection stays on Sonnet.
  const later = { ...running, consensus: { ...running.consensus!, opinions: running.consensus!.opinions.map(o => o.streamId === 'p2'
    ? { ...o, status: 'done' as const, recommendation: '乙方案', confidence: 5 } : o) } }
  await render(view(later))
  expect(selected()).toBe('op-tab-p3')
})

it('copies the open recommendation and asks for the side-by-side comparison', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const onCompare = vi.fn()
  await render(view(job(), { onCompare }))
  await click(button('各方意见'))
  await click($('#op-tab-p1')!)
  expect($('[role=tabpanel] .md')).not.toBeNull()
  expect($('.op-reason summary')!.textContent).toBe('理由')
  await click(button('复制建议'))
  expect(writeText).toHaveBeenCalledWith(job().consensus!.opinions[0].recommendation)
  expect(button('已复制')).toBeTruthy()
  await click(button('并排对比'))
  expect(onCompare).toHaveBeenCalledOnce()
})

it('opens the participant the workbench points at', async () => {
  await render(view(job(), { focus: { streamId: 'p2', nonce: 1 } }))
  await settle()
  expect($('.op-strip [aria-selected=true]')!.id).toBe('op-tab-p2')
})

const bench = (j: JobInfo, props: Partial<Parameters<typeof Workbench>[0]> = {}) =>
  <Workbench job={j} turns={[j]} tab="tasks" value="job" models={null} onTab={vi.fn()} onScope={vi.fn()} onJump={vi.fn()}
    onInspectTask={vi.fn()} onClose={vi.fn()} {...props}/>
const tabNames = () => $$('.wb-tabs [role=tab]').map(t => t.textContent!.replace(/\d+$|汇总中$/, ''))

it('keeps the panel\'s pages in one order, naming the first one 结论 for a discussion and 改动 for a dispatch round', async () => {
  await render(bench(job()))
  expect(tabNames()).toEqual(['结论', '进度', '文件', '记录', '侧问', '仓库现场', '记忆简报'])
  expect($('select[aria-label="查看范围"]')).toBeNull()
  expect(host.textContent).not.toContain('个子任务')
  const auto = job({ mode: 'auto', consensus: undefined })
  await render(bench(auto))
  expect(tabNames()).toEqual(['改动', '进度', '文件', '记录', '侧问', '仓库现场', '记忆简报'])
  // Arrow keys follow the visible order.
  const onTab = vi.fn()
  await render(bench(job(), { onTab }))
  await key($('#wb-tab-tasks')!, 'ArrowRight')
  expect(onTab).toHaveBeenLastCalledWith('files')
  await key($('#wb-tab-tasks')!, 'ArrowLeft')
  expect(onTab).toHaveBeenLastCalledWith('changes')
  await key($('#wb-tab-tasks')!, 'End')
  expect(onTab).toHaveBeenLastCalledWith('memory')
})

it('counts answering models on the tab and shows each participant on the 讨论 page', async () => {
  const live = job({ status: 'running', finishedAt: undefined, consensus: consensus({ synthesis: undefined, opinions: [
    { streamId: 'p1', ref: astra, status: 'done', confidence: 4, recommendation: '甲' },
    { streamId: 'p2', ref: sol, status: 'running', startedAt: Date.now() },
    { streamId: 'p3', ref: sonnet, status: 'running', startedAt: Date.now() }] }) })
  await render(bench(live))
  expect($('#wb-tab-tasks .wb-tab-badge.live')!.textContent).toBe('2')
  expect($('#wb-tab-tasks .wb-tab-badge')!.getAttribute('title')).toBe('2 个模型正在作答')
  expect($('.ds-tree .tt-row.lead')!.textContent).toContain('等待各方作答（已答 1/3）')
  expect($$('.ds-tree .tt-kids .tt-row')).toHaveLength(3)
  expect($$('.ds-tree .tt-kids .tt-live')).toHaveLength(2)
  const summarizing = { ...live, consensus: { ...live.consensus!, opinions: live.consensus!.opinions.map(o => ({ ...o, status: 'done' as const })) } }
  await render(bench(summarizing))
  expect($('#wb-tab-tasks .wb-tab-badge.live')!.textContent).toBe('汇总中')
  expect($('.ds-tree .tt-row.lead')!.textContent).toContain('正在汇总 3 份意见')
})

it('expands a failed participant with its retry and a way back to the conversation', async () => {
  const onLocateOpinion = vi.fn()
  await render(bench(job({ consensus: consensus({ needsSynthesis: true }) }), { onLocateOpinion }))
  expect($('.ds-tree .tt-row.lead')!.textContent).toContain('尚待重新汇总')
  expect(button('仅重新汇总')).toBeTruthy()
  expect($('.ds-snapshot')!.textContent).toBe('快照 abcdef1')
  await click($('.ds-tree .tt-row[data-stream=p3]')!)
  expect($('.ds-tree .tt-kids .tt-detail')!.textContent).toContain('进程退出：spawn EPERM')
  await click(button('定位到对话中查看'))
  expect(onLocateOpinion).toHaveBeenCalledWith('p3')
  await click(button('仅让 Claude 补答'))
  expect(api.retryDiscussion).toHaveBeenCalledWith('d1', 'p3')
})

it('shows stances, the standing conclusion and its actions on the 结论 page, with columns when full screen', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const onExecute = vi.fn()
  await render(bench(job(), { tab: 'changes', onExecute }))
  expect($$('.ds-table tbody tr').map(r => r.textContent)).toEqual([
    'Codex GPT Astra已答4/5保留 JSON', 'Codex GPT Sol已答3/5迁移到 SQLite', 'Claude Sonnet失败—进程退出：spawn EPERM'])
  expect($('.ds-synthesis')!.textContent).toContain('暂时保留 JSON')
  expect($('.ds-synthesis')!.textContent).not.toContain('上次汇总')
  await click(button('复制最终方案'))
  expect(writeText).toHaveBeenCalledWith('暂时保留 JSON\n\n## 共识\n\n都要原子写入\n\n## 分歧\n\nSol 想现在迁移\n\n## 下一步\n\n1. 改 store.ts\n2. 一千个作业时再评估\n')
  await click(button('按结论执行'))
  expect(onExecute).toHaveBeenCalledOnce()
  // The side panel is narrow here: it offers full screen, which then shows one column per participant.
  await click(button('全屏并排对比'))
  expect($('.wb')!.classList.contains('full')).toBe(true)
  expect($$('.ds-col')).toHaveLength(3)
  expect($$('.ds-col')[0].textContent).toContain('写入少')
})

it('marks an old conclusion and holds execution until the new one is ready', async () => {
  await render(bench(job({ consensus: consensus({ needsSynthesis: true }) }), { tab: 'changes' }))
  expect($('.ds-synthesis')!.textContent).toContain('上次汇总')
  expect(button('按结论执行').hasAttribute('disabled')).toBe(true)
})

it('turns a compare request into the side-by-side view and clears it', async () => {
  const onCompareHandled = vi.fn()
  await render(bench(job(), { tab: 'changes', compareRequest: 1, onCompareHandled }))
  await settle()
  expect(onCompareHandled).toHaveBeenCalled()
  expect($('.wb')!.classList.contains('full')).toBe(true)
  expect($$('.ds-col')).toHaveLength(3)
})

it('can compare a discussion and still locate the earlier turn with a pending merge', async () => {
  const pending = job({ id: 'edit', mode: 'manual', manual: astra, status: 'review', consensus: undefined, subtasks: [
    { id: 'edit-task', key: 'edit', title: '修改代码', prompt: '', type: 'simple_edit', difficulty: 1,
      acceptance: '', dependsOn: [], status: 'passed', ladder: [astra], attempts: [] }
  ] })
  const turns = [pending, job()]
  const onWorkbenchTab = vi.fn()
  const pane = (tab: 'changes' | null) => <ConversationPane turns={turns} location={null} models={null} strategies={[]}
    workbenchTab={tab} onWorkbenchTab={onWorkbenchTab} onSent={vi.fn()} onJump={vi.fn()}/>

  await render(pane(null))
  await click(button('各方意见'))
  await click(button('并排对比'))
  expect(onWorkbenchTab).toHaveBeenLastCalledWith('changes')
  await render(pane('changes'))
  expect($$('.ds-col')).toHaveLength(3)

  await render(pane(null))
  await click(button('待合并'))
  expect(document.activeElement).toBe($('#turn-edit [data-merge-action]'))
})

it('keeps live discussion status on the unified workbench entry', async () => {
  const onWorkbenchTab = vi.fn()
  const live = job({ status: 'running', finishedAt: undefined, consensus: consensus({ synthesis: undefined, opinions: [
    { streamId: 'p1', ref: astra, status: 'running', startedAt: Date.now() },
    { streamId: 'p2', ref: sol, status: 'running', startedAt: Date.now() }] }) })
  await render(<ConversationPane turns={[live]} location={null} models={null} strategies={[]} workbenchTab={null}
    onWorkbenchTab={onWorkbenchTab} onSent={vi.fn()} onJump={vi.fn()}/>)
  expect($$('.panel-toggle').map(t => t.querySelector('.ui-chip-label')!.textContent)).toEqual(['工作台'])
  const toggle = $('.panel-toggle')!
  expect(toggle.getAttribute('aria-label')).toBe('打开工作台，2 个模型正在作答')
  expect(toggle.classList.contains('running')).toBe(true)
  expect(toggle.querySelector('.ui-chip-value')!.textContent).toBe('进行中')
  expect(toggle.textContent).not.toContain('子任务')
  await click(toggle)
  expect(onWorkbenchTab).toHaveBeenCalledWith('tasks')
  // A finished discussion leaves the header quiet.
  await render(<ConversationPane turns={[job()]} location={null} models={null} strategies={[]} workbenchTab={null}
    onWorkbenchTab={onWorkbenchTab} onSent={vi.fn()} onJump={vi.fn()}/>)
  const finished = $('.panel-toggle')!
  expect(finished.classList.contains('running')).toBe(false)
  expect(finished.querySelector('.ui-chip-value')).toBeNull()
  await click(finished)
  expect(onWorkbenchTab).toHaveBeenLastCalledWith('changes')
})

it('lists the files participants read or named above the 文件 tree, on the discussion snapshot, and previews one on click', async () => {
  events.p1 = [{ taskId: 'p1', ts: 1, event: { kind: 'tool', name: 'read_file', detail: JSON.stringify({ AbsolutePath: 'C:\\work\\shop\\src\\store.ts' }) } }]
  events.p2 = [{ taskId: 'p2', ts: 1, event: { kind: 'tool', name: 'Read', detail: 'src/settings.ts' } }]
  const j = job({ consensus: consensus({ opinions: consensus().opinions.map(o => o.streamId === 'p2' ? { ...o, recommendation: '改 `src/store.ts:12`' } : o) }) })
  await render(bench(j, { tab: 'files', value: 'job' }))
  await settle()
  const select = $<HTMLSelectElement>('select[aria-label="查看范围"]')!
  expect(select.selectedOptions[0].textContent).toBe('讨论快照（abcdef1）')
  expect(select.querySelector('optgroup')).toBeNull()
  const items = $$('.ds-refs li button')
  expect(items.map(b => b.dataset.path)).toEqual(['src/settings.ts', 'src/store.ts'])
  expect(items[1].textContent).toContain('查阅')
  expect(items[1].textContent).toContain('引用')
  expect(items[1].textContent).toContain('Codex GPT Astra、Codex GPT Sol')
  await click(items[1])
  await settle()
  expect(api.workbenchRead).toHaveBeenCalledWith({ jobId: 'd1', target: 'job' }, 'src/store.ts')
})

it('长讨论结论的最后一步可见，普通追问从这轮发送', async () => {
  const lastStep = '最后核对文件并交付'
  const turn = job({consensus:consensus({synthesis:{decision:'采用方案',agreement:'论据'.repeat(2500),
    dissent:'保留异议',nextSteps:['实施',lastStep]}})})
  api.followUp = vi.fn(async () => job({id:'follow'}))
  await render(<ConversationPane turns={[turn]} location={null} models={null} strategies={[]} workbenchTab={null}
    onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>)
  expect($('#turn-d1 .turn-response')?.textContent).toContain(lastStep)
  await act(async () => {
    const input = $('textarea')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'详细解释最后一步')
    input.dispatchEvent(new Event('input',{bubbles:true}))
  })
  await click($('button[aria-label="发送"]')!)
  expect(api.followUp.mock.calls.map(([id,message])=>[id,message])).toEqual([[turn.id,'详细解释最后一步']])
})

it('含四个链接的追问每次最多抓三个，双击不会重复请求，第二批只抓剩余项',async () => {
  const turn = job()
  const urls = ['a','b','c','d'].map(path => 'https://docs.example/' + path)
  let finish!: () => void
  const firstBatch = new Promise<void>(resolve => { finish = resolve })
  api.fetchUrlSnapshots = vi.fn(async (links: string[]) => {
    await firstBatch
    return links.map(url => ({ok:true,url,attachment:{name:'网页快照-' + url.slice(-1) + '.md',data:new Uint8Array([65])}}))
  })
  api.followUp = vi.fn(async () => turn)
  await render(<ConversationPane turns={[turn]} location={null} models={null} strategies={[]} workbenchTab={null}
    onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>)
  await act(async () => {
    const field = $('textarea')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field,urls.join(' '))
    field.dispatchEvent(new Event('input',{bubbles:true}))
  })
  const send = $('button[aria-label="发送"]')!
  await act(async () => { send.click(); send.click() })
  expect(api.fetchUrlSnapshots).toHaveBeenCalledTimes(1)
  await act(async () => finish())
  expect(api.fetchUrlSnapshots).toHaveBeenCalledWith(urls.slice(0,3),0,0)
  expect(api.followUp).not.toHaveBeenCalled()
  expect(host.textContent).toContain('可再次抓取剩余链接')
  await click(send)
  expect(api.fetchUrlSnapshots).toHaveBeenLastCalledWith([urls[3]],3,3)
  expect(api.followUp.mock.calls[0][2]).toHaveLength(4)
})

it('shows live stream activity for running participants in the workbench stance table and side-by-side compare columns', async () => {
  events.p2 = [{ taskId: 'p2', ts: 1, event: { kind: 'tool', name: 'Read', detail: 'src/store.ts' } }]
  const running = job({
    status: 'running',
    finishedAt: undefined,
    consensus: consensus({
      synthesis: undefined,
      opinions: [
        { streamId: 'p1', ref: astra, status: 'done', confidence: 4, recommendation: '保留 JSON', reasoning: '写入少' },
        { streamId: 'p2', ref: sol, status: 'running', startedAt: Date.now() - 3000 }
      ]
    })
  })
  await render(bench(running, { tab: 'changes' }))
  await settle()
  expect($$('.ds-table tbody tr')[1].textContent).toContain('src/store.ts')

  await click(button('全屏并排对比'))
  await settle()
  const cols = $$('.ds-col')
  expect(cols).toHaveLength(2)
  expect(cols[1].querySelector('.activity')?.textContent).toContain('src/store.ts')
})

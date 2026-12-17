// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, ConversationMemory, JobInfo, Strategy } from '../../shared/types'
import ConversationPane from './ConversationPane'
import ConsensusView from './ConsensusView'
import Workbench, { type WorkbenchTab } from './Workbench'
import { AvailabilityContext, AvailabilityProvider } from './AvailabilityBar'
import type { Models } from './ui'

// Astra has reasoning efforts; 派单 offers it as one family whose default is medium.
const astraHigh = { agent: 'codex', model: 'astra@high' }, astraMedium = { agent: 'codex', model: 'astra@medium' }
const sonnet = { agent: 'claude', model: 'sonnet' }
const models: Models = {
  codex: [
    { id: 'astra@medium', label: 'Astra · medium', provider: 'openai', tier: 'strong', connectionName: 'Codex', reasoning: { model: 'astra', effort: 'medium' }, familyDefault: true },
    { id: 'astra@high', label: 'Astra · high', provider: 'openai', tier: 'strong', connectionName: 'Codex', reasoning: { model: 'astra', effort: 'high' } }
  ],
  claude: [{ id: 'sonnet', label: 'Sonnet', provider: 'anthropic', tier: 'strong', connectionName: 'Claude' }]
}
const turn = (over: Partial<JobInfo> = {}): JobInfo => ({ id: 'c1', title: '重构登录', prompt: '重构登录', mode: 'manual', manual: astraHigh, manualChat: true,
  chatPermissionApplied: true, permissionMode: 'ask', status: 'answered', repoPath: 'C:/work/shop', createdAt: 1, branch: '', baseBranch: 'main',
  worktreePath: '', subtasks: [], ...over })
const anthropicOnly = { id: 'claude-only', name: '只用 Claude', description: '', planner: sonnet, reviewer: sonnet, allowedProvider: 'anthropic',
  ladders: { easy: [sonnet], medium: [sonnet], hard: [sonnet], design: [sonnet] } } as unknown as Strategy

const memory = (over: Partial<ConversationMemory> = {}): ConversationMemory => ({
  goal: '把登录改成单点登录', decisions: ['用 OIDC'], constraints: ['不改公共 API'], openQuestions: ['旧会话怎么迁移'], keyFiles: ['src/auth/login.ts'],
  pinnedNotes: ['所有改动都要有测试'], source: 'ai', coveredTurns: 5, totalTurns: 7, updatedAt: 1, archivedSummary: '第 1 轮：提出重构登录。', ...over })

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root
beforeEach(() => {
  api = {
    getEvents: vi.fn(async () => []), onTaskEvent: vi.fn(() => () => {}), getDiff: vi.fn(async () => []),
    getAvailability: vi.fn(async () => []), onAvailability: vi.fn(() => () => {}),
    followUp: vi.fn<BatonApi['followUp']>(async () => turn({ id: 'next', status: 'queued' })),
    getConversationMemory: vi.fn<BatonApi['getConversationMemory']>(async () => memory()),
    updateConversationMemory: vi.fn<BatonApi['updateConversationMemory']>(),
    refreshConversationMemory: vi.fn<BatonApi['refreshConversationMemory']>()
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

const render = async (node: ReactNode) => { await act(async () => root.render(node)); await act(async () => {}) }
function Pane({ turns, strategies }: { turns: JobInfo[]; strategies: Strategy[] }) {
  const [tab, setTab] = useState<WorkbenchTab | null>(null)
  return <ConversationPane turns={turns} location={null} models={models} strategies={strategies}
    workbenchTab={tab} onWorkbenchTab={setTab} onSent={vi.fn()} onJump={vi.fn()}/>
}
const pane = (turns: JobInfo[], strategies: Strategy[] = []) => <AvailabilityProvider connections={[]}><Pane turns={turns} strategies={strategies}/></AvailabilityProvider>
const $ = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = host) => scope.querySelector<T & HTMLElement>(sel)
const button = (name: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')]
  .find(b => b.getAttribute('aria-label') === name || b.textContent?.trim() === name)
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click() })
const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })) })
async function type(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function pickMode(current: string, label: string) {
  await click(button('工作方式：' + current))
  await click([...host.querySelectorAll('[role="menuitemradio"]')].find(item => item.querySelector('b')?.textContent === label))
}
async function send(text: string) {
  await type($<HTMLTextAreaElement>('textarea[aria-label="继续对话"]')!, text)
  await click(button('发送'))
}
const memoryToggle = () => $<HTMLButtonElement>('#wb-tab-memory')
const openMemory = async () => { await click($('.panel-toggle')); await click(memoryToggle()) }
const leaderValue = () => $('button[aria-label="SOUL 队长"] .picker-value')!.textContent
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (err: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

// ---------- the leader stays with the model in use across a switch ----------

it('switching a chat to 派单 keeps its model as leader, mapped to the family 派单 offers', async () => {
  await render(pane([turn()]))
  await pickMode('聊天', '派单')
  expect(leaderValue()).toContain('Astra')
  await send('按刚才说的改')
  expect(api.followUp).toHaveBeenCalledExactlyOnceWith('c1', '按刚才说的改', undefined, 'ask', undefined, { mode: 'auto', leader: astraMedium })
})

it('switching to 讨论 keeps the exact model and effort in use as leader', async () => {
  await render(pane([turn()]))
  await pickMode('聊天', '讨论')
  await send('两种方案哪个好？')
  expect(api.followUp.mock.calls[0][5]).toMatchObject({ mode: 'consensus', leader: astraHigh })
})

it('sends no leader only when 自动 is picked explicitly, so the rule’s planner leads', async () => {
  await render(pane([turn()]))
  await pickMode('聊天', '派单')
  await click($('button[aria-label="SOUL 队长"]'))
  await click($('.picker-option.auto'))
  expect(leaderValue()).toBe('自动')
  await send('交给规则')
  expect(api.followUp.mock.calls[0][5]).toEqual({ mode: 'auto' })
  // Picking another way of working starts from the model in use again.
  await pickMode('聊天', '讨论')
  await send('再讨论一下')
  expect(api.followUp.mock.calls[1][5]).toMatchObject({ leader: astraHigh })
})

it('ignores a retired preset when switching to SOUL', async () => {
  await render(pane([turn({ conversationStrategyId: anthropicOnly.id })], [anthropicOnly]))
  await pickMode('聊天', '派单')
  expect(leaderValue()).toContain('Astra')
  await send('按规则派单')
  expect(api.followUp.mock.calls[0][5]).toEqual({ mode: 'auto', leader:astraMedium })
})

// ---------- the memory brief ----------

it('shows a safe memory empty state where the bridge has no memory reads', async () => {
  vi.stubGlobal('baton', { ...api, getConversationMemory: undefined })
  await render(pane([turn()]))
  await openMemory()
  expect($('#wb-content')?.textContent).toContain('当前环境暂不支持记忆简报')
})

it('opens the brief through the workbench with coverage and pinned rules; Esc closes the workbench', async () => {
  await render(pane([turn()]))
  expect(api.getConversationMemory).toHaveBeenCalledWith('c1')
  const workbench = $('.panel-toggle')!
  expect(workbench.textContent).toBe('工作台待更新')
  await openMemory()
  const toggle = memoryToggle()!
  expect(toggle.textContent).toBe('记忆简报1')
  expect($('.memory-count', toggle)!.getAttribute('aria-label')).toBe('1 条固定约束')
  // Two turns are newer than the brief.
  expect($('.memory-dot.behind', toggle)).not.toBeNull()
  const panel = $('.memory-panel')!
  expect($('.memory-tag', panel)!.textContent).toBe('AI 提炼')
  expect($('.memory-cover', panel)!.textContent).toBe('已覆盖 5/7 轮')
  expect(panel.textContent).toContain('之后又有 2 轮对话尚未提炼进简报')
  expect([...panel.querySelectorAll('.memory-pinned li')].map(li => li.textContent)).toEqual(['所有改动都要有测试'])
  const section = (name: string) => $(`section[aria-label="${name}"]`, panel)!.textContent
  expect(section('核心目标')).toBe('核心目标把登录改成单点登录')
  expect(section('已定决策')).toBe('已定决策用 OIDC')
  expect(section('约束与红线')).toBe('约束与红线不改公共 API')
  expect(section('待定问题与下一步')).toBe('待定问题与下一步旧会话怎么迁移')
  expect($('section[aria-label="关键文件"] code', panel)!.textContent).toBe('src/auth/login.ts')
  expect($('details.memory-archive summary', panel)!.textContent).toBe('早期归档摘要')
  expect(($('details.memory-archive', panel) as HTMLDetailsElement).open).toBe(false)

  await key($('.memory-add input', panel)!, 'Escape')
  expect($('.memory-panel')).toBeNull()
  expect(document.activeElement).toBe(workbench)
})

it('adds and removes pinned rules through the bridge and shows what it returns', async () => {
  await render(pane([turn()]))
  await openMemory()
  const input = $<HTMLInputElement>('input[aria-label="新增固定约束"]')!
  api.updateConversationMemory.mockResolvedValueOnce(memory({ pinnedNotes: ['所有改动都要有测试', '不要动支付模块'] }))
  await type(input, '不要动支付模块')
  await key(input, 'Enter')
  expect(api.updateConversationMemory).toHaveBeenLastCalledWith('c1', { pinnedNotes: ['所有改动都要有测试', '不要动支付模块'] })
  expect(input.value).toBe('')
  expect([...host.querySelectorAll('.memory-pinned li')].map(li => li.textContent)).toEqual(['所有改动都要有测试', '不要动支付模块'])
  expect(memoryToggle()!.textContent).toBe('记忆简报2')

  api.updateConversationMemory.mockResolvedValueOnce(memory({ pinnedNotes: ['不要动支付模块'] }))
  await click(button('删除固定约束：所有改动都要有测试'))
  expect(api.updateConversationMemory).toHaveBeenLastCalledWith('c1', { pinnedNotes: ['不要动支付模块'] })
  expect([...host.querySelectorAll('.memory-pinned li')].map(li => li.textContent)).toEqual(['不要动支付模块'])

  // A failed write says why and keeps what was typed.
  api.updateConversationMemory.mockRejectedValueOnce(new Error("Error invoking remote method 'baton:updateConversationMemory': Error: 固定约束最多 24 条"))
  await type(input, '再加一条')
  await click(button('添加'))
  expect($('.memory-panel [role=alert]')!.textContent).toBe('固定约束最多 24 条')
  expect(input.value).toBe('再加一条')
})

it('edits and saves the brief, one item per line, and Esc leaves the editor before the panel', async () => {
  await render(pane([turn()]))
  await openMemory()
  await click(button('编辑'))
  const field = (name: string) => $<HTMLTextAreaElement>(`textarea[aria-label="${name}"]`)!
  expect(field('核心目标').value).toBe('把登录改成单点登录')
  expect(field('已定决策').value).toBe('用 OIDC')
  await type(field('已定决策'), '用 OIDC\n\n  保留密码登录一个版本  ')
  await type(field('关键文件'), 'src/auth/login.ts\nsrc/auth/oidc.ts')
  // Esc in the editor cancels the edit, not the panel.
  await key(field('核心目标'), 'Escape')
  expect($('textarea[aria-label="核心目标"]')).toBeNull()
  expect($('.memory-panel')).not.toBeNull()

  await click(button('编辑'))
  await type(field('已定决策'), '用 OIDC\n保留密码登录一个版本')
  api.updateConversationMemory.mockResolvedValueOnce(memory({ source: 'user', decisions: ['用 OIDC', '保留密码登录一个版本'] }))
  await click(button('保存'))
  expect(api.updateConversationMemory).toHaveBeenLastCalledWith('c1', { goal: '把登录改成单点登录', decisions: ['用 OIDC', '保留密码登录一个版本'],
    constraints: ['不改公共 API'], openQuestions: ['旧会话怎么迁移'], keyFiles: ['src/auth/login.ts'] })
  expect($('textarea[aria-label="核心目标"]')).toBeNull()
  expect($('.memory-tag')!.textContent).toBe('已手工编辑')
  expect($('section[aria-label="已定决策"]')!.textContent).toBe('已定决策用 OIDC保留密码登录一个版本')
})

it('distills the brief with AI without blocking, reports a failure, and resets to automatic keeping pinned rules', async () => {
  await render(pane([turn()]))
  await openMemory()
  const pending = deferred<ConversationMemory>()
  api.refreshConversationMemory.mockReturnValueOnce(pending.promise)
  await click(button('AI 提炼记忆'))
  expect(api.refreshConversationMemory).toHaveBeenCalledWith('c1')
  expect(button('正在提炼…')!.disabled).toBe(true)
  expect($('.memory-note.live')!.textContent).toContain('主导模型正在提炼记忆')
  expect($('.memory-dot.live')).not.toBeNull()
  // The panel can close meanwhile; the result still arrives.
  await click(button('关闭面板'))
  await act(async () => pending.resolve(memory({ coveredTurns: 7, goal: '单点登录，保留旧密码登录一个版本' })))
  await click($('.panel-toggle'))
  expect($('.memory-cover')!.textContent).toBe('已覆盖 7/7 轮')
  expect($('.memory-note')).toBeNull()
  expect($('section[aria-label="核心目标"]')!.textContent).toContain('保留旧密码登录')

  api.refreshConversationMemory.mockRejectedValueOnce(new Error("Error invoking remote method 'baton:refreshConversationMemory': Error: 主导模型未登录"))
  await click(button('AI 提炼记忆'))
  expect($('[role=alert]')!.textContent).toBe('主导模型未登录')
  expect(button('AI 提炼记忆')!.disabled).toBe(false)

  vi.stubGlobal('confirm', vi.fn(() => true))
  api.updateConversationMemory.mockResolvedValueOnce(memory({ source: 'auto', goal: '重构登录' }))
  await click(button('重置为自动'))
  expect(api.updateConversationMemory).toHaveBeenLastCalledWith('c1', { resetToAuto: true })
  expect($('.memory-tag')!.textContent).toBe('自动派生')
  expect(button('重置为自动')).toBeUndefined()
  expect([...host.querySelectorAll('.memory-pinned li')].map(li => li.textContent)).toEqual(['所有改动都要有测试'])
})

it('preserves memory edits and pinned-note drafts across tabs, round changes and closing the workbench', async () => {
  await render(pane([turn()]))
  await openMemory()
  await type($<HTMLInputElement>('.memory-add input')!, '还没有添加的约束')
  await click(button('编辑'))
  await type($<HTMLTextAreaElement>('textarea[aria-label="核心目标"]')!, '还没有保存的目标')
  await click($('#wb-tab-files'))
  await click($('#wb-tab-repo'))
  await click($('#wb-tab-memory'))
  expect($<HTMLTextAreaElement>('textarea[aria-label="核心目标"]')!.value).toBe('还没有保存的目标')
  await click($('.panel-toggle'))
  await render(pane([turn(), turn({ id: 'c2', conversationId: 'c1', createdAt: 2 })]))
  await click($('.panel-toggle'))
  expect($('#wb-tab-memory')?.getAttribute('aria-selected')).toBe('true')
  expect($<HTMLTextAreaElement>('textarea[aria-label="核心目标"]')!.value).toBe('还没有保存的目标')
  expect($<HTMLInputElement>('.memory-add input')!.value).toBe('还没有添加的约束')
  expect(api.updateConversationMemory).not.toHaveBeenCalled()
})

it('shows empty memory sections and reports a failed load without blocking the conversation', async () => {
  api.getConversationMemory.mockResolvedValueOnce(memory({ goal: '', decisions: [], constraints: [], openQuestions: [], keyFiles: [], pinnedNotes: [], coveredTurns: 0, totalTurns: 0 }))
  await render(pane([turn()]))
  await openMemory()
  expect($('.memory-empty')?.textContent).toBe('还没有提炼出目标。')
  expect($('.memory-count, .memory-dot')).toBeNull()
  expect($<HTMLTextAreaElement>('textarea[aria-label="继续对话"]')?.disabled).toBe(false)
  api.getConversationMemory.mockRejectedValueOnce(new Error('简报暂不可读'))
  await render(<div key="reload">{pane([turn()])}</div>)
  await openMemory()
  expect($('.memory-body [role="status"]')?.textContent).toBe('简报暂不可读')
  expect($('textarea[aria-label="继续对话"]')).not.toBeNull()
})

// ---------- a follow-up to one participant is not a summary ----------

it('says which participant answers a follow-up, on the turn, the 进度 page and its tab', async () => {
  const astra = { agent: 'codex', model: 'astra' }, sol = { agent: 'codex', model: 'sol' }
  const snapshot = { codex: { name: 'Codex', provider: 'openai', models: { astra: 'GPT Astra · 高推理', sol: 'GPT Sol · 低推理' } } }
  const discussion = turn({ id: 'd1', mode: 'consensus', manual: undefined, manualChat: undefined, leader: astra, status: 'running', connectionSnapshot: snapshot,
    consensus: { opinions: [
      { streamId: 'p1', ref: astra, status: 'done', recommendation: '保留 JSON',
        followUps: [{ id: 'f1', prompt: '并发写怎么办？', status: 'running', startedAt: Date.now() }] },
      { streamId: 'p2', ref: sol, status: 'done', recommendation: '迁移到 SQLite' }],
    synthesis: { decision: '保留 JSON', agreement: '', dissent: '', nextSteps: [] } } })
  const availability = { rows: [], checked: true, connections: [], error: '' } as never
  await render(<AvailabilityContext.Provider value={availability}>
    <ConsensusView job={discussion} models={null} conversationBusy onExecute={vi.fn()}/></AvailabilityContext.Provider>)
  expect($('.turn-status')!.textContent).toBe('Codex GPT Astra · 高推理 正在回答点名追问…')
  expect(host.textContent).not.toContain('正在汇总')

  await render(<AvailabilityContext.Provider value={availability}><Workbench job={discussion} turns={[discussion]} tab="tasks" value="job" models={null}
    onTab={vi.fn()} onScope={vi.fn()} onJump={vi.fn()} onInspectTask={vi.fn()} onClose={vi.fn()}/></AvailabilityContext.Provider>)
  expect($('.ds-tree .tt-row.lead')!.textContent).toContain('等待点名追问的回答')
  expect($('#wb-tab-tasks .wb-tab-badge.live')!.textContent).toBe('追问中')

  await render(pane([discussion]))
  const progress = $('.panel-toggle')!
  expect(progress.getAttribute('aria-label')).toContain('1 个模型正在回答点名追问')
  expect(progress.querySelector('.ui-chip-value')!.textContent).toBe('进行中')
})

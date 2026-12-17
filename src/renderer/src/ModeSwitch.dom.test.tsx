// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo } from '../../shared/types'
import type { HistoryRow } from '../../shared/jobSync'
import ConversationPane from './ConversationPane'
import ConversationList from './ConversationList'
import { AvailabilityProvider } from './AvailabilityBar'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra' }, sonnet = { agent: 'claude', model: 'sonnet' }
const models: Models = {
  codex: [{ id: 'astra', label: 'Astra', provider: 'openai', tier: 'strong', connectionName: 'Codex' }],
  claude: [{ id: 'sonnet', label: 'Sonnet', provider: 'anthropic', tier: 'strong', connectionName: 'Claude' }]
}
const turn = (over: Partial<JobInfo> = {}): JobInfo => ({ id: 'a1', title: '补测试', prompt: '补测试', mode: 'auto', leader: astra,
  permissionMode: 'ask', status: 'answered', repoPath: 'C:/work/shop', createdAt: 1, branch: '', baseBranch: 'main', worktreePath: '',
  subtasks: [], ...over })
const synthesis = { decision: '沿用 node:test', agreement: '零依赖', dissent: '快照能力', nextSteps: ['增加边界用例', '补 CI'] }
const discussion = turn({ id: 'd1', title: '测试框架', prompt: '测试框架怎么选？', mode: 'consensus', permissionMode: 'plan', leader: sonnet,
  consensus: { synthesis, opinions: [astra, sonnet].map((ref, i) => ({ ref, streamId: 'd1-p' + (i + 1), status: 'done' as const,
    value: { recommendation: '用 node:test', reasoning: '已有示例', confidence: 4 } })) } })

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root
beforeEach(() => {
  api = {
    getEvents: vi.fn(async () => []), onTaskEvent: vi.fn(() => () => {}), getDiff: vi.fn(async () => []),
    getAvailability: vi.fn(async () => []), onAvailability: vi.fn(() => () => {}),
    followUp: vi.fn<BatonApi['followUp']>(async () => turn({ id: 'next', status: 'queued' })),
    updateConversationPermissionMode: vi.fn<BatonApi['updateConversationPermissionMode']>(async (_id, mode) => turn({ conversationPermissionMode: mode }))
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

const render = (node: ReactNode) => act(async () => root.render(node))
const pane = (turns: JobInfo[]) => <AvailabilityProvider connections={[]}><ConversationPane turns={turns} location={null} models={models}
  strategies={[]} workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/></AvailabilityProvider>
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const click = (el: Element | null) => act(async () => (el as HTMLElement).click())
const input = () => host.querySelector('textarea')!
const note = () => [...host.querySelectorAll('.composer-notes p')].map(p => p.textContent).join('|')
async function pick(current: string, label: string) {
  await click(button('工作方式：' + current))
  await click([...host.querySelectorAll('[role="menuitemradio"]')].find(item => item.querySelector('b')?.textContent === label)!)
}
async function send(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), text)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(button('发送'))
}

it('switches an idle 派单 conversation to 讨论 for the next message with participants from the conversation', async () => {
  await render(pane([turn()]))
  await pick('派单', '讨论')
  expect(button('工作方式：讨论')).not.toBeNull()
  expect(note()).toContain('从这条消息起改用「讨论」，之前的回合不变。')
  expect(button('权限模式：讨论只读')).not.toBeNull()
  expect(host.querySelector('.model-controls')).not.toBeNull()
  await send('要不要换成 vitest？')
  expect(api.followUp).toHaveBeenCalledExactlyOnceWith('a1', '要不要换成 vitest？', undefined, undefined, undefined,
    { mode: 'consensus', leader: astra, participants: [astra, sonnet] })
  // Sent: until the new turn arrives the box shows the conversation's way of working again.
  expect(button('工作方式：派单')).not.toBeNull()
  expect(note()).not.toContain('改用')
})

it('switches to 聊天 with the model in use, keeps a permission picked meanwhile to that message, and cancels by picking the current way', async () => {
  // The conversation is led by the second model on offer, so the chat continues with it rather than the first.
  await render(pane([turn({ leader: sonnet })]))
  await pick('派单', '聊天')
  // The permission picked for the switched message is not saved for the conversation's current way of working.
  await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })) })
  expect(api.updateConversationPermissionMode).not.toHaveBeenCalled()
  expect(button('权限模式：接受编辑')).not.toBeNull()
  await send('解释一下')
  expect(api.followUp).toHaveBeenLastCalledWith('a1', '解释一下', undefined, 'acceptEdits', true, { mode: 'manual', manual: sonnet })

  await pick('派单', '聊天')
  await pick('聊天', '派单')
  expect(note()).not.toContain('改用')
  await send('继续')
  expect(api.followUp).toHaveBeenLastCalledWith('a1', '继续', undefined, 'ask')
})

it('按结论执行 turns the next message into 派单 on the conclusion, in the same conversation', async () => {
  await render(pane([discussion]))
  expect(button('工作方式：讨论')).not.toBeNull()
  await click([...host.querySelectorAll('button')].find(b => b.textContent === '按结论执行')!)
  const conclusion = '测试框架怎么选？\n\n讨论结论\n沿用 node:test\n\n下一步\n增加边界用例\n补 CI'
  expect(input().value).toBe(conclusion)
  expect(button('工作方式：派单')).not.toBeNull()
  // A discussion is read-only; the work after it starts from the default of a new conversation.
  expect(button('权限模式：自动')).not.toBeNull()
  await click(button('发送'))
  // The discussion's leader keeps leading the dispatch it starts (Wave 4B).
  expect(api.followUp).toHaveBeenCalledExactlyOnceWith('d1', conclusion, undefined, 'auto', undefined, { mode: 'auto', leader: sonnet })
})

it('shows each conversation in the sidebar with the way of working of its newest turn', async () => {
  const row = (over: Partial<HistoryRow>): HistoryRow => ({ id: 'x', title: '对话', prompt: '', repoPath: 'C:/p', mode: 'auto', status: 'answered',
    createdAt: Date.now(), pendingChanges: false, activeConnections: [], ...over })
  await render(<ConversationList conversations={[[row({ id: 'd', mode: 'consensus' }), row({ id: 'w', conversationId: 'd', mode: 'auto' })]]}
    repo="C:/p" onOpen={vi.fn()} onDeleted={vi.fn()}/>)
  expect(host.querySelector('.task-item .mode-icon')!.className).toBe('mode-icon auto')
})

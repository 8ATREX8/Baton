// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, ConversationDigest, JobInfo, Settings, SideQuestionRequest, SideQuestionResult, Strategy } from '../../shared/types'
import Composer from './Composer'
import ConversationPane from './ConversationPane'
import StatusStrip from './StatusStrip'
import { parseBtw } from './BtwOverlay'
import { formatReferenceBlock, mentionConversations } from './conversationMentions'
import type { WorkbenchTab } from './Workbench'
import { resetSideQuestionsMemory } from './sideQuestionsStore'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra@high' }
const models: Models = { codex: [{ id: astra.model, label: '6.2 Astra · high', provider: 'openai', tier: 'strong' }] }
const ladders = { easy: [astra], medium: [astra], hard: [astra], design: [astra] }
const balanced = { id: 'balanced', name: '均衡', description: '', planner: astra, reviewer: astra, ladders } as unknown as Strategy
const settings = { activeStrategyId: balanced.id, maxParallel: 2, repos: {} } as unknown as Settings
// Each test uses its own project path: the file index is cached per project for half a minute.
let repo = ''
const turn = (over: Partial<JobInfo>): JobInfo => ({ id: 'first', title: '当前对话', prompt: '检查项目', mode: 'manual', manual: astra, manualChat: true,
  chatPermissionApplied: true, permissionMode: 'auto', status: 'answered', repoPath: repo, createdAt: 1,
  branch: '', baseBranch: 'main', worktreePath: '', subtasks: [], ...over })

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root, n = 0
beforeEach(() => {
  repo = 'C:/work/mention-' + ++n
  api = {
    checkFolder: vi.fn<BatonApi['checkFolder']>().mockResolvedValue({ exists: true, git: true }),
    run: vi.fn<BatonApi['run']>().mockImplementation(async input => turn({ id: 'new', prompt: 'prompt' in input ? input.prompt : '' })),
    followUp: vi.fn<BatonApi['followUp']>().mockImplementation(async (_id, prompt) => turn({ id: 'second', prompt })),
    cancel: vi.fn<BatonApi['cancel']>().mockResolvedValue(undefined),
    getArcAgi2: vi.fn().mockRejectedValue(Error('offline')), getOctathlon: vi.fn<BatonApi['getOctathlon']>().mockRejectedValue(Error('offline')),
    getEvents: vi.fn<BatonApi['getEvents']>().mockResolvedValue([]),
    onTaskEvent: vi.fn<BatonApi['onTaskEvent']>().mockReturnValue(() => {}),
    getDiff: vi.fn<BatonApi['getDiff']>().mockResolvedValue([]),
    listRepoFiles: vi.fn<BatonApi['listRepoFiles']>().mockResolvedValue({ files: ['src/release.ts', 'docs/notes.md'], truncated: false }),
    askSideQuestion: vi.fn<BatonApi['askSideQuestion']>(),
    cancelSideQuestion: vi.fn<BatonApi['cancelSideQuestion']>().mockResolvedValue(undefined),
    getConversationDigest: vi.fn<BatonApi['getConversationDigest']>()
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
  resetSideQuestionsMemory()
  vi.unstubAllGlobals()
})

const render = (node: ReactNode) => act(async () => root.render(node))
function StatefulPane({ turns, conversations, start = null }: { turns: JobInfo[]; conversations?: JobInfo[][]; start?: WorkbenchTab | null }) {
  const [tab, setTab] = useState<WorkbenchTab | null>(start)
  return <ConversationPane turns={turns} location={null} models={models}
    strategies={[balanced]} workbenchTab={tab} onWorkbenchTab={setTab} onSent={vi.fn()} onJump={vi.fn()} conversations={conversations}/>
}
const pane = (turns: JobInfo[], conversations?: JobInfo[][], key?: string) => <StatefulPane key={key} turns={turns} conversations={conversations}/>
const home = (conversations?: JobInfo[][]) => <Composer repo={repo} models={models} connections={[]} strategies={[balanced]} settings={settings}
  onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()} conversations={conversations}/>
const main = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="继续对话"], textarea[aria-label="新消息"]')!
const side = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="侧问内容"]')!
const overlay = () => host.querySelector('#conversation-workbench [role="region"][aria-label="临时侧问"]')
const button = (name: string, scope: ParentNode = host) => scope.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
const click = (el: Element) => act(async () => (el as HTMLElement).click())
const key = async (el: Element, k: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })
  await act(async () => { el.dispatchEvent(event) })
  return event
}
async function type(el: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const options = () => [...host.querySelectorAll('[role=option]')].map(o => o.textContent)
/** An answer the test settles by hand, so it can look at the card while the question is still pending. */
function deferred() {
  let resolve!: (value: SideQuestionResult) => void, reject!: (err: unknown) => void
  const promise = new Promise<SideQuestionResult>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}
const asked = (i: number) => api.askSideQuestion.mock.calls[i][0] as SideQuestionRequest

const running = () => turn({ status: 'running', startedAt: Date.now() })

it('/btw 问题：打开右侧工作台「侧问」页发起只读提问，追问带历史并持久化保留、顶部胶囊显示条数', async () => {
  const first = deferred()
  api.askSideQuestion.mockReturnValueOnce(first.promise)
  await render(pane([running()], undefined, 'conv-a'))
  await type(main(), '/btw 现在改到哪个文件了？')
  await key(main(), 'Enter')

  expect(api.followUp).not.toHaveBeenCalled()
  expect(main().value).toBe('')
  expect(host.querySelector('.chat-footer [role="region"][aria-label="临时侧问"]')).toBeNull()
  expect(host.querySelector('#wb-tab-btw')?.getAttribute('aria-selected')).toBe('true')
  expect(overlay()).not.toBeNull()
  expect(overlay()!.textContent).toContain('临时侧问 · /btw')
  expect(overlay()!.textContent).toContain('只读 · 不记入主对话')
  expect(overlay()!.querySelector('.btw-model')?.textContent).toBe('Codex 6.2 Astra · 高推理')
  expect(host.querySelector('[aria-label="面板轮次"], [aria-label="查看范围"]')).toBeNull()
  expect(api.askSideQuestion).toHaveBeenCalledOnce()
  const req = asked(0)
  expect(req).toMatchObject({ conversationId: 'first', question: '现在改到哪个文件了？', history: [] })
  expect(req.requestId).toMatch(/^btw-/)
  expect(overlay()!.querySelector('[role="status"]')?.textContent).toContain('正在回答')
  // The main turn still runs: its stop button is untouched.
  expect(button('停止当前回复')).not.toBeNull()

  await act(async () => first.resolve({ requestId: req.requestId, answer: '正在改 **src/a.ts**', model: astra }))
  expect(overlay()!.querySelector('.btw-a strong')?.textContent).toBe('src/a.ts')
  expect(button('复制回答', overlay()!)).not.toBeNull()
  expect(host.querySelector('#wb-tab-btw .wb-tab-badge')?.textContent).toBe('1')

  // Shift+Enter is a new line; Enter asks the follow-up with the earlier exchange as history.
  api.askSideQuestion.mockResolvedValueOnce({ requestId: 'x', answer: '还有 b.ts', model: astra })
  await type(side(), '还有别的吗？')
  await key(side(), 'Enter', { shiftKey: true })
  expect(api.askSideQuestion).toHaveBeenCalledOnce()
  await key(side(), 'Enter')
  expect(api.askSideQuestion).toHaveBeenCalledTimes(2)
  expect(asked(1)).toMatchObject({ question: '还有别的吗？', history: [{ question: '现在改到哪个文件了？', answer: '正在改 **src/a.ts**' }] })
  expect(asked(1).requestId).not.toBe(req.requestId)
  expect(side().value).toBe('')
  expect(overlay()!.querySelectorAll('.btw-turn')).toHaveLength(2)
  expect(host.querySelector('#wb-tab-btw .wb-tab-badge')?.textContent).toBe('2')
  expect(api.followUp).not.toHaveBeenCalled()

  // Simulate restart: remounting the conversation restores the 2 saved side-question turns from localStorage.
  resetSideQuestionsMemory()
  await render(pane([running()], undefined, 'conv-a-reloaded'))
  await click(host.querySelector('.panel-toggle')!)
  await click(host.querySelector('#wb-tab-btw')!)
  expect(host.querySelector('#wb-tab-btw .wb-tab-badge')?.textContent).toBe('2')
  expect(overlay()!.querySelectorAll('.btw-turn')).toHaveLength(2)

  // Clearing the record removes saved turns and starts the next question without history.
  await click(button('清空侧问记录')!)
  expect(overlay()!.querySelectorAll('.btw-turn')).toHaveLength(0)
  expect(button('清空侧问记录')).toBeNull()
  expect(host.querySelector('#wb-tab-btw .wb-tab-badge')).toBeNull()
})

it('只输入 /btw：打开工作台「侧问」页并聚焦输入；斜杠菜单在对话页提供 /btw，新对话页没有', async () => {
  await render(pane([turn({})]))
  await type(main(), '/b')
  expect(options()[0]).toBe('/btw临时侧问 · 不打断当前任务')
  await key(main(), 'Enter')
  expect(main().value).toBe('/btw ')
  await key(main(), 'Enter')
  expect(api.followUp).not.toHaveBeenCalled()
  expect(api.askSideQuestion).not.toHaveBeenCalled()
  expect(main().value).toBe('')
  expect(overlay()).not.toBeNull()
  expect(document.activeElement).toBe(side())
  expect(overlay()!.querySelector('.btw-empty')).not.toBeNull()
  // An empty question is never sent.
  await key(side(), 'Enter')
  expect(api.askSideQuestion).not.toHaveBeenCalled()
  // Closing the panel hides the workbench and returns focus to the header toggle.
  await click(button('关闭面板')!)
  expect(overlay()).toBeNull()
  expect(document.activeElement).toBe(host.querySelector('.panel-toggle'))

  await render(home())
  await type(main(), '/')
  expect(options().some(o => o?.startsWith('/btw'))).toBe(false)
})

it('切工作台标签、关开面板或主对话新增回合不会误中断侧问；停止、清空与离开对话会中止，Esc 不触发主对话停止', async () => {
  const first = deferred()
  api.askSideQuestion.mockReturnValueOnce(first.promise)
  const r1 = running()
  await render(pane([r1], undefined, 'keep-alive'))
  await type(main(), '/btw 第一问')
  await key(main(), 'Enter')
  const id1 = asked(0).requestId

  // Switching tabs, closing workbench, or receiving a new main turn (remounting Workbench) never aborts the request.
  await click(host.querySelector('#wb-tab-files')!)
  expect(api.cancelSideQuestion).not.toHaveBeenCalled()
  await click(button('关闭面板')!)
  expect(overlay()).toBeNull()
  expect(api.cancelSideQuestion).not.toHaveBeenCalled()
  const r2 = turn({ id: 'second', conversationId: 'first', createdAt: 2, status: 'answered', answer: '新回合完成' })
  await render(pane([r1, r2], undefined, 'keep-alive'))
  expect(api.cancelSideQuestion).not.toHaveBeenCalled()
  await act(async () => first.resolve({ requestId: id1, answer: '切轮次后依然收到回答', model: astra }))
  await click(host.querySelector('.panel-toggle')!)
  expect(host.querySelector('#wb-tab-btw .wb-tab-badge')?.textContent).toBe('1')
  await click(host.querySelector('#wb-tab-btw')!)
  expect(overlay()!.textContent).toContain('切轮次后依然收到回答')

  // Explicit stop cancels only the side question.
  api.askSideQuestion.mockImplementation(() => new Promise(() => {}))
  await type(side(), '第二问')
  await key(side(), 'Enter')
  const id2 = asked(1).requestId
  await click(button('停止侧问')!)
  expect(api.cancelSideQuestion).toHaveBeenCalledExactlyOnceWith(id2)
  expect(overlay()!.textContent).toContain('已停止')

  // Esc inside the workbench closes the workbench without cancelling the main turn.
  await type(side(), '第三问')
  await key(side(), 'Enter')
  const id3 = asked(2).requestId
  const esc = await key(side(), 'Escape')
  expect(esc.defaultPrevented).toBe(true)
  expect(overlay()).toBeNull()
  expect(api.cancel).not.toHaveBeenCalled()
  expect(api.cancelSideQuestion).toHaveBeenCalledTimes(1)

  // Leaving the conversation unmounts ConversationPane and cancels the in-flight side question.
  await render(<p>另一个对话</p>)
  expect(api.cancelSideQuestion).toHaveBeenLastCalledWith(id3)
  expect(api.cancelSideQuestion).toHaveBeenCalledTimes(2)
  expect(api.cancel).not.toHaveBeenCalled()
})

it('侧问失败时给出提示，可以一键重试', async () => {
  api.askSideQuestion.mockRejectedValueOnce(new Error('Error invoking remote method: Error: 模型连接已断开'))
    .mockResolvedValueOnce({ requestId: 'r', answer: '好了', model: astra })
  await render(pane([running()]))
  await type(main(), '/btw 能连上吗')
  await key(main(), 'Enter')
  const alert = overlay()!.querySelector('[role="alert"]')!
  expect(alert.textContent).toContain('侧问失败：')
  expect(alert.textContent).toContain('模型连接已断开')
  await click([...alert.querySelectorAll('button')].find(b => b.textContent === '重试')!)
  expect(api.askSideQuestion).toHaveBeenCalledTimes(2)
  expect(asked(1)).toMatchObject({ question: '能连上吗', history: [] })
  expect(overlay()!.querySelector('[role="alert"]')).toBeNull()
  expect(overlay()!.querySelector('.btw-a')?.textContent).toContain('好了')
  expect(overlay()!.querySelectorAll('.btw-turn')).toHaveLength(1)
})

it('状态带只在运行中且传入回调时提供「顺便问一句」，原有状态文字不变', async () => {
  await render(<StatusStrip working stopping={false} running elapsed="5 秒" queued={0} hasDraft={false}/>)
  expect(host.querySelector('.strip-btw')).toBeNull()
  const open = vi.fn()
  await render(<StatusStrip working stopping={false} running={false} queued={1} hasDraft={false} onSideQuestion={open}/>)
  expect(host.querySelector('.strip-btw')).toBeNull()
  await render(<StatusStrip working stopping={false} running elapsed="5 秒" queued={0} hasDraft={false} onSideQuestion={open}/>)
  expect(host.querySelector('.status-strip [role="status"]')?.textContent).toBe('正在运行 · 5 秒')
  expect(host.querySelector('.strip-hint')?.textContent).toBe('Esc停止')
  await click(host.querySelector('.strip-btw')!)
  expect(open).toHaveBeenCalledOnce()

  await render(pane([turn({})]))
  expect(host.querySelector('.strip-btw')).toBeNull()
  await render(pane([running()]))
  const entry = host.querySelector('.strip-btw')!
  expect(entry.textContent).toBe('顺便问一句')
  await click(entry)
  expect(overlay()).not.toBeNull()
  expect(document.activeElement).toBe(side())
  expect(api.askSideQuestion).not.toHaveBeenCalled()
})

// Earlier conversations: one in this project, one elsewhere, a deleted one, and the conversation being written in.
const history = () => {
  const release: JobInfo[] = [turn({ id: 'rel-1', title: '发布流程梳理', prompt: '整理发布步骤', mode: 'auto', createdAt: 10, finishedAt: 20 }),
    turn({ id: 'rel-2', conversationId: 'rel-1', title: '发布流程梳理', prompt: '补上回滚', mode: 'auto', createdAt: 30, finishedAt: 40 })]
  const other: JobInfo[] = [turn({ id: 'other', title: '别的项目', prompt: '无关', repoPath: 'C:/work/elsewhere', createdAt: 100, finishedAt: 500 })]
  const older: JobInfo[] = [turn({ id: 'old', title: '登录问题', prompt: '修复 release 登录', mode: 'consensus', createdAt: 5, finishedAt: 6 })]
  const gone: JobInfo[] = [turn({ id: 'gone', title: '已删除的发布', prompt: '发布', createdAt: 50, deletedAt: 60 })]
  const current: JobInfo[] = [turn({ id: 'first', title: '当前对话', createdAt: 900 })]
  return { release, other, older, gone, current, all: [current, other, gone, release, older] }
}
const digest = (over: Partial<ConversationDigest>): ConversationDigest => ({ conversationId: 'rel-1', title: '发布流程梳理', repoPath: repo,
  mode: 'auto', turnCount: 2, updatedAt: 40, summary: '先打标签\n\n再发包', changedFiles: ['scripts/release.mjs'], ...over })

it('@ 联想分为「仓库文件」和「历史对话」，键盘可跨区选择；选中历史对话变成可移除的引用胶囊', async () => {
  const h = history()
  await render(pane(h.current, h.all))
  await type(main(), '看 @')
  const listbox = host.querySelector('[role=listbox]')!
  const groups = [...listbox.querySelectorAll('[role=group]')].map(g => g.getAttribute('aria-label'))
  expect(groups).toEqual(['仓库文件', '历史对话'])
  expect([...listbox.querySelectorAll('.suggestion-heading')].map(e => e.textContent)).toEqual(['仓库文件', '历史对话'])
  const chats = () => [...host.querySelectorAll('[role=group][aria-label="历史对话"] .suggestion-chat-title')].map(e => e.textContent)
  // Not the current one, not the deleted one; this project's conversations first, newest first.
  expect(chats()).toEqual(['发布流程梳理', '登录问题', '别的项目'])
  expect(host.querySelector('[role=group][aria-label="历史对话"] .suggestion-chat-meta')?.textContent).toMatch(/^派单 · 2 轮 · /)

  // Down moves from the last file into the conversations; Up wraps back to the end.
  const selected = () => host.querySelector('[role=option][aria-selected=true]')?.textContent ?? ''
  expect(selected()).toBe('src/release.ts')
  await key(main(), 'ArrowDown')
  await key(main(), 'ArrowDown')
  expect(selected()).toContain('发布流程梳理')
  await key(main(), 'ArrowUp')
  expect(selected()).toBe('docs/notes.md')
  await key(main(), 'ArrowDown')
  await key(main(), 'Tab')

  expect(main().value).toBe('看 ')
  expect(host.querySelector('[role=listbox]')).toBeNull()
  const chips = () => [...host.querySelectorAll('[aria-label="引用的历史对话"] .mention-ref-title')].map(e => e.textContent)
  expect(chips()).toEqual(['发布流程梳理'])
  expect(host.querySelector('.mention-ref')?.getAttribute('title')).toMatch(/^发布流程梳理\n派单 · 2 轮 · /)
  expect(api.followUp).not.toHaveBeenCalled()

  // A picked conversation is not offered again; a query matches titles and first messages.
  await type(main(), '看 @release')
  expect(chats()).toEqual(['登录问题'])
  expect(options()).toContain('src/release.ts')
  await key(main(), 'ArrowDown')
  await key(main(), 'Enter')
  expect(chips()).toEqual(['发布流程梳理', '登录问题'])
  await click(button('移除引用：登录问题')!)
  expect(chips()).toEqual(['发布流程梳理'])
})

it('发送追问时并行读取引用对话的摘要，拼成参考块放在正文前，发送后清空胶囊；读取失败时不发送', async () => {
  const h = history()
  api.getConversationDigest.mockImplementation(async id => id === 'rel-1' ? digest({})
    : digest({ conversationId: id, title: '登录问题', mode: 'consensus', turnCount: 1, summary: '改用新的回调地址', changedFiles: [] }))
  await render(pane(h.current, h.all))
  for (const query of ['发布', '登录']) {
    await type(main(), '@' + query)
    await key(main(), 'Enter')
  }
  await type(main(), '按这两次的结论继续')
  await key(main(), 'Enter')
  expect(api.getConversationDigest.mock.calls.map(c => c[0])).toEqual(['rel-1', 'old'])
  expect(api.followUp).toHaveBeenCalledOnce()
  expect(api.followUp.mock.calls[0][1]).toBe('【参考历史对话】\n'
    + '- 《发布流程梳理》（派单，2 轮）：先打标签\n  再发包\n  涉及文件：scripts/release.mjs\n'
    + '- 《登录问题》（讨论，1 轮）：改用新的回调地址\n\n'
    + '按这两次的结论继续')
  expect(host.querySelector('[aria-label="引用的历史对话"]')).toBeNull()
  expect(main().value).toBe('')

  // A digest that cannot be read stops the send and says which reference it was; the chip and the text stay.
  api.getConversationDigest.mockRejectedValueOnce(new Error('找不到这个对话'))
  await type(main(), '@发布')
  await key(main(), 'Enter')
  await type(main(), '再看一次')
  await key(main(), 'Enter')
  expect(api.followUp).toHaveBeenCalledOnce()
  expect(host.querySelector('.chat-footer > [role=alert]')?.textContent).toContain('无法读取引用对话《发布流程梳理》的摘要：找不到这个对话')
  expect(host.querySelectorAll('.mention-ref')).toHaveLength(1)
  expect(main().value).toBe('再看一次')
})

it('新对话页也能引用历史对话：最多 3 条，摘要随第一条消息发出', async () => {
  const h = history()
  const extra: JobInfo[] = [turn({ id: 'x', title: '第四个', prompt: '第四', createdAt: 1, finishedAt: 2 })]
  api.getConversationDigest.mockImplementation(async id => digest({ conversationId: id, title: id, summary: '摘要 ' + id, changedFiles: [] }))
  await render(home([...h.all, extra]))
  for (let i = 0; i < 3; i++) {
    await type(main(), '@')
    expect(host.querySelector('[role=group][aria-label="历史对话"]')).not.toBeNull()
    // Down past both files lands on the newest conversation not yet picked (nothing is being written in here).
    await key(main(), 'ArrowDown')
    await key(main(), 'ArrowDown')
    await key(main(), 'Enter')
  }
  expect(host.querySelectorAll('.mention-ref')).toHaveLength(3)
  // Three is the limit: `@` now offers files only, exactly as without conversations.
  await type(main(), '@')
  const filesOnly = host.querySelector('[role=listbox]')!
  expect(filesOnly.getAttribute('aria-label')).toBe('仓库文件')
  expect(filesOnly.querySelector('[role=group], .suggestion-heading, .suggestion-chat-title')).toBeNull()

  await type(main(), '开始')
  await key(main(), 'Enter')
  expect(api.run).toHaveBeenCalledOnce()
  const prompt = api.run.mock.calls[0][0].prompt as string
  expect(prompt.startsWith('【参考历史对话】\n- 《first》')).toBe(true)
  expect(prompt.endsWith('\n\n开始')).toBe(true)
  expect(prompt.match(/^- 《/gm)).toHaveLength(3)
  expect(host.querySelector('.mention-ref')).toBeNull()
})

it('没有可引用的对话时 @ 菜单与原来一致', async () => {
  await render(pane([turn({})], []))
  await type(main(), '看 @')
  const listbox = host.querySelector('[role=listbox]')!
  expect(listbox.getAttribute('aria-label')).toBe('仓库文件')
  expect(listbox.querySelector('[role=group], .suggestion-heading')).toBeNull()
  expect(options()).toEqual(['src/release.ts', 'docs/notes.md'])
})

it('parseBtw 只认整条消息以 /btw 开头；参考块格式紧凑；可引用列表排除当前和已删除对话', () => {
  expect(parseBtw('/btw  在做什么 ')).toEqual({ question: '在做什么' })
  expect(parseBtw('/BTW\n多行\n问题')).toEqual({ question: '多行\n问题' })
  expect(parseBtw('/btw')).toEqual({ question: '' })
  expect(parseBtw('/btwx 问')).toBeUndefined()
  expect(parseBtw('先说 /btw 问')).toBeUndefined()
  expect(formatReferenceBlock([])).toBe('')
  const files = Array.from({ length: 14 }, (_, i) => 'f' + i + '.ts')
  expect(formatReferenceBlock([digest({ summary: '', changedFiles: files })])).toBe('【参考历史对话】\n'
    + '- 《发布流程梳理》（派单，2 轮）：（暂无摘要）\n  涉及文件：' + files.slice(0, 12).join('、') + ' 等 14 个\n\n')
  const h = history()
  expect(mentionConversations(h.all, 'first', repo).map(c => c.id)).toEqual(['rel-1', 'old', 'other'])
  expect(mentionConversations(h.all, 'first', repo, ['rel-1']).map(c => c.id)).toEqual(['old', 'other'])
  expect(mentionConversations(undefined, undefined, repo)).toEqual([])
})

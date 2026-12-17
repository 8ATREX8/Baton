// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, ModelConnection, Settings, Strategy } from '../../shared/types'
import { AvailabilityContext } from './AvailabilityBar'
import Composer from './Composer'
import ConversationList from './ConversationList'
import ConversationPane from './ConversationPane'
import ConversationTurn from './ConversationTurn'
import type { WorkbenchTab } from './Workbench'
import { clearDraft, chatDraftKey } from './composerDrafts'
import { readSideQuestions, resetSideQuestionsMemory, writeSideQuestions } from './sideQuestionsStore'
import type { Models } from './ui'

const codexRef = { agent: 'codex', model: 'astra@high' }
const claudeRef = { agent: 'claude', model: 'sonnet' }
const models: Models = {
  codex: [{ id: codexRef.model, label: '6.2 Astra · high', provider: 'openai', protocol: 'codex-cli', tier: 'strong' }],
  claude: [{ id: claudeRef.model, label: 'Sonnet', provider: 'anthropic', protocol: 'claude-cli', tier: 'strong' }]
}
const connections: ModelConnection[] = [
  { id: 'codex', name: 'Codex', provider: 'openai', protocol: 'codex-cli', tierCount: 3, models: [{ id: codexRef.model, label: '6.2 Astra', level: 'high', enabled: true }] },
  { id: 'claude', name: 'Claude', provider: 'anthropic', protocol: 'claude-cli', tierCount: 3, models: [{ id: claudeRef.model, label: 'Sonnet', level: 'high', enabled: true }] }
]
const balanced = {
  id: 'balanced', name: '均衡', description: '默认策略', planner: codexRef, reviewer: claudeRef,
  ladders: { easy: [codexRef], medium: [codexRef], hard: [codexRef], design: [codexRef] }
} as unknown as Strategy
const settings: Settings = { activeStrategyId: balanced.id, maxParallel: 2, repos: {} }
const repo = 'C:/work/wave7'

const chatTurn = (over: Partial<JobInfo> = {}): JobInfo => ({
  id: 'turn-1',
  title: '聊一下架构',
  prompt: '请解释一下模块边界',
  answer: '核心隔离依赖 Git worktree，前端保持轻量无重型框架。',
  mode: 'manual',
  manual: codexRef,
  manualChat: true,
  chatPermissionApplied: true,
  permissionMode: 'auto',
  status: 'answered',
  repoPath: repo,
  createdAt: 1,
  branch: '',
  baseBranch: 'main',
  worktreePath: '',
  subtasks: [],
  ...over
})

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root, clipboardWrite: ReturnType<typeof vi.fn>

beforeEach(() => {
  localStorage.clear()
  resetSideQuestionsMemory()
  clearDraft(chatDraftKey('turn-1'))
  clipboardWrite = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: clipboardWrite }, configurable: true })
  api = {
    checkFolder: vi.fn<BatonApi['checkFolder']>().mockResolvedValue({ exists: true, git: true }),
    run: vi.fn<BatonApi['run']>().mockResolvedValue(chatTurn()),
    followUp: vi.fn<BatonApi['followUp']>().mockResolvedValue(chatTurn({ id: 'turn-2' })),
    cancel: vi.fn<BatonApi['cancel']>().mockResolvedValue(undefined),
    deleteConversation: vi.fn<BatonApi['deleteConversation']>().mockResolvedValue(undefined),
    getEvents: vi.fn<BatonApi['getEvents']>().mockResolvedValue([]),
    onTaskEvent: vi.fn<BatonApi['onTaskEvent']>().mockReturnValue(() => {}),
    getDiff: vi.fn<BatonApi['getDiff']>().mockResolvedValue([]),
    askSideQuestion: vi.fn<BatonApi['askSideQuestion']>().mockResolvedValue({ requestId: 'r1', answer: '好的', model: codexRef }),
    cancelSideQuestion: vi.fn<BatonApi['cancelSideQuestion']>().mockResolvedValue(undefined),
    listRepoFiles: vi.fn<BatonApi['listRepoFiles']>().mockResolvedValue({ files: [], truncated: false }),
    inspectProjectRules: vi.fn<BatonApi['inspectProjectRules']>().mockResolvedValue({ enabled: true, sources: [], preview: '', totalChars: 0, truncated: false })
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const render = (node: ReactNode) => act(async () => root.render(node))
const click = (el: Element) => act(async () => (el as HTMLElement).click())

function StatefulPane({ turns }: { turns: JobInfo[] }) {
  const [tab, setTab] = useState<WorkbenchTab | null>(null)
  return <AvailabilityContext.Provider value={{ connections, rows: [], checked: true, error: '', update: vi.fn() }}>
    <ConversationPane turns={turns} location={null} models={models} strategies={[balanced]} connections={connections}
      workbenchTab={tab} onWorkbenchTab={setTab} onSent={vi.fn()} onJump={vi.fn()}/>
  </AvailabilityContext.Provider>
}

function mockSelection(node: Node, text: string, rect = { top: 140, bottom: 162, left: 200, right: 360, width: 160, height: 22 }) {
  const range = {
    startContainer: node,
    endContainer: node,
    commonAncestorContainer: node,
    collapsed: false,
    getBoundingClientRect: () => ({ ...rect, x: rect.left, y: rect.top, toJSON: () => rect })
  }
  const removeAllRanges = vi.fn()
  const sel = {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => text,
    getRangeAt: () => range,
    removeAllRanges
  }
  vi.spyOn(window, 'getSelection').mockReturnValue(sel as unknown as Selection)
  return { sel, removeAllRanges }
}

it('用户消息气泡将 .question-actions 移到 .turn-question 外部紧贴下方，保留复制提问与编辑重发功能', async () => {
  const onEdit = vi.fn()
  const job = chatTurn()
  await render(<ConversationTurn job={job} models={models} strategies={[balanced]} conversationBusy={false}
    onExecute={vi.fn()} onInspectTask={vi.fn()} onInspectProjectChanges={vi.fn()} onEdit={onEdit}/>)

  const wrap = host.querySelector('.turn-question-wrap')!
  const bubble = wrap.querySelector('.turn-question')!
  const actions = wrap.querySelector('.question-actions')!
  expect(wrap).not.toBeNull()
  expect(bubble).not.toBeNull()
  expect(actions).not.toBeNull()
  // Actions sit outside .turn-question as a direct sibling inside .turn-question-wrap.
  expect(bubble.querySelector('.question-actions')).toBeNull()
  expect(bubble.nextElementSibling).toBe(actions)

  const copyBtn = [...actions.querySelectorAll('button')].find(b => b.textContent?.includes('复制提问'))!
  const editBtn = [...actions.querySelectorAll('button')].find(b => b.textContent?.includes('编辑重发'))!
  await click(copyBtn)
  expect(clipboardWrite).toHaveBeenCalledWith(job.prompt)
  await click(editBtn)
  expect(onEdit).toHaveBeenCalledOnce()
})

it('划词浮条在对话正文选中后弹出，支持「引用到输入框」与「侧边提问」，支持点击空白/Esc/清空选区收起且不拦截输入框', async () => {
  const runningTurn = chatTurn({ status: 'running' })
  await render(<StatefulPane turns={[chatTurn(), { ...runningTurn, id: 'turn-2', conversationId: 'turn-1' }]}/>)

  const answerText = host.querySelector('.turn-answer')!.firstChild!
  const mainInput = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="继续对话"]')!
  const quoteBar = () => host.querySelector('[role="toolbar"][aria-label="划词快捷操作"]')
  const barButton = (label: string) => [...(quoteBar()?.querySelectorAll('button') ?? [])].find(b => b.textContent?.includes(label))!

  // Selecting inside main composer textarea must NOT show the floating quote bar.
  mockSelection(mainInput(), '输入框文字')
  await act(async () => { document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
  expect(quoteBar()).toBeNull()

  // Selecting text inside AI reply shows the floating bar with both actions.
  mockSelection(answerText, 'Git worktree')
  await act(async () => { document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
  expect(quoteBar()).not.toBeNull()
  expect(barButton('引用到输入框')).toBeDefined()
  expect(barButton('侧边提问')).toBeDefined()

  // Button mousedown prevents default so browser selection is preserved until click runs.
  const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  await act(async () => { barButton('引用到输入框').dispatchEvent(down) })
  expect(down.defaultPrevented).toBe(true)

  // Clicking 「引用到输入框」 writes Markdown blockquote, focuses composer, and hides bar.
  await click(barButton('引用到输入框'))
  expect(quoteBar()).toBeNull()
  expect(mainInput().value).toBe('> Git worktree\n\n')
  expect(document.activeElement).toBe(mainInput())

  // Selecting user question text and clicking 「侧边提问」 opens right Workbench 'btw' tab and pre-fills without auto-sending.
  const questionNode = host.querySelector('.turn-question')!.firstChild!
  mockSelection(questionNode, '模块边界')
  await act(async () => { document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
  expect(quoteBar()).not.toBeNull()
  await click(barButton('侧边提问'))
  expect(quoteBar()).toBeNull()
  expect(api.askSideQuestion).not.toHaveBeenCalled()
  expect(host.querySelector('#wb-tab-btw')?.getAttribute('aria-selected')).toBe('true')
  const sideInput = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="侧问内容"]')!
  expect(sideInput.value).toBe('> 模块边界\n\n')
  expect(document.activeElement).toBe(sideInput)

  // Pressing Esc dismisses the floating quote bar without stopping the running main turn.
  mockSelection(answerText, '保持轻量')
  await act(async () => { document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
  expect(quoteBar()).not.toBeNull()
  const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  await act(async () => { document.dispatchEvent(esc) })
  expect(esc.defaultPrevented).toBe(true)
  expect(quoteBar()).toBeNull()
  expect(api.cancel).not.toHaveBeenCalled()

  // Clicking outside dismisses the bar.
  mockSelection(answerText, '无重型框架')
  await act(async () => { document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
  expect(quoteBar()).not.toBeNull()
  await act(async () => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
  expect(quoteBar()).toBeNull()
})

it('删除对话时同步清理该对话持久化的侧问记录', async () => {
  vi.stubGlobal('confirm', vi.fn(() => true))
  const convA = [chatTurn({ id: 'conv-a', title: '待删对话' })]
  const convB = [chatTurn({ id: 'conv-b', title: '保留对话' })]
  writeSideQuestions('conv-a', [{ id: 's1', question: '旧侧问', answer: '旧答复', status: 'done', updatedAt: 10 }])
  writeSideQuestions('conv-b', [{ id: 's2', question: '另一条', answer: '答复', status: 'done', updatedAt: 20 }])

  const onDeleted = vi.fn()
  await render(<ConversationList conversations={[convA, convB]} repo={repo} onOpen={vi.fn()} onDeleted={onDeleted}/>)
  await click(host.querySelector<HTMLButtonElement>('button[aria-label="更多操作：待删对话"]')!)
  const delBtn = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent?.includes('删除'))!
  await click(delBtn)

  expect(api.deleteConversation).toHaveBeenCalledWith('conv-a')
  expect(onDeleted).toHaveBeenCalledOnce()
  resetSideQuestionsMemory()
  expect(readSideQuestions('conv-a')).toEqual([])
  expect(readSideQuestions('conv-b')).toHaveLength(1)
})

it('新对话页与已有对话页共用 localStorage 聊天联网偏好，切对话与重启后保持一致', async () => {
  localStorage.setItem('baton.mode', 'manual')
  localStorage.setItem('baton.manual', 'codex:' + codexRef.model)
  await render(<Composer repo={repo} models={models} connections={connections} strategies={[balanced]} settings={settings}
    onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>)
  await click(host.querySelector('.permission-trigger')!)
  const radios = [...host.querySelectorAll<HTMLButtonElement>('.permission-web-section [role="menuitemradio"]')]
  await click(radios[1]) // 索引搜索（推荐） -> cached

  // Existing conversation on Claude inherits persisted 'cached' and adapts it to 'live'.
  await render(<StatefulPane turns={[chatTurn({ manual: claudeRef })]}/>)
  const trigger = host.querySelector<HTMLButtonElement>('.permission-trigger')!
  expect(trigger.classList.contains('running')).toBe(true)
  expect(trigger.querySelector('.permission-web-badge')).not.toBeNull()
  expect(trigger.title).toContain('联网：联网搜索')
  expect(localStorage.getItem('baton.chatWebSearch')).toBe('cached')
})

it('输入法组词态按 Esc 不关闭工作台或收起划词浮条；消息发送中禁用「引用到输入框」但保留「侧边提问」', async () => {
  let finishFollowUp!: (job: JobInfo) => void
  api.followUp.mockImplementationOnce(() => new Promise<JobInfo>(resolve => { finishFollowUp = resolve }))
  await render(<StatefulPane turns={[chatTurn()]}/>)

  // Open side-question tab and verify IME-composing Escape (isComposing or keyCode 229) keeps workbench open.
  await click(host.querySelector('.panel-toggle')!)
  await click(host.querySelector('#wb-tab-btw')!)
  const sideInput = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="侧问内容"]')!
  expect(host.querySelector('#conversation-workbench')).not.toBeNull()
  const composingEsc = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })
  await act(async () => { sideInput.dispatchEvent(composingEsc) })
  expect(composingEsc.defaultPrevented).toBe(false)
  expect(host.querySelector('#conversation-workbench')).not.toBeNull()

  const key229Esc = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true })
  await act(async () => { sideInput.dispatchEvent(key229Esc) })
  expect(key229Esc.defaultPrevented).toBe(false)
  expect(host.querySelector('#conversation-workbench')).not.toBeNull()

  // Close workbench cleanly with a normal Escape.
  const realEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  await act(async () => { sideInput.dispatchEvent(realEsc) })
  expect(realEsc.defaultPrevented).toBe(true)
  expect(host.querySelector('#conversation-workbench')).toBeNull()

  // Start sending a message so `sending` stays true while followUp is pending.
  const mainInput = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="继续对话"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(mainInput, '正在发出的提问')
    mainInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!)
  expect(api.followUp).toHaveBeenCalledOnce()

  // Select text while sending: IME Escape keeps bar open, 「引用到输入框」 is disabled, 「侧边提问」 still works.
  const answerText = host.querySelector('.turn-answer')!.firstChild!
  mockSelection(answerText, 'Git worktree')
  await act(async () => { document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
  const quoteBar = host.querySelector('[role="toolbar"][aria-label="划词快捷操作"]')!
  expect(quoteBar).not.toBeNull()
  const barComposingEsc = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })
  await act(async () => { document.dispatchEvent(barComposingEsc) })
  expect(host.querySelector('[role="toolbar"][aria-label="划词快捷操作"]')).not.toBeNull()

  const composerQuoteBtn = [...quoteBar.querySelectorAll('button')].find(b => b.textContent?.includes('引用到输入框'))!
  const sideQuoteBtn = [...quoteBar.querySelectorAll('button')].find(b => b.textContent?.includes('侧边提问'))!
  expect(composerQuoteBtn.disabled).toBe(true)
  expect(sideQuoteBtn.disabled).toBe(false)
  await click(composerQuoteBtn)
  expect(mainInput.value).toBe('正在发出的提问')

  // Side-question quote remains usable while main send is in flight.
  await click(sideQuoteBtn)
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="侧问内容"]')!.value).toBe('> Git worktree\n\n')

  // Once followUp finishes, quoting to composer works again.
  await act(async () => { finishFollowUp(chatTurn({ id: 'turn-2' })) })
  expect(mainInput.value).toBe('')
  mockSelection(answerText, '保持轻量')
  await act(async () => { document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
  const reenabledBtn = [...host.querySelectorAll('[role="toolbar"][aria-label="划词快捷操作"] button')]
    .find(b => b.textContent?.includes('引用到输入框')) as HTMLButtonElement
  expect(reenabledBtn.disabled).toBe(false)
  await click(reenabledBtn)
  expect(mainInput.value).toBe('> 保持轻量\n\n')
})

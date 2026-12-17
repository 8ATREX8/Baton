// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, Settings, Strategy, SubtaskInfo } from '../../shared/types'
import { PROVIDER_FIRST } from '../../shared/dispatchPresets'
import Composer from './Composer'
import { matchingFiles } from './composerSuggestions'
import ConversationPane from './ConversationPane'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra@high' }, sonnet = { agent: 'claude', model: 'sonnet' }
const models: Models = {
  codex: [{ id: astra.model, label: '6.2 Astra · high', provider: 'openai', reasoning: { model: 'astra', effort: 'high' }, tier: 'strong' }],
  claude: [{ id: sonnet.model, label: 'Sonnet', provider: 'anthropic', tier: 'strong' }]
}
const ladders = (ref: typeof astra) => ({ easy: [ref], medium: [ref], hard: [ref], design: [ref] })
const rule = (id: string, name: string, ref = astra) =>
  ({ id, name, description: name + '的说明', planner: ref, reviewer: ref, ladders: ladders(ref) }) as unknown as Strategy
const balanced = rule('balanced', '均衡'), quality = rule('quality', '质量优先', sonnet), providerFirst = rule(PROVIDER_FIRST, '供应商优先')
const strategies = [balanced, quality, providerFirst]
const settings = (over: Partial<Settings> = {}) => ({ activeStrategyId: balanced.id, maxParallel: 2, repos: {}, ...over }) as Settings
const chat: JobInfo = { id: 'first', title: '开始对话', prompt: '检查项目', mode: 'manual', manual: astra, manualChat: true,
  chatPermissionApplied: true, permissionMode: 'auto', status: 'answered', repoPath: 'C:/work/shop', createdAt: 1,
  branch: '', baseBranch: 'main', worktreePath: '', subtasks: [] }
const auto: JobInfo = { ...chat, mode: 'auto', manual: undefined, manualChat: undefined, leader: astra, strategyId: balanced.id, strategy: balanced }
const passed: SubtaskInfo = { id: 't', key: 'edit', title: '编辑', prompt: '', type: 'simple_edit', difficulty: 1, acceptance: '',
  dependsOn: [], status: 'passed', ladder: [astra], attempts: [] }

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root
beforeEach(() => {
  api = {
    checkFolder: vi.fn<BatonApi['checkFolder']>().mockResolvedValue({ exists: true, git: true }),
    run: vi.fn<BatonApi['run']>().mockResolvedValue(chat),
    followUp: vi.fn<BatonApi['followUp']>().mockResolvedValue({ ...chat, id: 'second' }),
    cancel: vi.fn<BatonApi['cancel']>().mockResolvedValue(undefined),
    getArcAgi2: vi.fn().mockRejectedValue(Error('offline')), getOctathlon: vi.fn<BatonApi['getOctathlon']>().mockRejectedValue(Error('offline')),
    updateConversationPermissionMode: vi.fn<BatonApi['updateConversationPermissionMode']>().mockImplementation(async (_id, mode) =>
      ({ ...auto, conversationPermissionMode: mode })),
    getEvents: vi.fn<BatonApi['getEvents']>().mockResolvedValue([]),
    onTaskEvent: vi.fn<BatonApi['onTaskEvent']>().mockReturnValue(() => {}),
    getDiff: vi.fn<BatonApi['getDiff']>().mockResolvedValue([])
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
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const render = (node: ReactNode) => act(async () => root.render(node))
const home = (over: Partial<Settings> = {}) => <Composer repo={chat.repoPath} models={models} connections={[]} strategies={strategies}
  settings={settings(over)} onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>
const pane = (turns: JobInfo[]) => <ConversationPane turns={turns} location={null} models={models} strategies={strategies}
  workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>
const input = () => host.querySelector('textarea')!
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
const items = () => [...host.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
const click = (el: Element) => act(async () => (el as HTMLElement).click())
const key = async (el: Element, k: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })
  await act(async () => { el.dispatchEvent(event) })
  return event
}
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('首次使用没有连接时提供接入入口，输入内容不会触发派单', async () => {
  const open = vi.fn()
  await render(<Composer repo={chat.repoPath} models={{}} connections={[]} strategies={[]} settings={settings()}
    onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={open}/>)
  await type('检查项目')
  await click([...host.querySelectorAll('button')].find(b => b.textContent === '添加模型连接')!)
  expect(open).toHaveBeenCalledWith('connections')
  expect(api.run).not.toHaveBeenCalled()
})

it('预检失败说明所需能力，保留原始诊断，打开设置不自动重试', async () => {
  const open = vi.fn()
  const error = '调查资料 缺少可用执行模型，请检查授权、额度、权限和所需工具 workspace-read、external-read'
  const failed: JobInfo = { ...auto, status: 'failed', error }
  await render(<ConversationPane turns={[failed]} location={null} models={models} strategies={strategies}
    workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()} onModelSettings={open}/>)
  expect(host.querySelector('.turn-failure-text')?.textContent).toContain('需要读取本地项目、读取外部资料')
  expect(host.querySelector('.turn-failure details pre')?.textContent).toBe(error)
  await click([...host.querySelectorAll('button')].find(b => b.textContent === '打开模型设置')!)
  expect(open).toHaveBeenCalledOnce()
  expect(api.followUp).not.toHaveBeenCalled()
})

it('disables dispatch with an empty pool and links to model settings, without disabling ordinary chat', async () => {
  const opts = {codex:models.codex.map(m=>({...m,dispatchable:false}))}
  const open=vi.fn()
  const surface=()=><Composer repo={chat.repoPath} models={opts} connections={[]} strategies={[]} settings={settings()}
    onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={open}/>
  localStorage.setItem('baton.mode','auto')
  await render(surface())
  await type('先运行一次')
  expect(button('运行')?.disabled).toBe(true)
  expect(host.textContent).toContain('没有可参与自动派单的模型')
  await click([...host.querySelectorAll('button')].find(b=>b.textContent==='打开模型设置')!)
  expect(open).toHaveBeenCalledWith('models')
  await key(input(),'Enter')
  expect(api.run).not.toHaveBeenCalled()
  await click(button('工作方式：派单')!)
  await click(items().find(b=>b.querySelector('b')?.textContent === '聊天')!)
  expect(button('发送')?.disabled).toBe(false)
  await click(button('发送')!)
  expect(api.run).toHaveBeenCalledWith(expect.objectContaining({mode:'manual',manual:astra}))
})

it('新对话页按工作方式显示提示，顶部说明项目，发送选项留在输入框底栏', async () => {
  localStorage.setItem('baton.mode', 'auto')
  await render(home({captainRef:astra}))
  expect(host.querySelector('h1')?.textContent).toBe('今天想完成什么？')
  expect(host.querySelector('.hero, [role="tablist"]')).toBeNull()
  expect(host.querySelector('.composer-context')?.textContent).toBe('在项目中工作 · shop')
  const bar = host.querySelector('.composer .composer-bar')!
  expect([...bar.querySelectorAll('.composer-chips > *')].map(el => el.querySelector('button')?.getAttribute('aria-label') ??
    el.getAttribute('aria-label'))).toEqual(['工作方式：派单', 'SOUL 队长'])
  expect([...bar.querySelectorAll<HTMLButtonElement>('.composer-buttons button')].map(b => b.getAttribute('aria-label')))
    .toEqual(['推理强度：高 (high)', '权限模式：自动', '添加附件', '运行'])
  // The home box sits near the top of the page, so its menus open downward and never cover the project line.
  for (const [name, side] of [['工作方式：派单', 'bottom-start'], ['权限模式：自动', 'bottom-end']]) {
    await click(button(name)!)
    expect(host.querySelector('[role="menu"]')!.classList.contains(side)).toBe(true)
    await key(document.activeElement!, 'Escape')
  }
  // At the window's bottom edge the follow-up box opens its menus upward.
  await render(pane([auto]))
  await click(button('权限模式：自动')!)
  expect(host.querySelector('[role="menu"]')!.classList.contains('top-end')).toBe(true)
})

it('工作方式用底栏菜单切换：三种名称、说明和数字键，选择会记住，只有派单显示派单规则', async () => {
  localStorage.setItem('baton.mode', 'auto')
  await render(home())
  await click(button('工作方式：派单')!)
  expect(items().map(i => i.querySelector('b')?.textContent)).toEqual(['派单', '聊天', '讨论'])
  expect(items().every(i => !!i.querySelector('small')?.textContent)).toBe(true)
  expect(items().map(i => i.querySelector('kbd')?.textContent)).toEqual(['1', '2', '3'])
  expect(document.activeElement).toBe(items()[0])

  await key(document.activeElement!, '2')
  expect(button('工作方式：聊天')).not.toBeNull()
  expect(host.querySelector('h1')?.textContent).toBe('想聊点什么？')
  expect(document.activeElement).toBe(button('工作方式：聊天'))
  expect(localStorage.getItem('baton.mode')).toBe('manual')
  expect(button('发送')).not.toBeNull()
  expect(button('运行')).toBeNull()
  expect(host.querySelector('.strategy-chip')).toBeNull()
  expect(input().placeholder).toBe('给选定的模型发消息…')

  await click(button('工作方式：聊天')!)
  await click(items()[2])
  expect(localStorage.getItem('baton.mode')).toBe('consensus')
  expect(host.querySelector('h1')?.textContent).toBe('想让大家讨论什么？')
  expect(host.querySelector('.strategy-chip')).toBeNull()
  expect(host.querySelector('.composer .participant-picker, .composer .model-controls')).not.toBeNull()
  expect(button('权限模式：讨论只读')!.disabled).toBe(true)
})

it('空输入框的指令和引用直接打开补全，取消只撤回未编辑的快捷符号', async () => {
  api.listRepoFiles = vi.fn().mockResolvedValue({ files: ['src/sample.ts'], truncated: false })
  await render(pane([{ ...chat, id: 'shortcut-chat', repoPath: 'C:/work/shortcuts' }]))
  await click(button('打开快捷指令')!)
  expect(document.activeElement).toBe(input())
  expect(host.querySelector('[role=listbox]')?.textContent).toContain('/btw')
  await key(input(), 'Escape')
  expect(input().value).toBe('')
  await click(button('引用文件或对话')!)
  await act(async () => input().blur())
  expect(input().value).toBe('')
  await click(button('引用文件或对话')!)
  expect(host.querySelector('[role=option]')?.textContent).toBe('src/sample.ts')
  await key(input(), 'Enter')
  expect(input().value).toBe('@src/sample.ts ')
  expect(host.querySelector('.composer-shortcuts')).toBeNull()
  await type('')
  await click(button('打开快捷指令')!)
  await type('/plan')
  await key(input(), 'Escape')
  expect(input().value).toBe('/plan')
  expect(api.followUp).not.toHaveBeenCalled()
})

it('向上翻才出现回到最新消息，点击后保留草稿和焦点', async () => {
  await render(pane([{ ...chat, id: 'scroll-chat' }]))
  await type('继续读这里')
  const viewport = host.querySelector<HTMLElement>('.chat-scroll')!
  Object.defineProperties(viewport, { scrollHeight: { value: 1200 }, clientHeight: { value: 500 } })
  const scroll = (top: number) => act(async () => {
    viewport.scrollTop = top
    viewport.dispatchEvent(new Event('scroll'))
  })
  await scroll(690)
  expect(button('回到最新消息')).toBeNull()
  await scroll(140)
  expect(viewport.scrollTop).toBe(140)
  await click(button('回到最新消息')!)
  expect(viewport.scrollTop).toBeGreaterThanOrEqual(700)
  expect(button('回到最新消息')).toBeNull()
  expect(input().value).toBe('继续读这里')
  expect(document.activeElement).toBe(input())
  expect(api.followUp).not.toHaveBeenCalled()
})

it('直接切换工作方式保留输入和焦点，不会发出消息', async () => {
  localStorage.setItem('baton.mode', 'manual')
  await render(home())
  await type('分析一下方案')
  await click(button('切换到讨论')!)
  expect(document.activeElement).toBe(button('工作方式：讨论'))
  expect(button('权限模式：讨论只读')?.disabled).toBe(true)
  expect(input().value).toBe('分析一下方案')
  await click(button('切换到派单')!)
  expect(button('SOUL 队长')).not.toBeNull()
  expect(input().value).toBe('分析一下方案')
  expect(api.run).not.toHaveBeenCalled()
})

it('新对话可指定队长，运行时不携带旧策略', async () => {
  localStorage.setItem('baton.mode','auto')
  await render(home())
  await click(button('SOUL 队长')!)
  await click(host.querySelector<HTMLElement>('[role=option][title="sonnet"]')!)
  expect(host.querySelector('.oct-home-toggle')).toBeNull()
  await type('补测试')
  await click(button('运行')!)
  expect(api.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({mode:'auto',leader:sonnet,prompt:'补测试'}))
  expect(api.run.mock.calls[0][0]).not.toHaveProperty('strategyId')
})

it('保留用户明确的供应商限制，不允许跨厂商选择队长', async () => {
  localStorage.setItem('baton.mode','auto')
  await render(home({ activeStrategyId: PROVIDER_FIRST, providerOnly: true, preferredProvider: 'openai' }))
  await click(button('SOUL 队长')!)
  expect(host.querySelector('[role=option][title="sonnet"]')).toBeNull()
  expect(host.querySelector('[role=option][title="astra@high"]')).not.toBeNull()
})

it('试试的建议填进输入框，有内容后建议收起', async () => {
  localStorage.setItem('baton.mode', 'manual')
  await render(home())
  const suggestions = host.querySelector('[aria-label="试试这些指令"]')!
  const first = suggestions.querySelector<HTMLButtonElement>('.suggestion')!
  const text = first.textContent
  await click(first)
  expect(input().value).toBe(text)
  expect(document.activeElement).toBe(input())
  expect(host.querySelector('[aria-label="试试这些指令"]')).toBeNull()
})

it('输入框内 Shift+Tab 依次切换权限，组字和讨论模式不受影响，其他组合键照常', async () => {
  localStorage.setItem('baton.mode', 'auto')
  await render(home())
  const step = await key(input(), 'Tab', { shiftKey: true })
  expect(step.defaultPrevented).toBe(true)
  expect(button('权限模式：手动确认')).not.toBeNull()
  for (const label of ['接受编辑', '计划', '自动']) {
    await key(input(), 'Tab', { shiftKey: true })
    expect(button('权限模式：' + label)).not.toBeNull()
  }
  expect((await key(input(), 'Tab', { shiftKey: true, isComposing: true })).defaultPrevented).toBe(false)
  expect((await key(input(), 'Tab')).defaultPrevented).toBe(false)
  expect((await key(input(), 'Tab', { shiftKey: true, ctrlKey: true })).defaultPrevented).toBe(false)
  expect(button('权限模式：自动')).not.toBeNull()

  await click(button('工作方式：派单')!)
  await click(items()[2])
  expect((await key(input(), 'Tab', { shiftKey: true })).defaultPrevented).toBe(false)
  expect(button('权限模式：讨论只读')).not.toBeNull()
})

it('追问里 Shift+Tab 保存下一条消息的权限，工作方式芯片在回合运行时只读', async () => {
  await render(pane([auto]))
  // Idle: the chip opens the menu of ways of working for the next message.
  expect(button('工作方式：派单')!.disabled).toBe(false)
  expect(button('工作方式：派单')!.getAttribute('aria-haspopup')).toBe('menu')
  await key(input(), 'Tab', { shiftKey: true })
  expect(api.updateConversationPermissionMode).toHaveBeenCalledExactlyOnceWith('first', 'ask')
  expect(button('权限模式：手动确认')).not.toBeNull()

  await render(pane([{ ...chat, status: 'running' }]))
  const mode = button('工作方式：聊天')!
  expect(mode.disabled).toBe(true)
  expect(mode.title).toContain('当前回合结束后可以切换工作方式')
})

it('状态带：空闲时不出现；运行时显示用时、排队数和 Esc 提示；有草稿时说明会排队', async () => {
  await render(pane([chat]))
  expect(host.querySelector('.status-strip')).toBeNull()

  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(100_000)
  const running: JobInfo = { ...chat, status: 'running', startedAt: 100_000 - 65_000 }
  const queued: JobInfo = { ...chat, id: 'second', createdAt: 2, status: 'queued' }
  await render(pane([running, queued]))
  const strip = host.querySelector('.composer-core.followup > .status-strip')!
  expect(strip.nextElementSibling?.classList.contains('followup-form')).toBe(true)
  expect(strip.querySelector('[role="status"]')?.textContent).toBe('正在运行 · 1 分 05 秒 · 还有 1 条排队')
  expect(strip.querySelector('.strip-hint')?.textContent).toBe('Esc停止')

  await type('接着问')
  expect(strip.querySelector('[role="status"]')?.textContent).toBe('正在处理中，发送后排队，轮到这条消息时开始')
  expect(strip.querySelector('.strip-hint')).toBeNull()
})

it('待合并说明并入状态带，「去合并」和关闭仍可用', async () => {
  await render(pane([{ ...auto, status: 'review', subtasks: [passed] }]))
  const note = host.querySelector('.status-strip .followup-note')!
  expect(note.textContent).toContain('对话中有待合并改动')
  expect(note.querySelector('.followup-note-action')?.textContent).toBe('去合并')
  await click(note.querySelector('[aria-label="关闭提示"]')!)
  expect(host.querySelector('.status-strip')).toBeNull()
})

it('输入框为空时 Esc 停止正在运行的回复；有草稿或空闲时 Esc 不做任何事', async () => {
  const running: JobInfo = { ...chat, status: 'running' }
  await render(pane([chat]))
  expect((await key(input(), 'Escape')).defaultPrevented).toBe(false)
  expect(api.cancel).not.toHaveBeenCalled()

  await render(pane([running]))
  await type('还没写完')
  expect((await key(input(), 'Escape')).defaultPrevented).toBe(false)
  expect(api.cancel).not.toHaveBeenCalled()
  expect(input().value).toBe('还没写完')

  await type('')
  expect((await key(input(), 'Escape', { isComposing: true })).defaultPrevented).toBe(false)
  expect(api.cancel).not.toHaveBeenCalled()
  expect((await key(input(), 'Escape')).defaultPrevented).toBe(true)
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith(running.id)
  expect(host.querySelector('.status-strip [role="status"]')?.textContent).toBe('正在停止…')
})

it('uses the project index at the caret, ignores email, and selects once without sending during Chinese composition', async () => {
  api.listRepoFiles = vi.fn().mockResolvedValue({ files: ['src/ChatInput.tsx', 'src/ChatIndex.tsx', 'docs/有 空格.md'], truncated: false })
  await render(home())
  await type('email demo@example.invalid')
  expect(host.querySelector('[role=listbox]')).toBeNull()
  expect(api.listRepoFiles).not.toHaveBeenCalled()
  await type('看 @ci')
  expect(api.listRepoFiles).toHaveBeenCalledExactlyOnceWith(chat.repoPath)
  const options = () => [...host.querySelectorAll('[role=option]')].map(o => o.textContent)
  expect(options()).toHaveLength(2)
  const original = input().value
  await key(input(), 'Enter', { isComposing: true })
  const ime = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  Object.defineProperty(ime, 'keyCode', { value: 229 })
  await act(async () => { input().dispatchEvent(ime) })
  expect(input().value).toBe(original)
  await key(input(), 'ArrowDown')
  const second = options()[1]
  await key(input(), 'Enter')
  expect(input().value).toBe('看 @' + second + ' ')
  expect(host.querySelector('[role=listbox]')).toBeNull()
  expect(api.run).not.toHaveBeenCalled()
  await type('看 @空')
  await key(input(), 'Tab')
  expect(input().value).toBe('看 @"docs/有 空格.md" ')
  expect(api.listRepoFiles).toHaveBeenCalledTimes(1)
  await type('看 @missing')
  expect((await key(input(), 'Enter')).defaultPrevented).toBe(true)
  await key(input(), 'Escape')
  expect(host.querySelector('[role=listbox]')).toBeNull()
  expect(api.run).not.toHaveBeenCalled()
})

it('expands slash templates at line start, preserves adjacent text, and runs builtins without submitting', async () => {
  const template = { id: '1', trigger: 'handoff', title: '交接', content: '读最近交接\n列出待办' }
  await render(home({ promptTemplates: [template] }))
  await type('说明 /handoff')
  expect(host.querySelector('[role=listbox]')).toBeNull()
  await type('前言\n/handoff')
  await key(input(), 'Enter', { isComposing: true })
  expect(input().value).toBe('前言\n/handoff')
  await key(input(), 'Tab')
  expect(input().value).toBe('前言\n' + template.content)
  for (const [command, label] of [['plan','计划'], ['ask','手动确认'], ['auto','自动']]) {
    await type('/' + command)
    await key(input(), 'Enter')
    expect(button('权限模式：' + label)).not.toBeNull()
    expect(input().value).toBe('')
  }
  await type('草稿\n/clear')
  await key(input(), 'Enter')
  expect(input().value).toBe('')
  expect(api.run).not.toHaveBeenCalled()
})

it('uses follow-up templates and preserves text after a mention selected mid-message', async () => {
  const t = { id: 'id', trigger: 'review', title: '审查', content: '检查 diff' }
  const turn = { ...chat, repoPath: 'C:/work/another' }
  api.listRepoFiles = vi.fn().mockResolvedValue({ files: ['docs/说明.md'], truncated: false })
  await render(<ConversationPane turns={[turn]} templates={[t]} location={null} models={models} strategies={strategies}
    workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>)
  await type('/review')
  await key(input(), 'Enter')
  expect(input().value).toBe(t.content)
  await act(async () => {
    const el = input()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, '检查 @文档 后保留')
    el.setSelectionRange(5, 5)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(api.listRepoFiles).toHaveBeenCalledExactlyOnceWith(turn.repoPath)
  await type('检查 @doc 后保留')
  await act(async () => { input().focus(); input().setSelectionRange(7,7); input().dispatchEvent(new MouseEvent('click', {bubbles:true})) })
  await key(input(), 'Enter')
  expect(input().value).toMatch(/^检查 @docs\/说明\.md\s+后保留$/)
  expect(api.followUp).not.toHaveBeenCalled()
})

it('ranks direct names ahead of segment matches and limits suggestions to twelve', () => {
  const files = ['src/renderer/src/App.tsx', 'app', ...Array.from({length:20}, (_, n) => 'src/extra/App-' + n + '.tsx')]
  expect(matchingFiles(files, 'app')[0]).toBe('app')
  expect(matchingFiles(files, 'src/app')).toContain('src/renderer/src/App.tsx')
  expect(matchingFiles(files, 'app')).toHaveLength(12)
})

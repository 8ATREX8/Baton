// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo } from '../../shared/types'
import type { HistoryRow } from '../../shared/jobSync'
import CommandPalette, { type PaletteCommand } from './CommandPalette'
import { paletteCommands, type PaletteContext } from './paletteCommands'
import { useNavigation } from './hooks/useNavigation'
import { sendComposerCommand } from './composerCommands'
import ConversationPane from './ConversationPane'
import Composer from './Composer'
import { AvailabilityProvider } from './AvailabilityBar'

const ref = { agent: 'codex', model: 'astra' }
const turn = (id: string, over: Partial<JobInfo> = {}): JobInfo => ({ id, title: '对话 ' + id, prompt: '问题 ' + id, repoPath: 'C:/work/shop',
  mode: 'auto', leader: ref, status: 'answered', createdAt: 1, branch: '', baseBranch: 'main', worktreePath: '', subtasks: [], ...over })
const chats: HistoryRow[][] = [[turn('a', { title: '补 parser 测试' })], [turn('b', { title: '整理日志', prompt: '把 console 换成 logger' })],
  [turn('c', { title: '测试框架选型', mode: 'consensus' })]]

let host: HTMLDivElement, root: Root, api: Record<string, ReturnType<typeof vi.fn>>
beforeEach(() => {
  api = {
    searchJobs: vi.fn(async (q: string) => q === '空输入' ? ['a'] : []), setTheme: vi.fn(async () => {}),
    checkFolder: vi.fn(async () => ({ exists: true, git: true })), getArcAgi2: vi.fn().mockRejectedValue(Error('offline')), getOctathlon: vi.fn(async () => { throw new Error('offline') }),
    updateConversationPermissionMode: vi.fn<BatonApi['updateConversationPermissionMode']>().mockImplementation(async (_id, mode) =>
      turn('a', { conversationPermissionMode: mode })),
    getEvents: vi.fn(async () => []), getAvailability: vi.fn(async () => []), onAvailability: vi.fn(() => () => {}), onTaskEvent: vi.fn(() => () => {}), getDiff: vi.fn(async () => [])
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
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector)
const options = () => [...host.querySelectorAll<HTMLElement>('[role="option"]')]
const active = () => host.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
const input = () => $<HTMLInputElement>('.palette input')!
const key = async (el: EventTarget, k: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })
  await act(async () => { el.dispatchEvent(e) })
  return e
}
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const command = (id: string, label: string, run = vi.fn(), extra: Partial<PaletteCommand> = {}): PaletteCommand => ({ id, label, run, ...extra })

it('opens on the search box with the commands and recent conversations, moves with the arrows and runs with Enter', async () => {
  const newChat = vi.fn(), stats = vi.fn(), onClose = vi.fn()
  await render(<CommandPalette commands={[command('new', '新对话', newChat, { keys: 'Ctrl+N' }), command('stats', '使用统计', stats, { keywords: '用量 费用' })]}
    conversations={chats} onOpen={vi.fn()} onClose={onClose}/>)
  expect($('[role="dialog"]')!.getAttribute('aria-label')).toBe('命令面板')
  expect(document.activeElement).toBe(input())
  expect([...host.querySelectorAll('.palette-section')].map(s => s.textContent)).toEqual(['命令', '最近的对话'])
  expect(options().map(o => o.querySelector('.palette-label')!.textContent)).toEqual(['新对话', '使用统计', '补 parser 测试', '整理日志', '测试框架选型'])
  expect(options()[0].querySelector('.ui-kbd')!.textContent).toBe('Ctrl' + 'N')
  expect(input().getAttribute('aria-activedescendant')).toBe(options()[0].id)

  await key(input(), 'ArrowUp')
  expect(active()!.textContent).toContain('测试框架选型')
  await key(input(), 'ArrowDown')
  expect(active()!.textContent).toContain('新对话')
  await key(input(), 'ArrowDown')
  // Enter while an input method is composing picks a candidate, not a result.
  await key(input(), 'Enter', { isComposing: true })
  expect(stats).not.toHaveBeenCalled()
  await key(input(), 'Enter')
  expect(stats).toHaveBeenCalledOnce()
  expect(onClose).toHaveBeenCalledOnce()
})

it('finds commands by their words and conversations by title, first message or full-text search', async () => {
  const onOpen = vi.fn()
  await render(<CommandPalette commands={[command('stats', '使用统计', vi.fn(), { keywords: '用量 费用' }), command('settings', '设置')]}
    conversations={chats} onOpen={onOpen} onClose={vi.fn()}/>)
  await type('费用')
  expect(options().map(o => o.textContent)).toEqual(['使用统计'])
  await type('logger')
  expect([...host.querySelectorAll('.palette-section')].map(s => s.textContent)).toEqual(['对话'])
  expect(options().map(o => o.querySelector('.palette-label')!.textContent)).toEqual(['整理日志'])
  // Text only the main process can see in the run records.
  await type('空输入')
  expect(api.searchJobs).toHaveBeenLastCalledWith('空输入')
  expect(options().map(o => o.getAttribute('data-conversation'))).toEqual(['a'])
  await key(input(), 'Enter')
  expect(onOpen).toHaveBeenCalledWith(chats[0])
  await type('没有这个')
  expect($('.palette-empty')!.textContent).toBe('没有匹配的命令或对话。')
  await key(input(), 'Enter')
  expect(onOpen).toHaveBeenCalledOnce()
})

it('closes on Esc, on Ctrl+K and on a click outside, putting focus back where it was', async () => {
  const before = document.body.appendChild(document.createElement('button'))
  try {
    for (const close of [(i: HTMLElement) => key(i, 'Escape'), (i: HTMLElement) => key(i, 'k', { ctrlKey: true }),
      async () => { await act(async () => { $('.palette-backdrop')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) }) }]) {
      before.focus()
      const onClose = vi.fn()
      await render(<CommandPalette key={Math.random()} commands={[command('new', '新对话')]} conversations={[]} onOpen={vi.fn()} onClose={onClose}/>)
      expect(document.activeElement).toBe(input())
      await close(input())
      expect(onClose).toHaveBeenCalledOnce()
      expect(document.activeElement).toBe(before)
    }
    // A click on a result runs it, and hovering moves the highlight there first.
    const run = vi.fn()
    await render(<CommandPalette key="click" commands={[command('a', '甲'), command('b', '乙', run)]} conversations={[]} onOpen={vi.fn()} onClose={vi.fn()}/>)
    await act(async () => { options()[1].dispatchEvent(new MouseEvent('mousemove', { bubbles: true })) })
    expect(active()!.textContent).toBe('乙')
    await act(async () => options()[1].click())
    expect(run).toHaveBeenCalledOnce()
    // What runs decides where focus goes next, so it is not pulled back to where it was.
    expect(document.activeElement).not.toBe(before)
  } finally { before.remove() }
})

const context = (over: Partial<PaletteContext>): PaletteContext => ({ view: 'chat', home: false, workbenchTab: null, collapsed: false,
  theme: { label: '浅色', icon: 'sun' }, newChat: vi.fn(), showStats: vi.fn(), openSettings: vi.fn(), openSwitcher: vi.fn(),
  toggleSidebar: vi.fn(), cycleTheme: vi.fn(), changeWorkbenchTab: vi.fn(), ...over })
const ids = (c: PaletteContext) => paletteCommands(c).map(item => item.id)

it('offers what applies to the screen: modes on a new conversation, permissions where they can change, the panel in a conversation', () => {
  expect(ids(context({ home: true }))).toEqual(['new', 'mode-auto', 'mode-manual', 'mode-consensus', 'permission-auto', 'permission-ask',
    'permission-acceptEdits', 'permission-plan', 'stats', 'settings', 'project', 'sidebar', 'theme'])
  const open = context({ latest: turn('a'), workbenchTab: 'tasks' })
  expect(ids(open)).toEqual(['new', 'mode-auto', 'mode-manual', 'mode-consensus', 'permission-auto', 'permission-ask', 'permission-acceptEdits', 'permission-plan',
    'panel-changes', 'panel-tasks', 'panel-files', 'panel-records', 'panel-btw', 'panel-repo', 'panel-memory', 'panel-close', 'stats', 'settings', 'project', 'sidebar', 'theme'])
  expect(paletteCommands(open).filter(c => c.id.startsWith('panel-') && c.keys).map(c => c.keys)).toEqual(['Alt+1', 'Alt+2', 'Alt+3', 'Alt+4'])
  // While a turn runs or waits, the way of working stays as it is.
  expect(ids(context({ latest: turn('a'), busy: true })).filter(id => id.startsWith('mode-'))).toEqual([])
  paletteCommands(open).find(c => c.id === 'panel-files')!.run()
  expect(open.changeWorkbenchTab).toHaveBeenCalledWith('files')
  // A discussion is read-only and names its first page 结论; a chat reply has files and side questions; other views offer neither.
  expect(paletteCommands(context({ latest: turn('c', { mode: 'consensus' }) })).filter(c => c.id.startsWith('permission') || c.id.startsWith('panel'))
    .map(c => c.label)).toEqual(['打开结论', '打开进度', '打开文件', '打开记录', '打开侧问', '打开仓库现场', '打开记忆简报'])
  expect(ids(context({ latest: turn('x', { mode: 'manual', manualChat: true }) })).filter(id => id.startsWith('panel'))).toEqual(['panel-files', 'panel-btw', 'panel-repo', 'panel-memory'])
  expect(ids(context({ view: 'stats', home: true, latest: turn('a') }))).toEqual(['new', 'stats', 'settings', 'project', 'sidebar', 'theme'])
  expect(paletteCommands(context({ collapsed: true })).find(c => c.id === 'sidebar')!.label).toBe('展开侧边栏')
})

it('offers the colour palette after the theme, naming the current one, and runs the switch', () => {
  const cyclePalette = vi.fn()
  const commands = paletteCommands(context({ palette: '静谧灰蓝', cyclePalette }))
  expect(commands.map(c => c.id).slice(-2)).toEqual(['theme', 'palette'])
  const palette = commands.find(c => c.id === 'palette')!
  expect(palette.label).toBe('切换配色（当前：静谧灰蓝）')
  expect(palette.keywords).toContain('配色')
  palette.run()
  expect(cyclePalette).toHaveBeenCalledOnce()
})

it('opens the palette with Ctrl+K and the panel pages with Alt+1–4, pressing one again to close it', async () => {
  let nav!: ReturnType<typeof useNavigation>
  function Probe() { nav = useNavigation(vi.fn(), { setTheme: vi.fn(async () => {}) }); return null }
  await render(<Probe/>)
  const press = (init: KeyboardEventInit) => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) })
  await press({ key: 'k', ctrlKey: true })
  expect(nav.paletteOpen).toBe(true)
  await press({ key: 'k', ctrlKey: true })
  expect(nav.paletteOpen).toBe(false)

  await press({ key: '3', code: 'Digit3', altKey: true })
  expect(nav.workbenchTab).toBe('files')
  // Alt with a digit can report another character on some layouts; the physical key still counts.
  await press({ key: '¡', code: 'Digit1', altKey: true })
  expect(nav.workbenchTab).toBe('changes')
  await press({ key: '1', code: 'Digit1', altKey: true })
  expect(nav.workbenchTab).toBeNull()
  await press({ key: '5', code: 'Digit5', altKey: true })
  await press({ key: '2', code: 'Digit2', altKey: true, ctrlKey: true })
  await press({ key: '2', code: 'Digit2', altKey: true, isComposing: true })
  expect(nav.workbenchTab).toBeNull()
  await act(async () => nav.openSettings())
  await press({ key: '4', code: 'Digit4', altKey: true })
  await press({ key: 'k', ctrlKey: true })
  expect(nav.workbenchTab).toBeNull()
  expect(nav.paletteOpen).toBe(false)
})

it('opens the workbench on context pages from command search and files from Alt+3', async () => {
  const job = turn('a')
  function Screen() {
    const nav = useNavigation(vi.fn(), api as unknown as Pick<BatonApi, 'setTheme'>)
    const commands = paletteCommands(context({ latest: job, workbenchTab: nav.workbenchTab, changeWorkbenchTab: nav.changeWorkbenchTab }))
    return <><ConversationPane turns={[job]} location={null} models={null} strategies={[]}
      workbenchTab={nav.workbenchTab} onWorkbenchTab={nav.changeWorkbenchTab} onSent={vi.fn()} onJump={vi.fn()}/>
      {nav.paletteOpen && <CommandPalette commands={commands} conversations={[]} onOpen={vi.fn()} onClose={() => nav.setPaletteOpen(false)}/>}</>
  }
  await render(<Screen/>)
  const selectedTab = () => $('.wb-tabs [aria-selected="true"]')?.id
  for (const [label, id] of [['仓库现场', 'repo'], ['记忆简报', 'memory'], ['侧问', 'btw'], ['文件', 'files']]) {
    await key(window, 'k', { ctrlKey: true })
    await type('打开' + label)
    expect(options()[0]?.textContent).toContain('打开' + label)
    await key(input(), 'Enter')
    expect($('.palette')).toBeNull()
    expect(selectedTab()).toBe('wb-tab-' + id)
    expect($('.panel-toggle')?.getAttribute('aria-expanded')).toBe('true')
    await act(async () => $<HTMLButtonElement>('.panel-toggle')!.click())
    expect($('#conversation-workbench')).toBeNull()
  }
  await key(window, '3', { code: 'Digit3', altKey: true })
  expect(selectedTab()).toBe('wb-tab-files')
  await key(window, '3', { code: 'Digit3', altKey: true })
  expect($('#conversation-workbench')).toBeNull()
})

it('sets the permission of an open conversation and the mode of a new one, ignoring what a box cannot take', async () => {
  await render(<ConversationPane turns={[turn('a')]} location={null} models={null} strategies={[]} workbenchTab={null}
    onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>)
  await act(async () => sendComposerCommand({ permission: 'plan' }))
  expect(api.updateConversationPermissionMode).toHaveBeenCalledExactlyOnceWith('a', 'plan')
  expect(document.activeElement).toBe($('textarea'))
  // An idle conversation switches its way of working for the next message.
  await act(async () => sendComposerCommand({ mode: 'consensus' }))
  expect($('button[aria-label="工作方式：讨论"]')).not.toBeNull()

  await render(<AvailabilityProvider connections={[]}><ConversationPane key="d" turns={[turn('c', { mode: 'consensus' })]} location={null}
    models={null} strategies={[]} workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/></AvailabilityProvider>)
  await act(async () => sendComposerCommand({ permission: 'auto' }))
  expect(api.updateConversationPermissionMode).toHaveBeenCalledTimes(1)

  await render(<Composer repo="C:/work/shop" models={null} connections={[]} strategies={[]} settings={null}
    onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()}/>)
  await act(async () => sendComposerCommand({ mode: 'manual' }))
  expect($('button[aria-label="工作方式：聊天"]')).not.toBeNull()
  expect(localStorage.getItem('baton.mode')).toBe('manual')
  await act(async () => sendComposerCommand({ permission: 'ask' }))
  expect($('button[aria-label="权限模式：手动确认"]')).not.toBeNull()
  expect(document.activeElement).toBe($('textarea'))
})

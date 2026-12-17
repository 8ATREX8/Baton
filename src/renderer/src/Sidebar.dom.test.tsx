// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ApprovalRequest } from '../../shared/types'
import type { HistoryRow, JobSummary } from '../../shared/jobSync'
import ConversationList from './ConversationList'

const today = Date.now(), lastWeek = today - 8 * 86_400_000
const row = (id: string, over: Partial<JobSummary> = {}): HistoryRow[] => [{ id, title: '对话 ' + id, prompt: id, repoPath: 'C:/p', mode: 'auto',
  status: 'answered', createdAt: today, pendingChanges: false, activeConnections: [], ...over }]
const ask = (jobId: string): ApprovalRequest => ({ id: 'a-' + jobId, jobId, taskId: 't', agent: 'c', model: 'm', kind: 'file_write', toolName: 'Write',
  title: '编辑', detail: '', similarKey: 'w', createdAt: 1 })
const conversations = [row('a'), row('b', { status: 'running' }), row('c', { status: 'review' }), row('d', { createdAt: lastWeek }),
  row('e', { status: 'failed', createdAt: lastWeek }), row('f')]

let host: HTMLDivElement, root: Root
beforeEach(() => {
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
const list = (approvals: ApprovalRequest[] = []) => <ConversationList conversations={conversations} repo="C:/p" approvals={approvals}
  onOpen={vi.fn()} onDeleted={vi.fn()}/>
const groups = () => [...host.querySelectorAll('.history-group')].map(h => [h.className.replace('history-group ', ''), h.textContent])
const titles = () => [...host.querySelectorAll('.task-item .task-title')].map(t => t.textContent)
const nav = () => host.querySelector('nav')!

it('lists what waits on you first, then what is running, then the rest by day, each row saying why it waits', async () => {
  await render(list([ask('a')]))
  expect(groups()).toEqual([['needs', '需要你处理3'], ['running', '进行中1'], ['today', '今天1'], ['earlier', '更早1']])
  expect(titles()).toEqual(['对话 a', '对话 c', '对话 e', '对话 b', '对话 f', '对话 d'])
  const chips = [...host.querySelectorAll('.task-item')].slice(0, 3).map(item => item.querySelector('.approval-count, .need-chip')!.textContent)
  expect(chips).toEqual(['待授权 1', '待合并', '未完成'])
  // Rows outside the first group still show when they were last active.
  expect(host.querySelectorAll('.task-item')[4].querySelector('.task-time')).not.toBeNull()
})

it('moves through conversations by keyboard across the group headings', async () => {
  await render(list([ask('a')]))
  const items = () => [...host.querySelectorAll<HTMLButtonElement>('.task-item')]
  expect(items().map(i => i.getAttribute('data-history-index'))).toEqual(['0', '1', '2', '3', '4', '5'])
  await act(async () => { items()[2].focus(); items()[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
  expect(document.activeElement?.textContent).toContain('对话 b')
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
  expect(document.activeElement?.textContent).toContain('对话 d')
})

it('holds rows in place while the pointer or focus is in the list, and regroups once both have left', async () => {
  await render(list())
  expect(groups().map(g => g[0])).toEqual(['needs', 'running', 'today', 'earlier'])
  // React tracks entering and leaving through pointerover / pointerout, as a real pointer produces them.
  await act(async () => { nav().dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })
  // A request arrives for 对话 f while the pointer is over the list: it stays under the pointer.
  await render(list([ask('f')]))
  expect(titles().slice(0, 2)).toEqual(['对话 c', '对话 e'])
  expect(titles()).toContain('对话 f')
  expect(host.querySelector('.history-group.today')!.textContent).toBe('今天2')
  await act(async () => { nav().dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body })) })
  expect(titles().slice(0, 3)).toEqual(['对话 c', '对话 e', '对话 f'])
  expect(host.querySelector('.history-group.needs')!.textContent).toBe('需要你处理3')

  // Keyboard focus holds the list the same way.
  const first = host.querySelector<HTMLButtonElement>('.task-item')!
  await act(async () => first.focus())
  await render(list([ask('f'), ask('a')]))
  expect(host.querySelector('.history-group.needs')!.textContent).toBe('需要你处理3')
  await act(async () => first.blur())
  expect(host.querySelector('.history-group.needs')!.textContent).toBe('需要你处理4')
})

it('lets you right-click a merge or failed conversation to ignore it from the pinned group and restore it later', async () => {
  await render(list([ask('a')]))
  const rowOf = (title: string) => [...host.querySelectorAll<HTMLElement>('.task-row')]
    .find(r => r.querySelector('.task-title')?.textContent === title)!
  const menuItems = () => [...host.querySelectorAll<HTMLButtonElement>('.task-menu [role="menuitem"]')]
  const rightClick = (el: HTMLElement) => {
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    el.dispatchEvent(ev)
    return ev
  }

  // Hovering the list normally pins rows in place, yet an explicit ignore must move that row right away.
  await act(async () => { nav().dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })

  let ev!: MouseEvent
  await act(async () => { ev = rightClick(rowOf('对话 c')) })
  expect(ev.defaultPrevented).toBe(true)
  expect(menuItems().map(b => b.textContent)).toEqual(['忽略待合并', '重命名', '存档', '删除'])
  await act(async () => menuItems()[0].click())

  expect(host.querySelector('.history-group.needs')!.textContent).toBe('需要你处理2')
  expect(host.querySelector('.history-group.today')!.textContent).toBe('今天2')
  expect(rowOf('对话 c').querySelector('.need-chip')).toBeNull()
  expect(rowOf('对话 c').querySelector('.task-time')).not.toBeNull()

  // Failed conversations can be ignored too, moving back to their day group.
  await act(async () => { rightClick(rowOf('对话 e')) })
  expect(menuItems().map(b => b.textContent)).toEqual(['忽略未完成', '重命名', '存档', '删除'])
  await act(async () => menuItems()[0].click())
  expect(host.querySelector('.history-group.needs')!.textContent).toBe('需要你处理1')
  expect(host.querySelector('.history-group.earlier')!.textContent).toBe('更早2')

  // Live approval rows cannot be ignored while waiting on a decision.
  await act(async () => { rightClick(rowOf('对话 a')) })
  expect(menuItems().map(b => b.textContent)).toEqual(['重命名', '存档', '删除'])

  // Dismissal persists across remounts.
  await act(async () => root.unmount())
  root = createRoot(host)
  await render(list([ask('a')]))
  expect(host.querySelector('.history-group.needs')!.textContent).toBe('需要你处理1')
  expect(host.querySelector('.history-group.today')!.textContent).toBe('今天2')

  // Right-clicking an ignored row offers restoring it back to the pinned group.
  await act(async () => { rightClick(rowOf('对话 c')) })
  expect(menuItems().map(b => b.textContent)).toEqual(['恢复处理提醒', '重命名', '存档', '删除'])
  await act(async () => menuItems()[0].click())
  expect(host.querySelector('.history-group.needs')!.textContent).toBe('需要你处理2')
  expect(rowOf('对话 c').querySelector('.need-chip')!.textContent).toBe('待合并')

  // A new unmerged turn on an already-ignored conversation automatically returns it to 需要你处理.
  const updated = conversations.map(turns => turns[0].id === 'e'
    ? [...turns, { ...turns[0], id: 'e-2', status: 'review' as const, createdAt: today }]
    : turns)
  await render(<ConversationList conversations={updated} repo="C:/p" approvals={[ask('a')]} onOpen={vi.fn()} onDeleted={vi.fn()}/>)
  expect(host.querySelector('.history-group.needs')!.textContent).toBe('需要你处理3')
  expect(rowOf('对话 e').querySelector('.need-chip')!.textContent).toBe('待合并')

  // Ignoring a failed job, then resuming that same job (retrySubtask) and failing again must resurface it.
  await act(async () => { rightClick(rowOf('对话 e')) })
  await act(async () => menuItems()[0].click())
  expect(host.querySelector('.history-group.needs')!.textContent).toBe('需要你处理2')

  const resumed = updated.map(turns => turns[0].id === 'e'
    ? [turns[0], { ...turns[1], status: 'running' as const, finishedAt: undefined }]
    : turns)
  await render(<ConversationList conversations={resumed} repo="C:/p" approvals={[ask('a')]} onOpen={vi.fn()} onDeleted={vi.fn()}/>)
  const failedAgain = updated.map(turns => turns[0].id === 'e'
    ? [turns[0], { ...turns[1], status: 'failed' as const, finishedAt: today + 1000 }]
    : turns)
  await render(<ConversationList conversations={failedAgain} repo="C:/p" approvals={[ask('a')]} onOpen={vi.fn()} onDeleted={vi.fn()}/>)
  expect(host.querySelector('.history-group.needs')!.textContent).toBe('需要你处理3')
  expect(rowOf('对话 e').querySelector('.need-chip')!.textContent).toBe('未完成')
})

it('opens the last chat menu upward without extending the history scrollport', async () => {
  const bounds = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.classList.contains('history-nav')) return new DOMRect(0, 100, 280, 300)
    if (this.classList.contains('task-row')) {
      const title = this.querySelector('.task-title')?.textContent
      return new DOMRect(0, title === '对话 d' ? 358 : 150, 280, 34)
    }
    return new DOMRect()
  })
  const height = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(152)
  try {
    await render(<div className="history-nav">{list()}</div>)
    const open = async (id: string) => {
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="更多操作：对话 ' + id + '"]')!.click())
      return host.querySelector<HTMLElement>('.task-menu')!
    }
    expect((await open('a')).style.top).toBe('36px')
    const menu = await open('d')
    expect(menu.style.top).toBe('-154px')
    expect(menu.textContent).toContain('存档')
    expect(menu.textContent).toContain('删除')
    await act(async () => host.querySelector('.history-nav')!.dispatchEvent(new Event('scroll')))
    expect(host.querySelector('.task-menu')).toBeNull()
  } finally {
    bounds.mockRestore()
    height.mockRestore()
  }
})

it('caps the menu to the scrollport when neither side has room for the actions', async () => {
  const bounds = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.classList.contains('history-nav')) return new DOMRect(0, 100, 280, 64)
    if (this.classList.contains('task-row')) return new DOMRect(0, 116, 280, 34)
    return new DOMRect()
  })
  const height = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(152)
  try {
    await render(<div className="history-nav">{list()}</div>)
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="更多操作：对话 d"]')!.click())
    const menu = host.querySelector<HTMLElement>('.task-menu')!
    expect(menu.style.top).toBe('-12px')
    expect(menu.style.maxHeight).toBe('56px')
    expect(menu.querySelectorAll('[role="menuitem"]')).toHaveLength(3)
  } finally {
    bounds.mockRestore()
    height.mockRestore()
  }
})

it('searches reply text after typing settles, keeping local hits and ignoring stale responses', async () => {
  vi.useFakeTimers()
  try {
    const result = new Map<string, (ids: string[]) => void>()
    const searchJobs = vi.fn((q: string) => new Promise<string[]>(resolve => result.set(q, resolve)))
    vi.stubGlobal('baton', { searchJobs })
    const data = [row('a', { title: 'Local title', prompt: 'a summary' }), row('b', { title: 'Remote result', prompt: 'other summary' })]
    await render(<ConversationList conversations={data} repo="C:/p" onOpen={vi.fn()} onDeleted={vi.fn()}/>)
    const input = host.querySelector<HTMLInputElement>('[aria-label="搜索对话"]')!
    const type = (q: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, q)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(150) })
    await type('local')
    expect(titles()).toEqual(['Local title'])
    await type('reply')
    expect(searchJobs).not.toHaveBeenCalled()
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在搜索对话…')
    await flush()
    expect(searchJobs).toHaveBeenCalledExactlyOnceWith('reply')
    await type('other phrase')
    await flush()
    await act(async () => { result.get('reply')!(['b']) })
    expect(titles()).toEqual([])
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在搜索对话…')
    await act(async () => { result.get('other phrase')!(['b']) })
    expect(titles()).toEqual(['Remote result'])
    await type('no match')
    await flush()
    await act(async () => { result.get('no match')!([]) })
    expect(host.querySelector('[role="status"]')?.textContent).toBe('没有找到匹配的对话。')
  } finally { vi.useRealTimers() }
})

it('focuses the first enabled action, works via Shift+F10, and restores focus on non-IME Escape', async () => {
  await render(list())
  const row = host.querySelector<HTMLButtonElement>('.task-item[title^="b ·"]')!
  const more = row.parentElement!.querySelector<HTMLButtonElement>('.task-more')!
  const key = (el: Element, value: string, extra: KeyboardEventInit = {}) =>
    act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra })) })
  await act(async () => { more.focus(); more.click() })
  expect(document.activeElement?.textContent).toBe('重命名')
  await key(document.activeElement!, 'ArrowDown')
  expect(document.activeElement?.textContent).toBe('重命名')
  await key(document.activeElement!, 'Escape', { isComposing: true })
  expect(host.querySelector('.task-menu')).not.toBeNull()
  await key(document.activeElement!, 'Escape')
  expect(host.querySelector('.task-menu')).toBeNull()
  expect(document.activeElement).toBe(more)
  await act(async () => row.focus())
  await key(row, 'F10', { shiftKey: true })
  expect(document.activeElement?.textContent).toBe('重命名')
  await key(document.activeElement!, 'Escape')
  expect(document.activeElement).toBe(more)
})

it('does not starve reply search or hide existing hits under continuous history updates', async () => {
  vi.useFakeTimers()
  try {
    const resolutions: Array<(ids: string[]) => void> = []
    const searchJobs = vi.fn(() => new Promise<string[]>(resolve => resolutions.push(resolve)))
    vi.stubGlobal('baton', { searchJobs })
    const data = [row('b', { title: 'Reply match', prompt: 'ordinary question' })]
    const show = (rows: HistoryRow[][] = data) =>
      render(<ConversationList conversations={[...rows]} repo="C:/p" onOpen={vi.fn()} onDeleted={vi.fn()}/>)
    await show()
    const input = host.querySelector<HTMLInputElement>('[aria-label="搜索对话"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'answer only')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(50) })
    for (let n = 0; n < 6; n++) { await tick(); await show() }
    expect(searchJobs).toHaveBeenCalledTimes(1)
    await act(async () => { resolutions[0](['b']) })
    expect(titles()).toEqual(['Reply match'])
    for (let n = 0; n < 6; n++) {
      await tick()
      await show()
      expect(titles()).toEqual(['Reply match'])
    }
    expect(searchJobs).toHaveBeenCalledTimes(2)
    await show([row('remaining')])
    expect(titles()).toEqual([])
    await act(async () => { resolutions[1](['b']) })
    expect(titles()).toEqual([])
    for (let n = 0; n < 3; n++) await tick()
    expect(searchJobs).toHaveBeenCalledTimes(3)
    await act(async () => { resolutions[2]([]) })
    expect(host.querySelector('[role="status"]')?.textContent).toBe('没有找到匹配的对话。')
  } finally { vi.useRealTimers() }
})

// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ApprovalRequest, BatonApi, JobInfo } from '../../shared/types'
import ApprovalBanner from './ApprovalBanner'
import ConversationPane from './ConversationPane'

const ref = { agent: 'codex', model: 'astra' }
const running: JobInfo = { id: 'j', title: '补测试', prompt: '补测试', mode: 'auto', leader: ref, status: 'running', repoPath: 'C:/work/shop',
  createdAt: 1, branch: 'baton/j', baseBranch: 'main', worktreePath: 'C:/wt/j', subtasks: [{ id: 'j-a', key: 'a', title: '补 parser 测试',
    prompt: '', type: 'test', difficulty: 2, acceptance: '', dependsOn: [], status: 'running', ladder: [ref], attempts: [{ n: 2, ref, startedAt: 1 }] }] }
const write: ApprovalRequest = { id: 'w1', jobId: 'j', taskId: 'j-a', subtaskId: 'j-a', attemptN: 2, ...ref, kind: 'file_write', toolName: 'Write',
  title: '编辑说明', detail: '- 甲\n+ 乙', path: 'README.md', cwd: 'C:/wt/j', similarKey: 'write', createdAt: 1 }
const check: ApprovalRequest = { ...write, id: 'c1', kind: 'host_check', toolName: 'host_check', title: '运行检查', path: undefined, detail: '',
  command: 'npm.cmd run test:unit' }
const read: ApprovalRequest = { ...write, id: 'r1', kind: 'file_read', title: '读取项目外文件', path: 'D:/notes.md', detail: '', similarKey: '' }
const elsewhere: ApprovalRequest = { ...write, id: 'x1', jobId: 'other' }

let host: HTMLDivElement, root: Root, api: Record<string, ReturnType<typeof vi.fn>>
beforeEach(() => {
  api = {
    resolveApproval: vi.fn<BatonApi['resolveApproval']>().mockResolvedValue(undefined),
    getEvents: vi.fn(async () => []), onTaskEvent: vi.fn(() => () => {}), getDiff: vi.fn(async () => []),
    cancel: vi.fn(async () => undefined)
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})
const render = (node: ReactNode) => act(async () => root.render(node))
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector)
const $$ = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)]
const key = async (el: Element, k: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })
  await act(async () => { el.dispatchEvent(event) })
  return event
}
const pane = (approvals: ApprovalRequest[]) => <ConversationPane turns={[running]} location={null} models={null} strategies={[]} workbenchTab={null}
  approvals={approvals} onWorkbenchTab={vi.fn()} onSent={vi.fn()} onJump={vi.fn()}/>
const card = (id: string) => $<HTMLElement>('[data-approval-id="' + id + '"]')!

it('answers each request inside the turn that raised it, and the strip counts this conversation\'s requests only', async () => {
  await render(pane([write, check, elsewhere]))
  expect($$('#turn-j .turn-response .approval-card').map(c => c.getAttribute('data-approval-id'))).toEqual(['w1', 'c1'])
  expect($('.chat-footer .approval-card, [data-approval-id="x1"]')).toBeNull()
  // The card follows the turn's live activity and says which task and attempt asked.
  const response = $('#turn-j .approval-queue')!.parentElement!
  expect([...response.children].findIndex(el => el.classList.contains('activity-list'))).toBeLessThan(
    [...response.children].findIndex(el => el.classList.contains('approval-queue')))
  expect(card('w1').querySelector('.approval-actor')!.textContent).toContain('补 parser 测试 · 第 2 次尝试')

  const jump = $<HTMLButtonElement>('.status-strip .strip-approvals')!
  expect(jump.textContent).toBe('2 项待授权· 查看')
  const scroll = vi.spyOn(card('w1'), 'scrollIntoView')
  await act(async () => jump.click())
  expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
  expect(document.activeElement).toBe(card('w1'))

  await render(pane([elsewhere]))
  expect($('.strip-approvals, .approval-card')).toBeNull()
})

it('takes Enter, A and Esc on the focused card, leaves the keys of its buttons and of other controls alone', async () => {
  const outer = vi.fn()
  await render(<div onKeyDown={outer}><ApprovalBanner requests={[write, check, read]} turns={[running]} models={null}/></div>)
  await act(async () => card('w1').focus())
  expect((await key(card('w1'), 'Enter')).defaultPrevented).toBe(true)
  expect(api.resolveApproval).toHaveBeenLastCalledWith('w1', 'allow_once')

  await act(async () => card('c1').focus())
  await key(card('c1'), 'a', { isComposing: true })
  await key(card('c1'), 'a', { ctrlKey: true })
  expect(api.resolveApproval).toHaveBeenCalledTimes(1)
  await key(card('c1'), 'A')
  expect(api.resolveApproval).toHaveBeenLastCalledWith('c1', 'allow_similar')

  // A read request offers no "same kind" choice, so A does nothing there; Esc denies and stops at the card.
  await act(async () => card('r1').focus())
  expect((await key(card('r1'), 'a')).defaultPrevented).toBe(false)
  expect(api.resolveApproval).toHaveBeenCalledTimes(2)
  const esc = await key(card('r1'), 'Escape')
  expect(esc.defaultPrevented).toBe(true)
  expect(api.resolveApproval).toHaveBeenLastCalledWith('r1', 'deny')
  expect(outer.mock.calls.filter(([e]) => e.key === 'Escape')).toHaveLength(0)

  // Enter on one of the card's own buttons is that button's, not the card's.
  await render(<ApprovalBanner key="again" requests={[write]} turns={[running]} models={null}/>)
  api.resolveApproval.mockClear()
  const deny = [...card('w1').querySelectorAll('button')].find(b => b.textContent === '拒绝')!
  expect((await key(deny, 'Enter')).defaultPrevented).toBe(false)
  expect(api.resolveApproval).not.toHaveBeenCalled()
  // The hint beside the buttons names the keys; screen readers get them from the card instead.
  expect(card('w1').getAttribute('aria-keyshortcuts')).toBe('Enter A Escape')
  expect($('.approval-keys')!.getAttribute('aria-hidden')).toBe('true')
})

it('focuses a request that arrives later, but never one already there or while the person is typing', async () => {
  const input = document.body.appendChild(document.createElement('textarea'))
  try {
    await render(<ApprovalBanner requests={[write]} turns={[running]} models={null}/>)
    expect(document.activeElement).not.toBe(card('w1'))
    await render(<ApprovalBanner requests={[write, check]} turns={[running]} models={null}/>)
    expect(document.activeElement).toBe(card('c1'))

    input.focus()
    await render(<ApprovalBanner requests={[write, check, read]} turns={[running]} models={null}/>)
    expect(document.activeElement).toBe(input)
  } finally { input.remove() }
})

it('leaves a one-line record of each decision made here once the request is gone', async () => {
  await render(<ApprovalBanner requests={[write, check]} turns={[running]} models={null}/>)
  await act(async () => [...card('w1').querySelectorAll('button')].find(b => b.textContent === '允许一次')!.click())
  await act(async () => [...card('c1').querySelectorAll('button')].find(b => b.textContent === '拒绝')!.click())
  // Still listed until the main process drops them.
  expect($$('.approval-done')).toHaveLength(0)
  await render(<ApprovalBanner requests={[]} turns={[running]} models={null}/>)
  expect($$('.approval-done').map(p => [p.textContent, p.classList.contains('deny')])).toEqual([['已允许一次 · 编辑说明', false], ['已拒绝 · 运行检查', true]])

  // A failed answer keeps the card and says why.
  api.resolveApproval.mockRejectedValueOnce(new Error('请求已过期'))
  await render(<ApprovalBanner key="fail" requests={[write]} turns={[running]} models={null}/>)
  await act(async () => [...card('w1').querySelectorAll('button')].find(b => b.textContent === '允许一次')!.click())
  expect(card('w1').querySelector('[role="alert"]')!.textContent).toBe('请求已过期')
  expect($('.approval-done')).toBeNull()
})

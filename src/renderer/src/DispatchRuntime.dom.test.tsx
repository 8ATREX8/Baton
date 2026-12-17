// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, ModelRef, Strategy, SubtaskInfo } from '../../shared/types'
import ConversationPane from './ConversationPane'
import { showsPlanBar } from './PlanBar'
import { TaskTree } from './TaskTree'
import type { WorkbenchTab } from './Workbench'
import { dispatchMemberSlots, memberSlotMap, memberStyle } from './memberIdentity'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra' }, luna = { agent: 'codex', model: 'luna' }, sol = { agent: 'claude', model: 'sol' }
const models: Models = {
  codex: [{ id: 'astra', label: 'Astra', tier: 'strong' }, { id: 'luna', label: 'Luna', tier: 'cheap' }],
  claude: [{ id: 'sol', label: 'Sol', tier: 'strong' }]
}
const ladders = { easy: [luna], medium: [luna], hard: [astra], design: [astra] }
const balanced = { id: 'balanced', name: '均衡', description: '', planner: astra, reviewer: astra, ladders } as unknown as Strategy

const task = (key: string, title: string, over: Partial<SubtaskInfo> = {}): SubtaskInfo => ({ key, id: 'job-' + key, title, prompt: '', type: 'feature',
  difficulty: 2, acceptance: '', dependsOn: [], status: 'waiting', ladder: [luna], attempts: [], ...over })
const ran = (ref: ModelRef, over: Partial<SubtaskInfo['attempts'][number]> = {}) => ({ n: 1, ref, startedAt: Date.now() - 65_000, ...over })
const round = (over: Partial<JobInfo> = {}): JobInfo => ({ id: 'job', title: '重构权限', prompt: '重构权限', mode: 'auto', repoPath: 'C:/work/shop',
  baseBranch: 'main', branch: '', worktreePath: '', status: 'running', createdAt: 1, startedAt: Date.now() - 120_000, leader: astra, planRef: astra,
  permissionMode: 'auto', subtasks: [], ...over })

/** Three passed, one failed whose dependent still waits, and one running: the tree folds the four finished ones. */
const busy = () => round({ subtasks: [
  task('a', '梳理接口', { status: 'passed', attempts: [ran(luna, { finishedAt: Date.now() - 60_000, result: 'passed' })] }),
  task('b', '修改路由', { status: 'failed', stopReason: '路由表冲突', attempts: [ran(luna, { finishedAt: Date.now() - 50_000, result: 'failed' })] }),
  task('c', '补文档', { status: 'passed', type: 'docs', attempts: [ran(luna, { finishedAt: Date.now() - 40_000, result: 'passed' })] }),
  task('d', '补测试', { status: 'passed', attempts: [ran(luna, { finishedAt: Date.now() - 30_000, result: 'passed' })] }),
  task('e', '重构权限校验', { status: 'running', ladder: [luna, astra], attempts: [
    ran(luna, { finishedAt: Date.now() - 20_000, result: 'failed', feedback: '漏了管理员' }), ran(astra, { n: 2, startedAt: Date.now() - 10_000 })] }),
  task('f', '接入新路由', { dependsOn: ['b', 'e'] })
] })

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root
beforeEach(() => {
  api = {
    cancel: vi.fn<BatonApi['cancel']>().mockResolvedValue(undefined),
    getArcAgi2: vi.fn().mockRejectedValue(Error('offline')), getOctathlon: vi.fn<BatonApi['getOctathlon']>().mockRejectedValue(Error('offline')),
    getEvents: vi.fn<BatonApi['getEvents']>().mockResolvedValue([]),
    onTaskEvent: vi.fn<BatonApi['onTaskEvent']>().mockReturnValue(() => {}),
    getDiff: vi.fn<BatonApi['getDiff']>().mockResolvedValue([]),
    listRepoFiles: vi.fn<BatonApi['listRepoFiles']>().mockResolvedValue({ files: [], truncated: false })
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
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click() })
const byText = (text: string, scope: ParentNode = host) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === text || b.getAttribute('aria-label') === text)
const row = (id: string) => host.querySelector<HTMLElement>(`.tt [data-subtask-id="job-${id}"]`)
const planBar = () => host.querySelector('section[aria-label="派单进度"]')

/** The conversation with its panel switch held in state, the way App holds it. */
function Pane({ turns, onTab }: { turns: JobInfo[]; onTab?: (tab: WorkbenchTab | null) => void }) {
  const [tab, setTab] = useState<WorkbenchTab | null>(null)
  return <ConversationPane turns={turns} location={null} models={models} strategies={[balanced]} workbenchTab={tab}
    onWorkbenchTab={next => { onTab?.(next); setTab(next) }} onSent={vi.fn()} onJump={vi.fn()}/>
}
const tree = (job: JobInfo, onInspect = vi.fn()) =>
  <TaskTree job={job} turns={[job]} models={models} onInspect={onInspect} onJump={vi.fn()}/>

it('shows the plan bar only while a dispatch round with subtasks runs', async () => {
  const idle = round({ status: 'review', finishedAt: Date.now(), subtasks: busy().subtasks })
  const chat = round({ mode: 'manual', manual: astra, manualChat: true, chatPermissionApplied: true, subtasks: busy().subtasks })
  const talk = round({ mode: 'consensus', subtasks: busy().subtasks })
  const planning = round({ status: 'planning', subtasks: [] })
  // A discussion never dispatches subtasks; its page needs providers this harness leaves out, so ask the rule directly.
  expect(showsPlanBar(talk)).toBe(false)
  expect(showsPlanBar(busy())).toBe(true)
  for (const job of [idle, chat, planning]) {
    await render(<Pane key={job.mode + job.status} turns={[job]}/>)
    expect(planBar(), job.mode + ' ' + job.status).toBeNull()
  }
  await render(<Pane key="live" turns={[busy()]}/>)
  const bar = planBar()!
  // Under the /btw card's place, over the composer.
  expect(bar.parentElement!.classList.contains('chat-footer')).toBe(true)
  const box = host.querySelector('textarea[aria-label="继续对话"]')!
  expect(bar.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  const toggle = bar.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(toggle.textContent).toContain('派单进度 3/6')
  expect(toggle.textContent).toContain('正在执行「重构权限校验」')
  expect(bar.querySelector('.plan-bar-meter i.ok')).not.toBeNull()
  expect(bar.querySelector('ol')).toBeNull()
})

it('sums up parallel work, opens to a checklist, and focuses a picked subtask on the 进度 page', async () => {
  const job = busy()
  job.subtasks[0] = { ...job.subtasks[0], status: 'running', attempts: [ran(luna)] }
  job.subtasks[2] = { ...job.subtasks[2], status: 'verifying', attempts: [ran(luna)] }
  job.subtasks.push(task('g', '更新变更记录', { type: 'docs', status: 'passed', attempts: [ran(luna, { finishedAt: Date.now(), result: 'passed' })] }))
  const onTab = vi.fn()
  await render(<Pane turns={[job]} onTab={onTab}/>)
  const toggle = planBar()!.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  expect(toggle.textContent).toContain('派单进度 2/7')
  expect(toggle.textContent).toContain('2 项并行执行中 · 1 项待验收')

  await click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  const items = [...planBar()!.querySelectorAll<HTMLButtonElement>('ol[aria-label="子任务清单"] button')]
  expect(items.map(i => i.querySelector('.tt-num')!.textContent)).toEqual(['#1', '#2', '#3', '#4', '#5', '#6', '#7'])
  expect(items[4].textContent).toContain('重构权限校验')
  expect(items[4].textContent).toContain('执行中')
  expect(items[4].querySelector('.member-chip')!.textContent).toContain('Astra')
  expect(items[4].querySelector('.tt-time.live')).not.toBeNull()
  // The same model keeps the same colour; a different one gets its own.
  expect(items[0].getAttribute('style')).toBe(items[1].getAttribute('style'))
  expect(items[4].getAttribute('style')).not.toBe(items[0].getAttribute('style'))

  // 打开进度面板 opens the panel on its 进度 page.
  await click(byText('打开进度面板'))
  expect(onTab).toHaveBeenLastCalledWith('tasks')
  expect(host.querySelector('#conversation-workbench')).not.toBeNull()

  // #4 has finished while others run, so it starts folded away: picking it unfolds, opens and highlights it.
  expect(host.querySelector('.tt-fold-row')).not.toBeNull()
  expect(row('d')).toBeNull()
  await click(items[3])
  expect(row('d')!.getAttribute('aria-expanded')).toBe('true')
  expect(row('d')!.hasAttribute('data-focused')).toBe(true)
  expect(document.activeElement).toBe(row('d'))
  expect(host.querySelector('.tt-fold-row')).toBeNull()
})

it('jumps from a waiting subtask to its unfinished prerequisite, unfolding it first, with no button inside a button', async () => {
  await render(tree(busy()))
  // The old meta line stays; the jumps sit beside the row, not inside it.
  expect(row('f')!.textContent).toContain('依赖 修改路由、重构权限校验')
  expect(host.querySelectorAll('button button')).toHaveLength(0)
  const jumps = [...host.querySelectorAll('[role=group][aria-label="等待前置任务"] button')]
  expect(jumps.map(b => b.textContent)).toEqual(['等待前置 #2 修改路由', '等待前置 #5 重构权限校验'])
  expect(jumps[0].closest('.tt-row')).toBeNull()

  expect(host.textContent).toContain('已结束 4 项')
  expect(row('b')).toBeNull()
  await click(jumps[0])
  expect(host.textContent).not.toContain('已结束 4 项')
  expect(row('b')!.getAttribute('aria-expanded')).toBe('true')
  expect(row('b')!.hasAttribute('data-focused')).toBe(true)
  expect(document.activeElement).toBe(row('b'))
  expect(row('b')!.closest('li')!.querySelector('.tt-detail')!.textContent).toContain('停止原因：路由表冲突')
})

it('marks a blocked subtask with the prerequisite that failed', async () => {
  const job = round({ status: 'review', finishedAt: Date.now(), subtasks: [
    task('a', '修改路由', { status: 'failed', attempts: [ran(luna, { finishedAt: Date.now(), result: 'failed' })] }),
    task('b', '接入新路由', { status: 'blocked', dependsOn: ['a'] })
  ] })
  await render(tree(job))
  const jump = host.querySelector<HTMLButtonElement>('[aria-label="前置失败任务"] button')!
  expect(jump.textContent).toBe('前置失败 #1 修改路由')
  expect(jump.className).toContain('bad')
  await click(jump)
  expect(row('a')!.getAttribute('aria-expanded')).toBe('true')
  expect(host.querySelectorAll('button button')).toHaveLength(0)
})

it('switches between the tree and the parallel board, and remembers the choice', async () => {
  const onInspect = vi.fn()
  await render(tree(busy(), onInspect))
  const seg = host.querySelector('[role=group][aria-label="进度视图"]')!
  expect(byText('树状', seg)!.getAttribute('aria-pressed')).toBe('true')
  expect(host.querySelector('[role=region][aria-label="并行执行看板"]')).toBeNull()

  await click(byText('并行看板', seg))
  expect(localStorage.getItem('baton.tasks.view')).toBe('board')
  const board = host.querySelector('[role=region][aria-label="并行执行看板"]')!
  expect(board).not.toBeNull()
  expect(host.querySelector('.tt-tree')).toBeNull()
  // Nothing folds on the board; working cards come first, then waiting ones, then the finished, each in plan order.
  const cards = [...board.querySelectorAll<HTMLElement>('.tt-card')]
  expect(cards.map(c => c.querySelector('.tt-num')!.textContent)).toEqual(['#5', '#6', '#1', '#2', '#3', '#4'])
  const working = cards[0]
  expect(working.querySelector('.tt-live')).not.toBeNull()
  expect(working.getAttribute('style')).toContain('--member-color: var(--member-1)')
  expect(working.querySelector('.wb-owner.member')).not.toBeNull()
  expect(working.querySelector('.tt-choice')!.textContent).toContain('第 2 次')
  expect(cards[1].querySelectorAll('.tt-blocker')).toHaveLength(2)
  expect(cards[3].querySelector('.tt-card-outcome')!.textContent).toBe('路由表冲突')
  expect(board.querySelector('.tt-row.lead')).not.toBeNull()
  // Docs and features that ran offer their changes; nothing that has not run does.
  expect(cards[1].textContent).not.toContain('查看改动')
  await click(byText('查看改动：#5 重构权限校验', working))
  expect(onInspect).toHaveBeenCalledWith('job-e')

  // 详情 opens the activity and every attempt inline, each model with its own colour dot.
  const detail = byText('详情：#5 重构权限校验', working)!
  await click(detail)
  expect(detail.getAttribute('aria-expanded')).toBe('true')
  const dots = [...working.querySelectorAll('.tt-detail .tt-attempts .member-dot')].map(d => d.getAttribute('style'))
  expect(dots).toHaveLength(2)
  expect(dots[0]).not.toBe(dots[1])
  expect(working.querySelector('.tt-detail .tt-link')).toBeNull()

  // A new page opens on the board again.
  await act(async () => root.unmount())
  root = createRoot(host)
  await render(tree(busy()))
  expect(host.querySelector('[role=region][aria-label="并行执行看板"]')).not.toBeNull()
  await click(byText('树状'))
  expect(localStorage.getItem('baton.tasks.view')).toBe('tree')
  expect(host.querySelector('.tt-tree')).not.toBeNull()
})

it('offers no view switch for a single subtask, and keeps the tree there even when the board was chosen', async () => {
  localStorage.setItem('baton.tasks.view', 'board')
  await render(tree(round({ subtasks: [task('a', '唯一任务', { status: 'running', attempts: [ran(luna)] })] })))
  expect(host.querySelector('[aria-label="进度视图"]')).toBeNull()
  expect(host.querySelector('.tt-tree')).not.toBeNull()
  expect(row('a')!.className).toContain('member')
})

it('gives each model one colour slot, in order of first appearance, wrapping after six', () => {
  const refs = ['a', 'b', 'a', 'c', 'd', 'e', 'f', 'g'].map(model => ({ agent: 'codex', model }))
  const slots = memberSlotMap([undefined, ...refs])
  expect([...slots.values()]).toEqual([1, 2, 3, 4, 5, 6, 1])
  expect(slots.get('codex\0a')).toBe(1)
  expect(slots.get('codex\0g')).toBe(1)
  // Same model name under another agent is another member.
  expect(memberSlotMap([astra, { agent: 'claude', model: 'astra' }]).size).toBe(2)
  expect(memberSlotMap([astra, astra, luna])).toEqual(memberSlotMap([astra, luna, astra]))

  // A round: planner first, then each subtask's executor in plan order, then models only seen in earlier attempts.
  const job = busy()
  job.subtasks.push(task('g', '复核', { ladder: [sol] }))
  const round1 = dispatchMemberSlots(job)
  expect([...round1.entries()]).toEqual([['codex\0astra', 1], ['codex\0luna', 2], ['claude\0sol', 3]])
  expect(dispatchMemberSlots({ ...job, planRef: undefined }).get('codex\0astra')).toBe(1)
  expect(memberStyle(3)).toEqual({ '--member-color': 'var(--member-3)', '--member-bg': 'var(--member-3-soft)' })
  expect(memberStyle(undefined)).toBeUndefined()
})

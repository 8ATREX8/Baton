// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, SubtaskInfo, TaskEvent } from '../../shared/types'
import { ActivityFeed } from './activity'
import JobView, { RunRecords, defaultStream } from './JobView'
import { LogBox, LogView } from './views'
import { LiveLine } from './TaskTree'
import { summarizeStream } from '../../shared/streamSummary'

const tool = (taskId: string, i: number): TaskEvent => ({ taskId, ts: i, event: { kind: 'tool', name: 'Read', detail: 'file-' + i + '.txt' } })
const ref = { agent: 'codex', model: 'example' }
const sub = (id: string, status: SubtaskInfo['status'], title: string): SubtaskInfo => ({ key: id, id, title, prompt: '', type: 'simple_edit',
  difficulty: 2, acceptance: '', dependsOn: [], status, ladder: [ref], attempts: [{ n: 1, ref, startedAt: 1, result: status === 'passed' ? 'passed' : 'failed' }] })
const job: JobInfo = { id: 'job', title: '', prompt: '', mode: 'auto', repoPath: 'C:/work/shop', baseBranch: 'main', branch: 'b',
  worktreePath: '', status: 'failed', createdAt: 1, subtasks: [sub('backend', 'passed', '后端'), sub('notes', 'failed', '交接日志')] }

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

async function mount(node: React.ReactNode, events: Record<string, TaskEvent[]>, summary = false) {
  const api = {
    ...(summary && { getStreamSummary:vi.fn(async (id:string) => summarizeStream(events[id] ?? [])) }),
    getEvents: vi.fn(async (id: string) => events[id] ?? []),
    onTaskEvent: vi.fn(() => () => {}),
    openRunReport: vi.fn(async () => {})
  } satisfies Partial<BatonApi>
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  await act(async () => createRoot(host).render(node))
  await act(async () => {})
  return { host, api }
}

it('opens a long activity feed in place instead of pointing elsewhere for the full record', async () => {
  const { host } = await mount(<ActivityFeed id="notes"/>, { notes: Array.from({ length: 12 }, (_, i) => tool('notes', i)) })
  const items = () => host.querySelectorAll('.activity-step').length
  expect(items()).toBe(4)
  expect(host.textContent).toContain('已记录 12 条活动，显示最近 4 条')
  expect(host.textContent).not.toContain('运行详情')
  const toggle = host.querySelector<HTMLButtonElement>('.activity-more-toggle')!
  await act(async () => toggle.click())
  expect(items()).toBe(12)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(host.querySelector('ol.activity-all')).not.toBeNull()
  await act(async () => toggle.click())
  expect(items()).toBe(4)
})

it('hides the expand control when the whole record already fits, and offers it once the cap hides some', async () => {
  const { host } = await mount(<LogBox><div className="log"><div>一条</div></div></LogBox>, {})
  expect(host.querySelector('.log-box-toggle')).toBeNull()

  const log = host.querySelector<HTMLElement>('.log')!
  Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 900 })
  Object.defineProperty(log, 'clientHeight', { configurable: true, value: 340 })
  await act(async () => { log.appendChild(document.createElement('div')) })
  await act(async () => {})
  const toggle = host.querySelector<HTMLButtonElement>('.log-box-toggle')
  expect(toggle?.textContent).toBe('展开全部记录')
  await act(async () => toggle!.click())
  expect(host.querySelector('.log-box')!.classList.contains('tall')).toBe(true)
  expect(host.querySelector('.log-box-toggle')!.textContent).toBe('收起记录')
})

it('opens 运行详情 on the failed task, with each record labelled by state and size', async () => {
  expect(defaultStream(job)).toBe('notes')
  expect(defaultStream({ ...job, status: 'running', subtasks: [sub('backend', 'running', '后端'), job.subtasks[1]] })).toBe('backend')
  expect(defaultStream({ ...job, status: 'review', subtasks: [job.subtasks[0]] })).toBe('job')

  const events = { job: [tool('job', 0)], backend: [tool('backend', 0), tool('backend', 1)], notes: Array.from({ length: 7 }, (_, i) => tool('notes', i)) }
  const { host } = await mount(<RunRecords job={job} models={null} strategies={[]}/>, events)
  const select = host.querySelector<HTMLSelectElement>('.stream-select select')!
  expect(select.value).toBe('notes')
  expect([...select.options].map(o => o.textContent)).toEqual(['主导规划与汇总（1 条）', '通过 · 后端（2 条）', '失败 · 交接日志（7 条）'])
  expect(host.querySelectorAll('.log .ev.tool')).toHaveLength(7)
})

it('reads only summaries for completed work, counts and latest lines until the user opens the full record', async () => {
  const events: Record<string,TaskEvent[]> = {
    backend:[{taskId:'backend',ts:1,event:{kind:'text',text:'已交付功能'}},{taskId:'backend',ts:2,event:{kind:'phase',text:'✓ 通过'}}],
    notes:Array.from({length:200},(_,i) => tool('notes',i))
  }
  const records = document.createElement('div')
  const onShowRecords = vi.fn()
  const { host, api } = await mount(<><JobView job={job} models={null} strategies={[]} onInspectTask={() => {}} onShowRecords={onShowRecords}/>
    <LiveLine id="notes"/></>,events,true)
  expect(host.textContent).toContain('已交付功能')
  expect(host.querySelector('.tt-live')?.textContent).toContain('file-199.txt')
  expect(api.getEvents).not.toHaveBeenCalled()
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click())
  const details = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === '运行详情')!
  await act(async () => details.click())
  expect(onShowRecords).toHaveBeenCalledOnce()
  expect(api.getEvents).not.toHaveBeenCalled()
  // The 记录 page is where the full record is read.
  host.appendChild(records)
  await act(async () => createRoot(records).render(<RunRecords job={job} models={null} strategies={[]}/>))
  expect(host.querySelector('.stream-select')?.textContent).toContain('通过 · 后端（2 条）')
  expect(api.getEvents.mock.calls).toEqual([['notes']])
  expect([...host.querySelectorAll('.log .ev.tool .mono')].map(e => e.textContent))
    .toEqual(events.notes.map((_,i) => 'file-' + i + '.txt'))
})

it('observes only the viewport and one content wrapper when opening a long log', async () => {
  const observe = vi.fn()
  vi.stubGlobal('ResizeObserver', class { observe = observe; disconnect() {} })
  const rows = Array.from({length:500},(_,i) => tool('notes',i))
  const { host } = await mount(<LogBox><LogView events={rows} running={false}/></LogBox>,{})
  expect(host.querySelectorAll('.ev.tool')).toHaveLength(500)
  expect(observe.mock.calls.map(([node]) => node.className)).toEqual(['log','log-content'])
})

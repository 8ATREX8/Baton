// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, SubtaskInfo } from '../../shared/types'
import JobView, { RunRecords } from './JobView'
import { TaskTree } from './TaskTree'

const astra = { agent: 'codex', model: 'astra' }, sol = { agent: 'codex', model: 'sol' }
const feedback = '已核实交接日志位于指定目录，正文覆盖所需内容。验收标准 3 未满足：默认 npm.cmd test 因 spawn EPERM 未执行用例，请在允许 Node 启动子进程的环境重跑并写回日志。'
const notes: SubtaskInfo = { key: 'notes', id: 'notes', title: '编写交接日志', prompt: '写一份交接日志', type: 'docs', difficulty: 2,
  acceptance: '日志记录全量测试结果', dependsOn: [], status: 'failed', ladder: [astra, sol], attempts: [
    { n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'failed', failureCode: 'review-rejected', feedback,
      reviews: [{ ref: sol, pass: false, feedback }] }
  ] }
const job: JobInfo = { id: 'job', title: '', prompt: '', mode: 'auto', repoPath: 'C:/work/shop', baseBranch: 'main', branch: 'b',
  worktreePath: 'w', status: 'failed', createdAt: 1, subtasks: [notes] }

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

async function mount(node: React.ReactNode) {
  vi.stubGlobal('baton', { getEvents: vi.fn(async () => []), onTaskEvent: vi.fn(() => () => {}), getDiff: vi.fn(async () => []) } satisfies Partial<BatonApi>)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  await act(async () => createRoot(host).render(node))
  await act(async () => {})
  return host
}

it('shows a failed subtask as a headline and two lines of feedback, with the rest one click away', async () => {
  const host = await mount(<JobView job={job} models={null} strategies={[]} onInspectTask={() => {}}/>)
  const box = host.querySelector('.turn-failure.compact')!
  expect(box.querySelector('.turn-failure-head')!.textContent).toBe('编写交接日志（共尝试 1 次）· 第 1 次验收未通过，代码已提交到本次尝试')
  const detail = box.querySelector('.turn-failure-detail')!
  expect(detail.textContent).toBe(feedback)
  expect(detail.classList.contains('open')).toBe(false)
  const more = box.querySelector<HTMLButtonElement>('.turn-failure-more')!
  await act(async () => more.click())
  expect(detail.classList.contains('open')).toBe(true)
  expect(more.textContent).toBe('收起')
})

it('opens the panel\'s task page from the checklist instead of a second board inside the turn', async () => {
  const onShowTasks = vi.fn()
  const host = await mount(<JobView job={job} models={null} strategies={[]} onInspectTask={() => {}} onShowTasks={onShowTasks}/>)
  const button = host.querySelector<HTMLButtonElement>('.task-checklist .task-checklist-more')!
  expect(button.textContent).toBe('在进度页查看')
  expect(button.hasAttribute('aria-expanded')).toBe(false)
  await act(async () => button.click())
  expect(onShowTasks).toHaveBeenCalledOnce()
  expect(host.querySelector('.tt-filters, .task-board, .panel')).toBeNull()
  // The same page is also one entry in the turn's 「⋯」 menu.
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click())
  const entry = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent?.startsWith('在进度页查看子任务'))!
  await act(async () => entry.click())
  expect(onShowTasks).toHaveBeenCalledTimes(2)
})

it('lists every attempt with its reviewers, and the brief, when a task opens in the workbench', async () => {
  const host = await mount(<TaskTree job={job} turns={[job]} models={null} onInspect={() => {}} onJump={() => {}}/>)
  await act(async () => host.querySelector<HTMLButtonElement>('.tt-row[data-subtask-id="notes"]')!.click())
  const attempts = host.querySelectorAll('.tt-attempts li')
  expect(attempts).toHaveLength(1)
  expect(attempts[0].querySelector('.tt-attempt-head')!.textContent).toContain('✗ 第 1 次')
  expect(attempts[0].querySelector('.tt-review.bad')!.textContent).toContain(feedback)
  const brief = [...host.querySelectorAll('.tt-more')].find(d => d.querySelector('summary')!.textContent === '任务说明与验收标准')!
  expect(brief.textContent).toContain('写一份交接日志')
  expect(brief.textContent).toContain('日志记录全量测试结果')
})


it('labels historical lower-tier takeovers without an upgrade arrow, explains skipped attempts and the eligible ladder', async () => {
  const luna = { agent:'codex', model:'luna' }
  const sub:SubtaskInfo = {...notes, capability:'system', ladder:[astra,sol,luna],routing:{source:'benchmark',samples:2},
    stopReason:'已用完合格阶梯',attempts:[
      {...notes.attempts[0],failureCode:'check-failed',reviews:undefined,feedback:'ASSERT-SETUP'},
      {n:2,startedAt:2,ref:sol,result:'skipped',cause:'quota',feedback:'连接额度已用完'},
      {n:3,startedAt:3,ref:luna,result:'failed',cause:'quality',failureCode:'no-changes'}]}
  const history = {...job,subtasks:[sub]}
  const models = {codex:[{id:'astra',label:'Astra',tier:'strong' as const},{id:'luna',label:'Luna',tier:'cheap' as const}]}
  const host = await mount(<><TaskTree job={history} turns={[history]} models={models} onInspect={() => {}} onJump={() => {}}/>
    <JobView job={history} models={models} strategies={[]} onInspectTask={() => {}}/></>)
  const row = host.querySelector<HTMLButtonElement>('.tt-row[data-subtask-id="notes"]')!
  expect(row.textContent).toContain('降档备用')
  expect(row.textContent).not.toContain('↑')
  await act(async () => row.click())
  const attempts = host.querySelector('.tt-attempts')!
  for (const label of ['宿主检查失败','ASSERT-SETUP','跳过','连接额度已用完','降档备用','选人依据','第 1 次宿主检查未过']) {
    expect(attempts.textContent).toContain(label)
  }
  expect(host.querySelector('.turn-routing')).toBeNull()
  const records = host.appendChild(document.createElement('div'))
  await act(async () => createRoot(records).render(<RunRecords job={history} models={models} strategies={[]}/>))
  const panel = host.querySelector('.turn-routing')!
  expect(panel.querySelectorAll('.turn-rungs li')).toHaveLength(3)
  for (const label of ['合格阶梯','系统架构与实现','本地有效样本：2','降档备用','已用完合格阶梯']) expect(panel.textContent).toContain(label)
})

// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { JobInfo, SubtaskInfo, TaskEvent } from '../../shared/types'
import { setDisplayLocale } from '../../shared/locale'
import { StreamSummaryBuilder, type StreamSummary } from '../../shared/streamSummary'
import JobView from './JobView'
import ConsensusView from './ConsensusView'
import ManualChatReply from './ManualChatReply'
import Markdown from './Markdown'
import { ActivityFold } from './TurnBlocks'
import GoalBar from './GoalBar'
import { AvailabilityContext } from './AvailabilityBar'

const astra = { agent: 'codex', model: 'astra' }, sonnet = { agent: 'claude', model: 'sonnet' }
const tool = (taskId: string, name: string, detail: string): TaskEvent => ({ taskId, ts: 1, event: { kind: 'tool', name, detail } })
const task = (key: string, over: Partial<SubtaskInfo> = {}): SubtaskInfo => ({ id: 'j-' + key, key, title: '任务 ' + key, prompt: '', type: 'simple_edit',
  difficulty: 1, acceptance: '', dependsOn: [], status: 'passed', ladder: [astra], attempts: [{ n: 1, ref: astra, startedAt: 1, result: 'passed' }], ...over })
const job = (over: Partial<JobInfo> = {}): JobInfo => ({ id: 'j', title: '补测试', prompt: '补测试', mode: 'auto', leader: astra, status: 'failed',
  repoPath: 'C:/work/shop', createdAt: 1, branch: 'baton/j', baseBranch: 'main', worktreePath: '', subtasks: [task('a'), task('b', { status: 'failed',
    attempts: [{ n: 1, ref: astra, startedAt: 1, result: 'failed', feedback: '测试失败' }, { n: 2, ref: sonnet, startedAt: 2, result: 'failed', feedback: '评审调用失败',
      phase: 'reviewing', candidateRevision: 'c'.repeat(40), pinned: true, failureCode: 'review-call-failed' }] })],
  ...over })

let host: HTMLDivElement, root: Root, api: Record<string, ReturnType<typeof vi.fn>>
let summaries: Record<string, StreamSummary>, events: Record<string, TaskEvent[]>
beforeEach(() => {
  summaries = {}
  events = {}
  api = {
    getStreamSummary: vi.fn(async (id: string) => summaries[id] ?? { stepCount: 0, toolCounts: {} }),
    getEvents: vi.fn(async (id: string) => events[id] ?? []), onTaskEvent: vi.fn(() => () => {}),
    run: vi.fn(async () => job()), getDiff: vi.fn(async () => [{ path: 'src/a.ts', status: 'M', additions: 3, deletions: 1 }]),
    openRunReport: vi.fn(async () => {}), getSubtaskFallbacks: vi.fn(async () => ({ choices: [] }))
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  setDisplayLocale('zh-CN')
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})
const availability = { rows: [], checked: true, connections: [], error: '', update: async () => {} } as never
const render = (node: ReactNode) => act(async () => { root.render(<AvailabilityContext.Provider value={availability}>{node}</AvailabilityContext.Provider>) })
const settle = () => act(async () => {})
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector)
const $$ = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)]
const click = (el: Element | null) => act(async () => (el as HTMLElement).click())
const menu = async () => { await click($('[aria-label="更多操作"]')); return $$('[role="menuitem"]').map(b => b.textContent) }

it('offers a snapshot recheck for a saved research report without dispatching its dependent again',async()=>{
  const spec = {key:'upstream',title:'上游调查',steps:'核对上游',rejectWhen:'无证据',protocols:[]}
  const probe = task('probe',{type:'inspect',outcomes:[spec],findings:'上游报告',
    attempts:[{n:1,ref:astra,startedAt:0,result:'passed',baseRevision:'snapshot'}]})
  await render(<JobView job={job({worktreePath:'tree',status:'review',subtasks:[probe,task('fix',{dependsOn:['probe']})]})}
    models={null} strategies={[]} onInspectTask={vi.fn()}/>)
  const button = $$('button').find(b=>b.textContent==='补验调查快照')
  expect($('.turn-progress')!.textContent).toBe('子任务 1/2 通过 · 1 待验证')
  await click(button!)
  expect(api.run).toHaveBeenCalledExactlyOnceWith({retrySubtask:{jobId:'j',subtaskId:'j-probe',recheckRevision:'snapshot'}})
})

it('folds what a finished turn did into one line, adding up every stream, and loads the steps only when opened', async () => {
  summaries = { j: { stepCount: 2, toolCounts: { 读取: 1 } }, 'j-a': { stepCount: 9, toolCounts: { 读取: 5, 运行命令: 2 } }, 'j-b': { stepCount: 0, toolCounts: {} } }
  events = { j: [tool('j', 'Read', 'plan.md')], 'j-a': [tool('j-a', 'Bash', 'npm test'), tool('j-a', 'Read', 'a.ts')] }
  await render(<ActivityFold streams={[{ id: 'j', label: '主导规划与汇总' }, { id: 'j-a', label: '任务 a' }, { id: 'j-b', label: '任务 b' }]}/>)
  await settle()
  const fold = $<HTMLDetailsElement>('details.activity-fold')!
  expect(fold.open).toBe(false)
  expect(fold.querySelector('summary')!.textContent).toBe('读取 6 次 · 运行命令 2 次 · 共 11 条活动')
  expect(api.getEvents).not.toHaveBeenCalled()

  await act(async () => {
    fold.open = true
    fold.dispatchEvent(new Event('toggle'))
  })
  await settle()
  // Streams with no steps are left out; each remaining one is labelled because there is more than one.
  expect($$('.activity-fold .activity-label').map(l => l.textContent)).toEqual(['主导规划与汇总', '任务 a'])
  expect(api.getEvents.mock.calls.map(c => c[0]).sort()).toEqual(['j', 'j-a'])
  expect($$('.activity-fold .activity-step b').map(b => b.textContent)).toEqual(['读取', '运行命令', '读取'])
})

it('shows only the step total when a stream was recorded before counts were kept, and nothing for a turn without steps', async () => {
  summaries = { old: { stepCount: 40 }, new: { stepCount: 3, toolCounts: { 读取: 3 } } }
  await render(<ActivityFold streams={[{ id: 'old' }, { id: 'new' }]}/>)
  await settle()
  expect($('.activity-fold summary')!.textContent).toBe('共 43 条活动')

  await render(<ActivityFold streams={[{ id: 'empty' }]}/>)
  await settle()
  expect($('.activity-fold')).toBeNull()
  // A failed read is treated as no steps instead of breaking the turn.
  api.getStreamSummary.mockRejectedValueOnce(new Error('gone'))
  await render(<ActivityFold streams={[{ id: 'broken' }]}/>)
  await settle()
  expect($('.activity-fold')).toBeNull()
})

it('lists a dispatch turn\'s subtasks as a checklist, with the way to carry on a stopped one on its own row', async () => {
  const onShowTasks = vi.fn()
  // A failed round keeps its worktree, which is what lets a stopped task resume.
  await render(<JobView job={job({ worktreePath: 'C:/wt/j' })} models={null} strategies={[]} onInspectTask={vi.fn()} onShowTasks={onShowTasks}
    onShowRecords={vi.fn()} onRetry={vi.fn()}/>)
  await settle()
  const rows = $$('.task-checklist .checklist-row')
  expect(rows.map(r => r.getAttribute('data-subtask-id'))).toEqual(['j-a', 'j-b'])
  expect(rows.map(r => r.querySelector('[role="img"]')!.getAttribute('aria-label'))).toEqual(['通过', '失败'])
  expect(rows[1].querySelector('.checklist-row-meta')!.textContent).toBe('Claude sonnet · 第 2 次 · 失败')
  expect($('.task-checklist .turn-progress')!.textContent).toBe('子任务 1/2 通过 · 1 未通过')

  // The resume action sits on the failed task's row; the turn's footer no longer repeats it per task.
  const resume = rows[1].querySelector<HTMLButtonElement>('.checklist-row-actions .turn-action')!
  expect(resume.textContent).toBe('补验收')
  expect(rows[0].querySelector('.checklist-row-actions')).toBeNull()
  expect($$('.turn-controls .turn-action').map(b => b.textContent)).toEqual(['重新规划', ''])
  await click(resume)
  expect(api.run).toHaveBeenCalledWith({ retrySubtask: { jobId: 'j', subtaskId: 'j-b' } })

  expect(await menu()).toEqual(['在进度页查看子任务（1/2）', '运行详情', '打开诊断报告'])
  await click($$('[role="menuitem"]').find(b => b.textContent === '打开诊断报告')!)
  expect(api.openRunReport).toHaveBeenCalledWith('j')
})

it('keeps a running turn\'s live activity instead of the fold, and keeps 取消 in view', async () => {
  const running = job({ status: 'running', subtasks: [task('a', { status: 'running', attempts: [{ n: 1, ref: astra, startedAt: 1 }] })] })
  await render(<JobView job={running} models={null} strategies={[]} onInspectTask={vi.fn()} onShowRecords={vi.fn()}/>)
  await settle()
  expect($('.activity-fold')).toBeNull()
  expect($('.activity-list .activity')).not.toBeNull()
  expect($$('.turn-controls > .turn-action').map(b => b.textContent)).toContain('取消')
})

it('puts 查看改动 on the change summary and in the menu while the round still has its draft', async () => {
  const onShowChanges = vi.fn()
  const review = job({ status: 'review', worktreePath: 'C:/wt/j', subtasks: [task('a')] })
  await render(<JobView job={review} models={null} strategies={[]} onInspectTask={vi.fn()} onShowChanges={onShowChanges} onShowRecords={vi.fn()}/>)
  await settle()
  const summary = $('[aria-label="改动的文件"]')!
  expect(summary.querySelector('.changed-files-head')!.textContent).toBe('改动了 1 个文件+3−1查看改动')
  await click(summary.querySelector('.changed-files-open'))
  expect(onShowChanges).toHaveBeenCalledOnce()
  expect(await menu()).toEqual(['查看改动', '全量检查后合并', '运行详情'])
  // The merge button stays the footer's one primary action.
  expect($$('.turn-controls .turn-primary').map(b => b.textContent)).toEqual(['合并到 main'])

  // Once merged the draft is gone, so neither entry is offered.
  await render(<JobView key="merged" job={{ ...review, status: 'merged', worktreePath: '', changedFiles: [{ path: 'src/a.ts', status: 'M', additions: 3, deletions: 1 }] }}
    models={null} strategies={[]} onInspectTask={vi.fn()} onShowChanges={onShowChanges} onShowRecords={vi.fn()}/>)
  expect($('.changed-files-open')).toBeNull()
  expect(await menu()).toEqual(['运行详情'])
})

it('folds a finished discussion\'s activity per participant and keeps its run details behind the menu', async () => {
  summaries = { d: { stepCount: 1, toolCounts: {} }, p1: { stepCount: 4, toolCounts: { 读取: 4 } } }
  const onShowRecords = vi.fn()
  const discussion: JobInfo = { ...job({ subtasks: [] }), id: 'd', mode: 'consensus', status: 'answered', consensus: { opinions: [
    { ref: astra, streamId: 'p1', status: 'done', recommendation: '甲' }], synthesis: { decision: '甲', agreement: '', dissent: '', nextSteps: [] } } }
  await render(<ConsensusView job={discussion} models={null} conversationBusy={false} onExecute={vi.fn()} onShowRecords={onShowRecords}/>)
  await settle()
  expect($('.activity-fold summary')!.textContent).toBe('读取 4 次 · 共 5 条活动')
  expect($$('.turn-controls > .turn-action, .turn-controls > .turn-primary').map(b => b.textContent)).not.toContain('运行详情')
  expect(await menu()).toEqual(['运行详情'])
  await click($$('[role="menuitem"]')[0])
  expect(onShowRecords).toHaveBeenCalledOnce()
})

it('folds a chat reply\'s activity under the answer, reading the turn\'s own stream for a read-only chat', async () => {
  summaries = { c: { stepCount: 3, toolCounts: { 读取: 2, 搜索: 1 } } }
  const chat: JobInfo = { ...job({ subtasks: [] }), id: 'c', mode: 'manual', manual: sonnet, manualChat: true, status: 'answered', answer: '入口在 src/index.ts' }
  await render(<ManualChatReply job={chat}/>)
  await settle()
  expect(api.getStreamSummary).toHaveBeenCalledWith('c')
  expect($('.activity-fold summary')!.textContent).toBe('读取 2 次 · 搜索 1 次 · 共 3 条活动')
})

it('renders tables in answers with header cells, alignment and inline code, inside a scrolling frame', async () => {
  await render(<Markdown source={'| 步骤 | 耗时 |\n| --- | ---: |\n| `loadConfig` | 3 ms |\n| **打开数据库** | 180 ms |'}/>)
  const frame = $('.md-table')!
  expect(frame.getAttribute('role')).toBe('region')
  expect($$('.md-table th').map(c => [c.textContent, c.style.textAlign])).toEqual([['步骤', ''], ['耗时', 'right']])
  expect($$('.md-table tbody tr').map(r => [...r.children].map(c => c.textContent))).toEqual([['loadConfig', '3 ms'], ['打开数据库', '180 ms']])
  expect($('.md-table td code')!.textContent).toBe('loadConfig')
  expect($('.md-table td strong')!.textContent).toBe('打开数据库')
})

it('renders inert highlights, nested checkboxes and copies the original fenced source', async () => {
  const source = 'const tag = "<img onerror=x>"; // 原样\n  return 3'
  const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  try {
    await render(<Markdown source={'- [X] *完成*\n  - [ ] ~~旧项~~\n\n```tsx\n' + source + '\n```'}/>)
    expect(host.querySelector('ul ul del')?.textContent).toBe('旧项')
    expect(host.querySelector('li em')?.textContent).toBe('完成')
    expect([...host.querySelectorAll<HTMLInputElement>('li input')].map(c => [c.checked, c.disabled])).toEqual([[true,true],[false,true]])
    const code = host.querySelector('.md-code pre code')!
    expect(code.textContent).toBe(source)
    expect(code.querySelector('.syntax-keyword')?.textContent).toBe('const')
    expect(code.querySelector('img')).toBeNull()
    await act(async () => host.querySelector<HTMLButtonElement>('.md-code button')!.click())
    expect(copied).toHaveBeenCalledWith(source)
  } finally { copied.mockRestore() }
})

it('localizes saved activity counts on display without changing the Chinese snapshot', async () => {
  const builder = new StreamSummaryBuilder()
  for (const [index, name] of ['Read', 'Read', 'Bash'].entries()) builder.append(tool('j', name, 'file'), index)
  const snapshot = structuredClone(builder.snapshot())
  summaries.j = snapshot.result
  expect(summaries.j.toolCounts).toEqual({ 读取: 2, 运行命令: 1 })
  setDisplayLocale('en')
  const fold = () => render(<ActivityFold streams={[{ id: 'j' }]}/>)
  await fold()
  expect($('.activity-fold summary')?.textContent).toBe('Read × 2 · Run command × 1 · 3 activities')
  const resumed = new StreamSummaryBuilder(snapshot)
  resumed.append(tool('j', 'read_file', 'file'), 3)
  expect(resumed.result.toolCounts).toEqual({ 读取: 3, 运行命令: 1 })
  setDisplayLocale('zh-CN')
  await fold()
  expect($('.activity-fold summary')?.textContent).toBe('读取 2 次 · 运行命令 1 次 · 共 3 条活动')
  expect(api.getStreamSummary).toHaveBeenCalledTimes(1)
})

it('renders paused goal reasons in English and leaves arbitrary diagnostics and titles alone', async () => {
  const show = (reason: string) => render(<GoalBar job={job({title:'用户标题', subtasks:[],
    goal:{status:'paused', phase:'dispatch', reason, command:'', repairs:0, resumedAt:1, linkDeps:false}})}
    busy={false} pendingApproval={false} canResume onAction={vi.fn()}/>)
  setDisplayLocale('en')
  await show('已手动暂停，保留当前候选。')
  expect($('[role=status]')?.textContent).toBe('Goal paused · Paused manually. Current candidate retained.')
  expect($('.dispatch-goal-title')?.textContent).toBe('用户标题')
  for (const reason of ['已完成只读答复；没有代码验收，外部结果仍需独立核对。', '检查设置已变化，请继续目标以重新验证当前版本。',
    '工作台已更新候选，请继续目标以重新验证当前版本。', '下一阶段没有看到新进展，已停止自动续跑。',
    '合并前全量检查超时（耗时 1 分 2 秒），已保留候选。']) {
    await show(reason)
    expect($('[role=status]')?.textContent).not.toMatch(/\p{Script=Han}/u)
  }
  await show('供应商错误 · 已手动暂停，保留当前候选。')
  expect($('[role=status]')?.textContent).toContain('供应商错误 · 已手动暂停，保留当前候选。')
  setDisplayLocale('zh-CN')
  await show('已手动暂停，保留当前候选。')
  expect($('[role=status]')?.textContent).toBe('目标已暂停 · 已手动暂停，保留当前候选。')
})

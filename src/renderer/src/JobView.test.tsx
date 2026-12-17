import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { JobInfo, SubtaskInfo, TaskEvent } from '../../shared/types'
import { ActivityFeed } from './activity'
import JobView from './JobView'
import { migrateFailures } from '../../main/jobs/state'
import { useEvents } from './views'

vi.mock('./views', async original => ({
  ...await original<typeof import('./views')>(), useEvents: vi.fn(() => [])
}))

it('counts recorded activity and shows only the latest four visible entries', () => {
  for (const total of [74, 104]) {
    const events: TaskEvent[] = Array.from({ length: total }, (_, i) => ({
      taskId: 'task', ts: i, event: { kind: 'tool', name: 'Read', detail: `file-${i}.txt` }
    }))
    events.push({ taskId: 'task', ts: total, event: { kind: 'tool_result', detail: 'output', ok: true } })
    vi.mocked(useEvents).mockReturnValue(events)
    const html = renderToStaticMarkup(<ActivityFeed id="task"/>)
    expect(html).toContain(`已记录 ${total} 条活动，显示最近 4 条`)
    expect(html).not.toContain(`file-${total - 5}.txt`)
    expect(html).toContain(`file-${total - 1}.txt`)
  }
})

const ref = { agent: 'codex', model: 'example' }
const task: SubtaskInfo = { key: 'chart', id: 'job-chart', title: '折叠图表', prompt: '', type: 'simple_edit',
  difficulty: 2, acceptance: '', dependsOn: [], status: 'failed', ladder: [ref], attempts: [] }
const job: JobInfo = { id: 'job', title: '', prompt: '', mode: 'auto', repoPath: 'test', baseBranch: 'main',
  branch: '', worktreePath: '', status: 'failed', createdAt: 1, subtasks: [] }
const historical = (value: JobInfo) => { migrateFailures(value); return value }
const render = (value: JobInfo) => renderToStaticMarkup(<JobView job={value} models={null} strategies={[]} onInspectTask={() => {}}/>)

it('shows the actionable review on historical jobs even after later attempts yielded no diff', () => {
  const feedback = '缺少 ModelPicker 和构建配置，无法启动应用。'
  const attempts: SubtaskInfo['attempts'] = [1, 2, 3, 4].map(n => ({
    n, ref, startedAt: n, result: 'failed', feedback: '没有产生任何代码改动'
  }))
  Object.assign(attempts[1], { feedback, reviews: [{ ref, pass: false, feedback }] })
  const html = render(historical({ ...job, error: '1 个子任务未完成', subtasks: [{ ...task, attempts }] }))
  expect(html).toContain('共尝试 4 次')
  expect(html).toContain('第 2 次验收未通过')
  expect(html).toContain('代码已提交到本次尝试')
  expect(html).toContain(feedback)
  expect(html).not.toContain('1 个子任务未完成')
})

it('explains a rejected Google plan before dispatch and preserves the original diagnostic', () => {
  const raw = '规划失败： INVALID_ARGUMENT (code 400): GenerateContentRequest.tools[14].function_declarations[0].parameters.properties[subtasks].items.properties[difficulty].enum[0]: cannot be empty'
  const html = renderToStaticMarkup(<JobView job={historical({...job, error:raw})} models={null} strategies={[]} onRetry={() => {}} onInspectTask={() => {}}/>)
  expect(html).toContain('本轮派出 0 个子任务。')
  expect(html).toContain('<pre>' + raw + '</pre>')
  expect(html).toContain('重新规划')
  expect(render(historical({...job,error:'规划失败：连接超时'}))).not.toContain('难度字段')
})

it('shows concurrent subtasks separately from their activity counts', () => {
  vi.mocked(useEvents).mockReturnValue([])
  const html = render({ ...job, status: 'running', subtasks: [
    { ...task, status: 'running', attempts: [{ n: 2, ref, startedAt: 10 }] },
    { ...task, key: 'docs', id: 'job-docs', title: '更新文档', status: 'verifying', attempts: [{ n: 1, ref: { ...ref, model: 'writer' }, startedAt: 11 }] }
  ] })
  expect(html).toContain('正在并行处理 2 个子任务')
  expect(html).toContain('子任务 0/2 通过')
  for (const label of ['折叠图表', '更新文档', 'example', 'writer', '第 2 次尝试']) expect(html).toContain(label)
})

it('uses structured plan, rejection and call-failure codes even with identical localized diagnostics', () => {
  const raw = 'diagnostic without a provider or error prefix'
  expect(render({ ...job, failureCode:'plan-rejected', error:raw })).toContain('本轮派出 0 个子任务')
  expect(render({ ...job, failureCode:'plan-call-failed', error:raw })).not.toContain('规划请求被拒绝')
  for (const [failureCode, text] of [['review-rejected','验收未通过'], ['review-call-failed','验收调用失败'], ['check-failed','宿主检查失败'], ['state-save-failed','本地作业状态保存失败']] as const) {
    const html = render({ ...job, error: 'a translated aggregate', failureCode:'subtasks-incomplete', subtasks:[{ ...task,
      attempts:[{ n:1, startedAt:0, ref, result:'failed', failureCode, feedback:raw }] }] })
    expect(html).toContain(text)
    expect(html.split(raw)).toHaveLength(2)
    expect(html).not.toContain('a translated aggregate')
  }
})

it('preserves distinct job-level errors, groups unavailable models and shows a saved candidate action', () => {
  const failed: SubtaskInfo = { ...task, attempts:[{ n:1, startedAt:0, ref, result:'failed', phase:'reviewing',
    candidateRevision:'abc', failureCode:'review-call-failed', feedback:'Transport stopped' }] }
  const html = render({ ...job, error:'Independent problem', worktreePath:'tree', subtasks:[failed] })
  expect(html).toContain('Independent problem')
  expect(html).toContain('补验收')
  const skipped = { ...task, attempts: [1, 2].map(n => ({n, ref, startedAt:0, result:'skipped' as const, feedback:'blocked '+n})) }
  const history = render({ ...job, failureCode:'subtasks-incomplete', error:'summary', subtasks:[skipped] })
  expect(history).toContain('blocked 1、blocked 2')
  expect(history).not.toContain('共尝试 0 次')
})

it('renders a historical pending host vote as awaiting evidence and offers the same-version retry',()=>{
  const row = {key:'runtime',title:'真实运行',steps:'运行',rejectWhen:'报错',protocols:[],revision:'sha',delivery:task.key,
    status:'host-pending' as const,evidence:'缺少宿主实测'}
  const html = render({...job,worktreePath:'tree',failureCode:'subtasks-incomplete',subtasks:[{...task,attempts:[{
    n:1,startedAt:0,ref,reviewers:[ref],result:'failed',phase:'reviewing',candidateRevision:'sha',pinned:true,
    failureCode:'review-call-failed',feedback:'缺少宿主实测',reviews:[{ref,pass:false,feedback:'',error:'缺证据',outcomes:[row]}]}]}]})
  expect(html).toContain('待宿主验证')
  expect(html).toContain('1 待验证')
  expect(html).toContain('重新验证此版本')
  expect(html).not.toContain('验收调用失败')
})

it('shows a historical diagnostic copied to both the job and its task only once', () => {
  const feedback = 'same legacy diagnostic'
  const html = render(historical({ ...job, error:feedback, subtasks:[{ ...task, attempts:[
    { n:1, ref, startedAt:0, result:'failed', feedback, reviews:[{ ref, pass:false, feedback:'', error:feedback }] }
  ] }] }))
  expect(html).toContain('验收调用失败')
  expect(html.split(feedback)).toHaveLength(2)
})

it('restores the merged branch, file count, preserved paths and cleanup warning when the turn reopens', () => {
  const html = render({ ...job, status: 'merged', baseBranch: 'main',
    changedFiles: [{ path: 'src/update.ts', additions: 2, deletions: 1, status: 'M' }],
    mergeOutcome: { preservedFiles: [{ path: 'AGENTS.md', status: 'modified' }, { path: 'README.md', status: 'modified' }],
      cleanupWarning: '候选工作树仍在使用，将在恢复时重试清理。' } })
  for (const text of ['已合并到 main，合入 1 个文件。', '以下无关本地改动保持原样', 'AGENTS.md', 'README.md', '候选工作树仍在使用']) {
    expect(html).toContain(text)
  }
  const legacy = render({ ...job, status: 'merged' })
  expect(legacy).toContain('已合并到 main。')
  expect(legacy).not.toContain('合入 0 个文件')
})

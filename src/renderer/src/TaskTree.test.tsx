import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { JobInfo, SubtaskInfo, TaskEvent } from '../../shared/types'
import { TaskOwner, TaskTree } from './TaskTree'
import { toolSummary, useEvents } from './views'

it('describes a search by what it looks for, and a file by its name', () => {
  expect(toolSummary('{"pattern":"sidebar","path":"src"}')).toBe('sidebar · src')
  expect(toolSummary('{"pattern":"**/*.tsx"}')).toBe('**/*.tsx')
  expect(toolSummary('{"file_path":"src\\\\main\\\\index.ts"}')).toBe('index.ts')
  expect(toolSummary('{"path":"docs/guide.md"}')).toBe('guide.md')
})

vi.mock('./views', async original => ({
  ...await original<typeof import('./views')>(), useEvents: vi.fn(() => [])
}))

const ref = { agent: 'codex', model: 'luna' }
const base: SubtaskInfo = { key: 'a', id: 'job-a', title: '调研调度源码', prompt: '', type: 'inspect', difficulty: 3,
  acceptance: '', dependsOn: [], status: 'waiting', ladder: [ref], attempts: [] }
const job: JobInfo = { id: 'job', title: '拆任务', prompt: '', mode: 'auto', repoPath: 'test', baseBranch: 'main',
  branch: '', worktreePath: '', status: 'running', createdAt: 1, startedAt: 1, leader: { agent: 'codex', model: 'astra' }, subtasks: [] }
const render = (value: JobInfo, turns: JobInfo[] = [value]) => renderToStaticMarkup(
  <TaskTree job={value} turns={turns} models={null} onInspect={() => {}} onJump={() => {}}/>)
const events = (byId: Record<string, TaskEvent['event'][]>) => vi.mocked(useEvents).mockImplementation(id =>
  (byId[id] ?? []).map((event, i) => ({ taskId: id, ts: i, event })))

it('marks an investigation with no capable executor as undispatched', () => {
  const task:SubtaskInfo = {...base,status:'failed',ladder:[],stopReason:'当前策略缺少外部资料读取工具'}
  expect(renderToStaticMarkup(<TaskOwner task={task} job={job} models={null}/>)).toContain('未派出')
})

it('puts each running subtask under the leader with the latest thing it did', () => {
  events({
    'job-a': [{ kind: 'text', text: '先看目录结构' }, { kind: 'tool', name: 'Read', detail: '{"file_path":"src/main/jobs/state.ts"}' }],
    'job-b': [{ kind: 'phase', text: '开始验收' }]
  })
  const html = render({ ...job, subtasks: [
    { ...base, status: 'running', attempts: [{ n: 1, ref, startedAt: 2 }] },
    { ...base, key: 'b', id: 'job-b', title: '修改路由', type: 'feature', status: 'verifying', attempts: [{ n: 1, ref, startedAt: 3 }] },
    { ...base, key: 'c', id: 'job-c', title: '补文档', type: 'docs', dependsOn: ['b'] }
  ] })
  expect(html).toContain('主导')
  expect(html).toContain('已派出 3 个子任务')
  expect(html).toContain('<b>读取</b><span class="mono">state.ts</span>')
  expect(html).not.toContain('先看目录结构')
  expect(html).toContain('开始验收')
  expect(html).toContain('依赖 修改路由')
  expect(html.match(/class="tt-live/g)).toHaveLength(2)
  for (const label of ['执行中 1', '验收中 1', '等待 1']) expect(html).toContain(label)
})

it('folds finished subtasks while others still run, and shows them all once the round ends', () => {
  events({})
  const done = ['一', '二', '三'].map((n, i) => ({ ...base, key: n, id: 'job-' + i, title: '已完成' + n, status: 'passed' as const,
    attempts: [{ n: 1, ref, startedAt: 2, finishedAt: 62_000, result: 'passed' as const }] }))
  const busy = { ...base, key: 'x', id: 'job-x', title: '仍在执行', status: 'running' as const, attempts: [{ n: 1, ref, startedAt: 5 }] }
  const live = render({ ...job, subtasks: [...done, busy] })
  expect(live).toContain('已结束 3 项')
  expect(live).not.toContain('data-subtask-id="job-0"')
  expect(live).toContain('data-subtask-id="job-x"')
  const ended = render({ ...job, status: 'review', finishedAt: 100_000, subtasks: done })
  expect(ended).not.toContain('已结束 3 项')
  expect(ended).toContain('data-subtask-id="job-0"')
  expect(ended).toContain('1:01')
})

it('explains a round the leader answered itself and links rounds that did dispatch work', () => {
  events({})
  const earlier = { ...job, id: 'earlier', title: '先调研', status: 'answered' as const, subtasks: [{ ...base, status: 'passed' as const }] }
  const direct = { ...job, id: 'direct', title: '直接起草', status: 'answered' as const }
  const html = render(direct, [earlier, direct])
  expect(html).toContain('这一轮由主导直接回答，没有派出子任务。')
  expect(html).toContain('第 1 轮')
  expect(html).toContain('先调研')
})

it('replays an old capability, source and per-unit USD cost from a saved job', () => {
  const stored = JSON.parse('{"capability":"writing_and_instruction_following","capabilityPick":{"metric":{"benchmark":"writing","effort":"high","score":71,"usd":0.25,"unit":"task"}}}')
  const html = render({ ...job, subtasks:[{ ...base, ...stored }] })
  expect(html).toContain('写作')
  expect(html).toContain('综合写作')
  expect(html).toContain('0.25')
  expect(html).not.toContain('undefined')
})

it.each([
  ['writing_and_instruction_following','写作与指令遵循'], ['factual_accuracy','知识与事实准确性'],
  ['long_documents_and_multimodal','长文档与图文理解'], ['math_and_rule_induction','数学推导与规律归纳'],
  ['exploration_and_planning','探索、规划与纠错'], ['tool_use_and_workflows','工具调用与工作流'],
  ['frontend_visual_design','前端视觉设计'], ['frontend_interaction','前端交互与功能实现'], ['backend_engineering','后端服务与数据可靠性']
])('replays %s from historical jobs', (category,label) => {
  const task:SubtaskInfo = JSON.parse(JSON.stringify({...base,capability:category}))
  const html=render({...job,subtasks:[task]})
  expect(html).toContain(label)
  expect(html).not.toContain('undefined')
})

it('shows review mode badges only for cross and dual modes, never for off or single', () => {
  events({})
  const hardTask: SubtaskInfo = { ...base, key: 'h', id: 'job-h', title: '高难改动', type: 'feature', difficulty: 4 }
  const offHtml = render({ ...job, reviewMode: 'off', subtasks: [hardTask] })
  expect(offHtml).not.toContain('交叉审查')
  expect(offHtml).not.toContain('双审')
  const singleHtml = render({ ...job, reviewMode: 'single', subtasks: [hardTask] })
  expect(singleHtml).not.toContain('交叉审查')
  expect(singleHtml).not.toContain('双审')
  const crossHtml = render({ ...job, reviewMode: 'cross', subtasks: [hardTask] })
  expect(crossHtml).toContain('交叉审查')
  expect(crossHtml).not.toContain('双审')
  const dualHtml = render({ ...job, reviewMode: 'dual', subtasks: [hardTask] })
  expect(dualHtml).toContain('双审')
  expect(dualHtml).not.toContain('交叉审查')
})

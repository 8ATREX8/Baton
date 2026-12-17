import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { JobInfo, SubtaskInfo } from '../../shared/types'
import { LiveActivity } from './activity'
import Workbench from './Workbench'
import { diffRows } from './WorkbenchFiles'

it('keeps old and new line numbers separate across hunks, even on lines that resemble file headers', () => {
  const patch = [
    'diff --git a/notes b/notes', '--- a/notes', '+++ b/notes', '@@ -7,3 +9,3 @@ heading',
    ' common', '--- old marker', '+++ new marker', ' last', '@@ -51,0 +54 @@', '+another', '\\ No newline at end of file', ''
  ].join('\n')
  expect(diffRows(patch)).toEqual([
    { kind: 'hunk', text: '@@ -7,3 +9,3 @@ heading' },
    { kind: 'context', text: ' common', oldLine: 7, newLine: 9 },
    { kind: 'del', text: '--- old marker', oldLine: 8 }, { kind: 'add', text: '+++ new marker', newLine: 10 },
    { kind: 'context', text: ' last', oldLine: 9, newLine: 11 },
    { kind: 'hunk', text: '@@ -51,0 +54 @@' }, { kind: 'add', text: '+another', newLine: 54 },
    { kind: 'meta', text: '\\ No newline at end of file' }
  ])
})

it('preserves rename-only and binary explanations that have no numbered lines', () => {
  const patch = 'diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\nBinary files differ\n'
  expect(diffRows(patch).map(row => row.text)).toEqual(['similarity index 100%', 'rename from old', 'rename to new', 'Binary files differ'])
})

const actual = { agent: 'lab', model: 'analysis@high' }, skipped = { agent: 'spare', model: 'other' }
const task: SubtaskInfo = { id: 'round-write', key: 'write', title: '写验收样例', prompt: '', type: 'feature',
  difficulty: 3, acceptance: '', dependsOn: [], status: 'failed', ladder: [actual, skipped], attempts: [
    { n: 1, startedAt: 1, ref: actual, result: 'failed', usage: { billing:'api',inputTokens: 310, outputTokens: 12, costUsd: 0.01 },
      reviewUsage: { billing:'api',inputTokens: 20, costUsd: 0.002 } },
    { n: 2, startedAt: 2, ref: skipped, result: 'skipped' }
  ] }
const job: JobInfo = { id: 'round', title: '问题', prompt: '', repoPath: 'repo', mode: 'auto', status: 'failed', createdAt: 1,
  worktreePath: '', branch: '', baseBranch: 'main', subtasks: [task],
  connectionSnapshot: { lab: { name: '测试模型', provider: 'lab', models: { 'analysis@high': 'Analysis · high' } } } }
const noop = () => {}

it('attributes a subtask to the executor that ran, with its historical effort and reported usage', () => {
  const html = renderToStaticMarkup(<Workbench job={job} turns={[job]} models={null} tab="tasks" value="project"
    onJump={noop} onTab={noop} onScope={noop} onInspectTask={noop} onClose={noop}/>)
  for (const expected of ['round-write', '失败', '测试模型 Analysis · 高推理', '输入 330', '输出 12', 'US$0.012']) expect(html).toContain(expected)
  expect(html).not.toContain('spare')
})

it('opens the workbench from a real live subtask, while leaving the planner and summarizer as activity feeds', () => {
  const render = (turn: JobInfo) => renderToStaticMarkup(<LiveActivity job={turn} label={ref => ref.model} onInspectTask={noop}/>)
  const live: JobInfo = { ...job, status: 'running', subtasks: [{ ...task, status: 'running' }] }
  expect(render(live)).toContain('data-subtask-id="round-write"')
  expect(render({ ...live, status: 'planning' })).not.toContain('data-subtask-id')
  expect(render({ ...live, subtasks: [{ ...task, status: 'passed' }] })).not.toContain('data-subtask-id')
})

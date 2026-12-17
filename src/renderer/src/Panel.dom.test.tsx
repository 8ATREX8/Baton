// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, MergeResult, SubtaskInfo } from '../../shared/types'
import ConversationPane from './ConversationPane'
import type { WorkbenchTab } from './Workbench'
import { useNavigation } from './hooks/useNavigation'
import { AvailabilityContext } from './AvailabilityBar'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra' }, sonnet = { agent: 'claude', model: 'sonnet' }
const models: Models = {
  codex: [{ id: 'astra', label: 'Astra', provider: 'openai', tier: 'strong' }],
  claude: [{ id: 'sonnet', label: 'Sonnet', provider: 'anthropic', tier: 'strong' }]
}
const task = (key: string, over: Partial<SubtaskInfo> = {}): SubtaskInfo => ({ id: 'r-' + key, key, title: '任务 ' + key, prompt: '', type: 'simple_edit',
  difficulty: 1, acceptance: '', dependsOn: [], status: 'passed', ladder: [astra],
  attempts: [{ n: 1, ref: astra, startedAt: 1, result: 'passed' }], ...over })
const round = (over: Partial<JobInfo> = {}): JobInfo => ({ id: 'r', title: '补测试', prompt: '补测试', mode: 'auto', leader: astra, status: 'review',
  repoPath: 'C:/work/shop', createdAt: 1, branch: 'baton/r', baseBranch: 'main', worktreePath: 'C:/wt/r', subtasks: [task('a'), task('b')],
  changedFiles: [{ path: 'src/a.ts', status: 'M', additions: 3, deletions: 1 }, { path: 'test/a.test.ts', status: 'A', additions: 9, deletions: 0 }],
  ...over })
// One subtask passed with a checked, reviewed candidate; the other failed: only the first can be published.
const integrated = { n: 1, ref: astra, startedAt: 1, result: 'passed' as const, phase: 'integrated' as const, baseRevision: 'b'.repeat(40),
  candidateRevision: 'c'.repeat(40), checkedRevision: 'c'.repeat(40), reviewers: [sonnet], reviews: [{ ref: sonnet, pass: true, feedback: '' }] }
const partial = round({ id: 'p', status: 'failed', subtasks: [task('csv', { title: '导出 CSV', attempts: [integrated] }),
  task('json', { title: '导出 JSON', status: 'failed', attempts: [{ n: 1, ref: astra, startedAt: 1, result: 'failed' }] })] })
const discussion: JobInfo = { id: 'd', title: '选型', prompt: '用哪个框架', mode: 'consensus', leader: astra, status: 'answered', repoPath: 'C:/work/shop',
  createdAt: 1, branch: '', baseBranch: 'main', worktreePath: '', subtasks: [], consensus: { opinions: [
    { ref: astra, streamId: 'd1', status: 'done', recommendation: '甲' }, { ref: sonnet, streamId: 'd2', status: 'done', recommendation: '乙' }],
    synthesis: { decision: '甲', agreement: '', dissent: '', nextSteps: [] } } }
const chat: JobInfo = { id: 'c', title: '聊聊', prompt: '你好', mode: 'manual', manual: sonnet, manualChat: true, status: 'answered', answer: '你好',
  repoPath: 'C:/work/shop', createdAt: 1, branch: '', baseBranch: 'main', worktreePath: '', subtasks: [],
  attachments: [{ id: '1', name: '说明.txt', kind: 'file', mimeType: 'text/plain', size: 3 }] }

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root
beforeEach(() => {
  api = {
    getEvents: vi.fn(async () => []), onTaskEvent: vi.fn(() => () => {}), getDiff: vi.fn(async () => []),
    workbenchChanges: vi.fn(async () => ({ files: [], truncated: false })), workbenchFiles: vi.fn(async () => ({ entries: [], truncated: false })),
    merge: vi.fn<BatonApi['merge']>(), openRunReport: vi.fn(async () => {}), discard: vi.fn(async () => round())
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('confirm', () => true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

const availability = { rows: [], checked: true, connections: [], error: '' } as never
const render = (node: ReactNode) => act(async () => root.render(<AvailabilityContext.Provider value={availability}>{node}</AvailabilityContext.Provider>))
const click = (el: Element | null) => act(async () => (el as HTMLElement).click())
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector)
const toggle = () => $<HTMLButtonElement>('.panel-toggle')!
const selected = () => $('.wb-tabs [aria-selected="true"]')?.id

/** The pane with the panel page held in state, as App holds it. */
function Pane({ turns, start = null }: { turns: JobInfo[]; start?: WorkbenchTab | null }) {
  const [tab, setTab] = useState<WorkbenchTab | null>(start)
  return <ConversationPane turns={turns} location={null} models={models} strategies={[]} workbenchTab={tab} onWorkbenchTab={setTab}
    onSent={vi.fn()} onJump={vi.fn()}/>
}

it('keeps a single workbench entry in the header and moves counts into its tabs', async () => {
  await render(<Pane turns={[round(), round({ id: 'r2', status: 'answered', createdAt: 2, subtasks: [], changedFiles: undefined })]}/>)
  const header = $('.chat-header')!
  expect(header.querySelector('.chat-project, select, .wb-toggle, .files-toggle')).toBeNull()
  expect(header.textContent).not.toContain('2 轮')
  expect(header.querySelector('.chat-crumbs')!.textContent).toBe('shopmain')
  expect(header.querySelector('.chat-crumbs')!.getAttribute('title')).toBe('C:/work/shop')
  expect([...header.querySelectorAll('.panel-toggle')].map(t => t.textContent)).toEqual(['工作台'])
  expect(header.querySelector('.repo-ctx-toggle, .memory-toggle, [data-tab]')).toBeNull()
  await render(<Pane turns={[round()]}/>)
  await click(toggle())
  expect($('#wb-tab-changes .wb-tab-badge')?.textContent).toBe('2')
  expect($('#wb-tab-tasks .wb-tab-badge')?.textContent).toBe('2')
})

it('toggles the workbench, restores its last page and returns focus on Esc', async () => {
  await render(<Pane turns={[round()]}/>)
  expect($('#conversation-workbench')).toBeNull()
  await click(toggle())
  expect(selected()).toBe('wb-tab-changes')
  expect(toggle().getAttribute('aria-expanded')).toBe('true')
  expect([...host.querySelectorAll('.wb-tabs [role="tab"]')].map(t => t.id))
    .toEqual(['wb-tab-changes', 'wb-tab-tasks', 'wb-tab-files', 'wb-tab-records', 'wb-tab-btw', 'wb-tab-repo', 'wb-tab-memory'])
  await click($('#wb-tab-tasks'))
  await click(toggle())
  expect($('#conversation-workbench')).toBeNull()
  expect(document.activeElement).toBe(toggle())

  await click(toggle())
  expect(selected()).toBe('wb-tab-tasks')
  await click($('#wb-tab-records'))
  expect(selected()).toBe('wb-tab-records')
  await act(async () => { $('#wb-tab-records')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect($('#conversation-workbench')).toBeNull()
  expect(document.activeElement).toBe(toggle())
})

it('starts with the panel closed even when a page was open last time, and still saves the page used', async () => {
  localStorage.setItem('baton.workbench', 'files')
  let nav!: ReturnType<typeof useNavigation>
  function Probe() { nav = useNavigation(vi.fn(), { setTheme: vi.fn(async () => {}) }); return null }
  await render(<Probe/>)
  expect(nav.workbenchTab).toBeNull()
  await act(async () => nav.changeWorkbenchTab('records'))
  expect(nav.workbenchTab).toBe('records')
  expect(localStorage.getItem('baton.workbench')).toBe('records')
})

it('reaches context tabs by keyboard and keeps conversation controls out of their content', async () => {
  await render(<Pane turns={[round(), round({ id: 'r2' })]}/>)
  await click(toggle())
  const press = (name: string) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }))
  })
  $('#wb-tab-files')!.focus()
  await press('End')
  expect(selected()).toBe('wb-tab-memory')
  expect($('#wb-content')?.getAttribute('aria-labelledby')).toBe('wb-tab-memory')
  expect($('#wb-content')?.textContent).toContain('当前环境暂不支持记忆简报')
  expect($('[aria-label="面板轮次"]')).toBeNull()
  await press('ArrowLeft')
  expect(selected()).toBe('wb-tab-repo')
  expect($('#wb-content')?.textContent).toContain('当前环境暂不支持仓库现场')
  await press('Home')
  expect(selected()).toBe('wb-tab-changes')
  await press('ArrowLeft')
  expect(selected()).toBe('wb-tab-memory')
})

it('puts a merge bar on the 改动 page that shares one merge with the button under the turn', async () => {
  let finish!: (result: MergeResult) => void
  api.merge.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await render(<Pane turns={[round()]} start="changes"/>)
  const bar = $('#wb-content [aria-label="合并"]')!
  const fromBar = bar.querySelector<HTMLButtonElement>('[data-merge-bar]')!
  const fromTurn = $<HTMLButtonElement>('#turn-r [data-merge-action]')!
  expect(fromBar.textContent).toBe('合并到 main')
  expect(bar.querySelector('p')!.textContent).toBe('改动已就绪，确认后合并到 main。')
  expect(fromBar.hasAttribute('data-merge-action')).toBe(false)

  await click(fromBar)
  expect(api.merge).toHaveBeenCalledExactlyOnceWith('r')
  for (const button of [fromBar, fromTurn]) {
    expect(button.disabled).toBe(true)
    expect(button.textContent).toBe('正在合并到 main…')
  }
  await click(fromTurn)
  expect(api.merge).toHaveBeenCalledTimes(1)

  await act(async () => finish({ ok: true, job: { ...round(), status: 'merged' }, mergedFiles: round().changedFiles!, preservedFiles: [] }))
  expect($('#wb-content [aria-label="合并"]')!.textContent).toBe('已合并到 main，合入 2 个文件。')
  expect($('#turn-r [aria-label="合并结果"]')!.textContent).toContain('已合并到 main')
  expect($('[data-merge-action]')).toBeNull()
})

it('offers the publishable part from the bar of a partial round, and shows a running final check as such', async () => {
  await render(<Pane turns={[partial]} start="changes"/>)
  const bar = $('#wb-content [aria-label="合并"]')!
  expect(bar.classList.contains('attention')).toBe(true)
  expect(bar.querySelector('[data-merge-bar]')!.textContent).toBe('合并已通过部分')
  expect(bar.querySelector('p')!.textContent).toBe('整批暂不可合并，可先合并已独立验收的部分：导出 CSV。')

  await render(<Pane turns={[round({ finalCheck: { revision: 'c'.repeat(40), targetHead: 'b'.repeat(40), command: 'npm.cmd test', linkDeps: true, status: 'running' } })]}
    start="changes"/>)
  const checking = $<HTMLButtonElement>('#wb-content [data-merge-bar]')!
  expect(checking.textContent).toBe('正在运行合并前全量检查…')
  expect(checking.disabled).toBe(true)
})

it('forgets a merge result once no view of that round is left', async () => {
  api.merge.mockResolvedValueOnce({ ok: false, untouched: true, baseBranch: 'main', summary: '暂存区有改动', blockers: [], preservedFiles: [] })
  await render(<Pane turns={[round()]} start="changes"/>)
  await click($('[data-merge-bar]'))
  expect($('[data-merge-bar]')!.textContent).toBe('重试合并')
  await act(async () => root.unmount())
  root = createRoot(host)
  await render(<Pane turns={[round()]} start="changes"/>)
  expect($('[data-merge-bar]')!.textContent).toBe('合并到 main')
  expect($('[aria-label="合并受阻"]')).toBeNull()
})

it('shows no merge bar for a discussion; its first page is the conclusion and its 记录 page lists every participant', async () => {
  await render(<Pane turns={[discussion]} start="changes"/>)
  expect($('#wb-tab-changes')!.textContent).toBe('结论')
  expect($('[aria-label="合并"], [data-merge-bar]')).toBeNull()
  await click($('#wb-tab-records'))
  expect([...host.querySelectorAll('.stream-select option')].map(o => o.textContent)).toEqual(['主导汇总', 'Codex Astra', 'Claude Sonnet'])
  expect([...host.querySelectorAll('.run-records-actions button')].map(b => b.textContent)).toEqual(['打开诊断报告', '丢弃'])
})

it('opens 运行详情 and 查看改动 from the turn on the panel\'s 记录 and 改动 pages', async () => {
  await render(<Pane turns={[round()]}/>)
  // Both live behind the turn's 「⋯」 menu; 查看改动 is also on the change summary when the round's files are listed.
  const action = async (name: string) => {
    await click($('#turn-r [aria-label="更多操作"]'))
    return [...host.querySelectorAll<HTMLButtonElement>('#turn-r [role="menuitem"]')].find(b => b.textContent === name)!
  }
  await click(await action('运行详情'))
  expect(selected()).toBe('wb-tab-records')
  expect($('#turn-r .turn-panel')).toBeNull()
  expect($('#wb-content .stream-select')).not.toBeNull()
  await click($('#wb-content .run-records-actions button'))
  expect(api.openRunReport).toHaveBeenCalledWith('r')
  await click([...host.querySelectorAll('#wb-content .run-records-actions button')].find(b => b.textContent === '丢弃')!)
  expect(api.discard).toHaveBeenCalledWith('r')

  await click(await action('查看改动'))
  expect(selected()).toBe('wb-tab-changes')
  expect($<HTMLSelectElement>('[aria-label="查看范围"]')!.value).toBe('job')
  expect(api.workbenchChanges).toHaveBeenLastCalledWith({ jobId: 'r', target: 'job' })
})

it('gives a chat reply the 文件 and 侧问 pages, listing the conversation\'s files without a project switch', async () => {
  await render(<Pane turns={[chat]}/>)
  expect(host.querySelectorAll('.panel-toggle')).toHaveLength(1)
  await click(toggle())
  expect([...host.querySelectorAll('.wb-tabs [role="tab"]')].map(t => t.id)).toEqual(['wb-tab-files', 'wb-tab-btw', 'wb-tab-repo', 'wb-tab-memory'])
  expect($('[aria-label="文件范围"], [aria-label="查看范围"], [aria-label="面板轮次"]')).toBeNull()
  expect([...host.querySelectorAll('.cf-item b')].map(b => b.textContent)).toEqual(['说明.txt'])
})

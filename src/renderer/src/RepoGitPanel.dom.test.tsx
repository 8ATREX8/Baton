// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, MergeFailure, SubtaskInfo } from '../../shared/types'
import type { RepoGitStatus } from '../../shared/repoGit'
import RepoGitPanel, { repoBlockedPaths } from './RepoGitPanel'
import Workbench from './Workbench'

const astra = { agent: 'codex', model: 'astra' }
const edit: SubtaskInfo = { id: 'edit-task', key: 'edit', title: '修改代码', prompt: '', type: 'simple_edit',
  difficulty: 1, acceptance: '', dependsOn: [], status: 'passed', ladder: [astra], attempts: [] }
const job: JobInfo = { id: 'round', title: '改购物车', prompt: '', mode: 'auto', leader: astra, status: 'review', repoPath: 'C:/work/shop',
  createdAt: 1, branch: 'baton/round', baseBranch: 'main', worktreePath: 'C:/work/.wt/round', subtasks: [edit] }

const status = (over: Partial<RepoGitStatus> = {}): RepoGitStatus => ({ branch: 'main', detached: false, operationInProgress: false,
  staged: [{ path: 'src/new-name.ts', originalPath: 'src/old-name.ts', status: 'R' }, { path: 'src/cart.ts', status: 'M' }],
  unstaged: [{ path: 'src/app.ts', status: 'M' }], untracked: [{ path: 'notes/todo.md', status: '?' }], unmerged: [],
  stashes: [{ ref: 'stash@{0}', message: 'On main: 调试日志', createdAt: new Date(Date.now() - 5 * 60_000).toISOString() }],
  truncated: false, ...over })
const clean = (over: Partial<RepoGitStatus> = {}) => status({ staged: [], unstaged: [], untracked: [], stashes: [], ...over })

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root
beforeEach(() => {
  api = {
    repoGitStatus: vi.fn<BatonApi['repoGitStatus']>().mockResolvedValue(status()),
    repoGitDiff: vi.fn<BatonApi['repoGitDiff']>().mockResolvedValue({ text: '@@ -1,2 +1,2 @@\n const a = 1\n-const b = 2\n+const b = 3\n', truncated: false }),
    repoGitStage: vi.fn<BatonApi['repoGitStage']>(), repoGitUnstage: vi.fn<BatonApi['repoGitUnstage']>(),
    repoGitStash: vi.fn<BatonApi['repoGitStash']>(), repoGitStashPop: vi.fn<BatonApi['repoGitStashPop']>(),
    workbenchChanges: vi.fn<BatonApi['workbenchChanges']>().mockResolvedValue({ files: [{ path: 'src/cart.ts', status: 'M', additions: 1, deletions: 1 }], truncated: false }),
    workbenchPatch: vi.fn<BatonApi['workbenchPatch']>().mockResolvedValue({ text: '@@ -1 +1 @@\n-a\n+b\n', truncated: false }),
    merge: vi.fn<BatonApi['merge']>()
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

const render = async (node: ReactNode) => { await act(async () => root.render(node)); await act(async () => {}) }
const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click() })
const button = (name: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')]
  .find(b => b.getAttribute('aria-label') === name || b.textContent?.trim() === name)
const panel = () => host.querySelector<HTMLElement>('section[aria-label="主仓库 Git 状态"]')
const toggle = () => panel()!.querySelector<HTMLButtonElement>('.rg-toggle')!
const group = (name: string) => host.querySelector<HTMLElement>(`section.rg-group[aria-label="${name}"]`)
const open = () => render(<RepoGitPanel jobId="round" defaultOpen/>)
/** An answer the test settles by hand, to look at the panel while a write is still running. */
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (err: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

/** The workbench on its 改动 page, holding its scope in state the way ConversationPane does. */
function Bench({ start, onScope }: { start: string; onScope?: (value: string) => void }) {
  const [value, setValue] = useState(start)
  return <Workbench job={job} turns={[job]} models={null} tab="changes" value={value} onJump={vi.fn()} onTab={vi.fn()}
    onScope={next => { onScope?.(next); setValue(next) }} onInspectTask={vi.fn()} onClose={vi.fn()}/>
}

it('shows nothing when the bridge has no repository reads, as in older builds and tests', async () => {
  vi.stubGlobal('baton', { workbenchChanges: api.workbenchChanges, workbenchPatch: api.workbenchPatch })
  await render(<RepoGitPanel jobId="round" defaultOpen/>)
  expect(host.innerHTML).toBe('')
  await render(<Bench start="job"/>)
  expect(panel()).toBeNull()
  expect(host.querySelector('.wb-change')).not.toBeNull()
})

it('folds to one summary line on the round scope and opens on the project scope', async () => {
  await render(<Bench start="job"/>)
  expect(api.repoGitStatus).toHaveBeenCalledWith('round')
  expect(toggle().getAttribute('aria-expanded')).toBe('false')
  expect(toggle().textContent).toContain('main')
  expect(toggle().textContent).toContain('已暂存 2 · 未暂存 1 · 未跟踪 1 · 储藏 1')
  // Staged files block a merge, so the summary asks for attention.
  expect(panel()!.classList.contains('attention')).toBe(true)
  expect(panel()!.querySelector('.rg-body')).toBeNull()
  // It sits between the merge bar's place and the round's changes.
  expect(panel()!.compareDocumentPosition(host.querySelector('.wb-split')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  await click(toggle())
  expect(toggle().getAttribute('aria-expanded')).toBe('true')
  expect(group('已暂存')).not.toBeNull()

  await act(async () => root.unmount())
  root = createRoot(host)
  api.repoGitStatus.mockResolvedValue(clean({ detached: true }))
  await render(<Bench start="project"/>)
  expect(toggle().getAttribute('aria-expanded')).toBe('true')
  expect(toggle().textContent).toContain('分离 HEAD')
  expect(toggle().textContent).toContain('工作区干净')
  expect(panel()!.classList.contains('attention')).toBe(false)
  expect(panel()!.textContent).toContain('主仓库工作区干净，无本地改动。')
  expect(button('储藏全部本地改动')).toBeUndefined()
})

it('groups staged files with renames, changed and untracked files, and lists the stashes', async () => {
  await open()
  const staged = group('已暂存')!
  expect([...staged.querySelectorAll('.rg-row')].map(r => r.querySelector('.wb-status')!.textContent)).toEqual(['R', 'M'])
  expect(staged.querySelector('.rg-name')!.textContent).toBe('new-name.tssrc/old-name.ts → src/new-name.ts')
  expect(button('全部取消暂存', staged)).not.toBeUndefined()
  expect(button('全部暂存', group('未暂存')!)).not.toBeUndefined()
  expect(button('全部储藏', group('未暂存')!)).not.toBeUndefined()
  expect(button('全部暂存', group('未跟踪')!)).not.toBeUndefined()
  expect(group('未合并冲突')).toBeNull()
  const stash = host.querySelector('section[aria-label="储藏记录"] li')!
  expect(stash.textContent).toContain('stash@{0}')
  expect(stash.textContent).toContain('On main: 调试日志')
  expect(stash.textContent).toContain('5 分钟前')
})

it('warns about an unfinished Git operation and pauses stashing, while staging stays available', async () => {
  api.repoGitStatus.mockResolvedValue(status({ operationInProgress: true, operationMarkers: ['MERGE_HEAD'],
    unmerged: [{ path: 'src/conflict.ts', status: 'U' }] }))
  await open()
  const note = host.querySelector('[role=note]')!
  expect(note.textContent).toContain('主仓库有未完成的 Git 操作')
  expect(note.textContent).toContain('MERGE_HEAD')
  expect(note.textContent).toContain('1 个文件有未解决的冲突')
  expect(toggle().textContent).toContain('有未完成的 Git 操作 · 冲突 1')
  const conflicts = group('未合并冲突')!
  expect(conflicts.textContent).toContain('conflict.ts')
  // Conflicts are only listed: no diff button, no actions.
  expect(conflicts.querySelectorAll('button')).toHaveLength(0)
  for (const name of ['储藏全部本地改动', '仅储藏此文件：src/cart.ts', '全部储藏', '储藏：src/app.ts', '恢复储藏：stash@{0}'])
    expect(button(name)!.disabled, name).toBe(true)
  expect(button('暂存：src/app.ts')!.disabled).toBe(false)
  expect(button('取消暂存：src/cart.ts')!.disabled).toBe(false)
})

it('opens a file’s diff inline with highlighting, closes it, and shows why a diff cannot be read', async () => {
  await open()
  const file = group('未暂存')!.querySelector<HTMLButtonElement>('.rg-file')!
  await click(file)
  expect(api.repoGitDiff).toHaveBeenCalledWith('round', 'src/app.ts', 'unstaged')
  expect(file.getAttribute('aria-expanded')).toBe('true')
  const diff = host.querySelector('[role=region][aria-label="src/app.ts 的差异"]')!
  expect(diff.querySelector('.wb-line.wb-add')!.textContent).toContain('+const b = 3')
  expect(diff.querySelector('.wb-line.wb-del')).not.toBeNull()
  expect(diff.querySelector('.syntax-keyword')!.textContent).toBe('const')
  await click(button('关闭差异', diff))
  expect(host.querySelector('.rg-diff')).toBeNull()

  api.repoGitDiff.mockRejectedValueOnce(new Error("Error invoking remote method 'baton:repoGitDiff': Error: 二进制文件无法预览差异"))
  await click(group('未跟踪')!.querySelector('.rg-file'))
  expect(api.repoGitDiff).toHaveBeenLastCalledWith('round', 'notes/todo.md', 'untracked')
  expect(host.querySelector('.rg-diff')!.textContent).toContain('二进制文件无法预览差异')
})

it('stages, unstages a rename by both paths, unstages everything, and shows the state Git returns', async () => {
  await open()
  const staged = status({ staged: [...status().staged, { path: 'src/app.ts', status: 'M' }], unstaged: [] })
  const pending = deferred<RepoGitStatus>()
  api.repoGitStage.mockReturnValueOnce(pending.promise)
  await click(button('暂存：src/app.ts'))
  expect(api.repoGitStage).toHaveBeenCalledWith('round', ['src/app.ts'])
  // While Git works the panel takes no second write.
  expect(button('暂存：src/app.ts')!.disabled).toBe(true)
  expect(button('全部取消暂存')!.disabled).toBe(true)
  await click(button('暂存：src/app.ts'))
  expect(api.repoGitStage).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve(staged))
  expect(group('未暂存')).toBeNull()
  expect(group('已暂存')!.querySelectorAll('.rg-row')).toHaveLength(3)
  expect(toggle().textContent).toContain('已暂存 3 · 未跟踪 1')

  api.repoGitUnstage.mockResolvedValueOnce(status())
  await click(button('取消暂存：src/new-name.ts'))
  expect(api.repoGitUnstage).toHaveBeenLastCalledWith('round', ['src/new-name.ts', 'src/old-name.ts'])

  api.repoGitUnstage.mockResolvedValueOnce(status({ staged: [], unstaged: [{ path: 'src/cart.ts', status: 'M' }, { path: 'src/app.ts', status: 'M' }] }))
  await click(button('全部取消暂存'))
  expect(api.repoGitUnstage.mock.lastCall).toEqual(['round'])
  expect(group('已暂存')).toBeNull()
  expect(group('未暂存')!.querySelectorAll('.rg-row')).toHaveLength(2)
  expect(panel()!.classList.contains('attention')).toBe(false)

  // 全部暂存 on the changed files names them while untracked files also wait, so those stay untracked.
  api.repoGitStage.mockResolvedValueOnce(status())
  await click(button('全部暂存', group('未暂存')!))
  expect(api.repoGitStage).toHaveBeenLastCalledWith('round', ['src/cart.ts', 'src/app.ts'])
})

it('stashes one file, everything with a note, and reports a stash pop that conflicts', async () => {
  await open()
  api.repoGitStash.mockResolvedValueOnce(status({ staged: [status().staged[0]] }))
  await click(button('仅储藏此文件：src/cart.ts'))
  expect(api.repoGitStash).toHaveBeenLastCalledWith('round', { paths: ['src/cart.ts'] })
  expect(group('已暂存')!.querySelectorAll('.rg-row')).toHaveLength(1)

  await click(button('加备注'))
  const input = host.querySelector<HTMLInputElement>('input[aria-label="储藏备注"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '合并前先放一边')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const stashed = clean({ stashes: [{ ref: 'stash@{0}', message: 'On main: 合并前先放一边' }, ...status().stashes.map(s => ({ ...s, ref: 'stash@{1}' }))] })
  api.repoGitStash.mockResolvedValueOnce(stashed)
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
  expect(api.repoGitStash).toHaveBeenLastCalledWith('round', { message: '合并前先放一边' })
  expect(host.querySelector('input[aria-label="储藏备注"]')).toBeNull()
  expect(panel()!.textContent).toContain('主仓库工作区干净，无本地改动。')
  expect(host.querySelectorAll('section[aria-label="储藏记录"] li')).toHaveLength(2)

  // Pop conflicts: Git keeps the stash, the panel says why and reads the real state again.
  const reads = api.repoGitStatus.mock.calls.length
  api.repoGitStatus.mockResolvedValue(stashed)
  api.repoGitStashPop.mockRejectedValueOnce(new Error("Error invoking remote method 'baton:repoGitStashPop': Error: 恢复储藏失败（储藏记录已保留，请检查主仓库改动是否冲突）：CONFLICT"))
  await click(button('恢复储藏：stash@{1}'))
  expect(api.repoGitStashPop).toHaveBeenCalledWith('round', 'stash@{1}')
  expect(host.querySelector('[role=alert]')!.textContent).toBe('恢复储藏失败（储藏记录已保留，请检查主仓库改动是否冲突）：CONFLICT')
  expect(api.repoGitStatus.mock.calls.length).toBe(reads + 1)
  expect(button('恢复储藏：stash@{1}')!.disabled).toBe(false)

  // A later success clears the error.
  api.repoGitStashPop.mockResolvedValueOnce(status())
  await click(button('恢复储藏：stash@{0}'))
  expect(host.querySelector('[role=alert]')).toBeNull()
  expect(group('未暂存')).not.toBeNull()
})

it('offers 处理主仓库 on a merge the project blocks, switches to the project and marks the blocking files', async () => {
  const blocked: MergeFailure = { ok: false, untouched: true, baseBranch: 'main', summary: '暂存区有改动，请先处理。', preservedFiles: [],
    blockers: [{ reason: 'staged-changes', guidance: '请先提交或取消暂存。',
      items: [{ path: 'src/cart.ts', action: 'M', local: { path: 'src/cart.ts', status: 'modified', staged: true } }] }] }
  api.merge.mockResolvedValueOnce(blocked)
  const onScope = vi.fn()
  await render(<Bench start="job" onScope={onScope}/>)
  expect(button('处理主仓库')).toBeUndefined()
  await click(host.querySelector('[data-merge-bar]'))
  const bar = host.querySelector<HTMLElement>('[aria-label="合并"]')!
  expect(bar.querySelector('[data-merge-bar]')!.textContent).toBe('重试合并')
  await click(button('处理主仓库', bar))
  expect(onScope).toHaveBeenCalledWith('project')
  // The project scope opens the panel; the merge bar no longer needs the shortcut there.
  expect(toggle().getAttribute('aria-expanded')).toBe('true')
  expect(button('处理主仓库')).toBeUndefined()
  const rows = [...group('已暂存')!.querySelectorAll('.rg-row')]
  expect(rows.map(r => !!r.querySelector('.rg-blocking'))).toEqual([false, true])
  expect(host.querySelector('[data-merge-bar]')!.textContent).toBe('重试合并')
})

it('keeps the shortcut away from blocks the project cannot clear, and collects the blocking paths', async () => {
  api.merge.mockResolvedValueOnce({ ok: false, untouched: true, baseBranch: 'main', summary: '分支之间存在冲突。', preservedFiles: [],
    blockers: [{ reason: 'merge-conflict', guidance: '请让 AI 修复。', items: [] }] })
  await render(<Bench start="job"/>)
  await click(host.querySelector('[data-merge-bar]'))
  expect(host.querySelector('[data-merge-bar]')!.textContent).toBe('重试合并')
  expect(button('处理主仓库')).toBeUndefined()

  expect(repoBlockedPaths([{ reason: 'merge-conflict', items: [{ path: 'a' }] }])).toBeUndefined()
  expect([...repoBlockedPaths([
    { reason: 'path-overlap', items: [{ path: 'out/new.ts', relatedPath: 'out', local: { path: 'out', originalPath: 'old/out' } }] },
    { reason: 'check-failed', items: [{ path: 'ignored.ts' }] }
  ])!]).toEqual(['out/new.ts', 'out', 'old/out'])
})

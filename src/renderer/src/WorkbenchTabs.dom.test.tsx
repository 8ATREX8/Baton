// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { JobInfo } from '../../shared/types'
import type { WorkbenchScope } from '../../shared/workbench'
import Workbench from './Workbench'
import { WorkbenchFiles } from './WorkbenchFiles'

const scope: WorkbenchScope = { jobId: 'round', target: 'project' }
const texts: Record<string, string> = {
  'src/a.ts': 'const a = 1\n',
  'src/b.ts': 'const b = 2\n',
  'lib/b.ts': 'export {}\n',
  'page.html': '<h1>Hello</h1><script>document.title = "x"</script>',
  'crlf.txt': 'one\r\ntwo\r\n',
  'big.log': 'start of a long log'
}
const entries = Object.keys(texts).map(path => ({ name: path.split('/').pop()!, path, kind: 'file' as const }))

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

function stub(extra: Record<string, unknown> = {}) {
  const api = {
    workbenchFiles: vi.fn(async () => ({ entries, truncated: false })),
    workbenchRead: vi.fn(async (_scope: WorkbenchScope, path: string) => ({ text: texts[path] ?? '', truncated: path === 'big.log' })),
    workbenchWrite: vi.fn(async (_scope: WorkbenchScope, path: string, text: string) => ({ path, bytes: text.length })),
    ...extra
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return api
}

async function mount(element: ReactNode) {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async () => root.render(element))
  await act(async () => {})
  const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T & HTMLElement>(selector)
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text || b.getAttribute('aria-label') === text)
  const click = (el: Element | null | undefined) => act(async () => { (el as HTMLElement).click() })
  const tabs = () => [...host.querySelectorAll('.wb-ftab')].map(t => (t.getAttribute('data-path') ?? 'snippet') + (t.hasAttribute('data-active') ? '*' : ''))
  const openFile = (path: string) => click($('.wb-file[data-path="' + path + '"]'))
  const key = (el: Element, key: string, init: KeyboardEventInit = {}) =>
    act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })) })
  const type = (text: string) => act(async () => {
    const box = $<HTMLTextAreaElement>('textarea.wb-editor')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text)
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return { host, root, $, button, click, tabs, openFile, key, type }
}

it('opens each clicked file in its own tab, switches with the arrow keys, and closes with × or a middle click', async () => {
  stub()
  const ui = await mount(<WorkbenchFiles scope={scope} live={false}/>)
  expect(ui.$('.wb-tabbed')).toBeNull()
  await ui.openFile('src/a.ts')
  await ui.openFile('src/b.ts')
  expect(ui.tabs()).toEqual(['src/a.ts', 'src/b.ts*'])
  expect(ui.$('.wb-preview')?.getAttribute('data-path')).toBe('src/b.ts')
  // The tab shows the name, and its full path on hover.
  const tab = ui.$('.wb-ftab[data-path="src/a.ts"] [role=tab]')!
  expect(tab.textContent).toBe('a.ts')
  expect(tab.getAttribute('title')).toBe('src/a.ts')
  // Reopening an open file selects its tab rather than adding another.
  await ui.openFile('src/a.ts')
  expect(ui.tabs()).toEqual(['src/a.ts*', 'src/b.ts'])
  expect(ui.$('.wb-file[aria-current]')?.getAttribute('data-path')).toBe('src/a.ts')

  // Two files called b.ts show their folders.
  await ui.openFile('lib/b.ts')
  expect([...ui.host.querySelectorAll('.wb-ftab [role=tab]')].map(t => t.textContent)).toEqual(['a.ts', 'b.tssrc', 'b.tslib'])

  ui.$('.wb-ftab[data-active] [role=tab]')!.focus()
  await ui.key(document.activeElement!, 'ArrowRight')
  expect(ui.tabs()).toEqual(['src/a.ts*', 'src/b.ts', 'lib/b.ts'])
  expect(document.activeElement?.closest('.wb-ftab')?.getAttribute('data-path')).toBe('src/a.ts')
  await ui.key(document.activeElement!, 'ArrowLeft')
  expect(ui.tabs()).toEqual(['src/a.ts', 'src/b.ts', 'lib/b.ts*'])

  // Closing the open tab selects the one to its right, or else the one to its left.
  await ui.click(ui.$('.wb-ftab[data-path="src/a.ts"]')!.querySelector('[role=tab]'))
  await ui.click(ui.button('关闭 a.ts'))
  expect(ui.tabs()).toEqual(['src/b.ts*', 'lib/b.ts'])
  await act(async () => { ui.$('.wb-ftab[data-path="lib/b.ts"]')!.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true })) })
  expect(ui.tabs()).toEqual(['src/b.ts*'])
  await ui.key(ui.$('.wb-ftab [role=tab]')!, 'Delete')
  expect(ui.tabs()).toEqual([])
  expect(ui.$('.wb-tabbed')).toBeNull()
  expect(ui.$('.wb-browser')?.getAttribute('data-preview')).toBe('false')
  await act(async () => ui.root.unmount())
})

it('adds a file linked from the conversation as another tab, and the workbench keeps the tabs across pages', async () => {
  stub({ workbenchChanges: vi.fn(async () => ({ files: [], truncated: false })) })
  const job: JobInfo = { id: 'round', title: '改文件', prompt: '', repoPath: 'C:/work/shop', mode: 'manual', status: 'merged',
    createdAt: 1, worktreePath: '', branch: '', baseBranch: 'main', subtasks: [] }
  const props = { job, turns: [job], models: null, value: 'project', onJump: vi.fn(), onTab: vi.fn(), onScope: vi.fn(), onInspectTask: vi.fn(), onClose: vi.fn() }
  const ui = await mount(<Workbench {...props} tab="files" linkedFile={{ path: 'src/a.ts', nonce: 1 }}/>)
  await ui.openFile('src/b.ts')
  await act(async () => ui.root.render(<Workbench {...props} tab="files" linkedFile={{ path: 'page.html', nonce: 2 }}/>))
  expect(ui.tabs()).toEqual(['src/a.ts', 'src/b.ts', 'page.html*'])
  // Over on 改动 and back: the same tabs, and the old link does not take the selection back.
  await act(async () => ui.root.render(<Workbench {...props} tab="changes" linkedFile={{ path: 'page.html', nonce: 2 }}/>))
  expect(ui.$('.wb-ftabs')).toBeNull()
  await act(async () => ui.root.render(<Workbench {...props} tab="files" linkedFile={{ path: 'page.html', nonce: 2 }}/>))
  await act(async () => {})
  expect(ui.tabs()).toEqual(['src/a.ts', 'src/b.ts', 'page.html*'])
  await ui.click(ui.$('.wb-ftab[data-path="src/a.ts"] [role=tab]'))
  await act(async () => ui.root.render(<Workbench {...props} tab="changes" linkedFile={{ path: 'page.html', nonce: 2 }}/>))
  await act(async () => ui.root.render(<Workbench {...props} tab="files" linkedFile={{ path: 'page.html', nonce: 2 }}/>))
  expect(ui.tabs()).toEqual(['src/a.ts*', 'src/b.ts', 'page.html'])
  await ui.click(ui.button('编辑'))
  await ui.type('const a = 42\n')
  for (const tab of ['repo', 'memory'] as const) {
    await act(async () => ui.root.render(<Workbench {...props} tab={tab} linkedFile={{ path: 'page.html', nonce: 2 }}/>))
    expect(ui.$('.wb-ftabs')).toBeNull()
  }
  await act(async () => ui.root.render(<Workbench {...props} tab="files" linkedFile={{ path: 'page.html', nonce: 2 }}/>))
  expect(ui.$<HTMLTextAreaElement>('textarea.wb-editor')?.value).toBe('const a = 42\n')
  expect(ui.$('.wb-ftab[data-path="src/a.ts"]')?.hasAttribute('data-dirty')).toBe(true)
  await act(async () => ui.root.unmount())
})

it('previews an .html file in a sandbox without same-origin, with viewport sizes and a source view', async () => {
  stub()
  const ui = await mount(<WorkbenchFiles scope={scope} live={false}/>)
  await ui.openFile('page.html')
  const frame = ui.$<HTMLIFrameElement>('iframe.wb-html-frame')!
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
  expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin')
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
  expect(frame.getAttribute('srcdoc')).toBe(texts['page.html'])
  await ui.click(ui.button('平板'))
  expect(frame.style.width).toBe('768px')
  await ui.click(ui.button('手机'))
  expect(frame.style.width).toBe('390px')
  expect(ui.$('.wb-html-stage')?.getAttribute('data-viewport')).toBe('mobile')
  await ui.click(ui.button('源码'))
  expect(ui.$('iframe')).toBeNull()
  expect(ui.$('[aria-label="预览视口"]')).toBeNull()
  expect(ui.$('.wb-source .wb-line code')?.textContent).toBe(texts['page.html'])
  await act(async () => ui.root.unmount())
})

it('edits in place and saves with Ctrl+S, and an edited HTML page previews the draft', async () => {
  const api = stub()
  const ui = await mount(<WorkbenchFiles scope={scope} live={false} editable/>)
  await ui.openFile('page.html')
  await ui.click(ui.button('编辑'))
  const box = ui.$<HTMLTextAreaElement>('textarea.wb-editor')!
  expect(box.value).toBe(texts['page.html'])
  expect(document.activeElement).toBe(box)
  expect(ui.button('保存（Ctrl+S）')?.disabled).toBe(true)
  await ui.type('<h1>Changed</h1>')
  expect(ui.$('.wb-edit-state')?.textContent).toBe('● 未保存')
  expect(ui.$('.wb-ftab[data-path="page.html"]')?.hasAttribute('data-dirty')).toBe(true)
  expect(ui.$('.wb-ftab-dot')?.getAttribute('aria-label')).toBe('未保存')
  // 预览 shows what is being typed.
  await ui.click(ui.button('预览'))
  expect(ui.$('iframe.wb-html-frame')?.getAttribute('srcdoc')).toBe('<h1>Changed</h1>')
  await ui.click(ui.button('源码'))

  await ui.key(ui.$('textarea.wb-editor')!, 's', { ctrlKey: true })
  expect(api.workbenchWrite).toHaveBeenCalledWith(scope, 'page.html', '<h1>Changed</h1>')
  expect(ui.$('textarea')).toBeNull()
  expect(ui.$('.wb-ftab')?.hasAttribute('data-dirty')).toBe(false)
  expect(ui.$('.wb-source .wb-line code')?.textContent).toBe('<h1>Changed</h1>')
  await ui.click(ui.button('预览'))
  expect(ui.$('iframe.wb-html-frame')?.getAttribute('srcdoc')).toBe('<h1>Changed</h1>')
  await act(async () => ui.root.unmount())
})

it('keeps the draft and shows the error when a save fails, and keeps a file’s CRLF line ends', async () => {
  const api = stub({ workbenchWrite: vi.fn().mockRejectedValueOnce(new Error('文件超过 256 KiB，无法在工作台直接保存'))
    .mockResolvedValue({ path: 'crlf.txt', bytes: 1 }) })
  const ui = await mount(<WorkbenchFiles scope={scope} live={false} editable/>)
  await ui.openFile('crlf.txt')
  await ui.click(ui.button('编辑'))
  expect(ui.$<HTMLTextAreaElement>('textarea')!.value).toBe('one\ntwo\n')
  await ui.type('one\nthree\n')
  await ui.click(ui.button('保存（Ctrl+S）'))
  expect(ui.$('[role=alert]')?.textContent).toContain('文件超过 256 KiB，无法在工作台直接保存')
  expect(ui.$<HTMLTextAreaElement>('textarea')!.value).toBe('one\nthree\n')
  await ui.key(ui.$('textarea')!, 's', { metaKey: true })
  expect(api.workbenchWrite).toHaveBeenLastCalledWith(scope, 'crlf.txt', 'one\r\nthree\r\n')
  expect(ui.$('[role=alert]')).toBeNull()
  expect([...ui.host.querySelectorAll('.wb-source .wb-line code')].map(c => c.textContent)).toEqual(['one', 'three'])
  await act(async () => ui.root.unmount())
})

it('shows 只读 instead of 编辑 for a read-only scope or a truncated file', async () => {
  stub()
  const readOnly = await mount(<WorkbenchFiles scope={{ jobId: 'round', target: 'subtask', subtaskId: 's1' }} live={false}/>)
  await readOnly.openFile('src/a.ts')
  expect(readOnly.button('编辑')).toBeUndefined()
  expect(readOnly.$('.wb-reader-tools small')?.textContent).toBe('只读 · 1 行')
  await act(async () => readOnly.root.unmount())

  const editable = await mount(<WorkbenchFiles scope={scope} live={false} editable/>)
  await editable.openFile('src/a.ts')
  expect(editable.button('编辑')).toBeDefined()
  expect(editable.$('.wb-reader-tools small')?.textContent).toBe('1 行')
  await editable.openFile('big.log')
  expect(editable.button('编辑')).toBeUndefined()
  expect(editable.$('.wb-reader-tools small')?.textContent).toBe('只读 · 1 行')
  await act(async () => editable.root.unmount())
})

it('stops refreshing a live file while it is edited, and asks before Esc or × throws a draft away', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const api = stub()
  const ui = await mount(<WorkbenchFiles scope={scope} live editable/>)
  await ui.openFile('src/a.ts')
  const reads = () => api.workbenchRead.mock.calls.length
  await act(async () => { vi.advanceTimersByTime(2600) })
  expect(reads()).toBe(2)
  await ui.click(ui.button('编辑'))
  const editingStarted = reads()
  await ui.type('const a = 3\n')
  await act(async () => { vi.advanceTimersByTime(8000) })
  expect(reads()).toBe(editingStarted)
  expect(ui.$<HTMLTextAreaElement>('textarea')!.value).toBe('const a = 3\n')

  // Esc asks first; Esc again goes back to the draft.
  await ui.key(ui.$('textarea')!, 'Escape')
  expect(ui.$('[aria-label="放弃修改"]')?.textContent).toContain('a.ts')
  await ui.key(document.activeElement!, 'Escape')
  expect(ui.$('[aria-label="放弃修改"]')).toBeNull()
  expect(ui.$('textarea')).not.toBeNull()

  // Another tab keeps the draft; closing the edited tab asks before it discards it.
  await ui.openFile('src/b.ts')
  await ui.click(ui.$('.wb-ftab[data-path="src/a.ts"] [role=tab]'))
  expect(ui.$<HTMLTextAreaElement>('textarea')!.value).toBe('const a = 3\n')
  await ui.click(ui.button('关闭 a.ts'))
  expect(ui.$('[aria-label="关闭未保存的文件"]')?.textContent).toContain('a.ts 有未保存的修改')
  expect(ui.tabs()).toEqual(['src/a.ts*', 'src/b.ts'])
  await ui.click(ui.button('继续编辑'))
  expect(ui.tabs()).toEqual(['src/a.ts*', 'src/b.ts'])
  await act(async () => { ui.$('.wb-ftab[data-path="src/a.ts"]')!.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true })) })
  await ui.click(ui.button('放弃修改并关闭'))
  expect(ui.tabs()).toEqual(['src/b.ts*'])
  expect(api.workbenchWrite).not.toHaveBeenCalled()
  await act(async () => ui.root.unmount())
})

it('shows a snippet sent from the conversation as a temporary tab beside the open files', async () => {
  stub()
  const onClose = vi.fn()
  const snippet = { kind: 'html' as const, lang: 'html', code: '<p>snippet</p>', nonce: 7 }
  const ui = await mount(<WorkbenchFiles scope={scope} live={false} snippet={snippet} onCloseSnippet={onClose}/>)
  expect(ui.tabs()).toEqual(['snippet*'])
  expect(ui.$('.wb-ftab[data-snippet] [role=tab]')?.textContent).toBe('HTML 预览')
  expect(ui.$('iframe.wb-html-frame')?.getAttribute('srcdoc')).toBe('<p>snippet</p>')
  await ui.openFile('src/a.ts')
  expect(ui.tabs()).toEqual(['snippet', 'src/a.ts*'])
  await ui.click(ui.$('.wb-ftab[data-snippet] [role=tab]'))
  await ui.click(ui.button('关闭 HTML 预览'))
  expect(onClose).toHaveBeenCalledTimes(1)
  await act(async () => ui.root.render(<WorkbenchFiles scope={scope} live={false} onCloseSnippet={onClose}/>))
  expect(ui.tabs()).toEqual(['src/a.ts*'])
  await act(async () => ui.root.unmount())
})

const review: JobInfo = { id: 'round', title: '改文件', prompt: '', repoPath: 'C:/work/shop', mode: 'manual', status: 'review',
  createdAt: 1, worktreePath: 'C:/drafts/round', branch: 'baton/round', baseBranch: 'main', subtasks: [], workbench: { base: 'b0' } }
const changed = [
  { path: 'src/app/cart.ts', status: 'M' as const, additions: 3, deletions: 1 },
  { path: 'README.md', status: 'A' as const, additions: 2, deletions: 0 }
]

async function mountChanges(job: JobInfo, revert = vi.fn(), value = 'job') {
  let files = changed
  const api = {
    workbenchChanges: vi.fn(async () => ({ files, truncated: false })),
    workbenchPatch: vi.fn(async (_scope: WorkbenchScope, path: string) => ({ text: '@@ -1 +1 @@\n-' + path + ' before\n+' + path + ' after\n', truncated: false })),
    workbenchRevertFile: vi.fn(async (s: WorkbenchScope, path: string) => {
      await revert(s, path)
      files = files.filter(f => f.path !== path)
      return { path, revision: 'c1', remainingFiles: files.length }
    })
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const ui = await mount(<Workbench job={job} turns={[job]} models={null} tab="changes" value={value}
    onJump={vi.fn()} onTab={vi.fn()} onScope={vi.fn()} onInspectTask={vi.fn()} onClose={vi.fn()}/>)
  return { ...ui, api, current: () => ui.$('.wb-change[aria-current]')?.getAttribute('data-path') }
}

it('reverts one changed file after an inline confirmation, then moves to the next file', async () => {
  const ui = await mountChanges(review)
  expect(ui.current()).toBe('src/app/cart.ts')
  await ui.click(ui.button('还原此文件'))
  const ask = ui.$('[aria-label="确认还原"]')!
  expect(ask.textContent).toContain('cart.ts')
  expect(ask.textContent).toContain('文件回到这轮改动之前的内容')
  expect(document.activeElement?.textContent).toBe('取消')
  await ui.click(ui.button('取消'))
  expect(ui.$('[aria-label="确认还原"]')).toBeNull()

  await ui.click(ui.button('还原此文件'))
  await ui.click(ui.button('确认还原'))
  await act(async () => {})
  expect(ui.api.workbenchRevertFile).toHaveBeenCalledWith({ jobId: 'round', target: 'job' }, 'src/app/cart.ts')
  expect([...ui.host.querySelectorAll('.wb-change')].map(b => b.getAttribute('data-path'))).toEqual(['README.md'])
  expect(ui.current()).toBe('README.md')
  expect(ui.$('.wb-patch')?.getAttribute('data-path')).toBe('README.md')
  expect(ui.$('[aria-label="确认还原"]')).toBeNull()

  await ui.click(ui.button('还原此文件'))
  expect(ui.$('[aria-label="确认还原"]')?.textContent).toContain('这个新文件会被删除')
  await ui.click(ui.button('确认还原'))
  await act(async () => {})
  expect(ui.$('[role=status]')?.textContent).toBe('这个范围没有文件改动。')
  await act(async () => ui.root.unmount())
})

it('keeps the file and says why when a revert fails, and offers no revert outside a waiting draft', async () => {
  const failing = await mountChanges(review, vi.fn(async () => { throw new Error('当前回合正在合并或清理中，请稍后再试') }))
  await failing.click(failing.button('还原此文件'))
  await failing.click(failing.button('确认还原'))
  expect(failing.$('[role=alert]')?.textContent).toBe('还原失败：当前回合正在合并或清理中，请稍后再试')
  expect(failing.host.querySelectorAll('.wb-change')).toHaveLength(2)
  expect(failing.button('确认还原')?.disabled).toBe(false)
  await act(async () => failing.root.unmount())

  const blocked: [JobInfo, string][] = [[{ ...review, mergeIntent: { revision: 'r', files: [] } }, 'job'], [{ ...review, status: 'merged' }, 'job'],
    [{ ...review, chatWorkspace: { id: 'w', base: 'b', start: 's', supersededBy: 'next' } }, 'job'], [review, 'project']]
  for (const [job, value] of blocked) {
    const ui = await mountChanges(job, vi.fn(), value)
    expect(ui.$('.wb-patch')).not.toBeNull()
    expect(ui.button('还原此文件')).toBeUndefined()
    await act(async () => ui.root.unmount())
    document.body.innerHTML = ''
  }
})

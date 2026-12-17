// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo } from '../../shared/types'
import { collectConversationFiles } from '../../shared/conversationFiles'
import ConversationFiles, { parseTable } from './ConversationFiles'
import ConversationPane from './ConversationPane'
import type { WorkbenchTab } from './Workbench'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra' }, sonnet = { agent: 'claude', model: 'sonnet' }
const models: Models = {
  codex: [{ id: 'astra', label: 'Astra', provider: 'openai', tier: 'strong', connectionName: 'Codex' }],
  claude: [{ id: 'sonnet', label: 'Sonnet', provider: 'anthropic', tier: 'strong', connectionName: 'Claude' }]
}
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
const turn = (id: string, over: Partial<JobInfo> = {}): JobInfo => ({ id, title: id, prompt: '问题 ' + id, mode: 'auto', leader: astra,
  status: 'answered', repoPath: 'C:/work/shop', createdAt: 1, branch: '', baseBranch: 'main', worktreePath: '', subtasks: [], ...over })
const dispatch = [
  turn('r1', { attachments: [{ id: '1', name: '草图.png', kind: 'image', mimeType: 'image/png', size: 9 },
    { id: '2', name: '需求.docx', kind: 'file', mimeType: 'application/octet-stream', size: 2048 }] }),
  turn('r2', { status: 'merged', changedFiles: [{ path: 'docs/报告.pdf', status: 'A', additions: 0, deletions: 0 },
    { path: 'src/app.ts', status: 'M', additions: 2, deletions: 1 }] }),
  turn('r3', { status: 'review', workbench: { base: 'a'.repeat(40) }, attachments: [{ id: '1', name: '数据.csv', kind: 'file', mimeType: 'text/csv', size: 30 }] })
]

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root
beforeEach(() => {
  api = {
    getEvents: vi.fn(async () => []), onTaskEvent: vi.fn(() => () => {}), getDiff: vi.fn(async () => []),
    workbenchChanges: vi.fn(async () => ({ files: [{ path: 'out/销量.xlsx', status: 'A' }, { path: 'src/x.ts', status: 'A' }], truncated: false })),
    workbenchMedia: vi.fn(async () => ({ mimeType: 'image/png', data: png })),
    readOutput: vi.fn(async () => ({ mimeType: 'image/png', data: png })),
    workbenchFiles: vi.fn(async () => ({ entries: [], truncated: false })),
    readAttachment: vi.fn(async (_job: string, id: string) => id === '1' ? (_job === 'r3' ? new TextEncoder().encode('名称,数量\n"苹果, 红",3\n梨,5') : png) : new Uint8Array(2)),
    openConversationFile: vi.fn<BatonApi['openConversationFile']>(async () => {}),
    saveConversationFile: vi.fn<BatonApi['saveConversationFile']>(async () => true)
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:baton/1')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const render = (node: ReactNode) => act(async () => root.render(node))
const flush = () => act(async () => {})
const click = (el: Element | null) => act(async () => (el as HTMLElement).click())
const button = (label: string) => host.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')
const toggle = () => host.querySelector<HTMLButtonElement>('.panel-toggle')!
const names = () => [...host.querySelectorAll('.cf-item b')].map(b => b.textContent)

/** The pane with the workbench tab held in state, as App holds it. */
function Pane({ turns, onJump = vi.fn() }: { turns: JobInfo[]; onJump?: (job: JobInfo) => void }) {
  const [tab, setTab] = useState<WorkbenchTab | null>(null)
  return <ConversationPane turns={turns} location={null} models={models} strategies={[]} workbenchTab={tab} onWorkbenchTab={setTab}
    onSent={vi.fn()} onJump={onJump}/>
}

it('opens conversation files through the workbench and counts them on the 文件 tab', async () => {
  await render(<Pane turns={dispatch}/>)
  // Before the page opens, only files known from the records are counted; no Git read happens.
  expect(toggle().textContent).toBe('工作台')
  expect(toggle().getAttribute('aria-label')).toBe('打开工作台')
  expect(api.workbenchChanges).not.toHaveBeenCalled()

  await click(toggle())
  await flush()
  expect(api.workbenchChanges).toHaveBeenCalledWith({ jobId: 'r3', target: 'job' })
  expect(host.querySelector('#wb-tab-files .wb-tab-badge')?.textContent).toBe('5')
  expect(toggle().getAttribute('aria-expanded')).toBe('true')
  const panel = host.querySelector('#conversation-workbench')!
  expect(panel.classList.contains('wb')).toBe(true)
  expect(panel.querySelector('.wb-resize')).not.toBeNull()
  expect(host.querySelector('#wb-tab-files')!.getAttribute('aria-selected')).toBe('true')
  // The switch counts the conversation's files, so it opens on them rather than on the project tree.
  const scope = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="文件范围"] button')].map(b => [b.textContent, b.getAttribute('aria-pressed')])
  expect(scope()).toEqual([['会话文件 · 5', 'true'], ['项目文件', 'false']])
  expect(names()).toEqual(['销量.xlsx', '数据.csv', '报告.pdf', '草图.png', '需求.docx'])
  await click(host.querySelector('[aria-label="文件范围"] button:last-child'))
  expect(host.querySelector('.cf')).toBeNull()
  expect(api.workbenchFiles).toHaveBeenCalled()

  // Switching pages preserves the file scope until the user selects another scope.
  await click(host.querySelector('#wb-tab-changes'))
  expect(host.querySelector('#wb-tab-changes')!.getAttribute('aria-selected')).toBe('true')
  expect(host.querySelector('.cf')).toBeNull()
  expect(toggle().getAttribute('aria-expanded')).toBe('true')
  await click(host.querySelector('#wb-tab-files'))
  expect(host.querySelector('#wb-tab-files')!.getAttribute('aria-selected')).toBe('true')
  expect(scope()[1][1]).toBe('true')
  await click(host.querySelector('[aria-label="文件范围"] button:first-child'))
  expect(scope()[0][1]).toBe('true')

  // The same frame as before: Ctrl+Shift+F for full screen, Esc leaves full screen and then closes.
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true })) })
  expect(host.querySelector('#conversation-workbench')!.classList.contains('full')).toBe(true)
  const esc = () => act(async () => { host.querySelector('#conversation-workbench .cf-search input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  await esc()
  expect(host.querySelector('#conversation-workbench')!.classList.contains('full')).toBe(false)
  await esc()
  expect(host.querySelector('#conversation-workbench')).toBeNull()
  expect(document.activeElement).toBe(toggle())
})

it('对话标题可以直达改动和会话文件，点开文件前不额外读取交付目录', async () => {
  await render(<Pane turns={dispatch}/>)
  expect(api.workbenchChanges).not.toHaveBeenCalled()
  await click(button('查看当前轮次改动'))
  expect(host.querySelector('#wb-tab-changes')?.getAttribute('aria-selected')).toBe('true')
  await click(toggle())
  await click(button('查看对话文件'))
  await flush()
  expect(host.querySelector('#wb-tab-files')?.getAttribute('aria-selected')).toBe('true')
  expect(names()).toContain('销量.xlsx')
})

it('filters by source, type, model and name', async () => {
  const chat = turn('c1', { mode: 'manual', manualChat: true, manual: sonnet, outputs: [
    { id: 'o1', name: '海报.png', mimeType: 'image/png', size: 100, producer: sonnet },
    { id: 'o2', name: '提纲.md', mimeType: 'text/markdown', size: 10, producer: astra }
  ] })
  await render(<Pane turns={[...dispatch, chat]}/>)
  await click(toggle())
  await flush()
  const origin = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="文件来源"] button')].find(b => b.textContent === label)!
  await click(origin('我发送的'))
  expect(names()).toEqual(['数据.csv', '草图.png', '需求.docx'])
  await click(origin('AI 生成的'))
  expect(names()).toEqual(['海报.png', '提纲.md', '销量.xlsx', '报告.pdf'])
  const pick = async (label: string, value: string) => {
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!
    select.value = value
    await act(async () => { select.dispatchEvent(new Event('change', { bubbles: true })) })
  }
  await pick('生成模型', 'claude/sonnet')
  expect(names()).toEqual(['海报.png'])
  await pick('生成模型', '')
  await pick('文件类型', 'document')
  expect(names()).toEqual(['销量.xlsx', '报告.pdf'])
  expect(host.querySelector('.cf-item small')!.textContent).toContain('Excel')
  await click(origin('全部'))
  await pick('文件类型', '')
  const search = host.querySelector<HTMLInputElement>('input[aria-label="按文件名搜索"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'docs/')
    search.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(names()).toEqual(['报告.pdf'])
})

it('says a discussion generates no files when asked for AI files in a read-only discussion', async () => {
  const turns = [turn('d1', { mode: 'consensus', attachments: [{ id: '1', name: '草图.png', kind: 'image', mimeType: 'image/png', size: 9 }] })]
  await render(<ConversationFiles turns={turns} files={collectConversationFiles(turns)} models={models} onJump={vi.fn()}/>)
  await click([...host.querySelectorAll<HTMLButtonElement>('[aria-label="文件来源"] button')].find(b => b.textContent === 'AI 生成的')!)
  expect(host.querySelector('.cf-body')!.textContent).toContain('讨论只读，不生成文件。')
})

it('previews images, tables and documents, jumps to the message, and opens or saves through the main process', async () => {
  const onJump = vi.fn()
  await render(<Pane turns={dispatch} onJump={onJump}/>)
  await click(toggle())
  await flush()
  const item = (name: string) => [...host.querySelectorAll('.cf-list li')].find(li => li.querySelector('b')!.textContent === name)!

  await click(item('草图.png').querySelector('.cf-item'))
  await flush()
  expect(api.readAttachment).toHaveBeenCalledWith('r1', '1')
  expect(host.querySelector('.cf-preview img')!.getAttribute('src')).toBe('blob:baton/1')

  await click(item('销量.xlsx').querySelector('.cf-item'))
  expect(host.querySelector('.cf-preview .cf-card')!.textContent).toContain('Excel 文档')
  expect(api.workbenchRead).toBeUndefined()

  await click(item('数据.csv').querySelector('.cf-item'))
  await flush()
  expect([...host.querySelectorAll('.cf-table tr')].map(tr => [...tr.children].map(c => c.textContent))).toEqual([['名称', '数量'], ['苹果, 红', '3'], ['梨', '5']])

  await click(button('定位 报告.pdf 所在消息'))
  expect(onJump).toHaveBeenCalledWith(dispatch[1])
  await click(button('用系统应用打开 报告.pdf'))
  expect(api.openConversationFile).toHaveBeenCalledWith({ jobId: 'r2', source: 'workbench', path: 'docs/报告.pdf' })
  expect(host.querySelector('.cf-notice')!.textContent).toBe('已用系统默认应用打开 报告.pdf')
  await click(button('另存 需求.docx'))
  expect(api.saveConversationFile).toHaveBeenCalledWith({ jobId: 'r1', source: 'attachment', id: '2' })
  expect(host.querySelector('.cf-notice')!.textContent).toBe('已另存 需求.docx')

  api.openConversationFile.mockRejectedValueOnce(new Error("Error invoking remote method 'baton:openConversationFile': Error: 文件内容与 .pdf 格式不符，未打开"))
  await click(button('用系统应用打开 报告.pdf'))
  expect(host.querySelector('.cf-notice[role="alert"]')!.textContent).toBe('文件内容与 .pdf 格式不符，未打开')
})

it('disables opening file types outside the whitelist', async () => {
  await render(<Pane turns={[turn('x', { attachments: [{ id: '1', name: 'setup.exe', kind: 'file', mimeType: 'application/octet-stream', size: 1 },
    { id: '2', name: 'page.html', kind: 'file', mimeType: 'text/plain', size: 1 }] })]}/>)
  await click(toggle())
  for (const name of ['setup.exe', 'page.html']) {
    expect(button('用系统应用打开 ' + name)!.disabled, name).toBe(true)
    expect(button('另存 ' + name)!.disabled, name).toBe(true)
  }
})

it('parses quoted CSV fields', () => {
  expect(parseTable('a,"b ""q""",c\r\n"多\n行",2,3\n', ',')).toEqual([['a', 'b "q"', 'c'], ['多\n行', '2', '3']])
  expect(parseTable('x\ty', '\t')).toEqual([['x', 'y']])
  expect(parseTable('1\n2\n3\n', ',', 2)).toEqual([['1'], ['2']])
})

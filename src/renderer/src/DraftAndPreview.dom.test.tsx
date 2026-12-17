// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, JobInfo, Settings, Strategy } from '../../shared/types'
import type { HistoryRow } from '../../shared/jobSync'
import { collectConversationFiles } from '../../shared/conversationFiles'
import Composer from './Composer'
import ConversationPane from './ConversationPane'
import ConversationList from './ConversationList'
import ConversationFiles from './ConversationFiles'
import TurnOutputs from './TurnOutputs'
import {
  chatDraftKey, DRAFT_STORAGE_KEY, flushDrafts, hasComposerDraft, newDraftKey, readDraftAttachments, readDraftText,
  resetDraftMemory, writeDraftAttachments, writeDraftText
} from './composerDrafts'
import type { Models } from './ui'

const astra = { agent: 'codex', model: 'astra@high' }
const models: Models = { codex: [{ id: astra.model, label: '6.2 Astra · high', provider: 'openai', tier: 'strong' }] }
const ladders = { easy: [astra], medium: [astra], hard: [astra], design: [astra] }
const balanced = { id: 'balanced', name: '均衡', description: '', planner: astra, reviewer: astra, ladders } as unknown as Strategy
const settings = { activeStrategyId: balanced.id, maxParallel: 2, repos: {} } as unknown as Settings
let repo = ''
const turn = (over: Partial<JobInfo>): JobInfo => ({ id: 'first', title: '当前对话', prompt: '检查项目', mode: 'manual', manual: astra, manualChat: true,
  chatPermissionApplied: true, permissionMode: 'auto', status: 'answered', repoPath: repo, createdAt: 1,
  branch: '', baseBranch: 'main', worktreePath: '', subtasks: [], ...over })

const enc = (text: string) => new TextEncoder().encode(text)
const PDF = enc('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n')
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
const note = { name: '说明.txt', mimeType: 'text/plain', data: enc('AB') }

let api: Record<string, ReturnType<typeof vi.fn>>, host: HTMLDivElement, root: Root, n = 0, blobs: string[]
beforeEach(() => {
  repo = 'C:/work/draft-' + ++n
  resetDraftMemory()
  localStorage.clear()
  api = {
    checkFolder: vi.fn<BatonApi['checkFolder']>().mockResolvedValue({ exists: true, git: true }),
    run: vi.fn<BatonApi['run']>().mockImplementation(async input => turn({ id: 'new', prompt: 'prompt' in input ? input.prompt : '' })),
    followUp: vi.fn<BatonApi['followUp']>().mockImplementation(async (_id, prompt) => turn({ id: 'second', prompt })),
    pickAttachments: vi.fn<BatonApi['pickAttachments']>().mockResolvedValue([note]),
    readAttachment: vi.fn<BatonApi['readAttachment']>().mockResolvedValue(PNG),
    getArcAgi2: vi.fn().mockRejectedValue(Error('offline')), getOctathlon: vi.fn<BatonApi['getOctathlon']>().mockRejectedValue(Error('offline')),
    getEvents: vi.fn<BatonApi['getEvents']>().mockResolvedValue([]),
    onTaskEvent: vi.fn<BatonApi['onTaskEvent']>().mockReturnValue(() => {}),
    getDiff: vi.fn<BatonApi['getDiff']>().mockResolvedValue([]),
    listRepoFiles: vi.fn<BatonApi['listRepoFiles']>().mockResolvedValue({ files: [], truncated: false }),
    getConversationDigest: vi.fn<BatonApi['getConversationDigest']>(),
    deleteConversation: vi.fn<BatonApi['deleteConversation']>().mockResolvedValue(undefined),
    openConversationFile: vi.fn<BatonApi['openConversationFile']>(async () => {}),
    saveConversationFile: vi.fn<BatonApi['saveConversationFile']>(async () => true),
    registerPdfPreviewDownload: vi.fn<BatonApi['registerPdfPreviewDownload']>().mockResolvedValue(undefined),
    unregisterPdfPreviewDownload: vi.fn<BatonApi['unregisterPdfPreviewDownload']>().mockResolvedValue(undefined)
  }
  vi.stubGlobal('baton', api)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  blobs = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => { blobs.push('blob:baton/' + (blobs.length + 1)); return blobs.at(-1)! })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  resetDraftMemory()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const render = (node: ReactNode) => act(async () => root.render(node))
const click = (el: Element | null) => act(async () => (el as HTMLElement).click())
const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })) })
async function type(el: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const main = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="继续对话"], textarea[aria-label="新消息"]')!
const button = (name: string, scope: ParentNode = document) => scope.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
const drafts = () => [...host.querySelectorAll('[aria-label="待发送附件"] .chat-attachment-info b')].map(b => b.textContent)
const chips = () => [...host.querySelectorAll('[aria-label="引用的历史对话"] .mention-ref-title')].map(e => e.textContent)
const dialog = () => document.querySelector<HTMLElement>('[role=dialog][aria-modal=true]')

// Two conversations of this project and an earlier one that can be referenced with @.
function history() {
  const a = [turn({ id: 'a', title: '对话甲', createdAt: 900 })]
  const b = [turn({ id: 'b', title: '对话乙', createdAt: 800 })]
  const release = [turn({ id: 'rel', title: '发布流程梳理', prompt: '整理发布步骤', mode: 'auto', createdAt: 10, finishedAt: 20 })]
  return { a, b, release, all: [a, b, release] }
}
const pane = (turns: JobInfo[], conversations?: JobInfo[][], onSent = vi.fn()) => <ConversationPane key={turns[0].id} turns={turns} location={null}
  models={models} strategies={[balanced]} workbenchTab={null} onWorkbenchTab={vi.fn()} onSent={onSent} onJump={vi.fn()} conversations={conversations}/>
const home = (path = repo, conversations?: JobInfo[][]) => <Composer repo={path} models={models} connections={[]} strategies={[balanced]}
  settings={settings} onPickRepo={vi.fn()} onCreatedProject={vi.fn()} onStarted={vi.fn()} onOpenSettings={vi.fn()} conversations={conversations}/>

async function reference(query: string) {
  await type(main(), '@' + query)
  await key(main(), 'Enter')
}

it('keeps a conversation\'s text, files and @ picks while the user visits another conversation and the settings', async () => {
  const h = history()
  await render(pane(h.a, h.all))
  await reference('发布')
  await type(main(), '还没写完的追问')
  await click(button('添加附件'))
  expect(drafts()).toEqual(['说明.txt'])
  expect(chips()).toEqual(['发布流程梳理'])

  // Another conversation has its own, empty box.
  await render(pane(h.b, h.all))
  expect(main().value).toBe('')
  expect(drafts()).toEqual([])
  expect(chips()).toEqual([])
  // The settings page replaces the conversation entirely.
  await render(<section>设置</section>)
  expect(main()).toBeNull()

  await render(pane(h.a, h.all))
  expect(main().value).toBe('还没写完的追问')
  expect(drafts()).toEqual(['说明.txt'])
  expect(chips()).toEqual(['发布流程梳理'])
  expect(hasComposerDraft('a')).toBe(true)
  expect(hasComposerDraft('b')).toBe(false)
})

it('keeps the new-conversation draft per project, including files', async () => {
  const other = repo + '-other'
  await render(home())
  await type(main(), '新项目的需求')
  await click(button('添加附件'))
  await render(home(other))
  expect(main().value).toBe('')
  expect(drafts()).toEqual([])
  await type(main(), '另一个项目')
  await render(<section>统计</section>)
  await render(home())
  expect(main().value).toBe('新项目的需求')
  expect(drafts()).toEqual(['说明.txt'])
  await render(home(other))
  expect(main().value).toBe('另一个项目')
  expect(drafts()).toEqual([])
})

it('edit-resend fills the box and the draft follows it', async () => {
  const h = history()
  await render(pane([turn({ id: 'a', prompt: '原来的问题' })], h.all))
  await click(host.querySelector('button[title="编辑重发"], button[aria-label="编辑重发"]') ?? [...host.querySelectorAll('button')].find(b => b.textContent?.includes('编辑重发'))!)
  expect(main().value).toBe('原来的问题')
  expect(readDraftText(chatDraftKey('a'))).toBe('原来的问题')
})

it('clears the draft once sent, even when the user left the conversation while it was sending', async () => {
  const h = history()
  await render(pane(h.a, h.all))
  await type(main(), '第一条')
  await click(button('添加附件'))
  await key(main(), 'Enter')
  expect(api.followUp).toHaveBeenCalledOnce()
  expect(main().value).toBe('')
  expect(hasComposerDraft('a')).toBe(false)
  expect(readDraftAttachments(chatDraftKey('a'))).toEqual([])

  let finish!: (job: JobInfo) => void
  api.followUp.mockReturnValueOnce(new Promise<JobInfo>(resolve => { finish = resolve }))
  await type(main(), '第二条')
  await key(main(), 'Enter')
  await render(pane(h.b, h.all))
  await act(async () => finish(turn({ id: 'third' })))
  expect(hasComposerDraft('a')).toBe(false)
  await render(pane(h.a, h.all))
  expect(main().value).toBe('')

  // The new-conversation page clears its project's draft after starting a run.
  await render(home())
  await type(main(), '开个新对话')
  await key(main(), 'Enter')
  expect(api.run).toHaveBeenCalledOnce()
  expect(readDraftText(newDraftKey(repo))).toBe('')
})

it('/clear empties text, files and @ picks of the draft', async () => {
  const h = history()
  await render(pane(h.a, h.all))
  await reference('发布')
  await click(button('添加附件'))
  await type(main(), '/clear')
  await key(main(), 'Enter')
  expect(main().value).toBe('')
  expect(drafts()).toEqual([])
  expect(chips()).toEqual([])
  expect(hasComposerDraft('a')).toBe(false)
  await render(pane(h.b, h.all))
  await render(pane(h.a, h.all))
  expect(chips()).toEqual([])
})

it('keeps a long draft exactly after switching conversations and reopening the renderer', async () => {
  const h = history()
  const long = 'x'.repeat(32_999) + '🙂完整结尾'
  await render(pane(h.a, h.all))
  await type(main(), long)
  await render(pane(h.b, h.all))
  await render(pane(h.a, h.all))
  expect(main().value).toBe(long)
  await act(async () => root.unmount())
  flushDrafts()
  resetDraftMemory()
  root = createRoot(host)
  await render(pane(h.a, h.all))
  expect(main().value).toBe(long)
})

it('restores text and @ picks after a restart, but never stores file bytes; deleted references are dropped', async () => {
  const h = history()
  await render(pane(h.a, h.all))
  await reference('发布')
  await type(main(), '重启前写的')
  await click(button('添加附件'))
  expect(host.querySelector('.draft-attachment-hint')?.textContent).toContain('退出后需重新添加')
  await act(async () => root.unmount())
  flushDrafts()
  const saved = localStorage.getItem(DRAFT_STORAGE_KEY)!
  expect(JSON.parse(saved)[chatDraftKey('a')]).toMatchObject({ text: '重启前写的', references: [{ id: 'rel', title: '发布流程梳理' }] })
  expect(saved).not.toContain('说明.txt')

  resetDraftMemory()
  root = createRoot(host)
  await render(pane(h.a, h.all))
  expect(main().value).toBe('重启前写的')
  expect(chips()).toEqual(['发布流程梳理'])
  expect(drafts()).toEqual([])
  expect(host.querySelector('.draft-attachment-hint')).toBeNull()

  // The referenced conversation was deleted meanwhile: the pick goes away.
  const gone = [[{ ...h.release[0], deletedAt: 30 }], h.a, h.b]
  await render(pane(h.a, gone))
  expect(chips()).toEqual([])
})

const row = (id: string): HistoryRow[] => [{ id, title: '对话 ' + id, prompt: id, repoPath: repo, mode: 'manual', status: 'answered',
  createdAt: Date.now(), pendingChanges: false, activeConnections: [] }]

it('marks conversations with unsent text or files in the sidebar, not the open one, and forgets drafts of deleted ones', async () => {
  const list = [row('a'), row('b'), row('c'), row('d')]
  writeDraftText(chatDraftKey('a'), '打开着的')
  writeDraftText(chatDraftKey('b'), '没发的字')
  writeDraftAttachments(chatDraftKey('c'), [{ id: 0, input: note }])
  writeDraftText(chatDraftKey('d'), '   ')
  const sidebar = () => <ConversationList conversations={list} current={list[0]} repo={repo} onOpen={vi.fn()} onDeleted={vi.fn()}/>
  await render(sidebar())
  const marked = () => [...host.querySelectorAll('.task-item')].filter(i => i.querySelector('.draft-chip')).map(i => i.querySelector('.task-title')!.textContent)
  expect(marked()).toEqual(['对话 b', '对话 c'])
  expect(host.querySelector('.draft-chip')?.textContent).toBe('草稿')

  // Typing elsewhere updates the marks without a reload.
  await act(async () => writeDraftText(chatDraftKey('d'), '新写的'))
  expect(marked()).toEqual(['对话 b', '对话 c', '对话 d'])

  vi.stubGlobal('confirm', () => true)
  await click(button('更多操作：对话 b', host))
  await click([...host.querySelectorAll('[role=menuitem]')].find(m => m.textContent?.includes('删除'))!)
  expect(api.deleteConversation).toHaveBeenCalledWith('b')
  expect(hasComposerDraft('b')).toBe(false)
  expect(marked()).toEqual(['对话 c', '对话 d'])
})

it('opens a pending photo full size from its card, keeping the remove button separate', async () => {
  api.pickAttachments.mockResolvedValue([{ name: '截图.png', mimeType: 'image/png', data: PNG }])
  await render(pane(history().a))
  await click(button('添加附件'))
  const card = button('预览 截图.png', host)!
  expect(card).not.toBeNull()
  expect(button('移除 截图.png', host)).not.toBeNull()
  await click(card)
  expect(dialog()?.getAttribute('aria-label')).toBe('预览 截图.png')
  expect(dialog()!.querySelector('.doc-preview-tag')?.textContent).toBe('图片 · PNG')
  expect(dialog()!.querySelector('.doc-preview-size')?.textContent).toBe('9 B')
  expect(dialog()!.querySelector('.doc-preview-image img')?.getAttribute('src')).toMatch(/^blob:baton\//)
  // A pending file has no saved copy to open or save yet.
  expect(dialog()!.textContent).not.toContain('另存为')
  await key(document.body, 'Escape')
  expect(dialog()).toBeNull()
  expect(drafts()).toEqual(['截图.png'])
})

it('previews a pending PDF in a blob iframe after checking %PDF-, rejects a bad header, and releases the URL on close', async () => {
  api.pickAttachments.mockResolvedValue([{ name: '合同.pdf', mimeType: 'application/pdf', data: PDF },
    { name: '假的.pdf', mimeType: 'application/pdf', data: enc('<html>') }])
  await render(pane(history().a))
  await click(button('添加附件'))
  await click(button('预览 合同.pdf', host))
  const frame = dialog()!.querySelector<HTMLIFrameElement>('iframe.doc-preview-frame')!
  expect(frame.getAttribute('title')).toBe('合同.pdf')
  const url = frame.getAttribute('src')!
  expect(url).toMatch(/^blob:baton\//)
  const blob = vi.mocked(URL.createObjectURL).mock.calls.at(-1)![0] as Blob
  expect(blob.type).toBe('application/pdf')
  expect(api.registerPdfPreviewDownload).toHaveBeenCalledExactlyOnceWith(url, '合同.pdf')
  await click(button('关闭预览（Esc）'))
  expect(dialog()).toBeNull()
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(url)
  expect(api.unregisterPdfPreviewDownload).toHaveBeenCalledExactlyOnceWith(url)

  await click(button('预览 假的.pdf', host))
  expect(dialog()!.querySelector('iframe')).toBeNull()
  expect(dialog()!.querySelector('[role=alert]')?.textContent).toContain('文件头不是 PDF')
  // Clicking the backdrop closes it too.
  await act(async () => { document.querySelector('.doc-preview-backdrop')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
  expect(dialog()).toBeNull()
})

it('opens sent PDF, text and CSV attachments from the message in a centered preview with open and save actions', async () => {
  const sent = turn({ id: 'a', attachments: [
    { id: 'p', kind: 'file', name: '报告.pdf', mimeType: 'application/pdf', size: PDF.byteLength },
    { id: 't', kind: 'file', name: '笔记.md', mimeType: 'text/markdown', size: 20 },
    { id: 'c', kind: 'file', name: '数据.csv', mimeType: 'text/csv', size: 30 },
    { id: 'w', kind: 'file', name: '方案.docx', mimeType: 'application/octet-stream', size: 4096 }] })
  api.readConversationPdf = vi.fn<BatonApi['readConversationPdf']>().mockResolvedValue({ mimeType: 'application/pdf', data: PDF })
  api.readAttachment.mockImplementation(async (_job: string, id: string) =>
    id === 't' ? enc('# 标题\n正文') : id === 'c' ? enc('名称,数量\n"苹果, 红",3') : PNG)
  await render(pane([sent]))
  const list = host.querySelector('[aria-label="已发送附件"]')!

  await click(button('预览 报告.pdf', list))
  expect(api.readConversationPdf).toHaveBeenCalledWith({ jobId: 'a', source: 'attachment', id: 'p' })
  expect(dialog()!.querySelector('iframe.doc-preview-frame')?.getAttribute('title')).toBe('报告.pdf')
  await click(button('用系统默认应用打开', dialog()!) ?? [...dialog()!.querySelectorAll('button')].find(b => b.textContent?.includes('用系统默认应用打开'))!)
  expect(api.openConversationFile).toHaveBeenCalledWith({ jobId: 'a', source: 'attachment', id: 'p' })
  await click([...dialog()!.querySelectorAll('button')].find(b => b.textContent?.includes('另存为'))!)
  expect(api.saveConversationFile).toHaveBeenCalledWith({ jobId: 'a', source: 'attachment', id: 'p' })
  expect(dialog()!.querySelector('[role=status]')?.textContent).toBe('已另存')
  await key(document.body, 'Escape')
  expect(dialog()).toBeNull()

  await click(button('预览 笔记.md', list))
  expect(dialog()!.querySelector('.doc-preview-text')?.textContent).toBe('# 标题\n正文')
  await key(document.body, 'Escape')

  await click(button('预览 数据.csv', list))
  expect([...dialog()!.querySelectorAll('.doc-preview-table tr')].map(r => [...r.children].map(c => c.textContent)))
    .toEqual([['名称', '数量'], ['苹果, 红', '3']])
  await key(document.body, 'Escape')

  await click(button('预览 方案.docx', list))
  expect(dialog()!.querySelector('.doc-preview-info')?.textContent).toContain('Baton 不在应用内预览Word 文件')
  expect(dialog()!.querySelector('.doc-preview-tag')?.textContent).toBe('Word')
  await key(document.body, 'Escape')
  expect(dialog()).toBeNull()
})

it('falls back to the attachment reader when readConversationPdf is missing, and cuts long text at 256 KiB', async () => {
  const long = 'a'.repeat(256 * 1024 + 10)
  const sent = turn({ id: 'a', attachments: [
    { id: 'p', kind: 'file', name: '旧版.pdf', mimeType: 'application/pdf', size: PDF.byteLength },
    { id: 'l', kind: 'file', name: '日志.log', mimeType: 'text/plain', size: long.length }] })
  api.readAttachment.mockImplementation(async (_job: string, id: string) => id === 'p' ? PDF : enc(long))
  await render(pane([sent]))
  await click(button('预览 旧版.pdf', host))
  expect(api.readAttachment).toHaveBeenCalledWith('a', 'p')
  expect(dialog()!.querySelector('iframe.doc-preview-frame')).not.toBeNull()
  await key(document.body, 'Escape')

  await click(button('预览 日志.log', host))
  expect(dialog()!.querySelector('[data-tone=warn]')?.textContent).toBe('仅预览前 256 KiB。')
  expect(dialog()!.querySelector('.doc-preview-text')?.textContent).toHaveLength(256 * 1024)
})

it('embeds PDFs on the workbench Files page instead of sending the user out of the app', async () => {
  const job = turn({ id: 'r1', mode: 'auto', attachments: [{ id: '9', kind: 'file', name: '需求.pdf', mimeType: 'application/pdf', size: PDF.byteLength }],
    outputs: [{ id: 'o1', name: '报告.pdf', mimeType: 'application/pdf', size: PDF.byteLength, producer: astra }] })
  api.readConversationPdf = vi.fn<BatonApi['readConversationPdf']>().mockResolvedValue({ mimeType: 'application/pdf', data: PDF })
  const files = collectConversationFiles([job], {})
  await render(<ConversationFiles turns={[job]} files={files} models={models} onJump={vi.fn()}/>)
  await click([...host.querySelectorAll('.cf-item')].find(i => i.textContent?.includes('报告.pdf'))!)
  expect(api.readConversationPdf).toHaveBeenCalledWith({ jobId: 'r1', source: 'output', id: 'o1' })
  const preview = host.querySelector('[aria-label="预览 报告.pdf"]')!
  expect(preview.querySelector('iframe.doc-preview-frame')?.getAttribute('title')).toBe('报告.pdf')
  const url = preview.querySelector('iframe')!.getAttribute('src')!
  expect(api.registerPdfPreviewDownload).toHaveBeenCalledExactlyOnceWith(url, '报告.pdf')
  expect(preview.textContent).not.toContain('不在应用内预览')
  expect(button('用系统应用打开 报告.pdf', preview)).not.toBeNull()
  expect(button('另存 报告.pdf', preview)).not.toBeNull()

  // A file that is not a PDF inside reports it instead of embedding.
  api.readConversationPdf.mockResolvedValue({ mimeType: 'application/pdf', data: enc('MZ') })
  await click([...host.querySelectorAll('.cf-item')].find(i => i.textContent?.includes('需求.pdf'))!)
  expect(host.querySelector('[aria-label="预览 需求.pdf"] [role=alert]')?.textContent).toContain('文件头不是 PDF')
  expect(api.unregisterPdfPreviewDownload).toHaveBeenCalledExactlyOnceWith(url)
})

it('waits for native download registration before exposing the viewer, and cleans up even if closed while IPC is pending', async () => {
  api.pickAttachments.mockResolvedValue([{ name: '合同.pdf', mimeType: 'application/pdf', data: PDF }])
  let registered!: () => void
  api.registerPdfPreviewDownload.mockReturnValue(new Promise<void>(resolve => { registered = resolve }))
  await render(pane(history().a))
  await click(button('添加附件'))
  await click(button('预览 合同.pdf', host))
  const url = blobs.at(-1)!
  expect(api.registerPdfPreviewDownload).toHaveBeenCalledExactlyOnceWith(url, '合同.pdf')
  expect(dialog()!.querySelector('iframe')).toBeNull()
  await click(button('关闭预览（Esc）'))
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(url)
  expect(api.unregisterPdfPreviewDownload).not.toHaveBeenCalled()
  await act(async () => registered())
  expect(api.unregisterPdfPreviewDownload).toHaveBeenCalledExactlyOnceWith(url)
  expect(dialog()).toBeNull()
})

it('previews generated PDF, image and text in the message, keeps open/save and hides inline images', async () => {
  const job = turn({ id: 'result', answer: '![inline](inline.png)', outputs: [
    { id: 'p', name: '大报告.pdf', mimeType: 'application/pdf', size: PDF.byteLength, producer: astra },
    { id: 'i', name: '截图.png', mimeType: 'image/png', size: PNG.byteLength, producer: astra },
    { id: 't', name: '记录.txt', mimeType: 'text/plain', size: 8, producer: astra },
    { id: 'x', name: 'inline.png', path: 'inline.png', mimeType: 'image/png', size: PNG.byteLength, producer: astra }
  ] })
  api.readConversationPdf = vi.fn<BatonApi['readConversationPdf']>().mockResolvedValue({ mimeType: 'application/pdf', data: PDF })
  api.readOutput = vi.fn<BatonApi['readOutput']>().mockImplementation(async (_job, id) =>
    id === 'i' ? { mimeType: 'image/png', data: PNG } : { mimeType: 'text/plain', data: enc('报告正文') })
  await render(<TurnOutputs job={job}/>)
  expect(button('预览 inline.png', host)).toBeNull()
  const pdfButton = button('预览 大报告.pdf', host)!
  pdfButton.focus()
  await click(pdfButton)
  const ref = { jobId: 'result', source: 'output', id: 'p' }
  expect(api.readConversationPdf).toHaveBeenCalledExactlyOnceWith(ref)
  const frame = dialog()!.querySelector('iframe.doc-preview-frame')!
  expect(frame.getAttribute('title')).toBe('大报告.pdf')
  expect(api.registerPdfPreviewDownload).toHaveBeenCalledWith(frame.getAttribute('src'), '大报告.pdf')
  await click([...dialog()!.querySelectorAll('button')].find(b => b.textContent?.includes('另存为'))!)
  expect(api.saveConversationFile).toHaveBeenCalledWith(ref)
  await key(document.body, 'Escape')
  expect(dialog()).toBeNull()
  expect(document.activeElement).toBe(pdfButton)
  await click(button('用系统应用打开 大报告.pdf', host))
  expect(api.openConversationFile).toHaveBeenCalledWith(ref)

  await click(button('预览 截图.png', host))
  expect(dialog()!.querySelector('.doc-preview-image img')?.getAttribute('alt')).toBe('截图.png')
  await key(document.body, 'Escape')
  await click(button('预览 记录.txt', host))
  expect(api.readOutput).toHaveBeenCalledWith('result', 't')
  expect(dialog()!.querySelector('.doc-preview-text')?.textContent).toBe('报告正文')
  await key(document.body, 'Escape')

  api.readConversationPdf.mockRejectedValue(new Error('PDF 文件超过 16 MiB，请用系统默认应用打开或另存查看'))
  await click(pdfButton)
  expect(dialog()!.querySelector('[role=alert]')?.textContent).toContain('PDF 文件超过 16 MiB')
  expect(dialog()!.querySelector('iframe')).toBeNull()
})

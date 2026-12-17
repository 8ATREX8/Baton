// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BatonApi, ChatAttachment } from '../../shared/types'
import { SentAttachments } from './ChatAttachments'
import Markdown from './Markdown'
import { MediaProvider } from './MediaImage'
import { WorkbenchChanges, WorkbenchFiles } from './WorkbenchFiles'

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])
const pngBase64 = btoa(String.fromCharCode(...png))
let blobs: Blob[]

beforeEach(() => {
  blobs = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => { blobs.push(blob as Blob); return 'blob:baton/' + blobs.length })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => {
  document.body.innerHTML = ''
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function stubApi(overrides: Partial<BatonApi> = {}) {
  const api = {
    readAttachment: vi.fn(async () => png),
    workbenchMedia: vi.fn(async () => ({ mimeType: 'image/png', data: png })),
    workbenchRead: vi.fn(async () => ({ text: '', truncated: false })),
    ...overrides
  }
  vi.stubGlobal('baton', api)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  return { api, fetch }
}

async function mount(node: ReactNode) {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async () => root.render(node))
  await act(async () => {})
  return { host, root }
}

const attachments: ChatAttachment[] = [
  { id: '1', name: '截图.png', kind: 'image', mimeType: 'image/png', size: 10 },
  { id: '2', name: '说明.txt', kind: 'file', mimeType: 'text/plain', size: 4 }
]
const turn = { id: 'turn-1', attachments }

it('shows a turn attachment or a worktree image through Baton reads and opens it full size', async () => {
  const { api, fetch } = stubApi()
  const { host } = await mount(<MediaProvider job={turn}>
    <Markdown source={'对比：![上传的图](截图.png)\n\n![项目图](docs/%E5%9B%BE.png)'}/>
  </MediaProvider>)
  expect(api.readAttachment).toHaveBeenCalledWith('turn-1', '1')
  expect(api.workbenchMedia).toHaveBeenCalledWith({ jobId: 'turn-1', target: 'job' }, 'docs/图.png')
  expect(fetch).not.toHaveBeenCalled()
  const images = [...host.querySelectorAll<HTMLImageElement>('.md-image img')]
  expect(images.map(img => [img.alt, img.getAttribute('src')])).toEqual([['上传的图', 'blob:baton/1'], ['项目图', 'blob:baton/2']])
  expect(blobs.map(b => b.type)).toEqual(['image/png', 'image/png'])

  await act(async () => images[0].closest('button')!.click())
  const box = document.querySelector<HTMLElement>('.md-lightbox')!
  expect(box.parentElement).toBe(document.body)
  expect(box.getAttribute('role')).toBe('dialog')
  expect(box.querySelector('img')!.getAttribute('src')).toBe('blob:baton/1')
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(document.querySelector('.md-lightbox')).toBeNull()
})

it('never loads remote or invented addresses and says what happened instead', async () => {
  const { api, fetch } = stubApi()
  const { host } = await mount(<MediaProvider job={turn}><Markdown source={[
    '![外链](https://example.com/cat.png)', '![沙盒](sandbox:/mnt/data/chart.png)', '![模型返回的图片 1（PNG，16 B）](baton:unsaved-image)'
  ].join('\n\n')}/></MediaProvider>)
  expect(fetch).not.toHaveBeenCalled()
  expect(api.workbenchMedia).not.toHaveBeenCalled()
  expect(host.querySelector('img')).toBeNull()
  const notes = [...host.querySelectorAll('.md-image-notice')].map(n => n.textContent)
  expect(notes[0]).toContain('外部图片未自动加载')
  expect(notes[0]).toContain('https://example.com/cat.png')
  expect(notes[1]).toContain('原图未保存到 Baton，可重新生成')
  expect(notes[1]).toContain('sandbox:/mnt/data/chart.png')
  expect(notes[2]).toContain('原图未保存到 Baton，可重新生成')
  expect(notes[2]).toContain('模型返回的图片 1（PNG，16 B）')
  expect(notes[2]).not.toContain('baton:unsaved-image')
})

it('reports a missing worktree image as not saved, and shows inline image data only when its header matches', async () => {
  stubApi({ workbenchMedia: vi.fn(async () => { throw new Error('快照中没有这张图片') }) })
  const { host } = await mount(<MediaProvider job={turn}><Markdown source={[
    '![旧图](out/gone.png)', '![内嵌](data:image/png;base64,' + pngBase64 + ')', '![伪装](data:image/gif;base64,' + pngBase64 + ')'
  ].join('\n\n')}/></MediaProvider>)
  const notes = [...host.querySelectorAll('.md-image-notice')].map(n => n.textContent)
  expect(notes).toHaveLength(2)
  expect(notes[0]).toContain('快照中没有这张图片')
  expect(notes[1]).toContain('内嵌图片内容与类型不符')
  expect([...host.querySelectorAll('.md-image img')].map(img => img.getAttribute('alt'))).toEqual(['内嵌'])
  expect(blobs.map(b => b.type)).toEqual(['image/png'])
})

it('draws SVG code as an image through a blob URL, with its source and a save link on request', async () => {
  stubApi()
  const drawing = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><script>alert(1)</script><rect width="2" height="2"/></svg>'
  const { host } = await mount(<Markdown source={'```svg\n' + drawing + '\n```\n\n```html\n<b>不是图</b>\n```'}/>)
  const figure = host.querySelector('.md-svg')!
  expect(figure.querySelector('img')!.getAttribute('src')).toBe('blob:baton/1')
  expect(blobs[0].type).toBe('image/svg+xml')
  expect(await blobs[0].text()).toBe(drawing)
  // The SVG never enters the page as markup, so its script cannot run.
  expect(host.querySelector('svg script')).toBeNull()
  const save = figure.querySelector<HTMLAnchorElement>('a[download]')!
  expect([save.getAttribute('download'), save.getAttribute('href'), save.textContent]).toEqual(['image.svg', 'blob:baton/1', '另存为 SVG'])
  expect(figure.querySelector('pre')).toBeNull()
  const toggle = [...figure.querySelectorAll('button')].find(b => b.textContent === '查看源码')!
  await act(async () => toggle.click())
  expect(figure.querySelector('pre')!.textContent).toBe(drawing)
  expect(toggle.textContent).toBe('收起源码')
  expect(host.querySelectorAll('.md-svg')).toHaveLength(1)
  expect(host.querySelectorAll('.md-code')[1].textContent).toContain('<b>不是图</b>')
})

it('shows thumbnails for sent images from the saved copy and keeps other files as cards', async () => {
  const readAttachment = vi.fn(async (_job: string, id: string) => {
    if (id === '3') throw new Error('找不到已保存的附件：旧图.png')
    return png
  })
  stubApi({ readAttachment })
  const { host } = await mount(<SentAttachments jobId="turn-1" attachments={[...attachments,
    { id: '3', name: '旧图.png', kind: 'image', mimeType: 'image/png', size: 9 }]}/>)
  expect(readAttachment.mock.calls).toEqual([['turn-1', '1'], ['turn-1', '3']])
  const items = [...host.querySelectorAll('.chat-attachment')]
  expect(items[0].querySelector('img')!.getAttribute('src')).toBe('blob:baton/1')
  expect(items[1].querySelector('img')).toBeNull()
  expect(items[1].textContent).toContain('说明.txt')
  expect(items[2].querySelector('img')).toBeNull()
  expect(items[2].textContent).toContain('无法读取原图')
  await act(async () => items[0].querySelector('button')!.click())
  expect(document.querySelector('.md-lightbox img')!.getAttribute('alt')).toBe('截图.png')
})

it('previews workbench images as pictures instead of reporting binary text, in files and in changes', async () => {
  const { api } = stubApi({
    workbenchFiles: vi.fn(async () => ({ entries: [{ name: 'chart.png', path: 'chart.png', kind: 'file' as const }], truncated: false })),
    workbenchChanges: vi.fn(async () => ({ files: [{ path: 'out/new.svg', status: 'A' as const }, { path: 'old.png', status: 'D' as const }], truncated: false })),
    workbenchPatch: vi.fn(async () => ({ text: 'diff --git a/old.png b/old.png\ndeleted file mode 100644\nBinary files a/old.png and /dev/null differ\n', truncated: false }))
  })
  const scope = { jobId: 'turn-1', target: 'job' as const }
  const files = await mount(<WorkbenchFiles scope={scope} live={false}/>)
  await act(async () => files.host.querySelector<HTMLButtonElement>('.wb-file[data-path="chart.png"]')!.click())
  await act(async () => {})
  expect(api.workbenchMedia).toHaveBeenCalledWith(scope, 'chart.png')
  expect(api.workbenchRead).not.toHaveBeenCalled()
  expect(files.host.querySelector('.wb-image img')!.getAttribute('src')).toBe('blob:baton/1')
  expect(files.host.textContent).not.toContain('二进制')
  await act(async () => files.root.unmount())

  const changes = await mount(<WorkbenchChanges scope={scope} live={false}/>)
  expect(api.workbenchMedia).toHaveBeenLastCalledWith(scope, 'out/new.svg')
  expect(changes.host.querySelector('.wb-image img')).not.toBeNull()
  expect(api.workbenchPatch).not.toHaveBeenCalled()
  // A deleted image has no current bytes, so its entry still shows the Git record.
  await act(async () => changes.host.querySelector<HTMLButtonElement>('.wb-change[data-path="old.png"]')!.click())
  await act(async () => {})
  expect(api.workbenchPatch).toHaveBeenCalledWith(scope, 'old.png')
})

it('resolves images in a previewed Markdown file from that file\'s folder', async () => {
  const { api } = stubApi({
    workbenchFiles: vi.fn(async () => ({ entries: [{ name: 'guide.md', path: 'docs/guide.md', kind: 'file' as const }], truncated: false })),
    workbenchRead: vi.fn(async () => ({ text: '# 指南\n\n![步骤](img/step.png)', truncated: false }))
  })
  const scope = { jobId: 'turn-1', target: 'project' as const }
  const { host } = await mount(<WorkbenchFiles scope={scope} live={false} open={{ path: 'docs/guide.md', nonce: 1 }}/>)
  await act(async () => {})
  expect(api.workbenchMedia).toHaveBeenCalledWith(scope, 'docs/img/step.png')
  expect(host.querySelector('.wb-preview .md-image img')!.getAttribute('alt')).toBe('步骤')
})

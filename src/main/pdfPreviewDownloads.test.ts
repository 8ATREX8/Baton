import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import type { DownloadItem, IpcMainInvokeEvent, WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { attachPdfPreviewDownloads } from './pdfPreviewDownloads'

const id = 'ffec616e-1111-4444-9999-0123456789ab'
const blob = 'blob:file:///' + id

function fixture(entry = 'file:///C:/Baton/index.html') {
  const session = new EventEmitter()
  const mainFrame = {}
  const owner = Object.assign(new EventEmitter(), { session, mainFrame, getURL: () => entry })
  const contents = owner as unknown as WebContents
  const event = { sender: contents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
  const downloads = attachPdfPreviewDownloads(contents, () => 'C:/Downloads')
  function download(url: string, mime = 'application/pdf', sender: unknown = contents) {
    const item = {
      getURL: () => url, getMimeType: () => mime,
      getSaveDialogOptions: () => ({ buttonLabel: '保存' }),
      setSaveDialogOptions: vi.fn(), setSavePath: vi.fn()
    } satisfies Partial<DownloadItem>
    session.emit('will-download', {}, item, sender)
    return item
  }
  return { session, owner, contents, event, downloads, download }
}

describe('native PDF preview downloads', () => {
  it('suggests the original name and keeps the native Save As dialog for repeated downloads', () => {
    const { downloads, event, download, contents } = fixture()
    downloads.register(event, blob, '大报告.PDF')
    const expected = { buttonLabel: '保存', title: '另存为 大报告.PDF',
      defaultPath: join('C:/Downloads', '大报告.PDF'), filters: [{ name: 'PDF 文件', extensions: ['pdf'] }] }
    for (const item of [download(blob), download(blob + '#page=2', 'application/pdf', { hostWebContents: contents })]) {
      expect(item.setSaveDialogOptions).toHaveBeenCalledExactlyOnceWith(expected)
      expect(item.setSavePath).not.toHaveBeenCalled()
    }
  })

  it('only handles registered PDF blobs belonging to the window', () => {
    const { downloads, event, download } = fixture()
    downloads.register(event, blob, '报告.pdf')
    for (const item of [
      download('https://example.com/report.pdf'), download('blob:file:///aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
      download(blob, 'text/html'), download(blob, 'application/pdf', {})
    ]) expect(item.setSaveDialogOptions).not.toHaveBeenCalled()
    downloads.unregister(event, blob)
    expect(download(blob).setSaveDialogOptions).not.toHaveBeenCalled()
  })

  it('does not accept arbitrary paths, unrelated renderers, or unsafe filenames', () => {
    const { downloads, event, download } = fixture()
    for (const url of ['file:///C:/a.pdf', 'blob:https://example.com/' + id, blob + '?x=1', 'blob:file:///not-a-uuid'])
      expect(() => downloads.register(event, url, '报告.pdf')).toThrow()
    for (const name of ['../a.pdf', 'C:\\a.pdf', 'a.pdf:stream', 'a.pdf.', 'CON.pdf', 'a\u202epdf', 'x'.repeat(256)])
      expect(() => downloads.register(event, blob, name)).toThrow()
    expect(() => downloads.register({ ...event, sender: {} as WebContents }, blob, '报告.pdf')).toThrow()
    expect(() => downloads.register({ ...event, senderFrame: null }, blob, '报告.pdf')).toThrow()
    expect(download(blob).setSaveDialogOptions).not.toHaveBeenCalled()
  })

  it('supports the development renderer origin and opaque file origins', () => {
    const dev = fixture('http://localhost:5173/')
    const url = 'blob:http://localhost:5173/' + id
    dev.downloads.register(dev.event, url, '报告')
    expect(dev.download(url).setSaveDialogOptions).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: join('C:/Downloads', '报告.pdf') }))
    expect(() => dev.downloads.register(dev.event, 'blob:http://localhost:5174/' + id, '报告.pdf')).toThrow()
    const local = fixture()
    const opaque = 'blob:null/' + id
    local.downloads.register(local.event, opaque, '报告.pdf')
    expect(local.download(opaque).setSaveDialogOptions).toHaveBeenCalledOnce()
  })

  it('retains names on iframe navigation and clears them on renderer replacement or destruction', () => {
    const { downloads, event, download, session, owner } = fixture()
    downloads.register(event, blob, '报告.pdf')
    owner.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    expect(download(blob).setSaveDialogOptions).toHaveBeenCalledOnce()
    owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(download(blob).setSaveDialogOptions).toHaveBeenCalledOnce()
    owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(download(blob).setSaveDialogOptions).not.toHaveBeenCalled()
    downloads.register(event, blob, '报告.pdf')
    owner.emit('render-process-gone')
    expect(download(blob).setSaveDialogOptions).not.toHaveBeenCalled()
    owner.emit('destroyed')
    expect(session.listenerCount('will-download')).toBe(0)
  })
})

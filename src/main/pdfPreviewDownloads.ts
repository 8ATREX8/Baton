import type { DownloadItem, Event, IpcMainInvokeEvent, WebContents } from 'electron'
import { join } from 'node:path'
import { isPdfFile } from '../shared/conversationFiles'
import { checkedName } from './fileActions'

const maxPreviews = 32
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A blob minted by the current renderer, with any viewer-only fragment removed. */
function previewKey(raw: unknown, entry: string): string | undefined {
  if (typeof raw !== 'string' || raw.length > 4096) return
  try {
    const url = new URL(raw)
    const page = new URL(entry)
    if (url.protocol !== 'blob:' || url.search || !uuid.test(url.pathname.slice(url.pathname.lastIndexOf('/')+1))) return
    url.hash = ''
    if (page.protocol === 'file:') {
      const prefix = url.pathname.slice(0,url.pathname.lastIndexOf('/')+1)
      if (prefix !== 'file:///' && prefix !== 'null/') return
    } else if (!['http:','https:'].includes(page.protocol) || url.origin !== page.origin ||
        url.pathname.slice(0,url.pathname.lastIndexOf('/')+1) !== page.origin + '/') return
    return url.href
  } catch { return undefined }
}

function pdfName(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('PDF 文件名无效')
  const name = checkedName(value)
  const filename = isPdfFile(name) ? name : name + '.pdf'
  if (filename.length > 255 || /[\u007f\u202a-\u202e\u2066-\u2069]/u.test(filename) ||
      /^(?:con(?:in\$|out\$)?|aux|prn|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(filename))
    throw new Error('PDF 文件名无效')
  return filename
}

/** Name suggestions only. The native download still asks the user where to save its own bytes. */
export function attachPdfPreviewDownloads(contents: WebContents, downloads: () => string) {
  const names = new Map<string,string>()
  const session = contents.session
  function requireOwner(event: IpcMainInvokeEvent) {
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame) throw new Error('PDF 预览窗口无效')
  }
  function onDownload(_event: Event, item: DownloadItem, sender: WebContents) {
    if (sender !== contents && sender?.hostWebContents !== contents) return
    const key = previewKey(item.getURL(),contents.getURL())
    const name = key && names.get(key)
    if (!name || item.getMimeType().split(';',1)[0].trim().toLowerCase() !== 'application/pdf') return
    item.setSaveDialogOptions({...item.getSaveDialogOptions(),title:'另存为 ' + name,
      defaultPath:join(downloads(),name),filters:[{name:'PDF 文件',extensions:['pdf']}]})
  }
  session.on('will-download',onDownload)
  contents.on('did-start-navigation',event => {
    if (event.isMainFrame && !event.isSameDocument) names.clear()
  })
  contents.on('render-process-gone',() => names.clear())
  contents.once('destroyed',() => {
    names.clear()
    session.removeListener('will-download',onDownload)
  })
  return {
    register(event: IpcMainInvokeEvent, url: unknown, name: unknown) {
      requireOwner(event)
      const key = previewKey(url,contents.getURL())
      if (!key) throw new Error('PDF 预览地址无效')
      if (names.size >= maxPreviews && !names.has(key)) throw new Error('打开的 PDF 预览过多')
      names.set(key,pdfName(name))
    },
    unregister(event: IpcMainInvokeEvent, url: unknown) {
      requireOwner(event)
      const key = previewKey(url,contents.getURL())
      if (key) names.delete(key)
    }
  }
}

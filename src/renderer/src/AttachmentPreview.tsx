import { msg } from '../../shared/locale'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  canOpenFile, canSaveFile, documentKind, fileCategory, isPdfBytes, isPdfFile, PDF_PREVIEW_BYTES, type ConversationFileRef
} from '../../shared/conversationFiles'
import { highlight, langForPath } from './codeHighlight'
import { Icon } from './icons'
import { parseTable } from './parseTable'
import { cleanError } from './ui'
import './attachment-preview.css'

/** What a preview shows: bytes still in the composer, or a file Baton saved for a turn and reads on demand. */
export type PreviewSource =
  | { kind: 'bytes'; name: string; mimeType?: string; data: Uint8Array }
  | { kind: 'file'; name: string; mimeType?: string; size?: number; ref: ConversationFileRef }

export const TEXT_PREVIEW_BYTES = 256 * 1024

export function sizeLabel(bytes?: number) {
  if (bytes === undefined) return ''
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1024 ** 2 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 ** 2).toFixed(1) + ' MiB'
}

const extensionOf = (name: string) => /\.([^./\\]+)$/.exec(name)?.[1].toLowerCase() ?? ''

/** The short type tag in the toolbar: PDF, 图片 · PNG, Word, CSV… */
export function typeLabel(name: string, mimeType?: string) {
  const ext = extensionOf(name)
  if (isPdfFile(name, mimeType)) return 'PDF'
  const category = fileCategory(name, mimeType)
  if (category === 'image') return msg('图片') + (ext ? ' · ' + ext.toUpperCase() : '')
  return documentKind(name) ?? (ext ? ext.toUpperCase() : category === 'text' ? msg('文本') : msg('文件'))
}

/** The saved bytes of a turn file, from whichever store holds it. */
async function readFileBytes(ref: ConversationFileRef): Promise<Uint8Array> {
  if (ref.source === 'workbench') return (await window.baton.workbenchMedia({ jobId: ref.jobId, target: 'job' }, ref.path)).data
  if (ref.source === 'attachment') return window.baton.readAttachment(ref.jobId, ref.id)
  return (await window.baton.readOutput(ref.jobId, ref.id)).data
}

/**
 * A saved PDF for preview. The dedicated reader checks ownership and the 16 MiB limit; older builds without it
 * fall back to the attachment reader, and the header is checked either way.
 */
export function pdfLoader(ref: ConversationFileRef): () => Promise<Uint8Array> {
  return async () => {
    if (typeof window.baton.readConversationPdf === 'function') return (await window.baton.readConversationPdf(ref)).data
    if (ref.source === 'attachment') return window.baton.readAttachment(ref.jobId, ref.id)
    throw new Error(msg('当前版本无法在应用内预览这个 PDF，请用系统默认应用打开或另存查看'))
  }
}

/** Publish the native download name before displaying the PDF, and release both resources on close. */
export function PdfPreview({ name, load, loadKey }: { name: string; load: () => Promise<Uint8Array>; loadKey: string | Uint8Array }) {
  const [state, setState] = useState<{ url?: string; error?: string }>({})
  useEffect(() => {
    let active = true, url: string | undefined
    let registration: Promise<void> | undefined
    setState({})
    function release() {
      if (!url) return
      const released = url
      url = undefined
      URL.revokeObjectURL(released)
      // Closing can race with registration; remove the name after IPC settles, even if the
      // preview never reached the iframe. Never unregister a newer preview's URL.
      if (registration) void registration.catch(() => {}).then(() =>
        window.baton.unregisterPdfPreviewDownload?.(released)).catch(() => {})
    }
    const prepare = async () => {
      const data = await load()
      if (!active) return
      if (data.byteLength > PDF_PREVIEW_BYTES) throw new Error(msg('PDF 文件超过 16 MiB，请用系统默认应用打开或另存查看'))
      if (!isPdfBytes(data)) throw new Error(msg("「") + name + msg('」的文件头不是 PDF，无法预览。文件可能已损坏或扩展名有误'))
      url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'application/pdf' }))
      if (typeof window.baton.registerPdfPreviewDownload === 'function') {
        registration = window.baton.registerPdfPreviewDownload(url, name)
        await registration
      }
      if (active) setState({ url })
    }
    void prepare().catch(error => {
      if (active) { release(); setState({ error: cleanError(error) }) }
    })
    return () => {
      active = false
      release()
    }
  }, [loadKey, name])
  if (state.error) return <p className="doc-preview-note" data-tone="bad" role="alert">{state.error}</p>
  if (!state.url) return <p className="doc-preview-note" role="status">{msg("正在读取 PDF…")}</p>
  return <iframe className="doc-preview-frame" title={name} src={state.url}/>
}

type Loaded = { bytes?: Uint8Array; text?: string; truncated?: boolean; error?: string }

/** Reads what the preview needs: raw bytes for images, text for text files. PDFs load in PdfPreview. */
function useContent(source: PreviewSource, mode: 'image' | 'text' | 'none') {
  const [state, setState] = useState<Loaded>({})
  const key = source.kind === 'bytes' ? source.data : JSON.stringify(source.ref)
  useEffect(() => {
    if (mode === 'none') return
    let active = true
    setState({})
    const read: Promise<Loaded> = (async () => {
      if (mode === 'text' && source.kind === 'file' && source.ref.source === 'workbench') {
        const ref = source.ref
        const result = await window.baton.workbenchRead({ jobId: ref.jobId, target: 'job' }, ref.path)
        const bytes = new TextEncoder().encode(result.text)
        return bytes.byteLength > TEXT_PREVIEW_BYTES ? decodeText(bytes) : { text: result.text, truncated: result.truncated }
      }
      const bytes = source.kind === 'bytes' ? source.data : await readFileBytes(source.ref)
      return mode === 'image' ? { bytes } : decodeText(bytes)
    })()
    read.then(result => { if (active) setState(result) }, error => { if (active) setState({ error: cleanError(error) }) })
    return () => { active = false }
  }, [key, mode])
  return state
}

function decodeText(bytes: Uint8Array): Loaded {
  const head = bytes.subarray(0, Math.min(bytes.byteLength, 8192))
  if (head.includes(0)) return { error: msg('这个文件看起来是二进制内容，无法按文本预览') }
  const truncated = bytes.byteLength > TEXT_PREVIEW_BYTES
  return { text: new TextDecoder().decode(truncated ? bytes.subarray(0, TEXT_PREVIEW_BYTES) : bytes), truncated }
}

function ImageBody({ source }: { source: PreviewSource }) {
  const state = useContent(source, 'image')
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!state.bytes) return
    const type = source.mimeType?.startsWith('image/') ? source.mimeType : undefined
    const next = URL.createObjectURL(new Blob([new Uint8Array(state.bytes)], type ? { type } : undefined))
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [state.bytes])
  if (state.error) return <p className="doc-preview-note" data-tone="bad" role="alert">{msg("无法读取图片：")}{state.error}</p>
  if (!url) return <p className="doc-preview-note" role="status">{msg("正在读取图片…")}</p>
  return <div className="doc-preview-image"><img src={url} alt={source.name}/></div>
}

function TextBody({ source }: { source: PreviewSource }) {
  const state = useContent(source, 'text')
  if (state.error) return <p className="doc-preview-note" data-tone="bad" role="alert">{state.error}</p>
  if (state.text === undefined) return <p className="doc-preview-note" role="status">{msg("正在读取…")}</p>
  const note = state.truncated && <p className="doc-preview-note" data-tone="warn">{msg("仅预览前 256 KiB。")}</p>
  const ext = extensionOf(source.name)
  const separator = ext === 'csv' ? ',' : ext === 'tsv' ? '\t' : ''
  if (separator) {
    const rows = parseTable(state.text, separator)
    return <div className="doc-preview-scroll">
      {note}
      <table className="doc-preview-table"><tbody>{rows.map((row, i) =>
        <tr key={i}>{row.map((cell, j) => i === 0 ? <th key={j}>{cell}</th> : <td key={j}>{cell}</td>)}</tr>)}</tbody></table>
      {rows.length === 200 && <p className="doc-preview-note">{msg("仅预览前 200 行。")}</p>}
    </div>
  }
  const lang = langForPath(source.name)
  return <div className="doc-preview-scroll">
    {note}
    <pre className="doc-preview-text"><code>{highlight(state.text, lang).map((part, i) => typeof part === 'string' ? part
      : <span className={'syntax-' + part.ink} key={i}>{part.text}</span>)}</code></pre>
  </div>
}

function InfoBody({ source, size }: { source: PreviewSource; size?: number }) {
  const kind = documentKind(source.name)
  return <div className="doc-preview-info">
    <Icon name="file" size={36}/>
    <b>{source.name}</b>
    <small>{typeLabel(source.name, source.mimeType)}{size !== undefined ? ' · ' + sizeLabel(size) : ''}</small>
    <p>{kind ? msg('Baton 不在应用内预览') + kind + msg(' 文件。') : msg('这种文件不在应用内预览。')}
      {source.kind === 'file' ? msg('可以用系统默认应用打开，或另存一份查看。') : msg('发送后可以在「文件」页用系统默认应用打开或另存。')}</p>
  </div>
}

/**
 * A centered preview of one file: a picture, a PDF, text, a table, or a card for formats shown elsewhere.
 * Works for files still in the composer and for files already sent or produced. Esc, the backdrop and the
 * close button all close it.
 */
export default function AttachmentPreview({ source, onClose }: { source: PreviewSource; onClose: () => void }) {
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    close.current?.focus({ preventScroll: true })
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); onClose() } }
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('keydown', key, true)
      previous?.focus?.({ preventScroll: true })
    }
  }, [onClose])

  const { name, mimeType } = source
  const size = source.kind === 'bytes' ? source.data.byteLength : source.size
  const category = fileCategory(name, mimeType)
  const pdf = isPdfFile(name, mimeType)
  const textual = category === 'text' && mimeType !== 'application/octet-stream'

  async function act(action: 'open' | 'save') {
    if (source.kind !== 'file') return
    setNotice(undefined)
    try {
      if (action === 'open') {
        await window.baton.openConversationFile(source.ref)
        setNotice({ text: msg('已用系统默认应用打开') })
      } else if (await window.baton.saveConversationFile(source.ref)) setNotice({ text: msg('已另存') })
    } catch (error) { setNotice({ text: cleanError(error), error: true }) }
  }

  const body = pdf
    ? <PdfPreview name={name} loadKey={source.kind === 'bytes' ? source.data : JSON.stringify(source.ref)}
      load={source.kind === 'bytes' ? async () => source.data : pdfLoader(source.ref)}/>
    : category === 'image' ? <ImageBody source={source}/>
    : textual ? <TextBody source={source}/>
    : <InfoBody source={source} size={size}/>

  const dialog = <div className="doc-preview-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="doc-preview" role="dialog" aria-modal="true" aria-label={msg('预览 ') + name} data-kind={pdf ? 'pdf' : category}>
      <header className="doc-preview-bar">
        <Icon name={category === 'image' ? 'image' : 'file'} size={16}/>
        <b className="doc-preview-name" title={name}>{name}</b>
        <span className="doc-preview-tag">{typeLabel(name, mimeType)}</span>
        {size !== undefined && <small className="doc-preview-size">{sizeLabel(size)}</small>}
        <span className="doc-preview-actions">
          {source.kind === 'file' && canOpenFile(name) && <button type="button" className="btn" onClick={() => void act('open')}>
            <Icon name="expand" size={14}/>{msg("用系统默认应用打开")}</button>}
          {source.kind === 'file' && canSaveFile(name) && <button type="button" className="btn" onClick={() => void act('save')}>
            <Icon name="download" size={14}/>{msg("另存为")}</button>}
          <button ref={close} type="button" className="icon-btn" aria-label={msg("关闭预览（Esc）")} title={msg("关闭（Esc）")} onClick={onClose}>
            <Icon name="close" size={16}/></button>
        </span>
      </header>
      {notice && <p className="doc-preview-note" data-tone={notice.error ? 'bad' : 'ok'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
      <div className="doc-preview-body">{body}</div>
    </div>
  </div>
  return createPortal(dialog, document.body)
}

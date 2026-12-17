import { msg } from '../../shared/locale'
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { imageSource, type ImageSource } from '../../shared/markdown'
import { rasterType, type MediaBytes } from '../../shared/media'
import type { JobInfo } from '../../shared/types'
import { Icon } from './icons'
import { cleanError } from './ui'

/**
 * Reads an image a model referred to by a relative path. Only Baton's own stores answer: the turn's saved
 * attachments and its worktree or snapshot. Pages and renderer code never fetch image addresses.
 */
export type MediaLoader = (path: string) => Promise<MediaBytes>
const MediaContext = createContext<MediaLoader | undefined>(undefined)
export const MediaLoaderProvider = MediaContext.Provider

export function turnMediaLoader(job: Pick<JobInfo, 'id' | 'attachments' | 'outputs'>): MediaLoader {
  return async path => {
    // A file the model delivered under .baton-outputs/ was moved to Baton's store; read the saved copy.
    const output = job.outputs?.find(o => o.path === path)
    if (output) return window.baton.readOutput(job.id, output.id)
    const attachment = job.attachments?.find(a => a.kind === 'image' && a.name === path)
    if (attachment) return { mimeType: attachment.mimeType, data: await window.baton.readAttachment(job.id, attachment.id) }
    return window.baton.workbenchMedia({ jobId: job.id, target: 'job' }, path)
  }
}

export function MediaProvider({ job, children }: { job: Pick<JobInfo, 'id' | 'attachments' | 'outputs'>; children: ReactNode }) {
  const loader = useMemo(() => turnMediaLoader(job), [job.id, job.attachments, job.outputs])
  return <MediaContext.Provider value={loader}>{children}</MediaContext.Provider>
}

/** A blob: URL for bytes read by `load`, revoked when the reader goes away. */
export function useBlobUrl(load: (() => Promise<MediaBytes>) | undefined, key: string) {
  const [state, setState] = useState<{ url?: string; error?: string }>({})
  useEffect(() => {
    if (!load) return
    let active = true, url: string | undefined
    setState({})
    load().then(({ data, mimeType }) => {
      if (!active) return
      url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: mimeType }))
      setState({ url })
    }, error => { if (active) setState({ error: cleanError(error) }) })
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [key])
  return state
}

function decodeInline(source: Extract<ImageSource, { kind: 'data' }>): MediaBytes {
  const text = atob(source.base64)
  if (text.length > 5 * 1024 * 1024) throw new Error(msg('内嵌图片超过 5 MiB'))
  const data = Uint8Array.from(text, c => c.charCodeAt(0))
  if (rasterType(data) !== source.mimeType) throw new Error(msg('内嵌图片内容与类型不符'))
  return { mimeType: source.mimeType, data }
}

export function Lightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [onClose])
  const dialog = <div className="md-lightbox" role="dialog" aria-modal="true" aria-label={alt || msg('图片')} onClick={onClose}>
    <img src={src} alt={alt}/>
    <button type="button" className="icon-btn" aria-label={msg("关闭图片（Esc）")} title={msg("关闭（Esc）")} onClick={onClose}><Icon name="close" size={16}/></button>
  </div>
  return typeof document === 'undefined' ? dialog : createPortal(dialog, document.body)
}

/** A picture that opens full size on click. */
export function ZoomableImage({ src, alt, className }: { src: string; alt: string; className?: string }) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className={'md-image' + (className ? ' ' + className : '')} title={msg("点击放大")} onClick={() => setOpen(true)}>
      <img src={src} alt={alt}/>
    </button>
    {open && <Lightbox src={src} alt={alt} onClose={() => setOpen(false)}/>}
  </>
}

export function ImageNotice({ title, detail, url }: { title: string; detail?: string; url?: string }) {
  return <span className="md-image-notice" role="note">
    <Icon name="image" size={16}/>
    <span><b>{title}</b>{detail && <small>{detail}</small>}{url && <code title={url}>{url}</code>}</span>
  </span>
}

const unsavedTitle = () => msg('原图未保存到 Baton，可重新生成')

/** Renders `![alt](url)` from a model answer. */
export function MarkdownImage({ alt, url }: { alt: string; url: string }) {
  const resolve = useContext(MediaContext)
  const source = imageSource(url)
  const load = source.kind === 'data' ? async () => decodeInline(source)
    : source.kind === 'local' && resolve ? () => resolve(source.path) : undefined
  const { url: src, error } = useBlobUrl(load, url + '\0' + (resolve ? 'r' : ''))
  if (source.kind === 'remote') return <ImageNotice title={msg("外部图片未自动加载")} detail={(alt ? alt + ' · ' : '') + msg('Baton 不联网读取模型给出的图片地址。')} url={url}/>
  if (!load) return <ImageNotice title={unsavedTitle()} detail={alt || undefined} url={/^baton:/i.test(url) ? undefined : url}/>
  if (error) return <ImageNotice title={unsavedTitle()} detail={error} url={url}/>
  if (!src) return <span className="md-image-loading" role="status">{msg("正在读取图片…")}</span>
  return <ZoomableImage src={src} alt={alt}/>
}

/** A model's SVG source shown as a picture. <img> renders SVG without running its scripts or loading its links. */
export function SvgImage({ code, onPreview, children }: { code: string; onPreview?: () => void; children: ReactNode }) {
  const [source, setSource] = useState(false)
  const { url } = useBlobUrl(async () => ({ mimeType: 'image/svg+xml', data: new TextEncoder().encode(code) }), code)
  return <div className="md-svg">
    <div className="md-code-head">
      <span>{msg("SVG 图片")}</span>
      <span className="md-svg-tools">
        {onPreview && <button type="button" onClick={onPreview} title={msg("在右侧工作台预览")}><Icon name="eye" size={12}/>{msg("预览")}</button>}
        <button type="button" aria-pressed={source} onClick={() => setSource(s => !s)}><Icon name="file" size={12}/>{source ? msg('收起源码') : msg('查看源码')}</button>
        {url && <a href={url} download="image.svg" className="md-svg-save"><Icon name="download" size={12}/>{msg("另存为 SVG")}</a>}
      </span>
    </div>
    {url && <ZoomableImage src={url} alt={msg("模型生成的 SVG 图片")} className="md-svg-image"/>}
    {source && children}
  </div>
}

import { msg } from '../../shared/locale'
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { CHAT_ATTACHMENT_LIMITS as limits, checkAttachmentCount, checkAttachmentSize, type AttachmentInput, type ChatAttachment } from '../../shared/attachments'
import { Icon } from './icons'
import { useBlobUrl, ZoomableImage } from './MediaImage'
import { cleanError } from './ui'
import AttachmentPreview, { sizeLabel, type PreviewSource } from './AttachmentPreview'
import { readDraftAttachments, useDraftState, writeDraftAttachments, type DraftAttachment } from './composerDrafts'

const imageExtensions: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
const imageTypes = new Set(Object.values(imageExtensions))

function previewType(input: AttachmentInput) {
  const type = input.mimeType?.split(';', 1)[0].trim().toLowerCase()
  if (type && imageTypes.has(type)) return type
  // The native picker may report unrecognized images as binary or text.
  if (type?.startsWith('image/') || /\.(avif|bmp|heic|heif|ico|svgz?|tiff?)$/i.test(input.name)) {
    throw new Error(msg('不支持图片格式「') + input.name + msg('」。请使用 PNG、JPEG、GIF 或 WebP。'))
  }
  const extension = /\.([^.]+)$/.exec(input.name)?.[1].toLowerCase()
  if (extension && Object.hasOwn(imageExtensions, extension)) return imageExtensions[extension]
}

const NO_ITEMS: DraftAttachment[] = []

function savedSnapshotSource(input: AttachmentInput) {
  if (!/^网页快照-.+\.md$/i.test(input.name)) return
  const header = new TextDecoder().decode(input.data.subarray(0, 20 * 1024))
  const source = /^# [^\r\n]+\r?\n\r?\n来源 URL：(https?:\/\/[^\s]+)\r?\n(?:最终 URL：[^\r\n]+\r?\n)?抓取时间（UTC）：\S+/.exec(header)
  if (source) {
    try { return new URL(source[1]).href } catch { /* ordinary attachment */ }
  }
}

/**
 * Files waiting in a composer. With `draftKey` they live in the draft store, so leaving the page and coming back
 * (another conversation, settings, statistics) finds them as they were while Baton runs.
 */
export function useChatAttachments(sending: boolean, imageSource?: string, draftKey?: string) {
  const [items, setItems] = useDraftState(draftKey, readDraftAttachments, writeDraftAttachments, NO_ITEMS)
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const loading = useRef(false)
  const nextId = useRef(0)
  // Restored files keep their ids; new ones continue after them.
  for (const item of items) if (item.id >= nextId.current) nextId.current = item.id + 1
  const disabled = sending || reading

  async function add(files?: File[]) {
    if (disabled || loading.current) return
    loading.current = true
    setReading(true)
    setError('')
    try {
      function checkBatch(incoming: { name: string; size: number }[]) {
        checkAttachmentCount(items.length + incoming.length)
        let remaining = limits.totalBytes - items.reduce((sum, item) => sum + item.input.data.byteLength, 0)
        for (const { name, size } of incoming) {
          try { checkAttachmentSize(size, remaining) }
          catch (err) { throw new Error(cleanError(err) + msg("（") + name + msg("）")) }
          remaining -= size
        }
      }

      if (files) checkBatch(files)
      const inputs = files ? await Promise.all(files.map(async file => {
        try { return { name: file.name, mimeType: file.type || undefined, data: new Uint8Array(await file.arrayBuffer()) } }
        catch { throw new Error(msg('无法读取附件「') + file.name + msg("」")) }
      })) : await window.baton.pickAttachments()
      if (!inputs.length) return
      if (!files) checkBatch(inputs.map(({ name, data }) => ({ name, size: data.byteLength })))
      const added = inputs.map(input => {
        const imageType = previewType(input)
        return { id: nextId.current++, input, imageType, sourceUrl: imageType ? imageSource : savedSnapshotSource(input) }
      })
      setItems(prev => [...prev, ...added])
    } catch (err) {
      setError(cleanError(err))
    } finally {
      loading.current = false
      setReading(false)
    }
  }

  return {
    items, reading, disabled, error,
    linkImage: (id: number, url: string) => {
      setItems(prev => prev.map(item => item.id === id && item.imageType ? { ...item, sourceUrl: url } : item))
    },
    addSnapshots: (snapshots: { url: string; attachment: AttachmentInput }[]) => {
      const added = snapshots.map(({ url, attachment }) => ({ id: nextId.current++, input: attachment, sourceUrl: url }))
      if (added.length) setItems(prev => [...prev, ...added])
    },
    pick: () => void add(),
    remove: (id: number) => {
      if (disabled || loading.current) return
      setItems(prev => prev.filter(item => item.id !== id))
      setError('')
    },
    clear: () => { setItems([]); setError('') },
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = disabled ? 'none' : 'copy'
    },
    onDrop: (e: DragEvent) => {
      const files = Array.from(e.dataTransfer.files)
      if (!files.length && !e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      if (files.length) void add(files)
    },
    onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = Array.from(e.clipboardData.files)
      if (!files.length) for (const item of e.clipboardData.items) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (file) files.push(file)
      }
      if (!files.length) return
      e.preventDefault()
      void add(files)
    }
  }
}

function AttachmentCard({ name, size, image, preview, onOpen, onRemove, disabled }: {
  name: string; size: number; image: boolean; preview?: DraftAttachment; onOpen?: () => void; onRemove?: () => void; disabled?: boolean
}) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!preview?.imageType) return
    const data = new Uint8Array(preview.input.data)
    const thumbnail = URL.createObjectURL(new Blob([data], { type: preview.imageType }))
    setUrl(thumbnail)
    return () => URL.revokeObjectURL(thumbnail)
  }, [preview])
  const face = <>
    {url ? <img src={url} alt="" onError={() => setUrl(undefined)}/> : <Icon name={image ? 'image' : 'file'} size={18}/>}
    <span className="chat-attachment-info"><b title={name}>{name}</b><small>{sizeLabel(size)}</small></span>
  </>
  return <li className="chat-attachment">
    {onOpen ? <button type="button" className="chat-attachment-open" aria-label={msg('预览 ') + name} title={msg('预览 ') + name} onClick={onOpen}>{face}</button> : face}
    {onRemove && <button type="button" className="icon-btn" disabled={disabled}
      aria-label={msg('移除 ') + name} title={msg('移除 ') + name} onClick={onRemove}><Icon name="close" size={14}/></button>}
  </li>
}

export function DraftAttachments({ draft }: { draft: ReturnType<typeof useChatAttachments> }) {
  const [open, setOpen] = useState<number>()
  // A file removed while its preview is open closes the preview.
  const shown = open === undefined ? undefined : draft.items.find(item => item.id === open)
  return <>
    {draft.items.length > 0 && <ul className="chat-attachment-list draft" aria-label={msg("待发送附件")}>
      {draft.items.map(item => <AttachmentCard key={item.id} name={item.input.name} size={item.input.data.byteLength}
        image={!!item.imageType} preview={item} disabled={draft.disabled} onOpen={() => setOpen(item.id)} onRemove={() => draft.remove(item.id)}/>)}
    </ul>}
    {draft.items.length > 0 && <p className="draft-attachment-hint">{msg("未发送的附件只在 Baton 运行时保留，退出后需重新添加。")}</p>}
    {draft.error && <p className="chat-attachment-error" role="alert">{draft.error}</p>}
    {shown && <AttachmentPreview onClose={() => setOpen(undefined)}
      source={{ kind: 'bytes', name: shown.input.name, mimeType: shown.imageType ?? shown.input.mimeType, data: shown.input.data }}/>}
  </>
}

export function AddAttachmentButton({ draft }: { draft: ReturnType<typeof useChatAttachments> }) {
  return <button type="button" className="icon-btn" aria-label={msg("添加附件")} aria-busy={draft.reading}
    title={draft.reading ? msg('正在读取附件…') : msg('添加附件（也可拖放或粘贴）')} disabled={draft.disabled} onClick={draft.pick}>
    <Icon name="paperclip" size={17}/>
  </button>
}

/** Sent images are read back from the turn's saved copy, so older conversations show them too. */
function SentAttachment({ jobId, attachment: a }: { jobId: string; attachment: ChatAttachment }) {
  const image = a.kind === 'image'
  const [open, setOpen] = useState(false)
  const { url, error } = useBlobUrl(image ? async () => ({ mimeType: a.mimeType, data: await window.baton.readAttachment(jobId, a.id) }) : undefined,
    jobId + '\0' + a.id)
  const source: PreviewSource = { kind: 'file', name: a.name, mimeType: a.mimeType, size: a.size, ref: { jobId, source: 'attachment', id: a.id } }
  const info = <span className="chat-attachment-info"><b title={a.name}>{a.name}</b><small>{error ? msg('无法读取原图') : sizeLabel(a.size)}</small></span>
  // Pictures keep their click-to-enlarge thumbnail; every other file opens the centered preview.
  return <li className="chat-attachment" title={error ? a.name + msg("：") + error : undefined}>
    {image ? <>{url ? <ZoomableImage src={url} alt={a.name} className="chat-attachment-thumb"/> : <Icon name="image" size={18}/>}{info}</>
      : <button type="button" className="chat-attachment-open" aria-label={msg('预览 ') + a.name} title={msg('预览 ') + a.name} onClick={() => setOpen(true)}>
        <Icon name="file" size={18}/>{info}</button>}
    {open && <AttachmentPreview source={source} onClose={() => setOpen(false)}/>}
  </li>
}

export function SentAttachments({ jobId, attachments }: { jobId: string; attachments: ChatAttachment[] }) {
  return <ul className="chat-attachment-list" aria-label={msg("已发送附件")}>
    {attachments.map(a => <SentAttachment key={a.id} jobId={jobId} attachment={a}/>)}
  </ul>
}

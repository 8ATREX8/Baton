import { msg } from './locale'
export const CHAT_ATTACHMENT_LIMITS = { count: 8, fileBytes: 5 * 1024 * 1024, totalBytes: 16 * 1024 * 1024 } as const

/** Use new Uint8Array(await file.arrayBuffer()) for a dropped or pasted File. */
export interface AttachmentInput { name: string; data: Uint8Array; mimeType?: string; sourceUrl?: string }

/** Stable within a turn. Read the bytes with readAttachment(jobId, id). */
export interface ChatAttachment {
  id: string
  name: string
  kind: 'image' | 'file'
  mimeType: string
  size: number
  sourceUrl?: string
}

export function checkAttachmentCount(count: number) {
  if (count > CHAT_ATTACHMENT_LIMITS.count) throw new Error(msg('每条消息最多可附加 ') + CHAT_ATTACHMENT_LIMITS.count + msg(' 个文件'))
}

export function checkAttachmentSize(size: number, remaining: number) {
  if (size > CHAT_ATTACHMENT_LIMITS.fileBytes) throw new Error(msg('单个附件不能超过 5 MiB'))
  if (size > remaining) throw new Error(msg('每条消息的附件总大小不能超过 16 MiB'))
}

/** Bound the IPC copy as well as the main-process write. A view may span only part of its backing allocation. */
export function checkedAttachmentInputs(inputs: AttachmentInput[]) {
  if (!Array.isArray(inputs)) throw new Error(msg('附件列表无效'))
  checkAttachmentCount(inputs.length)
  let remaining: number = CHAT_ATTACHMENT_LIMITS.totalBytes
  return Array.from(inputs, input => {
    const data = input?.data
    if (!ArrayBuffer.isView(data) || Object.prototype.toString.call(data) !== '[object Uint8Array]') throw new Error(msg('请提供附件的文件内容'))
    if (typeof input.name !== 'string' || input.name.length > 255) throw new Error(msg('附件需要有效的文件名'))
    if (input.mimeType !== undefined && (typeof input.mimeType !== 'string' || input.mimeType.length > 255))
      throw new Error(msg('附件的 MIME 类型无效'))
    const { sourceUrl } = input
    if (sourceUrl !== undefined) {
      if (typeof sourceUrl !== 'string' || sourceUrl.length > 8192 || !URL.canParse(sourceUrl))
        throw new Error(msg('附件来源网址无效'))
      const url = new URL(sourceUrl)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.href !== sourceUrl)
        throw new Error(msg('附件来源网址无效'))
    }
    const size = data.byteLength
    checkAttachmentSize(size, remaining)
    remaining -= size
    const bytes = new Uint8Array(data.buffer, data.byteOffset, size).slice()
    return { name: input.name, mimeType: input.mimeType, data: bytes, ...(sourceUrl && { sourceUrl }) }
  })
}

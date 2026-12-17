import { isUtf8 } from 'node:buffer'
import { constants, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import { CHAT_ATTACHMENT_LIMITS as limits, checkAttachmentCount, checkAttachmentSize, checkedAttachmentInputs, type AttachmentInput, type ChatAttachment } from '../shared/attachments'
import type { JobInfo } from '../shared/types'
import { isPdfBytes } from '../shared/conversationFiles'
import { safeName } from './core/agents/apiWorkspace'

export type AttachmentContent = ChatAttachment & { data: Uint8Array }

function checkName(name: string) {
  if (typeof name !== 'string' || !name.trim() || name.length > 255 || /[\\/\x7f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      !safeName(name) || /^(?:con(?:in\$|out\$)?|aux|prn|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name))
    throw new Error('附件需要有效的文件名')
}

const mediaTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf'
}

function mediaHeader(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (/^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) return 'image/gif'
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (isPdfBytes(data)) return 'application/pdf'
}

function mimeType(name: string, data: Buffer, hint?: string): string {
  const extension = extname(name).toLowerCase()
  const detected = mediaHeader(data)
  const declared = hint?.split(';', 1)[0].trim().toLowerCase()
  if ((mediaTypes[extension] && mediaTypes[extension] !== detected) ||
      (declared && Object.values(mediaTypes).includes(declared) && declared !== detected))
    throw new Error('附件内容与文件类型不符：' + name)
  if (detected) return detected
  if (!isUtf8(data) || data.some(b => b < 32 && b !== 9 && b !== 10 && b !== 13)) return 'application/octet-stream'
  const textTypes: Record<string, string> = { '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json' }
  return textTypes[extension] ?? 'text/plain'
}

export function prepareAttachments(inputs: AttachmentInput[] = []): AttachmentContent[] {
  return checkedAttachmentInputs(inputs).map((input, i) => {
    checkName(input.name)
    const data = Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength)
    const mime = mimeType(input.name, data, input.mimeType)
    return { id: String(i + 1), name: input.name, mimeType: mime, kind: mime.startsWith('image/') ? 'image' : 'file',
      ...(input.sourceUrl && { sourceUrl: input.sourceUrl }), size: data.length, data }
  })
}

/** Bound the read even if a selected file grows or is replaced while the dialog closes. */
async function readBytes(path: string, remaining: number) {
  const entry = await lstat(path)
  if (!entry.isFile() || entry.nlink !== 1) throw new Error('附件必须是无链接的普通文件')
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== entry.ino || stat.dev !== entry.dev) throw new Error('附件已被替换')
    if (relative(path, await realpath(path))) throw new Error('附件路径不能经过链接')
    checkAttachmentSize(stat.size, remaining)
    const data = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await file.stat()
    if (offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.nlink !== 1)
      throw new Error('读取期间附件已改变')
    return data
  } finally { await file.close() }
}

/** Paths come exclusively from the main process's native file picker. Draft bytes stay with the composer. */
export async function readPickedAttachments(paths: string[]): Promise<AttachmentInput[]> {
  checkAttachmentCount(paths.length)
  const inputs: AttachmentInput[] = []
  let remaining: number = limits.totalBytes
  for (const path of paths) {
    if (!isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw new Error('附件路径无效')
    const name = basename(path)
    checkName(name)
    const data = await readBytes(path, remaining)
    remaining -= data.length
    inputs.push({ name, data, mimeType: mimeType(name, data) })
  }
  return inputs
}

type Turn = Pick<JobInfo, 'id' | 'conversationId'>

export class AttachmentStore {
  constructor(private dataDir: string) {}

  private directory(job: Turn, createParents = false) {
    const conversation = job.conversationId ?? job.id
    if (![conversation, job.id].every(id => typeof id === 'string' && /^[a-z0-9_-]+$/i.test(id) && safeName(id))) throw new Error('附件目录无效')
    let dir = this.dataDir
    if (relative(dir, realpathSync.native(dir))) throw new Error('附件目录不能经过链接')
    for (const part of ['attachments', conversation]) {
      dir = join(dir, part)
      const stat = lstatSync(dir, { throwIfNoEntry: false })
      if (!stat && createParents) mkdirSync(dir, { mode: 0o700 })
      else if (stat && !stat.isDirectory()) throw new Error('附件目录不能是链接或普通文件')
    }
    return join(dir, job.id)
  }

  save(job: Turn, contents: AttachmentContent[]) {
    const dir = this.directory(job, true)
    mkdirSync(dir, { mode: 0o700 })
    try {
      return contents.map(({ data, ...meta }, index) => {
        if (meta.id !== String(index + 1)) throw new Error('附件编号无效')
        writeFileSync(join(dir, meta.id), data, { flag: 'wx', mode: 0o600 })
        return meta
      })
    } catch (error) { this.remove(job); throw error }
  }

  async read(job: JobInfo, id: string, remaining: number = limits.fileBytes) {
    const attachment = job.attachments?.find(a => a.id === id)
    if (job.deletedAt !== undefined || !attachment || !/^\d+$/.test(id)) throw new Error('找不到这条消息的附件')
    try {
      const dir = this.directory(job)
      if (!lstatSync(dir).isDirectory()) throw new Error('附件目录无效')
      const data = await readBytes(join(dir, id), remaining)
      if (data.length !== attachment.size || mimeType(attachment.name, data) !== attachment.mimeType) throw new Error('保存的附件已改变')
      return data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('找不到已保存的附件：' + attachment.name)
      throw error
    }
  }

  async readAll(job: JobInfo): Promise<AttachmentContent[] | undefined> {
    if (!job.attachments?.length) return
    checkAttachmentCount(job.attachments.length)
    const contents: AttachmentContent[] = []
    let remaining: number = limits.totalBytes
    for (const attachment of job.attachments) {
      const data = await this.read(job, attachment.id, remaining)
      remaining -= data.length
      contents.push({ ...attachment, data })
    }
    return contents
  }

  remove(job: Turn) {
    const dir = this.directory(job)
    const entry = lstatSync(dir, { throwIfNoEntry: false })
    if (entry && !entry.isDirectory()) throw new Error('附件目录不能是链接或普通文件')
    rmSync(dir, { recursive: true, force: true })
    const parent = dirname(dir)
    if (lstatSync(parent, { throwIfNoEntry: false }) && !readdirSync(parent).length) rmdirSync(parent)
  }
}

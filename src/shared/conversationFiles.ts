import type { ChatAttachment } from './attachments'
import type { JobInfo, ModelRef } from './types'
import type { WorkbenchChange } from './workbench'

/**
 * A file a model produced for a turn. Kept apart from `attachments`, which are the user's inputs and are
 * sent to the model again on a retry. Baton saves the bytes in its own store (filled in by PR-3).
 */
export interface TurnOutput {
  id: string
  name: string
  mimeType: string
  size: number
  producer?: ModelRef
  /** Where the model wrote it, relative to its worktree. */
  path?: string
}

/** What the main process is asked to open or save. It looks the file up again from the turn record. */
export type ConversationFileRef =
  | { jobId: string; source: 'attachment' | 'output'; id: string }
  | { jobId: string; source: 'workbench'; path: string }

export type FileOrigin = 'sent' | 'generated'
export type FileCategory = 'image' | 'document' | 'text' | 'other'

export interface ConversationFile {
  key: string
  ref: ConversationFileRef
  jobId: string
  round: number
  name: string
  /** The path inside the worktree for a delivered project file. */
  path?: string
  mimeType?: string
  size?: number
  origin: FileOrigin
  category: FileCategory
  producer?: ModelRef
}

export const PDF_PREVIEW_BYTES = 16 * 1024 * 1024

const extensionOf = (name: string) => /\.([^./\\]+)$/.exec(name)?.[1].toLowerCase() ?? ''

export function isPdfFile(name: string, mimeType?: string): boolean {
  return extensionOf(name) === 'pdf' || mimeType?.split(';', 1)[0].trim().toLowerCase() === 'application/pdf'
}

const images = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'])
const documents: Record<string, string> = {
  pdf: 'PDF', doc: 'Word', docx: 'Word', rtf: 'Word', odt: 'Word',
  xls: 'Excel', xlsx: 'Excel', ods: 'Excel', ppt: 'PowerPoint', pptx: 'PowerPoint', odp: 'PowerPoint'
}
const texts = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'xml', 'yaml', 'yml', 'toml', 'ini', 'html', 'htm', 'css',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'c', 'h', 'cpp', 'cs', 'go', 'rs', 'rb', 'php', 'sh', 'ps1', 'bat', 'cmd', 'sql'])

/** PDF and Office documents by extension: the label the files panel shows on their card. */
export function documentKind(name: string): string | undefined {
  const extension = extensionOf(name)
  return Object.hasOwn(documents, extension) ? documents[extension] : undefined
}

export function fileCategory(name: string, mimeType?: string): FileCategory {
  const extension = extensionOf(name)
  if (images.has(extension) || mimeType?.startsWith('image/')) return 'image'
  if (documentKind(name) || isPdfFile(name, mimeType)) return 'document'
  if (texts.has(extension) || mimeType?.startsWith('text/') || mimeType === 'application/json') return 'text'
  return 'other'
}

/** Project files a dispatch round delivers as results rather than source: images, PDF, Office and tables. */
export function isDeliverable(path: string) {
  const extension = extensionOf(path)
  return images.has(extension) || !!documentKind(path) || extension === 'csv' || extension === 'tsv'
}

/**
 * Extensions the system may open with its default application. Anything else, such as .exe, .bat, .cmd,
 * .ps1, .js, .lnk or .html, is never handed to the shell. SVG and HTML can run script in a browser.
 */
const openable = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'doc', 'docx', 'rtf', 'odt', 'xls', 'xlsx', 'ods',
  'ppt', 'pptx', 'odp', 'csv', 'tsv', 'txt', 'md', 'json', 'log'])
const saveable = new Set([...openable, 'svg'])

export const canOpenFile = (name: string) => openable.has(extensionOf(name))
export const canSaveFile = (name: string) => saveable.has(extensionOf(name))

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** Whether a round's changes may hold delivered files: it ran on a worktree rather than reading or chatting. */
export function deliversFiles(job: Pick<JobInfo, 'mode' | 'manualChat' | 'consensus'>) {
  return job.mode !== 'consensus' && !job.manualChat && !job.consensus
}

/**
 * Every file of a conversation, newest round first; within a round, what the models produced and then what
 * the user sent. `changes` holds the workbench changes read for rounds whose merged file list was not
 * recorded; merged rounds use their saved list.
 */
export function collectConversationFiles(turns: JobInfo[], changes: Record<string, WorkbenchChange[] | undefined> = {}): ConversationFile[] {
  return turns.map((job, index) => roundFiles(job, index + 1, changes[job.id])).reverse().flat()
}

function roundFiles(job: JobInfo, round: number, changes?: WorkbenchChange[]) {
  const files: ConversationFile[] = []
  for (const o of job.outputs ?? []) {
    files.push({
      key: job.id + '/output/' + o.id, ref: { jobId: job.id, source: 'output', id: o.id }, jobId: job.id, round,
      name: o.name, path: o.path, mimeType: o.mimeType, size: o.size, origin: 'generated', category: fileCategory(o.name, o.mimeType), producer: o.producer
    })
  }
  if (deliversFiles(job)) {
    const recorded = new Set((job.outputs ?? []).map(o => o.path).filter(Boolean))
    for (const change of job.changedFiles ?? changes ?? []) {
      if (change.status === 'D' || !isDeliverable(change.path) || recorded.has(change.path)) continue
      files.push({
        key: job.id + '/workbench/' + change.path, ref: { jobId: job.id, source: 'workbench', path: change.path }, jobId: job.id, round,
        name: baseName(change.path), path: change.path, origin: 'generated', category: fileCategory(change.path), producer: job.leader ?? job.manual
      })
    }
  }
  for (const a of job.attachments ?? []) files.push(sentFile(job, round, a))
  return files
}

function sentFile(job: JobInfo, round: number, a: ChatAttachment): ConversationFile {
  return {
    key: job.id + '/attachment/' + a.id, ref: { jobId: job.id, source: 'attachment', id: a.id }, jobId: job.id, round,
    name: a.name, mimeType: a.mimeType, size: a.size, origin: 'sent', category: a.kind === 'image' ? 'image' : fileCategory(a.name, a.mimeType)
  }
}

export interface FileFilter { origin?: FileOrigin; category?: FileCategory; query?: string; producer?: string }

export const producerKey = (ref?: ModelRef) => ref ? ref.agent + '/' + ref.model : ''

export function filterFiles(files: ConversationFile[], filter: FileFilter) {
  const query = filter.query?.trim().toLowerCase()
  return files.filter(f => (!filter.origin || f.origin === filter.origin) && (!filter.category || f.category === filter.category) &&
    (!filter.producer || producerKey(f.producer) === filter.producer) &&
    (!query || f.name.toLowerCase().includes(query) || !!f.path?.toLowerCase().includes(query)))
}

const startsWith = (bytes: Uint8Array, header: number[]) => header.every((b, i) => bytes[i] === b)
export function isPdfBytes(bytes: Uint8Array): boolean {
  return startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])
}

const zip = [0x50, 0x4b, 0x03, 0x04], ole = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]

/** A PDF or Office file must carry its format's header before the shell opens it. Other types pass. */
export function documentHeaderMatches(name: string, bytes: Uint8Array) {
  const extension = extensionOf(name)
  if (extension === 'pdf') return isPdfBytes(bytes)
  if (['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'].includes(extension)) return startsWith(bytes, zip)
  if (['doc', 'xls', 'ppt'].includes(extension)) return startsWith(bytes, ole)
  if (extension === 'rtf') return startsWith(bytes, [0x7b, 0x5c, 0x72, 0x74, 0x66])
  return true
}

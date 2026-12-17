import { isUtf8 } from 'node:buffer'
import { constants, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, open, opendir, realpath, rm } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { documentHeaderMatches, type TurnOutput } from '../shared/conversationFiles'
import { isSvgSource, rasterType } from '../shared/media'
import type { JobInfo, ModelRef } from '../shared/types'
import { FileReadLimitError } from './core/fileReadLimit'
import { safeName } from './core/agents/apiWorkspace'

/** The folder in a model's worktree for files it delivers to the user rather than to the project. */
export const OUTPUT_DIR = '.baton-outputs'
export const OUTPUT_LIMITS = { count: 20, fileBytes: 25 * 1024 * 1024, totalBytes: 64 * 1024 * 1024 } as const

export interface OutputContent { name: string; path: string; mimeType: string; data: Uint8Array; producer?: ModelRef }

const officeTypes: Record<string, string> = {
  pdf: 'application/pdf', doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation', rtf: 'application/rtf'
}
const textTypes: Record<string, string> = { csv: 'text/csv', tsv: 'text/tab-separated-values', md: 'text/markdown', json: 'application/json', txt: 'text/plain' }

/** The type of a delivered file, from its header where the format has one. A name never makes bytes an image. */
export function outputType(name: string, data: Uint8Array): string {
  const raster = rasterType(data)
  if (raster) return raster
  const extension = /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? ''
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (extension === 'svg' && isUtf8(bytes) && isSvgSource(bytes.toString('utf8'))) return 'image/svg+xml'
  if (Object.hasOwn(officeTypes, extension) && documentHeaderMatches(name, data)) return officeTypes[extension]
  if (isUtf8(bytes) && !bytes.includes(0)) return Object.hasOwn(textTypes, extension) ? textTypes[extension] : 'text/plain'
  return 'application/octet-stream'
}

type Turn = Pick<JobInfo, 'id' | 'conversationId'>

/** Model-delivered files of each turn, kept apart from the user's attachments under <userData>/artifacts. */
export class ArtifactStore {
  constructor(private dataDir: string) {}

  private directory(job: Turn, createParents = false) {
    const conversation = job.conversationId ?? job.id
    if (![conversation, job.id].every(id => typeof id === 'string' && /^[a-z0-9_-]+$/i.test(id) && safeName(id))) throw new Error('产物目录无效')
    let dir = this.dataDir
    if (relative(dir, realpathSync.native(dir))) throw new Error('产物目录不能经过链接')
    for (const part of ['artifacts', conversation, job.id]) {
      dir = join(dir, part)
      const stat = lstatSync(dir, { throwIfNoEntry: false })
      if (!stat && createParents) mkdirSync(dir, { mode: 0o700 })
      else if (stat && !stat.isDirectory()) throw new Error('产物目录不能是链接或普通文件')
    }
    return dir
  }

  /** Appends to the turn's outputs. IDs continue after the ones it already has. */
  save(job: Turn & Pick<JobInfo, 'outputs'>, contents: OutputContent[]): TurnOutput[] {
    if (!contents.length) return []
    const dir = this.directory(job, true)
    const first = (job.outputs?.length ?? 0) + 1
    const written: string[] = []
    try {
      return contents.map(({ data, producer, ...meta }, i) => {
        const id = String(first + i)
        writeFileSync(join(dir, id), data, { flag: 'wx', mode: 0o600 })
        written.push(id)
        return { id, name: meta.name, path: meta.path, mimeType: meta.mimeType, size: data.byteLength, ...(producer && { producer: { agent: producer.agent, model: producer.model } }) }
      })
    } catch (error) {
      for (const id of written) rmSync(join(dir, id), { force: true })
      throw error
    }
  }

  async read(job: JobInfo, id: string, limit: number = OUTPUT_LIMITS.fileBytes): Promise<Uint8Array> {
    const output = job.outputs?.find(o => o.id === id)
    if (job.deletedAt !== undefined || !output || !/^\d+$/.test(id)) throw new Error('找不到这个生成文件')
    if (output.size > limit) throw new FileReadLimitError('生成文件超过 ' + Math.round(limit / 1024 / 1024) + ' MiB')
    const path = join(this.directory(job), id)
    const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error('找不到已保存的生成文件：' + output.name)
      throw error
    })
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('保存的生成文件已改变')
    const data = await readBounded(path, entry, limit)
    if (data.length !== output.size || outputType(output.name, data) !== output.mimeType) throw new Error('保存的生成文件已改变')
    return data
  }

  remove(job: Turn) {
    const dir = this.directory(job)
    const entry = lstatSync(dir, { throwIfNoEntry: false })
    if (entry && !entry.isDirectory()) throw new Error('产物目录不能是链接或普通文件')
    rmSync(dir, { recursive: true, force: true })
    const parent = dirname(dir)
    if (lstatSync(parent, { throwIfNoEntry: false }) && !readdirSync(parent).length) rmdirSync(parent)
  }
}

async function readBounded(path: string, entry: { ino: number; dev: number; size: number }, limit: number) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== entry.ino || stat.dev !== entry.dev) throw new Error('文件已被替换')
    if (stat.size > limit) throw new FileReadLimitError('文件过大')
    const data = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size || (await file.stat()).size !== stat.size) throw new Error('读取期间文件已改变')
    return data
  } finally { await file.close() }
}

export interface Harvest { files: OutputContent[]; skipped: string[] }

/**
 * Collects the files a model left in `<worktree>/.baton-outputs/` and then removes that folder, so it never
 * reaches the project's history. Links, hard links, special files and paths leaving the folder are skipped,
 * and at most `count` files, `fileBytes` each and `totalBytes` together, are kept.
 */
export async function harvestOutputs(worktree: string, limits: { count: number; fileBytes: number; totalBytes: number } = OUTPUT_LIMITS): Promise<Harvest> {
  const root = join(worktree, OUTPUT_DIR)
  const files: OutputContent[] = [], skipped: string[] = []
  const top = await lstat(root).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
  if (!top) return { files, skipped }
  try {
    if (!top.isDirectory() || top.isSymbolicLink()) {
      skipped.push(OUTPUT_DIR + ' 不是普通文件夹')
      return { files, skipped }
    }
    const base = await realpath(root)
    let total = 0
    const walk = async (dir: string, rel: string, depth: number) => {
      const entries = []
      for await (const entry of await opendir(dir)) entries.push(entry.name)
      // Use UTF-16 order so the same files fit within the limits in every locale.
      entries.sort()
      for (const name of entries) {
        const path = rel ? rel + '/' + name : name
        if (!safeName(name)) { skipped.push(path + '：文件名无效'); continue }
        const full = join(dir, name)
        const stat = await lstat(full)
        if (stat.isSymbolicLink()) { skipped.push(path + '：不收取链接'); continue }
        if (stat.isDirectory()) {
          if (depth >= 4) skipped.push(path + '：目录层级过深')
          else await walk(full, path, depth + 1)
          continue
        }
        if (!stat.isFile() || stat.nlink !== 1) { skipped.push(path + '：不收取硬链接或特殊文件'); continue }
        const inside = relative(base, await realpath(full))
        if (!inside || inside.startsWith('..') || /^[a-z]:/i.test(inside)) { skipped.push(path + '：路径超出产物目录'); continue }
        // Messages name the per-turn limits; the checks use what is left of them for this turn.
        if (files.length >= limits.count) { skipped.push(path + '：每轮最多保存 ' + OUTPUT_LIMITS.count + ' 个文件'); continue }
        if (stat.size > limits.fileBytes) { skipped.push(path + '：超过单个文件 ' + OUTPUT_LIMITS.fileBytes / 1024 / 1024 + ' MiB 上限'); continue }
        if (total + stat.size > limits.totalBytes) { skipped.push(path + '：超过本轮合计 ' + OUTPUT_LIMITS.totalBytes / 1024 / 1024 + ' MiB 上限'); continue }
        const data = await readBounded(full, stat, limits.fileBytes)
        total += data.length
        files.push({ name, path: OUTPUT_DIR + '/' + path, mimeType: outputType(name, data), data })
      }
    }
    await walk(root, '', 1)
    return { files, skipped }
  } finally {
    // A link is removed itself; its target is never followed.
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

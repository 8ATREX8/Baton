import { execFile } from 'node:child_process'
import { lstat, open, opendir, realpath, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { WORKBENCH_ENTRY_LIMIT as maxEntries } from '../../shared/workbench'
import type { WorkbenchChange, WorkbenchChanges, WorkbenchEntry, WorkbenchListing, WorkbenchText } from '../../shared/workbench'
import { checkedImage, imageTypeForName, MEDIA_PREVIEW_BYTES, type MediaBytes } from '../../shared/media'
import { FileReadLimitError } from './fileReadLimit'
import { checkFolder, gitEnv } from '../projects'
import { safeName } from './agents/apiWorkspace'

/** The main process resolves the root and Git revisions from the selected job or attempt. */
export interface WorkbenchSource { root: string; base: string; revision?: string; repositoryPath?: true }

const exec = promisify(execFile)
const maxText = 256 * 1024
const maxMetadata = 2 * 1024 * 1024
const binaryMessage = '二进制或非 UTF-8 文件，无法显示文本。'
const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--ignore-submodules=all', '-M']
type Bytes = { bytes: Buffer; truncated: boolean }

function relativePath(raw: string, allowRoot = false): string {
  if (typeof raw !== 'string' || isAbsolute(raw) || /^[\\/]/.test(raw)) throw new Error('请选择工作区内的相对路径')
  const parts = raw.split(/[\\/]/).filter(part => part && part !== '.')
  if ((!allowRoot && !parts.length) || parts.some(part => !safeName(part))) throw new Error('路径超出允许范围')
  return parts.join('/')
}

function revisions(source: WorkbenchSource): string[] {
  const refs = source.revision === undefined ? [source.base] : [source.base, source.revision]
  if (refs.some(ref => !/^(?:HEAD|[a-f\d]{40}|[a-f\d]{64})$/i.test(ref))) throw new Error('工作区快照版本无效')
  return refs
}

async function git(root: string, args: string[], limit = maxMetadata): Promise<Bytes> {
  try {
    const result = await exec('git', ['--git-dir=.git', '--work-tree=.', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false',
      '-c', 'core.fsmonitor=false', ...args], {
      cwd: root, windowsHide: true, encoding: 'buffer', env: gitEnv(), timeout: 20_000, maxBuffer: limit
    })
    return { bytes: result.stdout, truncated: false }
  } catch (e) {
    const err = e as Error & { code: string; stdout?: Buffer; stderr?: Buffer }
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && err.message.startsWith('stdout') && err.stdout) {
      return { bytes: err.stdout.subarray(0, limit), truncated: true }
    }
    throw new Error('无法读取 Git 工作区：' + (err.stderr?.toString('utf8').trim() || err.message))
  }
}

async function checkout(source: WorkbenchSource): Promise<WorkbenchSource> {
  if (!(await lstat(source.root)).isDirectory()) throw new Error('工作区必须是普通目录')
  const marker = await lstat(join(source.root, '.git')).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
  })
  if (marker?.isFile() || marker?.isDirectory()) return source
  // Older job records can contain the originally picked subdirectory. A missing model
  // worktree must never fall back to a surrounding repository during cleanup.
  if (marker || !source.repositoryPath) throw new Error('这个工作区已不可用，请刷新后重试')
  const { root } = await checkFolder(source.root)
  if (!root) throw new Error('找不到这轮对话所用的 Git 仓库')
  return { ...source, root }
}

/** Only complete records survive an output cap, even with multibyte paths at the boundary. */
function records(result: Bytes): string[] {
  const fields = result.bytes.toString('utf8').split('\0')
  fields.pop()
  return fields
}

function asText({ bytes, truncated }: Bytes): WorkbenchText {
  if (bytes.includes(0)) throw new Error(binaryMessage)
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated }), truncated }
  } catch { throw new Error(binaryMessage) }
}

function limitedText(text: string, partial: boolean): WorkbenchText {
  const bytes = Buffer.from(text)
  return asText({ bytes: bytes.subarray(0, maxText), truncated: partial || bytes.length > maxText })
}

async function livePath(root: string, path: string, allowMissing = false) {
  const base = await realpath(root)
  let file = base
  let stat = await lstat(base)
  for (const part of path.split('/').filter(Boolean)) {
    file = join(file, part)
    try { stat = await lstat(file) } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) {
      throw new Error('不能访问链接或特殊文件')
    }
  }
  const actual = await realpath(file)
  relativePath(relative(base, actual), true)
  return { file: actual, stat }
}

async function liveBytes(root: string, path: string, limit = maxText): Promise<Bytes> {
  const entry = await livePath(root, path)
  if (!entry?.stat.isFile()) throw new Error('请选择普通文件')
  const file = await open(entry.file, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== entry.stat.ino || stat.dev !== entry.stat.dev) throw new Error('文件已更换，请刷新后再试')
    const bytes = Buffer.alloc(limit + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    return { bytes: bytes.subarray(0, Math.min(size, limit)), truncated: size > limit }
  } finally { await file.close() }
}

/** Read only ordinary UTF-8 files below the supplied root, using the same checks as the workbench. */
export async function readScopedText(root: string, path: string, limit: number) {
  if (!(await lstat(root)).isDirectory()) throw new Error('工作区必须是普通目录')
  return asText(await liveBytes(root, relativePath(path), limit))
}

function treeEntry(row: string) {
  const match = /^(\d+) (tree|blob) ([a-f\d]+)\t([\s\S]+)$/.exec(row)
  if (!match || !(match[1] === '040000' || /^100[0-7]{3}$/.test(match[1]))) return undefined
  return { kind: match[2] === 'tree' ? 'directory' as const : 'file' as const, oid: match[3], name: match[4] }
}

export async function listWorkbenchFiles(input: WorkbenchSource, raw = ''): Promise<WorkbenchListing> {
  const path = relativePath(raw, true)
  const source = await checkout(input)
  const entries: WorkbenchEntry[] = []
  let truncated = false
  function add(name: string, kind: WorkbenchEntry['kind']) {
    if (!safeName(name)) return true
    if (entries.length === maxEntries) { truncated = true; return false }
    entries.push({ name, path: path ? path + '/' + name : name, kind })
    return true
  }
  if (source.revision) {
    revisions(source)
    const tree = path ? source.revision + ':' + path : source.revision
    const result = await git(source.root, ['ls-tree', '-z', tree])
    truncated = result.truncated
    for (const row of records(result)) {
      const entry = treeEntry(row)
      if (entry && !add(entry.name, entry.kind)) break
    }
  } else {
    const entry = await livePath(source.root, path)
    if (!entry?.stat.isDirectory()) throw new Error('请选择文件夹')
    const directory = await opendir(entry.file)
    for await (const item of directory) {
      if ((item.isDirectory() || item.isFile()) && !add(item.name, item.isDirectory() ? 'directory' : 'file')) break
    }
  }
  entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1)
  return { entries, truncated }
}

async function snapshotEntry(source: WorkbenchSource, path: string, rejectSpecial = false) {
  const result = await git(source.root, ['ls-tree', '-z', source.revision!, '--', path])
  const row = records(result)[0]
  const entry = treeEntry(row || '')
  if (row && !entry && rejectSpecial) throw new Error('快照中包含链接或特殊文件')
  return entry?.name === path ? entry : undefined
}

/** A closed turn can read a capped text prefix from its pinned commit without recreating its worktree. */
export async function pinnedFileText(root: string, revision: string, raw: string, limit: number) {
  if (revision === 'HEAD') throw new Error('需要固定的快照版本')
  const source = await checkout({root, base:revision, revision})
  revisions(source)
  const entry = await snapshotEntry(source, relativePath(raw), true)
  if (!entry) return undefined
  if (entry.kind !== 'file') throw new Error('快照目标不是普通文件')
  return asText(await git(source.root, ['cat-file', 'blob', entry.oid], limit))
}

/** Share only the selected Git blob or the immediate names in the selected tree. */
export async function discussionSnapshotText(root: string, revision: string, raw: string): Promise<WorkbenchText> {
  if (revision === 'HEAD') throw new Error('讨论读取需要固定的快照版本')
  const path = relativePath(raw,true)
  const source = await checkout({root,base:revision,revision})
  revisions(source)
  const entry = path ? await snapshotEntry(source,path) : undefined
  if (path && !entry) throw new Error('讨论快照中找不到该文件或目录：' + path)
  if (entry?.kind === 'file') return asText(await git(source.root,['cat-file','blob',entry.oid],maxText))
  const {entries,truncated} = await listWorkbenchFiles(source,path)
  return { text:entries.map(e => e.name + (e.kind === 'directory' ? '/' : '')).join('\n'), truncated }
}

export async function readWorkbenchFile(input: WorkbenchSource, raw: string): Promise<WorkbenchText> {
  const path = relativePath(raw)
  const source = await checkout(input)
  if (!source.revision) return asText(await liveBytes(source.root, path))
  revisions(source)
  const entry = await snapshotEntry(source,path)
  if (entry?.kind !== 'file') throw new Error('快照中没有可预览的普通文件')
  return asText(await git(source.root, ['cat-file', 'blob', entry.oid], maxText))
}

/** Image bytes for the workbench and for answers that show a project image. The header must match the name. */
export async function readWorkbenchMedia(input: WorkbenchSource, raw: string): Promise<MediaBytes> {
  const path = relativePath(raw)
  if (!imageTypeForName(path)) throw new Error('只能预览 PNG、JPEG、GIF、WebP 或 SVG 图片')
  const data = await readWorkbenchBytes(input, path, MEDIA_PREVIEW_BYTES, '图片')
  return { mimeType: checkedImage(path, data), data }
}

/** A whole file from the live worktree or the snapshot, refused when it is larger than `limit`. */
export async function readWorkbenchBytes(input: WorkbenchSource, raw: string, limit: number, noun = '文件'): Promise<Uint8Array> {
  const path = relativePath(raw)
  const source = await checkout(input)
  let result: Bytes
  if (!source.revision) result = await liveBytes(source.root, path, limit)
  else {
    revisions(source)
    const entry = await snapshotEntry(source, path)
    if (entry?.kind !== 'file') throw new Error(noun === '图片' ? '快照中没有这张图片' : '快照中没有这个文件')
    result = await git(source.root, ['cat-file', 'blob', entry.oid], limit)
  }
  if (result.truncated) throw new FileReadLimitError(noun + '超过 ' + limit / 1024 / 1024 + ' MiB，' + (noun === '图片' ? '无法预览' : '无法打开'))
  return new Uint8Array(result.bytes)
}

type TrackedChange = { file: WorkbenchChange; previous?: string }

function visiblePath(path: string | undefined): path is string {
  return Boolean(path && path.split('/').every(part => part && safeName(part) && !part.includes('\\')))
}

/** With -z, rename source/target and numstat counts have separate NUL-terminated fields. */
async function trackedChanges(source: WorkbenchSource, withCounts: boolean) {
  const output = await git(source.root, ['diff', '--raw', ...(withCounts ? ['--numstat'] : []), '-z', ...diffFlags, ...revisions(source), '--'])
  const fields = records(output)
  const entries = new Map<string, TrackedChange>()
  let truncated = output.truncated
  for (let i = 0; i < fields.length; i++) {
    const row = fields[i]
    if (row.startsWith(':')) {
      const code = row.slice(row.lastIndexOf(' ') + 1)[0]
      const first = fields[++i]
      const path = code === 'R' || code === 'C' ? fields[++i] : first
      if (!visiblePath(path) || !visiblePath(first)) continue
      if (entries.size >= maxEntries) { truncated = true; continue }
      const status = code === 'A' || code === 'D' || code === 'R' ? code : 'M'
      entries.set(path, { file: { path, status }, previous: path !== first ? first : undefined })
    } else {
      const [added, removed, single] = row.split('\t', 3)
      let path = single
      if (single === '') { i++; path = fields[++i] }
      const entry = entries.get(path)
      if (entry && /^\d+$/.test(added) && /^\d+$/.test(removed)) {
        entry.file.additions = Number(added)
        entry.file.deletions = Number(removed)
      }
    }
  }
  return { entries, truncated }
}

function untracked(source: WorkbenchSource, path?: string) {
  return git(source.root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...(path ? [path] : [])])
}

export async function listWorkbenchChanges(input: WorkbenchSource): Promise<WorkbenchChanges> {
  const source = await checkout(input)
  const changes = await trackedChanges(source, true)
  const files = Array.from(changes.entries.values(), entry => entry.file)
  let truncated = changes.truncated
  if (!source.revision) {
    const others = await untracked(source)
    truncated ||= others.truncated
    const additions: string[] = []
    for (const path of records(others)) {
      if (!visiblePath(path)) continue
      const tracked = changes.entries.get(path)?.file
      if (tracked) {
        // A staged deletion and an untracked replacement can have the same path.
        if (tracked.status === 'D' && (await livePath(source.root, path, true).catch(() => undefined))?.stat.isFile()) {
          tracked.status = 'M'
          delete tracked.additions
        }
        continue
      }
      if (files.length + additions.length === maxEntries) { truncated = true; break }
      additions.push(path)
    }
    // Git on Windows can walk junctions as directories. Only publish ordinary files
    // that still belong to this worktree.
    const ordinary = await Promise.all(additions.map(async path => {
      const entry = await livePath(source.root, path, true).catch(() => undefined)
      return entry?.stat.isFile()
    }))
    additions.forEach((path, i) => { if (ordinary[i]) files.push({ path, status: 'A' }) })
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return { files, truncated }
}

function newFilePatch(path: string, data: Bytes, mode: number): WorkbenchText {
  const header = 'diff --git a/' + path + ' b/' + path + '\nnew file mode ' + ((mode & 0o111) ? '100755' : '100644') + '\n'
  let text: string
  try { text = asText(data).text } catch { return { text: header + binaryMessage, truncated: false } }
  if (data.truncated) {
    // The total hunk size is unknown. Include just complete lines from the prefix.
    text = text.slice(0, text.lastIndexOf('\n') + 1)
    if (!text) return { text: header + '首行超过 256 KiB，无法显示完整行。', truncated: true }
  }
  if (!text) return { text: header, truncated: false }
  const lines = text.split('\n')
  const finalNewline = text.endsWith('\n')
  if (finalNewline) lines.pop()
  const range = lines.length === 1 ? '1' : '1,' + lines.length
  const hunk = '--- /dev/null\n+++ b/' + path + '\n@@ -0,0 +' + range + ' @@\n'
  let patch = header + hunk + lines.map(line => '+' + line + '\n').join('')
  if (!finalNewline) patch += '\\ No newline at end of file\n'
  return limitedText(patch, data.truncated)
}

export async function readWorkbenchPatch(input: WorkbenchSource, raw: string): Promise<WorkbenchText> {
  const path = relativePath(raw)
  const source = await checkout(input)
  const refs = revisions(source)
  if (!source.revision) {
    const entry = await livePath(source.root, path, true)
    if (entry && !entry.stat.isFile()) throw new Error('请选择有变动的文件')
    if (entry && records(await untracked(source, path)).includes(path)) {
      const added = newFilePatch(path, await liveBytes(source.root, path), entry.stat.mode)
      const removed = await git(source.root, ['diff', '-p', ...diffFlags, ...refs, '--', path], maxText)
      if (!removed.bytes.length) return added
      return limitedText('暂存区已删除该文件\n' + asText(removed).text + '\n工作区中的同名新文件\n' + added.text,
        removed.truncated || added.truncated)
    }
  }
  const { entries } = await trackedChanges(source, false)
  const previous = entries.get(path)?.previous
  if (previous && !source.revision) await livePath(source.root, previous, true)
  const result = await git(source.root, ['diff', '-p', ...diffFlags, ...refs, '--', ...(previous ? [previous] : []), path], maxText)
  return asText(result)
}

/** Writes UTF-8 text to an existing regular file inside a live worktree/project checkout, rejecting symlinks and escapes. */
export async function writeWorkbenchFile(input: WorkbenchSource, raw: string, text: string): Promise<{ path: string; bytes: number }> {
  if (typeof text !== 'string') throw new Error('写入内容必须是文本')
  if (text.includes('\0')) throw new Error('不能写入包含空字节的二进制内容')
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length > maxText) throw new Error('文件超过 256 KiB，无法在工作台直接保存')
  if (input.revision) throw new Error('快照为只读，无法直接编辑')
  const path = relativePath(raw)
  const source = await checkout(input)
  const entry = await livePath(source.root, path)
  if (!entry?.stat.isFile()) throw new Error('只能编辑工作区中已存在的普通文件')
  const handle = await open(entry.file, 'r+')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== entry.stat.ino || stat.dev !== entry.stat.dev)
      throw new Error('文件已更换，请刷新后再试')
    await handle.truncate(0)
    if (bytes.length) await handle.write(bytes, 0, bytes.length, 0)
  } finally { await handle.close() }
  return { path, bytes: bytes.length }
}

/**
 * Restores one changed file inside an isolated candidate worktree back to `base`, covering modified,
 * deleted, added (tracked or untracked) and renamed paths without touching any other file.
 */
export async function revertWorkbenchFile(root: string, base: string, raw: string): Promise<{ path: string; previous?: string }> {
  const path = relativePath(raw)
  const source = await checkout({ root, base })
  revisions(source)
  const { entries } = await trackedChanges(source, false)
  const tracked = entries.get(path)
  const isUntracked = !tracked && records(await untracked(source, path)).includes(path)
  if (!tracked && !isUntracked) throw new Error('该文件相对基线没有改动，无需还原')

  const baseEntry = await snapshotEntry({ ...source, revision: base }, path)
  const previous = tracked?.previous
  if (previous) {
    await livePath(source.root, previous, true)
    await livePath(source.root, path, true)
    await git(source.root, ['checkout', base, '--', previous])
    await git(source.root, ['rm', '-f', '--ignore-unmatch', '--', path])
    const leftover = await livePath(source.root, path, true)
    if (leftover?.stat.isFile()) await unlink(leftover.file)
    return { path, previous }
  }
  if (baseEntry?.kind === 'file') {
    await livePath(source.root, path, true)
    await git(source.root, ['checkout', base, '--', path])
    return { path }
  }
  const entry = await livePath(source.root, path, true)
  if (entry && !entry.stat.isFile()) throw new Error('只能还原工作区中的普通文件')
  await git(source.root, ['rm', '-f', '--ignore-unmatch', '--', path])
  const leftover = await livePath(source.root, path, true)
  if (leftover?.stat.isFile()) await unlink(leftover.file)
  return { path }
}

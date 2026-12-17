import { execFile } from 'node:child_process'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { REPO_GIT_ENTRY_LIMIT, REPO_GIT_STASH_LIMIT, type RepoGitDiffSection, type RepoGitEntry, type RepoGitFileStatus, type RepoGitStashEntry, type RepoGitStashOptions, type RepoGitStatus } from '../../shared/repoGit'
import type { WorkbenchText } from '../../shared/workbench'
import { gitEnv } from '../projects'
import { safeName } from './agents/apiWorkspace'
import { hasProjectOperation, resolveProjectRoot } from './projectMerge'
import { nulFields } from './projectMergePaths'

const exec = promisify(execFile)
const MAX_DIFF_BYTES = 256 * 1024
const MAX_META_BYTES = 4 * 1024 * 1024
const MAX_PATHS_PER_CALL = 200
const MAX_STASH_MESSAGE_CHARS = 120
const BINARY_MESSAGE = '二进制或非 UTF-8 文件，无法显示文本。'
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--ignore-submodules=all', '-M']
const LONG_PATHS = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []
const MARKER_NAMES = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply']
const STASH_REF_RE = /^stash@\{\d+\}$/
const INDEX_STATUSES = new Set<RepoGitFileStatus>(['M', 'A', 'D', 'R', 'C', 'T'])
const WORKTREE_STATUSES = new Set<RepoGitFileStatus>(['M', 'D', 'T', 'A'])

type Bytes = { bytes: Buffer; truncated: boolean }

function diagnostic(err: unknown): string {
  const stderr = (err as { stderr?: string | Buffer })?.stderr
  if (typeof stderr === 'string' && stderr.trim()) return stderr.trim()
  if (Buffer.isBuffer(stderr) && stderr.length) return stderr.toString('utf8').trim()
  return err instanceof Error ? err.message : String(err)
}

async function runGitBytes(cwd: string, args: string[], limit = MAX_META_BYTES, readOnly = false): Promise<Bytes> {
  const prefix = [
    ...LONG_PATHS,
    ...(readOnly ? ['--no-optional-locks'] : []),
    '--literal-pathspecs',
    '-c', 'core.quotepath=false',
    '-c', 'core.fsmonitor=false'
  ]
  try {
    const result = await exec('git', [...prefix, ...args], {
      cwd,
      windowsHide: true,
      encoding: 'buffer',
      env: gitEnv(),
      timeout: 30_000,
      maxBuffer: limit
    })
    return { bytes: result.stdout, truncated: false }
  } catch (e) {
    const err = e as Error & { code?: string | number; stdout?: Buffer; stderr?: Buffer }
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && err.message.startsWith('stdout') && err.stdout) {
      return { bytes: err.stdout.subarray(0, limit), truncated: true }
    }
    throw new Error(diagnostic(err))
  }
}

async function runGitText(cwd: string, args: string[], readOnly = false): Promise<string> {
  const { bytes } = await runGitBytes(cwd, args, MAX_META_BYTES, readOnly)
  return bytes.toString('utf8')
}

export function normalizeRepoRelativePath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || isAbsolute(raw) || /^[\\/]/.test(raw) || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error('请选择主仓库内的相对路径')
  }
  const parts = raw.split(/[\\/]/).filter(part => part && part !== '.')
  if (!parts.length || parts.some(part => !safeName(part))) {
    throw new Error('路径超出允许范围')
  }
  return parts.join('/')
}

export function normalizeRepoPaths(paths: unknown): string[] {
  if (!Array.isArray(paths) || !paths.length) throw new Error('请至少选择一个文件路径')
  if (paths.length > MAX_PATHS_PER_CALL) throw new Error(`单次最多操作 ${MAX_PATHS_PER_CALL} 个文件`)
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of paths) {
    const p = normalizeRepoRelativePath(raw)
    if (!seen.has(p)) {
      seen.add(p)
      result.push(p)
    }
  }
  return result
}

export function parseRepoPorcelain(raw: string): Pick<RepoGitStatus, 'staged' | 'unstaged' | 'untracked' | 'unmerged' | 'truncated'> {
  const fields = nulFields(raw)
  const staged: RepoGitEntry[] = []
  const unstaged: RepoGitEntry[] = []
  const untracked: RepoGitEntry[] = []
  const unmerged: RepoGitEntry[] = []
  let total = 0
  let truncated = false

  const push = (bucket: RepoGitEntry[], entry: RepoGitEntry) => {
    if (total >= REPO_GIT_ENTRY_LIMIT) {
      truncated = true
      return
    }
    bucket.push(entry)
    total++
  }

  for (let i = 0; i < fields.length; i++) {
    const record = fields[i]
    if (record.length < 4 || record[2] !== ' ') continue
    const x = record[0]
    const y = record[1]
    const path = record.slice(3)
    const xy = x + y
    if (!path) continue

    if (xy === '??') {
      push(untracked, { path, status: '?' })
      continue
    }
    if (xy === '!!') continue
    if (xy.includes('U') || xy === 'AA' || xy === 'DD') {
      push(unmerged, { path, status: 'U' })
      continue
    }

    let originalPath: string | undefined
    if (x === 'R' || x === 'C') {
      originalPath = fields[++i]
    }
    if (x !== ' ' && INDEX_STATUSES.has(x as RepoGitFileStatus)) {
      push(staged, { path, ...(originalPath ? { originalPath } : {}), status: x as RepoGitFileStatus })
    }
    if (y !== ' ' && WORKTREE_STATUSES.has(y as RepoGitFileStatus)) {
      push(unstaged, { path, status: y as RepoGitFileStatus })
    }
  }

  return { staged, unstaged, untracked, unmerged, truncated }
}

export function parseStashList(raw: string): RepoGitStashEntry[] {
  if (!raw) return []
  const parts = raw.split('\0')
  const entries: RepoGitStashEntry[] = []
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const ref = parts[i].replace(/^\r?\n/, '').trim()
    const message = parts[i + 1].trim()
    const createdAt = parts[i + 2].trim()
    if (!STASH_REF_RE.test(ref)) continue
    entries.push({ ref, message, ...(createdAt ? { createdAt } : {}) })
  }
  return entries
}

async function detectOperationMarkers(root: string): Promise<string[]> {
  const found: string[] = []
  const raw = await runGitText(root, ['rev-parse', ...MARKER_NAMES.flatMap(name => ['--git-path', name])], true).catch(() => '')
  const lines = raw ? raw.replace(/\r?\n$/, '').split(/\r?\n/) : []
  if (lines.length !== MARKER_NAMES.length) return found
  await Promise.all(MARKER_NAMES.map(async (name, i) => {
    const full = resolve(root, lines[i])
    const exists = await lstat(full).then(() => true, () => false)
    if (exists) found.push(name)
  }))
  return found
}

async function hasHeadCommit(root: string): Promise<boolean> {
  try {
    await runGitText(root, ['rev-parse', '--verify', 'HEAD^{commit}'], true)
    return true
  } catch {
    return false
  }
}

export async function readRepoGitStatus(repoPath: string): Promise<RepoGitStatus> {
  const root = await resolveProjectRoot(repoPath)
  const [branchRaw, porcelainRaw, stashRaw, markers] = await Promise.all([
    runGitText(root, ['branch', '--show-current'], true).catch(() => ''),
    runGitText(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], true),
    runGitText(root, ['stash', 'list', '-n', String(REPO_GIT_STASH_LIMIT), '--format=%gd%x00%gs%x00%cI%x00'], true).catch(() => ''),
    detectOperationMarkers(root)
  ])
  const branchName = branchRaw.replace(/\r?\n$/, '')
  const detached = !branchName
  const branch = branchName || await runGitText(root, ['rev-parse', '--short', 'HEAD'], true)
    .then(s => '分离 HEAD (' + s.trim() + ')', () => '未提交')
  const parsed = parseRepoPorcelain(porcelainRaw)
  const stashes = parseStashList(stashRaw)
  const operationInProgress = markers.length > 0 || parsed.unmerged.length > 0

  return {
    branch,
    detached,
    operationInProgress,
    ...(markers.length ? { operationMarkers: markers } : {}),
    ...parsed,
    stashes
  }
}

async function readUntrackedPreviewDiff(root: string, path: string): Promise<WorkbenchText> {
  const base = await realpath(root)
  let current = base
  let stat = await lstat(base)
  for (const part of path.split('/')) {
    current = join(current, part)
    stat = await lstat(current)
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) {
      throw new Error('不能预览链接或特殊文件')
    }
  }
  const actual = await realpath(current)
  normalizeRepoRelativePath(relative(base, actual))
  if (!stat.isFile()) throw new Error('请选择普通文件')

  const handle = await open(actual, 'r')
  try {
    const fdStat = await handle.stat()
    if (!fdStat.isFile() || fdStat.nlink !== 1 || fdStat.ino !== stat.ino || fdStat.dev !== stat.dev) {
      throw new Error('文件已变化，请刷新后重试')
    }
    const buf = Buffer.alloc(MAX_DIFF_BYTES + 1)
    let read = 0
    while (read < buf.length) {
      const res = await handle.read(buf, read, buf.length - read, read)
      if (!res.bytesRead) break
      read += res.bytesRead
    }
    const truncated = read > MAX_DIFF_BYTES
    const slice = buf.subarray(0, Math.min(read, MAX_DIFF_BYTES))
    if (slice.includes(0)) throw new Error(BINARY_MESSAGE)
    let content: string
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(slice, { stream: truncated })
    } catch {
      throw new Error(BINARY_MESSAGE)
    }
    if (!content) return { text: `--- /dev/null\n+++ b/${path}\n`, truncated }
    const lines = content.replace(/\r\n/g, '\n').split('\n')
    if (lines.at(-1) === '') lines.pop()
    const body = lines.map(l => '+' + l).join('\n')
    return {
      text: `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`,
      truncated
    }
  } finally {
    await handle.close()
  }
}

export async function readRepoGitDiff(repoPath: string, rawPath: string, section: RepoGitDiffSection): Promise<WorkbenchText> {
  if (section !== 'staged' && section !== 'unstaged' && section !== 'untracked') {
    throw new Error('无效的差异区域')
  }
  const path = normalizeRepoRelativePath(rawPath)
  const root = await resolveProjectRoot(repoPath)
  if (section === 'untracked') return readUntrackedPreviewDiff(root, path)

  const args = section === 'staged'
    ? ['diff', '--cached', ...DIFF_FLAGS, '--', path]
    : ['diff', ...DIFF_FLAGS, '--', path]
  const { bytes, truncated } = await runGitBytes(root, args, MAX_DIFF_BYTES, true)
  if (bytes.includes(0)) throw new Error(BINARY_MESSAGE)
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated }),
      truncated
    }
  } catch {
    throw new Error(BINARY_MESSAGE)
  }
}

export async function stageRepoPaths(repoPath: string, paths?: string[]): Promise<RepoGitStatus> {
  const root = await resolveProjectRoot(repoPath)
  if (paths === undefined) {
    await runGitText(root, ['add', '-A'])
  } else {
    const clean = normalizeRepoPaths(paths)
    await runGitText(root, ['add', '--', ...clean])
  }
  return readRepoGitStatus(root)
}

export async function unstageRepoPaths(repoPath: string, paths?: string[]): Promise<RepoGitStatus> {
  const root = await resolveProjectRoot(repoPath)
  const hasHead = await hasHeadCommit(root)
  if (paths === undefined) {
    if (hasHead) await runGitText(root, ['reset', '-q', 'HEAD'])
    else await runGitText(root, ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '.'])
  } else {
    const clean = normalizeRepoPaths(paths)
    if (hasHead) await runGitText(root, ['reset', '-q', 'HEAD', '--', ...clean])
    else await runGitText(root, ['rm', '--cached', '-q', '--ignore-unmatch', '--', ...clean])
  }
  return readRepoGitStatus(root)
}

export async function stashRepoChanges(repoPath: string, options: RepoGitStashOptions = {}): Promise<RepoGitStatus> {
  if (options && typeof options !== 'object') throw new Error('储藏参数无效')
  const root = await resolveProjectRoot(repoPath)
  if (await hasProjectOperation(root)) {
    throw new Error('主仓库有未完成的 Git 操作，请先解决冲突或完成当前操作后再储藏')
  }
  const includeUntracked = options.includeUntracked !== false
  const cleanPaths = options.paths !== undefined ? normalizeRepoPaths(options.paths) : undefined
  const rawMessage = typeof options.message === 'string' ? options.message.replace(/[\x00-\x1f\x7f]+/g, ' ').trim() : ''
  const message = Array.from(rawMessage).slice(0, MAX_STASH_MESSAGE_CHARS).join('') || 'Baton 暂存工作区改动'

  const before = await readRepoGitStatus(root)
  const hasWork = before.staged.length > 0 || before.unstaged.length > 0 || (includeUntracked && before.untracked.length > 0)
  if (!hasWork) throw new Error('当前没有可储藏的本地改动')

  const args = ['stash', 'push', ...(includeUntracked ? ['--include-untracked'] : []), '-m', message]
  if (cleanPaths) args.push('--', ...cleanPaths)

  const out = await runGitText(root, args)
  if (/No local changes to save/i.test(out)) {
    throw new Error('所选路径没有可储藏的本地改动')
  }
  return readRepoGitStatus(root)
}

export async function popRepoStash(repoPath: string, stashRef = 'stash@{0}'): Promise<RepoGitStatus> {
  if (typeof stashRef !== 'string' || !STASH_REF_RE.test(stashRef.trim())) {
    throw new Error('无效的储藏引用')
  }
  const ref = stashRef.trim()
  const root = await resolveProjectRoot(repoPath)
  if (await hasProjectOperation(root)) {
    throw new Error('主仓库有未完成的 Git 操作，请先处理后再恢复储藏')
  }
  try {
    await runGitText(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], true)
  } catch {
    throw new Error('找不到指定的储藏记录：' + ref)
  }
  try {
    await runGitText(root, ['stash', 'pop', ref])
  } catch (err) {
    throw new Error('恢复储藏失败（储藏记录已保留，请检查主仓库改动是否冲突）：' + diagnostic(err))
  }
  return readRepoGitStatus(root)
}

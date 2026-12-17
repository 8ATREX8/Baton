// Git worktree lifecycle.
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { DiffFile } from '../../shared/types'
import { gitEnv } from '../projects'
import { parseGitDiff, reviewDiff } from './reviewDiff'

const exec = promisify(execFile)
const identity = ['-c', 'user.name=Baton', '-c', 'user.email=baton@local']
const longPaths = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', [...longPaths, ...args], { cwd, windowsHide: true, env: gitEnv(), maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

// Commands such as show-ref --quiet distinguish "absent" (1) from a Git failure.
async function gitTest(cwd: string, ...args: string[]): Promise<boolean> {
  try {
    await git(cwd, ...args)
    return true
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false
    throw error
  }
}

export interface WorktreeInfo {
  worktreePath: string
  branch: string // e.g. baton/<taskId>
  baseBranch: string // branch checked out in repoPath when the task was created
}

export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    return (await git(dir, 'rev-parse', '--is-inside-work-tree')).trim() === 'true'
  } catch {
    return false
  }
}

export async function hasCommittedFiles(worktreePath: string): Promise<boolean> {
  return (await git(worktreePath, 'ls-tree', '-z', '--name-only', 'HEAD')).length > 0
}

/** Names only. The chat model can read a requested handoff in its committed snapshot without a shell. */
export async function recentHandoffPaths(worktreePath: string): Promise<string[]> {
  const files = (await git(worktreePath, 'ls-tree', '-rz', '--name-only', 'HEAD', '--', 'docs/notes')).split('\0')
  const stamp = (path: string) => /\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}/.exec(path)?.[0] ?? ''
  return files.filter(path => /^docs\/notes\/[^/]+\/开发日志\.md$/.test(path))
    .sort((a, b) => stamp(b).localeCompare(stamp(a)) || a.localeCompare(b)).slice(0, 3)
}

export async function prepareWorktree(
  repoPath: string,
  taskId: string,
  worktreesRoot: string,
  originalBranch?: string
): Promise<WorktreeInfo & { repoRoot: string }> {
  if (!taskId || /[/\\:]/.test(taskId) || taskId === '.' || taskId === '..') {
    throw new Error('无效的任务 ID')
  }
  const root = await realpath((await git(repoPath, 'rev-parse', '--show-toplevel')).trimEnd())
  const baseBranch = originalBranch ?? (await git(root, 'branch', '--show-current')).trim()
  if (!baseBranch) throw new Error('仓库处于分离 HEAD 状态，请先切换到分支')
  const baseRef = 'refs/heads/' + baseBranch
  if (!originalBranch && !await gitTest(root, 'show-ref', '--verify', '--quiet', baseRef)) {
    throw new Error('当前分支没有任何提交，请先创建初始提交')
  }
  const hash = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex').slice(0, 10)
  const parent = resolve(worktreesRoot, basename(root) + '-' + hash)
  await mkdir(parent, { recursive: true })
  const worktreePath = join(await realpath(parent), taskId)
  const branch = 'baton/' + taskId
  return { worktreePath, branch, baseBranch, repoRoot: root }
}

/** Old discussion records have only the branch and time. Git warns if its history starts too late. */
export async function discussionRevision(repoPath: string, baseBranch: string, at?: number): Promise<string> {
  const ref = 'refs/heads/' + baseBranch + (at === undefined ? '' : '@{' + new Date(at).toISOString() + '}')
  try {
    const {stdout, stderr} = await exec('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], {
      cwd: repoPath, windowsHide: true, env: gitEnv()
    })
    if (at !== undefined && stderr.trim()) throw new Error()
    return stdout.trim()
  } catch {
    throw new Error(at === undefined ? '无法读取讨论使用的项目提交' : '无法从 Git 历史恢复本次讨论的项目版本，请发起新讨论')
  }
}

export async function addWorktree(repoPath: string, info: WorktreeInfo, revision?: string): Promise<void> {
  await git(repoPath, 'worktree', 'add', '-b', info.branch, info.worktreePath, revision ?? 'refs/heads/' + info.baseBranch)
}

/** A legacy one-task chat integrated its checked candidate with a two-parent --no-ff merge. */
export async function isChatIntegration(cwd: string, base: string, candidate: string) {
  const parents = (await git(cwd, 'show', '-s', '--format=%P', 'HEAD')).trim()
  return parents === base + ' ' + candidate && await gitTest(cwd,'diff','--quiet',candidate,'HEAD','--')
}

/** Reuse only a clean checkout still on its managed branch. Never discard local edits. */
export async function cleanChatCheckout(info: WorktreeInfo) {
  return await checkoutBranch(info.worktreePath) === info.branch &&
    !(await git(info.worktreePath, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')).trim()
}

export async function advanceChatCheckout(info: WorktreeInfo, revision: string) {
  if (!await cleanChatCheckout(info)) throw new Error('聊天工作树的分支或文件已改变，已保留原目录')
  if (await checkoutHead(info.worktreePath) !== revision)
    await git(info.worktreePath, 'merge', '--ff-only', '--', revision)
  if (await checkoutHead(info.worktreePath) !== revision) throw new Error('聊天工作树与目标基线已分叉')
}

/** Materialize the Git tree produced by merge preflight as a committed test checkout. */
export async function previewCommit(repo: string, tree: string, target: string, revision: string) {
  return (await git(repo, ...identity, 'commit-tree', tree, '-p', target, '-p', revision, '-m', 'Baton merge check')).trim()
}

export async function checkoutTree(cwd: string) {
  return (await git(cwd, 'rev-parse', 'HEAD^{tree}')).trim()
}

/** One private ref keeps a turn's integrated history, including each accepted attempt, reachable. */
export async function setWorkbenchRef(repoPath: string, jobId: string, revision?: string): Promise<void> {
  const ref = 'refs/baton/workbench/' + jobId
  if (revision) await git(repoPath, 'update-ref', ref, revision)
  else await git(repoPath, 'update-ref', '-d', ref)
}

export async function checkoutHead(cwd: string): Promise<string> {
  return (await git(cwd, 'rev-parse', '--verify', 'HEAD^{commit}')).trim()
}

/** A serial chat integration is exactly one clean --no-ff merge, not any descendant of the draft. */
export async function recoveredSerialMerge(info: WorktreeInfo, previous: string, candidate: string): Promise<string | undefined> {
  const cwd = info.worktreePath
  if ((await git(cwd, 'branch', '--show-current')).trim() !== info.branch ||
      await git(cwd, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) return
  const head = await checkoutHead(cwd)
  if ((await git(cwd, 'show', '-s', '--format=%P', head)).trim() !== previous + ' ' + candidate ||
      !await commitContains(cwd, previous, candidate)) return
  const candidateTree = (await git(cwd, 'rev-parse', '--verify', '--end-of-options', candidate + '^{tree}')).trim()
  if (await checkoutTree(cwd) === candidateTree) return head
}

export async function commitContains(repo: string, ancestor: string, revision: string) {
  return gitTest(repo, 'merge-base', '--is-ancestor', ancestor, revision)
}

/** A crash can leave Git one merge ahead of SQLite. An arbitrary descendant is not covered by the votes. */
export async function matchesDispatchMerge(repo: string, revision: string, previous: string, candidate: string) {
  const recorded = (await git(repo, '--no-optional-locks', 'show', '-s', '--format=%T %P', revision)).trim()
  if (!recorded.endsWith(' ' + previous + ' ' + candidate)) return false
  const expected = (await git(repo, 'merge-tree', '--write-tree', previous, candidate)).trim()
  return recorded === [expected,previous,candidate].join(' ')
}

/** The job and project each use --no-ff. Their wrapper SHAs can differ after publishing a prerequisite. */
export async function publishedBase(repo: string, branch: string, base: string) {
  const missing = (await git(repo, 'log', '--format=%T %P', 'refs/heads/' + branch + '..' + base, '--')).trim()
  if (!missing) return true
  for (const entry of missing.split(/\r?\n/)) {
    const [tree, ...parents] = entry.split(' ')
    if (parents.length !== 2) return false
    const expected = await git(repo, 'merge-tree', '--write-tree', ...parents)
    if (expected.trim() !== tree) return false
  }
  return true
}

export async function checkoutBranch(cwd: string): Promise<string> {
  const branch = (await git(cwd,'branch','--show-current')).trim()
  if (!branch) throw new Error('项目处于分离 HEAD 状态，请先切换到分支')
  return branch
}

/** Compare only this executor's edits, excluding the draft already staged on handoff. */
export async function approvedBatchTree(cwd: string, commits: string[]) {
  const tree = (await git(cwd, 'write-tree')).trim()
  const protectedTrees = (await git(cwd, 'rev-parse', ...commits.map(sha => sha + '^{tree}'))).trim().split(/\r?\n/)
  return protectedTrees.includes(tree) ? {tree} : {tree,privateRef:true as const}
}

export async function editedPaths(cwd: string, before: string, revision?: string): Promise<string[]> {
  // Without rename detection Git lists both the source and destination of a rename.
  const [tracked, untracked] = await Promise.all([
    git(cwd, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', before, ...revision ? [revision] : [], '--'),
    revision ? '' : git(cwd, 'ls-files', '--others', '--exclude-standard', '-z')
  ])
  return [...new Set((tracked + untracked).split('\0').filter(Boolean))].sort()
}

/** A successful host command must leave tracked files and the index at the checked commit. */
export async function hasTrackedChanges(cwd: string): Promise<boolean> {
  // A test runner can rewrite CRLF snapshots as LF without changing their Git contents.
  const diff = ['--no-optional-locks', 'diff', '--quiet', '--no-ext-diff', '--ignore-submodules=none']
  return !await gitTest(cwd, ...diff, '--cached', 'HEAD', '--') || !await gitTest(cwd, ...diff, '--')
}

/**
 * Restore tracked regular files whose only working-tree diff is a pure CRLF/LF line-ending rewrite
 * (e.g. Vitest rewriting checked-in CRLF snapshots as LF on Windows). Never touches staged changes,
 * untracked files, binary files, mode/type changes, or any file with substantive content edits.
 */
export async function restoreLineEndingOnlyChanges(cwd: string): Promise<string[]> {
  const [raw, cached] = await Promise.all([
    git(cwd, '--no-optional-locks', 'diff', '--raw', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', '-z', '--'),
    git(cwd, '--no-optional-locks', 'diff', '--cached', '--name-only', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', '-z', 'HEAD', '--')
  ])
  if (!raw) return []
  const staged = new Set(cached.split('\0').filter(Boolean))
  const tokens = raw.split('\0')
  const candidates: string[] = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i]
    const file = tokens[i + 1]
    if (!meta || !file || staged.has(file)) continue
    // Format: ":<oldMode> <newMode> <oldSha> <newSha> <status>"
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(meta)
    if (!match) continue
    const [, oldMode, newMode, status] = match
    if (status !== 'M' || oldMode !== newMode || (oldMode !== '100644' && oldMode !== '100755')) continue
    candidates.push(file)
  }
  const restored: string[] = []
  for (const file of candidates) {
    const numstat = await git(cwd, '--no-optional-locks', 'diff', '--numstat', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z', '--', file)
    const parts = numstat.split('\0')[0]?.split('\t')
    if (!parts || parts.length < 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) continue
    const eolOnly = await gitTest(cwd, '--no-optional-locks', 'diff', '--ignore-cr-at-eol', '--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--', file)
    if (!eolOnly) continue
    await git(cwd, 'checkout', '--', file)
    restored.push(file)
  }
  return restored
}

export async function setAltarEvidenceRef(repo: string, task: string, n: number, revision?: string) {
  const ref = 'refs/baton/altar-evidence/' + task + '/' + n
  await git(repo,'update-ref',...(revision ? [ref,revision] : ['-d',ref]))
}

/** Capture uncommitted files without touching the attempt's index, branch, or candidate. */
export async function snapshotAltarEvidence(cwd: string, base: string, candidate?: string): Promise<string | undefined> {
  const head = await checkoutHead(cwd)
  if (!(await editedPaths(cwd,head)).length) return head !== base && head !== candidate ? head : undefined
  const dir = await mkdtemp(join(tmpdir(),'baton-altar-'))
  try {
    const run = async (...args: string[]) => (await exec('git',[...longPaths,...args],{
      cwd, windowsHide:true, env:{...gitEnv(),GIT_INDEX_FILE:join(dir,'index')}
    })).stdout.trim()
    await run('read-tree',head)
    await run('add','-A','--','.')
    const tree = await run('write-tree')
    return await run(...identity,'commit-tree',tree,'-p',head,'-m','Baton Altar attempt evidence')
  } finally {
    await rm(dir,{recursive:true,force:true})
  }
}

export async function setDraftRef(repo: string, task: string, n: number, revision?: string): Promise<void> {
  const ref = 'refs/baton/drafts/' + task + '/' + n
  if (revision) await git(repo, 'update-ref', ref, revision)
  else await git(repo, 'update-ref', '-d', ref)
}

export async function setBatchTreeRef(repo: string, task: string, n: number, tree?: string) {
  const ref = 'refs/baton/batch-trees/' + task + '/' + n
  await git(repo,'update-ref',...(tree ? [ref,tree] : ['-d',ref]))
}

/** Recheck the private reference before consuming the user's one-time authorization. */
export function matchesDraftRef(repo: string, task: string, n: number, revision: string): boolean {
  const result = spawnSync('git', [...longPaths, '--no-optional-locks', 'rev-parse', '--verify', '--end-of-options',
    'refs/baton/drafts/' + task + '/' + n + '^{commit}'], {cwd:repo, env:gitEnv(), windowsHide:true, encoding:'utf8'})
  return result.status === 0 && result.stdout.trim() === revision
}

/** Startup must reconcile a recorded merge before exposing jobs or scheduling queued turns. */
export function alreadyIntegrated(repo: string, branch: string, revision: string): boolean {
  const result = spawnSync('git', [...longPaths, '--no-optional-locks', 'merge-base', '--is-ancestor', revision, 'refs/heads/' + branch], {
    cwd: repo, env: gitEnv(), windowsHide: true, encoding: 'utf8'
  })
  if (result.status === 0 || result.status === 1) return result.status === 0
  throw result.error ?? new Error(result.stderr || '无法核对集成提交')
}

export async function createWorktree(repoPath: string, taskId: string, worktreesRoot: string, baseBranch?: string): Promise<WorktreeInfo> {
  const info = await prepareWorktree(repoPath, taskId, worktreesRoot, baseBranch)
  await addWorktree(repoPath, info)
  return info
}

/** Stage + commit everything in the worktree. Returns false if there was nothing to commit. */
export async function commitAll(worktreePath: string, message: string): Promise<boolean> {
  await git(worktreePath, 'add', '-A')
  if (await gitTest(worktreePath, 'diff', '--cached', '--quiet', '--exit-code')) return false
  await git(worktreePath, ...identity, 'commit', '-m', message)
  return true
}

/** True includes an already integrated draft. False means a squash conflict was rolled back. */
export async function stageReviewedDraft(worktreePath: string, revision: string): Promise<boolean> {
  if (await git(worktreePath, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none')) {
    throw new Error('续接草稿需要干净的工作树，当前有未提交的改动')
  }
  try {
    await git(worktreePath, ...identity, '-c', 'rerere.enabled=false', 'merge', '--squash', '--ff',
      '--no-autostash', '--no-overwrite-ignore', '--', revision)
    return true
  } catch (error) {
    if ((error as { code?: number }).code !== 1 || !await git(worktreePath, 'ls-files', '--unmerged', '-z')) {
      throw new Error(`无法续接草稿 ${revision}：${(error as Error).message}`, { cause: error })
    }
  }
  // Squash leaves no MERGE_HEAD. Only reset an index that this merge actually conflicted.
  try {
    await git(worktreePath, 'reset', '--merge', 'HEAD')
  } catch (error) {
    throw new Error(`草稿冲突后无法恢复工作树：${(error as Error).message}`, { cause: error })
  }
  return false
}

async function diffRange(repoPath: string, info: WorktreeInfo, revision?: string) {
  const base = 'refs/heads/' + info.baseBranch
  const tip = (await git(repoPath, 'rev-parse', '--verify', '--end-of-options',
    (revision ?? 'refs/heads/' + info.branch) + '^{commit}')).trim()
  const ancestor = (await git(repoPath, 'merge-base', base, tip)).trim()
  return { ancestor, tip }
}

async function readDiff(repoPath: string, range: { ancestor: string; tip: string }, ...flags: string[]) {
  return parseGitDiff(await git(repoPath, '--no-optional-locks', 'diff', '--raw', '--numstat', '-z', '-p', '-M',
    '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--submodule=short', '--ignore-submodules=none',
    ...flags, range.ancestor, range.tip, '--'))
}

/** File counts for an already fixed pair of trees, independent of later branch movement. */
export async function changedFilesBetween(repoPath: string, ancestor: string, tip: string) {
  return (await readDiff(repoPath, { ancestor, tip })).map(({ path, status, additions, deletions }) =>
    ({ path, status, additions, deletions }))
}

/** Recover the actual first-parent change set when the user merged a candidate outside Baton. */
export async function integratedFiles(repo: string, info: WorktreeInfo, revision: string, base?: string) {
  const history = await git(repo, '--no-optional-locks', 'log', '--first-parent', '--merges', '--format=%H %P',
    revision + '..refs/heads/' + info.baseBranch, '--')
  for (const line of history.trim().split('\n')) {
    const [merge, parent, ...others] = line.trim().split(' ')
    if (others.includes(revision)) return changedFilesBetween(repo, parent, merge)
  }
  if (!base) {
    // Older fast-forwarded jobs may only have their original branch-creation reflog.
    const reflog = await git(repo, '--no-optional-locks', 'reflog', 'show', '--format=%H', 'refs/heads/' + info.branch)
    base = reflog.trim().split('\n').at(-1)?.trim() || revision + '^1'
  }
  return changedFilesBetween(repo, base, revision)
}

/** The user-facing file list retains the exact committed diff. */
export async function getDiff(repoPath: string, info: WorktreeInfo, revision?: string, base?: string): Promise<DiffFile[]> {
  return readDiff(repoPath, revision && base ? {ancestor:base,tip:revision} : await diffRange(repoPath, info, revision))
}

/** Evidence and draft handoff always refer to the same committed tip, even if a branch advances. */
export async function getReviewDiff(repoPath: string, info: WorktreeInfo, revision?: string, base?: string) {
  const range = base && revision ? { ancestor: base, tip: revision } : await diffRange(repoPath, info, revision)
  const raw = await readDiff(repoPath, range)
  const normalized = raw.some(file => file.patch.includes('\r\n')) ?
    await readDiff(repoPath, range, '--ignore-cr-at-eol') : raw
  return { ...reviewDiff(raw, normalized), base: range.ancestor, revision: range.tip }
}

export class MergeConflictError extends Error {}

/** Merge task branch into baseBranch inside repoPath. Must refuse (throw) if repoPath is dirty or not on baseBranch. */
export async function mergeWorktree(repoPath: string, info: WorktreeInfo, revision?: string): Promise<void> {
  if ((await git(repoPath, 'branch', '--show-current')).trim() !== info.baseBranch) {
    throw new Error('请先切换到原分支 ' + info.baseBranch)
  }
  if (await git(repoPath, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) {
    throw new Error('主仓库有未提交改动，请先提交或暂存到 stash')
  }
  if (await gitTest(repoPath, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')) {
    throw new Error('主仓库已有进行中的合并')
  }
  try {
    await git(repoPath, ...identity, 'merge', '--no-ff', '--no-edit', '--', revision ?? 'refs/heads/' + info.branch)
  } catch (error) {
    if (await gitTest(repoPath, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')) {
      let unmerged: string
      try { unmerged = await git(repoPath, 'ls-files', '--unmerged', '-z') }
      finally { await git(repoPath, 'merge', '--abort') }
      if (unmerged) throw new MergeConflictError((error as Error).message, { cause: error })
    }
    throw error
  }
}

/** Remove the worktree directory and delete the task branch. Safe to call twice. */
export async function removeWorktree(repoPath: string, info: WorktreeInfo, force = true): Promise<void> {
  const entries = (await git(repoPath, 'worktree', 'list', '--porcelain', '-z')).split('\0')
  if (entries.some(entry => entry.startsWith('worktree ') && relative(entry.slice(9), info.worktreePath) === '')) {
    await git(repoPath, 'worktree', 'remove', ...(force ? ['--force'] : []), info.worktreePath)
  }
  if (await gitTest(repoPath, 'show-ref', '--verify', '--quiet', 'refs/heads/' + info.branch)) {
    await git(repoPath, 'branch', '-D', '--', info.branch)
  }
}

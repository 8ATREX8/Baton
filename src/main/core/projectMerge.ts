import { execFile } from 'node:child_process'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { LocalFileState, MergeBlockerGroup, MergeFailure } from '../../shared/types'
import { gitEnv } from '../projects'
import { group, groupLocalChanges, nulFields, parseDiffTree, parseMergeTree, parsePorcelain, pathKey, pathsCollide, type TouchedPath } from './projectMergePaths'
export { groupLocalChanges, parseDiffTree, parseMergeTree, parsePorcelain, pathsCollide, type TouchedPath } from './projectMergePaths'

export interface ProjectMergePlan {
  ok: true
  topLevel: string
  baseBranch: string
  targetHead: string
  revision: string
  mergedTree?: string
  touchedPaths?: TouchedPath[]
  preservedFiles: LocalFileState[]
}

const exec = promisify(execFile)
const markerNames = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply']
const longPaths = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []

async function git(cwd: string, args: string[]) {
  const {stdout} = await exec('git', [...longPaths, ...args], {cwd, env:gitEnv(), windowsHide:true, maxBuffer:64 * 1024 * 1024, encoding:'utf8'})
  return stdout
}
const readGit = (cwd: string, ...args: string[]) => git(cwd, ['--no-optional-locks', ...args])
const errorCode = (err: unknown) => (err as {code?: number | string})?.code
const diagnostic = (err: unknown) => (err as {stderr?: string})?.stderr?.trim() || (err instanceof Error ? err.message : String(err))
const oneLine = (text: string) => text.replace(/\r?\n$/, '')

export async function resolveProjectRoot(repoPath: string): Promise<string> {
  return realpath(oneLine(await readGit(repoPath, 'rev-parse', '--show-toplevel')))
}
export function projectLockKey(topLevel: string): string {
  return process.platform === 'win32' ? topLevel.toLowerCase() : topLevel
}

function failure(baseBranch: string, summary: string, blockers: MergeBlockerGroup[],
  preservedFiles: LocalFileState[] = [], currentBranch?: string, rawDetail?: string): MergeFailure {
  return {ok:false, untouched:true, baseBranch, summary, blockers, preservedFiles, currentBranch, rawDetail}
}

// Only these application-authored messages are safe and useful as a standalone preflight notice.
export class MergeCheckSettingsError extends Error {}

export function projectMergeError(baseBranch: string, err: unknown, untouched = true, preservedFiles: LocalFileState[] = []): MergeFailure {
  if (untouched && err instanceof MergeCheckSettingsError) return failure(baseBranch,err.message,[],preservedFiles)
  const summary = untouched ? '无法完成主仓库合并预检' : '合并命令未正常结束，请核对主仓库状态'
  return {...failure(baseBranch, summary, [group('merge-error')], preservedFiles, undefined, diagnostic(err)), untouched}
}

export function projectCheckFailure(baseBranch: string, err: unknown, preservedFiles: LocalFileState[] = [],
  info?: { summary?: string; failedFiles?: string[]; firstError?: string }): MergeFailure {
  if (err instanceof MergeCheckSettingsError) return failure(baseBranch,err.message,[],preservedFiles)
  const rawDetail = diagnostic(err)
  const summary = info?.summary || rawDetail.split('\n')[0] || '合并前全量检查未完成'
  const items = (info?.failedFiles ?? []).map(path => ({ path }))
  const detail = info?.firstError ? '首个报错：' + info.firstError : undefined
  return failure(baseBranch, summary, [group('check-failed', items, detail)], preservedFiles, undefined, rawDetail)
}

async function statIfPresent(path: string) {
  try { return await lstat(path) }
  catch (err) {
    if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') return undefined
    throw err
  }
}

function unmergedPaths(raw: string) {
  return [...new Set(nulFields(raw).map(record => {
    const tab = record.indexOf('\t')
    if (tab < 0) throw new Error('Git 返回了无法识别的未合并条目')
    return record.slice(tab + 1)
  }))]
}

async function operationMarkers(cwd: string) {
  const result = await readGit(cwd, 'rev-parse', ...markerNames.flatMap(name => ['--git-path', name]))
  let paths = oneLine(result).split(/\r?\n/)
  // rev-parse has no NUL mode. Even a linked worktree whose Git directory contains LF is unambiguous this way.
  if (paths.length !== markerNames.length) {
    paths = await Promise.all(markerNames.map(async name => oneLine(await readGit(cwd, 'rev-parse', '--git-path', name))))
  }
  const present = await Promise.all(paths.map(path => statIfPresent(resolve(cwd, path))))
  return markerNames.filter((_, i) => present[i])
}

async function operations(cwd: string) {
  const [markers, stages] = await Promise.all([
    operationMarkers(cwd),
    readGit(cwd, 'ls-files', '--unmerged', '-z')
  ])
  return {markers, paths:unmergedPaths(stages)}
}

export async function hasProjectOperation(cwd: string) {
  const op = await operations(cwd)
  return op.markers.length > 0 || op.paths.length > 0
}

async function localSnapshot(cwd: string) {
  const [currentBranch, targetHead, porcelain, cached, operation] = await Promise.all([
    readGit(cwd, 'branch', '--show-current'), readGit(cwd, 'rev-parse', '--verify', 'HEAD^{commit}'),
    readGit(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'),
    readGit(cwd, 'diff-index', '--cached', '--name-only', '-z', 'HEAD', '--'), operations(cwd)
  ])
  return {currentBranch:oneLine(currentBranch), targetHead:oneLine(targetHead), porcelain, cached, operation}
}

async function ignoresCase(cwd: string) {
  try { return oneLine(await readGit(cwd, 'config', '--bool', '--get', 'core.ignorecase')) === 'true' }
  catch (err) {
    if (errorCode(err) !== 1) throw err
    return process.platform === 'win32' || process.platform === 'darwin'
  }
}

async function lacksMergeTree(cwd: string) {
  const version = await readGit(cwd, '--version')
  const m = /^git version (\d+)\.(\d+)/.exec(version)
  return !!m && (+m[1] < 2 || (+m[1] === 2 && +m[2] < 38))
}

function pathPrefixes(path: string): string[] {
  const prefixes: string[] = []
  for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) prefixes.push(path.slice(0, i))
  return prefixes
}

/** Git status hides assume-unchanged and skip-worktree entries. Even a refused merge can reset their contents. */
function hiddenIndexPaths(raw: string) {
  return nulFields(raw).filter(entry => entry[0] === 'S' || /^[a-z]/.test(entry)).map(entry => entry.slice(2))
}

/** Limit both the filesystem walk and Git pathspecs to the paths this merge will actually change. */
async function localDiskRisks(cwd: string, files: LocalFileState[], touched: TouchedPath[], fold: boolean) {
  const risks = new Map<string, LocalFileState>()
  const known = new Set(files.map(f => pathKey(f.path, fold)))
  const oldFiles = new Set<string>(), oldDirs = new Set<string>()
  for (const t of touched) if (t.oldMode !== '000000') {
    oldFiles.add(pathKey(t.path, fold))
    for (const dir of pathPrefixes(t.path)) oldDirs.add(pathKey(dir, fold))
  }
  const stats = new Map<string, Awaited<ReturnType<typeof statIfPresent>>>()
  async function stat(path: string) {
    if (!stats.has(path)) stats.set(path, await statIfPresent(join(cwd, path)))
    return stats.get(path)
  }
  async function occupied(path: string) {
    const key = pathKey(path, fold)
    if (known.has(key) || risks.has(key)) return
    let status: LocalFileState['status'] = 'tracked'
    if (!oldFiles.has(key)) {
      // check-ignore rejects literal pathspec magic; "./" also keeps an initial colon in the filename literal.
      try { await readGit(cwd, 'check-ignore', '--quiet', '--', './' + path); status = 'ignored' }
      catch (err) { if (errorCode(err) !== 1) throw err; status = 'untracked' }
    }
    risks.set(key, {path, status})
  }
  let batch: TouchedPath[] = [], size = 0
  async function inspectBatch() {
    if (!batch.length) return
    const writes = batch.filter(t => t.action !== 'D').map(t => t.path)
    const [index, others] = await Promise.all([
      readGit(cwd, '--literal-pathspecs', 'ls-files', '-v', '-z', '--', ...batch.map(t => t.path)),
      writes.length ? readGit(cwd, '--literal-pathspecs', 'ls-files', '--others', '-z', '--', ...writes) : ''
    ])
    for (const path of hiddenIndexPaths(index)) {
      const key = pathKey(path, fold)
      if (!known.has(key)) risks.set(key, {path, status:'tracked'})
    }
    for (const path of nulFields(others)) {
      const key = pathKey(path, fold)
      if (!known.has(key) && !risks.has(key)) risks.set(key, {path, status:'ignored'})
    }
    batch = []; size = 0
  }
  for (const t of touched) {
    let blocked = false
    for (const parent of pathPrefixes(t.path)) {
      const found = await stat(parent)
      if (!found) break
      if (found.isSymbolicLink() || !found.isDirectory()) {
        await occupied(parent); blocked = true; break
      }
    }
    if (blocked) continue
    if (t.action !== 'D') {
      const found = await stat(t.path)
      if (found && t.action === 'A' && !(found.isDirectory() && !found.isSymbolicLink() && oldDirs.has(pathKey(t.path, fold)))) {
        await occupied(t.path)
      }
    }
    // Keep argument lengths below Windows' process limit even for large diffs.
    if (size + t.path.length + 4 > 12000 || batch.length >= 256) await inspectBatch()
    batch.push(t); size += t.path.length + 4
  }
  await inspectBatch()
  return [...risks.values()]
}

export async function planProjectMerge(repoPath: string, baseBranch: string, revision: string): Promise<ProjectMergePlan | MergeFailure> {
  try {
    const topLevel = await resolveProjectRoot(repoPath)
    const {currentBranch, targetHead, porcelain, cached, operation} = await localSnapshot(topLevel)
    if (currentBranch !== baseBranch || !currentBranch) {
      return failure(baseBranch, '当前工作树未检出目标分支', [group('wrong-branch')], [], currentBranch || '分离 HEAD')
    }
    const files = parsePorcelain(porcelain, cached)
    const unmerged = new Set([...operation.paths, ...files.filter(f => f.status === 'unmerged').map(f => f.path)])
    if (operation.markers.length || unmerged.size) {
      const items = [...unmerged].map(path => ({path, local:{path, status:'unmerged' as const}}))
      return failure(baseBranch, '主仓库有进行中的 Git 操作', [group('git-in-progress', items)], [], currentBranch,
        operation.markers.join(', ') || undefined)
    }
    const tip = oneLine(await readGit(topLevel, 'rev-parse', '--verify', '--end-of-options', revision + '^{commit}'))
    const plan = {ok:true as const, topLevel, baseBranch, targetHead, revision:tip}
    let mergedTree: string
    let conflict: {paths:string[]; detail:string} | undefined
    try {
      mergedTree = parseMergeTree(await readGit(topLevel, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', targetHead, tip)).tree
    } catch (err) {
      const output = (err as {stdout?: string})?.stdout
      if (errorCode(err) === 1 && output) {
        const parsed = parseMergeTree(output)
        mergedTree = parsed.tree
        conflict = {paths:parsed.conflicts, detail:diagnostic(err)}
      } else {
        if (!await lacksMergeTree(topLevel)) throw err
        const hidden = hiddenIndexPaths(await readGit(topLevel, 'ls-files', '-v', '-z'))
        const dirty = [...files, ...hidden.filter(path => !files.some(f => f.path === path)).map(path => ({path, status:'tracked' as const}))]
        if (dirty.length) return failure(baseBranch, '当前 Git 版本无法安全合并有本地改动的主仓库',
          [group('git-unsupported', dirty.map(local => ({path:local.path, local})))], [], currentBranch)
        // Strict clean-only fallback. The eventual merge still protects ignored files and disables autostash.
        return {...plan, preservedFiles:[]}
      }
    }
    const [diff, ignoreCase] = await Promise.all([
      readGit(topLevel, 'diff-tree', '-r', '--no-renames', '--raw', '-z', '--ignore-submodules=none', targetHead, mergedTree, '--'),
      ignoresCase(topLevel)
    ])
    const touched = parseDiffTree(diff)
    const extra = await localDiskRisks(topLevel, files, touched, ignoreCase)
    const {blockers, preservedFiles} = groupLocalChanges([...files, ...extra], touched, ignoreCase)
    if (conflict) {
      const paths = conflict.paths
      // A binary or rename conflict may leave the provisional tree entry identical to the target's.
      const disjoint = paths.length ? preservedFiles.filter(f => !paths.some(p => pathsCollide(f.path, p, ignoreCase))) : []
      return failure(baseBranch, '目标分支与候选提交存在 Git 合并冲突',
        [group('merge-conflict', paths.map(path => ({path}))), ...blockers], disjoint, currentBranch, conflict.detail)
    }
    if (blockers.length) return failure(baseBranch, '本地文件需要先处理', blockers, preservedFiles, currentBranch)
    return {...plan, mergedTree, touchedPaths:touched, preservedFiles}
  } catch (err) {
    return projectMergeError(baseBranch, err)
  }
}

type ProjectWriteResult = {ok:true; preservedFiles:LocalFileState[]} | MergeFailure

/** beforeWrite records the exact intent; no Git write is attempted on a blocked plan. */
export async function mergeIntoProject(
  initial: ProjectMergePlan,
  beforeWrite: (plan: ProjectMergePlan) => Promise<void> = async () => {},
  assertCurrent?: (plan: ProjectMergePlan) => void
): Promise<ProjectWriteResult> {
  const {topLevel, baseBranch, revision} = initial
  let written = false
  let plan = initial
  try {
    for (let tries = 0; tries < 2; tries++) {
      // Re-evaluate local files (including ignored entries) and fix a fresh target SHA after taking the repository lock.
      const fresh = await planProjectMerge(topLevel, baseBranch, revision)
      if (!fresh.ok) return fresh
      plan = fresh
      await beforeWrite(plan)
      const state = await localSnapshot(topLevel)
      const local = parsePorcelain(state.porcelain, state.cached)
      if (state.currentBranch !== baseBranch || state.targetHead !== plan.targetHead || state.cached ||
          state.operation.markers.length || state.operation.paths.length || JSON.stringify(local) !== JSON.stringify(plan.preservedFiles)) continue
      // An editor can create an ignored file (or an index flag) during journaling without changing porcelain.
      if (plan.touchedPaths) {
        const fold = await ignoresCase(topLevel)
        const risks = await localDiskRisks(topLevel, local, plan.touchedPaths, fold)
        const {blockers, preservedFiles} = groupLocalChanges([...local, ...risks], plan.touchedPaths, fold)
        if (blockers.length) return failure(baseBranch, '本地文件需要先处理', blockers, preservedFiles, state.currentBranch)
      } else if (hiddenIndexPaths(await readGit(topLevel, 'ls-files', '-v', '-z')).length) continue
      // Journaling and local filesystem checks can yield. Recheck the live authorization synchronously.
      assertCurrent?.(plan)
      written = true
      await git(topLevel, ['-c', 'user.name=Baton', '-c', 'user.email=baton@local', '-c', 'rerere.enabled=false',
        'merge', '--no-ff', '--commit', '--no-edit', '--no-autostash', '--no-overwrite-ignore', '--', revision])
      return {ok:true, preservedFiles:plan.preservedFiles}
    }
    return projectMergeError(baseBranch, '写入前主仓库持续发生变化，请稍后重试', true, plan.preservedFiles)
  } catch (err) {
    if (!written) return projectMergeError(baseBranch, err, true, plan.preservedFiles)
    let detail = diagnostic(err)
    let conflicts: string[] = []
    try {
      const path = oneLine(await readGit(topLevel, 'rev-parse', '--git-path', 'MERGE_HEAD'))
      if (await statIfPresent(resolve(topLevel, path))) {
        const theirHead = oneLine(await readFile(resolve(topLevel, path), 'utf8'))
        const [branch, head] = await Promise.all([readGit(topLevel, 'branch', '--show-current'), readGit(topLevel, 'rev-parse', 'HEAD')])
        if (theirHead === revision && oneLine(branch) === baseBranch && oneLine(head) === plan.targetHead) {
          try { conflicts = unmergedPaths(await readGit(topLevel, 'ls-files', '--unmerged', '-z')) }
          finally { await git(topLevel, ['merge', '--abort']) }
        }
      }
    } catch (cleanup) { detail += '\n' + diagnostic(cleanup) }
    // Ref ancestry and whether an operation is still pending are reconciled by JobManager before clearing its intent.
    const result = projectMergeError(baseBranch, detail, false, plan.preservedFiles)
    if (conflicts.length) result.blockers = [group('merge-conflict', conflicts.map(path => ({path})))]
    return result
  }
}

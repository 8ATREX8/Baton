import type { LocalFileState, MergeBlockerGroup, MergeBlockerItem, MergeBlockReason } from '../../shared/types'

export interface TouchedPath {
  path: string
  action: 'A' | 'M' | 'D' | 'T'
  oldMode: string
  newMode: string
}

export function nulFields(raw: string): string[] {
  if (!raw) return []
  if (!raw.endsWith('\0')) throw new Error('Git 返回的路径列表不完整')
  return raw.slice(0, -1).split('\0')
}

const localStatus: Record<string, LocalFileState['status']> = {
  M:'modified', D:'deleted', T:'type-changed', R:'renamed', C:'copied', A:'added'
}

/** With porcelain -z the destination is first, followed by the original name for renames/copies. */
export function parsePorcelain(raw: string, cached = ''): LocalFileState[] {
  const fields = nulFields(raw), files: LocalFileState[] = []
  const indexed = new Set<string>()
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i], xy = record.slice(0, 2), path = record.slice(3)
    if (record[2] !== ' ' || !path) throw new Error('Git 返回了无法识别的文件状态')
    if (xy === '??') { files.push({path, status:'untracked'}); continue }
    if (xy.includes('U') || xy === 'AA' || xy === 'DD') {
      files.push({path, status:'unmerged'}); indexed.add(path); continue
    }
    const staged = xy[0] !== ' ' || xy === ' A'
    const status = localStatus[xy[0] === ' ' ? xy[1] : xy[0]]
    if (!status) throw new Error('Git 返回了未知的文件状态 ' + xy)
    const file: LocalFileState = {path, status, ...(staged ? {staged:true} : {})}
    if (xy[0] === 'R' || xy[0] === 'C') {
      file.originalPath = fields[++i]
      if (!file.originalPath) throw new Error('Git 未返回重命名或复制前的路径')
      indexed.add(file.originalPath)
    }
    if (staged) indexed.add(path)
    files.push(file)
  }
  for (const path of nulFields(cached)) {
    if (indexed.has(path)) continue
    indexed.add(path)
    const file = files.find(f => f.path === path && f.status !== 'untracked')
    if (file) file.staged = true
    else files.push({path, status:'tracked', staged:true})
  }
  return files
}

export function parseDiffTree(raw: string): TouchedPath[] {
  const fields = nulFields(raw), touched: TouchedPath[] = []
  for (let i = 0; i < fields.length; i += 2) {
    const match = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([AMDT])$/.exec(fields[i])
    if (!match || !fields[i + 1]) throw new Error('Git 返回了无法识别的三方合并差异')
    touched.push({path:fields[i + 1], action:match[3] as TouchedPath['action'], oldMode:match[1], newMode:match[2]})
  }
  return touched
}

export function parseMergeTree(raw: string): {tree: string; conflicts: string[]} {
  const [tree, ...conflicts] = nulFields(raw)
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree ?? '')) throw new Error('Git 没有返回完整的三方合并树')
  return {tree, conflicts:[...new Set(conflicts.filter(Boolean))]}
}

export function pathKey(path: string, ignoreCase: boolean): string {
  const key = path.replaceAll('\\', '/').replace(/\/+$/, '')
  return ignoreCase ? key.toLowerCase() : key
}

export function pathsCollide(a: string, b: string, ignoreCase: boolean): boolean {
  const x = pathKey(a, ignoreCase), y = pathKey(b, ignoreCase)
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/')
}

const guidance: Record<MergeBlockReason, string> = {
  'wrong-branch':'切换到目标分支，再重试合并。',
  'git-in-progress':'先完成或中止当前 Git 操作并解决未合并的文件，再重试。',
  'staged-changes':'先提交或取消暂存列出的文件，再重试合并。',
  'path-overlap':'请先保存或移开列出的本地改动，再重试合并。',
  'merge-conflict':'目标分支与候选提交存在冲突，请先整合两边的改动，再重试。',
  'git-unsupported':'当前 Git 无法在内存中预检三方合并。请升级 Git，或先保存本地改动后重试。',
  'check-failed':'合并前检查未通过或超时，主仓库未被修改。可点「让 AI 修复」把报错带入输入框，或排查后重试合并。',
  'merge-error':'请查看原始诊断并核对主仓库状态，再重试合并。'
}

export function group(reason: MergeBlockReason, items: MergeBlockerItem[] = [], detail?: string): MergeBlockerGroup {
  return {reason, items, guidance:guidance[reason], ...(detail ? {detail} : {})}
}

export function groupLocalChanges(files: LocalFileState[], touched: TouchedPath[], ignoreCase: boolean) {
  const buckets = new Map<MergeBlockReason, MergeBlockerItem[]>()
  const preservedFiles: LocalFileState[] = []
  for (const file of files) {
    const hit = touched.find(t => pathsCollide(file.path, t.path, ignoreCase) ||
      (file.originalPath && pathsCollide(file.originalPath, t.path, ignoreCase)))
    const reason = file.status === 'unmerged' ? 'git-in-progress' : file.staged ? 'staged-changes' : hit ? 'path-overlap' : undefined
    if (!reason) { preservedFiles.push(file); continue }
    let items = buckets.get(reason)
    if (!items) buckets.set(reason, items = [])
    items.push({path:file.path, local:file, ...(hit ? {action:hit.action} : {}),
      ...(hit && hit.path !== file.path ? {relatedPath:hit.path} : {})})
  }
  return {blockers:[...buckets].map(([reason, items]) => group(reason, items)), preservedFiles}
}

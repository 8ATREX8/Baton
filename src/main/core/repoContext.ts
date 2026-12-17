import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import { repoContextText, type RepoCommitSummary, type RepoContextRequest, type RepoContextSnapshot } from '../../shared/repoContext'
import { gitEnv } from '../projects'
import { projectLockKey, resolveProjectRoot } from './projectMerge'

type Git = (cwd: string, args: string[], options?: { timeout?: number; input?: string }) => Promise<string>
const git: Git = (cwd, args, { timeout = 8000, input } = {}) => new Promise((accept, reject) => {
  const child = execFile('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
    env: { ...gitEnv(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' }
  }, (error, stdout) => error ? reject(error) : accept(stdout))
  child.stdin?.on('error', () => {})
  child.stdin?.end(input)
})

/** Validate the GitHub host and repository path. Never return the raw remote. */
export function githubRepository(url: string) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url)
  if (!match || [match[1], match[2]].some(part => part === '.' || part === '..')) return
  return match[1] + '/' + match[2]
}

const statusArgs = ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty']
function dirtySummary(raw: string) {
  const dirty: RepoContextSnapshot['dirty'] = { staged: 0, unstaged: 0, untracked: 0, unmerged: 0, samplePaths: [] }
  let count = 0
  for (const entry of raw.split('\0')) {
    if (entry.length < 4 || entry[2] !== ' ' || entry.startsWith('!!')) continue
    const code = entry.slice(0, 2)
    if (code === '??') dirty.untracked++
    else if (code.includes('U') || code === 'AA' || code === 'DD') dirty.unmerged++
    else {
      if (code[0] !== ' ') dirty.staged++
      if (code[1] !== ' ') dirty.unstaged++
    }
    count++
    if (dirty.samplePaths.length < 10) dirty.samplePaths.push(repoContextText(entry.slice(3), 240))
  }
  return { dirty, count }
}

const logArgs = (ref: string) => ['log', '-5', '-z', '--format=%h%x00%s%x00%cI', ref, '--']
function commits(raw: string): RepoCommitSummary[] {
  const fields = raw.split('\0')
  const items: RepoCommitSummary[] = []
  for (let i = 0; i + 2 < fields.length && items.length < 5; i += 3) {
    const [sha, subject, date] = fields.slice(i, i + 3)
    if (/^[0-9a-f]{4,64}$/i.test(sha)) items.push({ sha, subject: repoContextText(subject, 200), date: repoContextText(date, 48) })
  }
  return items
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

async function readResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('缺少响应正文')
  const decoder = new TextDecoder()
  let size = 0, json = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(json + decoder.decode()) as unknown
      size += value.byteLength
      if (size > 2 * 1024 * 1024) throw new Error('响应过大')
      json += decoder.decode(value, { stream: true })
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

type RemoteData = Pick<RepoContextSnapshot, 'remote' | 'pullRequests' | 'warnings'>
type RepoContextIo = { git: Git; root: typeof resolveProjectRoot; fetch: typeof fetch; now: () => number }
const ttl = 60_000

export class RepoContextReader {
  private readonly io: RepoContextIo
  private readonly cached = new Map<string, { expires: number; data: RemoteData }>()
  private readonly pending = new Map<string, Promise<RemoteData>>()

  constructor(io: Partial<RepoContextIo> = {}) {
    this.io = { git, root: resolveProjectRoot, fetch: (url, init) => fetch(url, init), now: Date.now, ...io }
  }

  private text(cwd: string, args: string[]) {
    return this.io.git(cwd, args).then(value => value.trim(), () => '')
  }

  async collect(req: RepoContextRequest, worktreeFor?: (root: string) => string | undefined): Promise<RepoContextSnapshot> {
    if (!req || typeof req.repoPath !== 'string' || !req.repoPath.trim() || req.repoPath.length > 4096 ||
        /[\x00-\x1f]/.test(req.repoPath) ||
        (req.conversationId !== undefined && (typeof req.conversationId !== 'string' || !req.conversationId || req.conversationId.length > 256)) ||
        (req.includeRemote !== undefined && typeof req.includeRemote !== 'boolean') ||
        (req.forceRefresh !== undefined && typeof req.forceRefresh !== 'boolean')) throw new Error('仓库现场查询参数无效')
    const root = await this.io.root(req.repoPath).catch(() => { throw new Error('无法定位项目 Git 仓库') })
    const [branch, fullUpstream, localCommits, status, worktree] = await Promise.all([
      this.text(root, ['symbolic-ref', '--short', '-q', 'HEAD']),
      this.text(root, ['rev-parse', '--symbolic-full-name', '@{upstream}']),
      this.text(root, logArgs('HEAD')).then(commits),
      this.io.git(root, statusArgs).catch(() => undefined),
      this.worktree(root, worktreeFor?.(root))
    ])
    const warnings: string[] = []
    if (status === undefined) warnings.push('未能完整读取工作区状态，改动计数不可用。')
    const tracking = /^(?:refs\/remotes\/|refs\/heads\/)(.+)$/.exec(fullUpstream)?.[1]
    const remote = req.includeRemote ? await this.remoteData(root,
      tracking?.startsWith('origin/') ? tracking : branch ? 'origin/' + branch : undefined, req.forceRefresh === true) : undefined
    // Calculate after fetch so upstream divergence and the remote preview describe the same refresh.
    const counts = tracking ? await this.text(root, ['rev-list', '--left-right', '--count', 'HEAD...' + fullUpstream, '--']) : ''
    const distances = /^(\d+)\s+(\d+)$/.exec(counts)
    return structuredClone({
      collectedAt: this.io.now(), repoRoot: root, branch: repoContextText(branch || (localCommits.length ? '分离 HEAD' : '未提交'), 160),
      headSha: localCommits[0]?.sha ?? '', headSubject: localCommits[0]?.subject ?? '',
      ...(tracking && { upstream: repoContextText(tracking, 160) }),
      ...(distances && { ahead: Number(distances[1]), behind: Number(distances[2]) }),
      dirty: dirtySummary(status ?? '').dirty, worktree, recentCommits: localCommits,
      remote: remote?.remote, pullRequests: remote?.pullRequests, warnings: [...warnings, ...(remote?.warnings ?? [])]
    })
  }

  private async worktree(root: string, path?: string): Promise<RepoContextSnapshot['worktree']> {
    if (!path || projectLockKey(root) === projectLockKey(path)) return
    try {
      const actual = await realpath(path)
      if (projectLockKey(actual) !== projectLockKey(resolve(path))) return
      const [common, otherCommon] = await Promise.all([root, actual].map(cwd =>
        this.io.git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).then(p => realpath(p.trim()))))
      if (projectLockKey(common) !== projectLockKey(otherCommon)) return
      const [branch, sha, status] = await Promise.all([
        this.text(actual, ['symbolic-ref', '--short', '-q', 'HEAD']),
        this.text(actual, ['rev-parse', '--short', 'HEAD']),
        this.io.git(actual, statusArgs)
      ])
      if (!/^[0-9a-f]{4,64}$/i.test(sha)) return
      return { branch: repoContextText(branch || '分离 HEAD', 160), headSha: sha, dirtyCount: dirtySummary(status).count }
    } catch { return undefined }
  }

  private async remoteData(root: string, remoteRef: string | undefined, force: boolean): Promise<RemoteData> {
    const origin = await this.text(root, ['remote', 'get-url', 'origin'])
    const repo = githubRepository(origin)
    const key = JSON.stringify([projectLockKey(root), remoteRef ?? '', repo ?? (origin ? 'unsupported' : 'absent')])
    const pending = this.pending.get(key)
    if (pending) return pending
    const now = this.io.now()
    for (const [cacheKey, entry] of this.cached) if (entry.expires <= now) this.cached.delete(cacheKey)
    const cached = this.cached.get(key)
    if (!force && cached) return cached.data
    const request = this.refresh(root, remoteRef, origin, repo).then(data => {
      this.cached.set(key, { expires: this.io.now() + ttl, data })
      if (this.cached.size > 64) this.cached.delete(this.cached.keys().next().value!)
      return data
    }).finally(() => this.pending.delete(key))
    this.pending.set(key, request)
    return request
  }

  private async refresh(root: string, remoteRef: string | undefined, origin: string, repo: string | undefined): Promise<RemoteData> {
    const fetchRemote = async () => {
      // Don't let a configured refspec overwrite local branches or tags; don't forward credentials to other domains.
      if (!repo) return origin ? '仅自动刷新无内嵌凭据的 GitHub origin，已保留本机跟踪引用。' : '未配置 origin。'
      try {
        const ssh = !origin.toLowerCase().startsWith('https://')
        await this.io.git(root, ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
          '-c', 'protocol.allow=never', '-c', ssh ? 'protocol.ssh.allow=always' : 'protocol.https.allow=always',
          '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true',
          ...(!ssh ? ['-c', 'http.' + origin + '.followRedirects=false', '-c', 'http.' + origin + '.sslVerify=true'] : []),
          '-c', 'core.sshCommand=ssh -F none -oBatchMode=yes -oStrictHostKeyChecking=yes',
          'fetch', 'origin', '--no-tags', '--prune', '--no-prune-tags', '--no-recurse-submodules', '--no-auto-maintenance',
          '--no-write-fetch-head', '--no-write-commit-graph', '--refmap=', '+refs/heads/*:refs/remotes/origin/*'], { timeout: 12_000 })
        return undefined
      } catch { return '未能刷新 origin（可能离线、超时或未登录）。' }
    }
    const [fetchError, pullRequests] = await Promise.all([fetchRemote(), repo ? this.openPullRequests(repo) : undefined])
    const remoteCommits = remoteRef ? commits(await this.text(root, logArgs('refs/remotes/' + remoteRef))) : []
    return {
      remote: { fetched: !fetchError, remoteRef: remoteRef && repoContextText(remoteRef, 160), commits: remoteCommits, fetchError },
      pullRequests, warnings: [fetchError, pullRequests?.error].filter((issue): issue is string => !!issue)
    }
  }

  private async openPullRequests(repo: string): Promise<NonNullable<RepoContextSnapshot['pullRequests']>> {
    const unavailable = (error: string) => ({ repo, items: [], error })
    // Use user Git credentials, not custom helpers declared by a project.
    const token = await this.io.git(homedir(), ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\npath=' + repo + '.git\n\n', timeout: 5000
    }).then(raw => /^password=([^\r\n]+)$/m.exec(raw.replace(/\r\n/g, '\n'))?.[1], () => undefined)
    if (!token || token.length > 4096 || /[\x00-\x20\x7f]/.test(token)) return unavailable('未取得 GitHub 登录凭据，未查询开放 PR。')
    try {
      const response = await this.io.fetch('https://api.github.com/repos/' + repo + '/pulls?state=open&per_page=15', {
        headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'User-Agent': 'Baton-repo-context' },
        redirect: 'error', signal: AbortSignal.timeout(10_000)
      })
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        return unavailable('GitHub 开放 PR 查询未完成（HTTP ' + response.status + '）。')
      }
      const rows = await readResponse(response)
      if (!Array.isArray(rows)) return unavailable('GitHub 开放 PR 响应无法读取。')
      const clean = (v: unknown, max: number) => typeof v === 'string' ? repoContextText(v.replaceAll(token, '[已隐藏]'), max) : ''
      return { repo, items: rows.slice(0, 15).flatMap(row => {
        const pr = record(row)
        const number = pr?.number
        if (!pr || typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) return []
        return [{ number, title: clean(pr.title, 160), headRef: clean(record(pr.head)?.ref, 160),
          baseRef: clean(record(pr.base)?.ref, 160), draft: pr.draft === true, updatedAt: clean(pr.updated_at, 48), url: 'https://github.com/' + repo + '/pull/' + number }]
      }) }
    } catch { return unavailable('GitHub 开放 PR 查询失败（可能离线或超时）。') }
  }
}

/** A persisted job may refer to a removed checkout. Never accept a renderer-supplied checkout path. */
export function managedRepoContextWorktree(treeRoot: string, path: string) {
  const rel = relative(resolve(treeRoot), resolve(path))
  return !!rel && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}

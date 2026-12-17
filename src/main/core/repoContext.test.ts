import { expect, it, vi } from 'vitest'
import { githubRepository, managedRepoContextWorktree, RepoContextReader } from './repoContext'
import { formatRepoContextPrompt } from '../../shared/repoContext'

const root = 'C:/project'
const token = 'sample-gh'
const display = ['aabb123', '仓库提交', '2026-01-02T00:00:00Z', ''].join('\0')
const request = { repoPath: root, includeRemote: true }

function fixture(origin = 'https://github.com/team/sample.git', fail = false) {
  let now = 0
  const git = vi.fn(async (_cwd: string, args: string[], _options?: { timeout?: number; input?: string }) => {
    if (args[0] === 'symbolic-ref') return 'main\n'
    if (args[0] === 'rev-parse') return 'refs/remotes/origin/main\n'
    if (args[0] === 'rev-list') return '2\t1\n'
    if (args[0] === 'status') return 'AM a.ts\0?? 新文档.md\0UU conflict.txt\0'
    if (args[0] === 'log') return display
    if (args[0] === 'remote') return origin
    if (args[0] === 'credential') return 'username=owner\r\npassword=' + token + '\r\n'
    if (args.includes('fetch')) {
      if (fail) throw new Error('password=' + token)
      return ''
    }
    throw new Error('Unexpected git args')
  })
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json([{
    number: 9, title: '检查 ' + token, head: { ref: 'feature' }, base: { ref: 'main' }, draft: true, updated_at: '2026-01-02',
    html_url: 'https://wrong.invalid/' + token, body: 'Authorization: Bearer ' + token
  }]))
  const reader = new RepoContextReader({ git, fetch, root: async () => root, now: () => now })
  return { reader, git, fetch, advance: (ms: number) => { now += ms } }
}

it('collects only local metadata unless remote is explicitly requested', async () => {
  const { reader, git, fetch } = fixture()
  const snapshot = await reader.collect({ repoPath: root })
  expect(snapshot).toMatchObject({ branch: 'main', headSha: 'aabb123', upstream: 'origin/main', ahead: 2, behind: 1,
    dirty: { staged: 1, unstaged: 1, untracked: 1, unmerged: 1, samplePaths: ['a.ts', '新文档.md', 'conflict.txt'] } })
  expect(snapshot.remote).toBeUndefined()
  expect(fetch).not.toHaveBeenCalled()
  expect(git.mock.calls.map(([_, args]) => args[0])).not.toContain('remote')
  await expect(reader.collect({ repoPath: root, includeRemote: 'true' as unknown as boolean })).rejects.toThrow('参数无效')
})

it('shares concurrent and fresh remote snapshots, but honors force and TTL expiration', async () => {
  const { reader, git, fetch, advance } = fixture()
  const pr = () => Response.json([])
  fetch.mockImplementation(async () => pr())
  const [a, b, c] = await Promise.all([reader.collect(request), reader.collect(request), reader.collect({ ...request, forceRefresh: true })])
  expect(a.remote?.fetched).toBe(true)
  expect(a.remote).toEqual(b.remote)
  expect(a.remote).toEqual(c.remote)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(git.mock.calls.filter(([, args]) => args.includes('fetch'))).toHaveLength(1)
  expect(git.mock.calls.find(([, args]) => args.includes('fetch'))?.slice(1))
    .toEqual([expect.arrayContaining(['origin', '--no-tags', '--prune', '--refmap=', '+refs/heads/*:refs/remotes/origin/*']), { timeout: 12000 }])
  a.remote!.commits.length = 0
  advance(59_999)
  expect((await reader.collect(request)).remote?.commits).toHaveLength(1)
  expect(fetch).toHaveBeenCalledTimes(1)
  await reader.collect({ ...request, forceRefresh: true })
  expect(fetch).toHaveBeenCalledTimes(2)
  advance(60_000)
  await reader.collect(request)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('keeps existing refs on fetch failure and does not return credentials or raw response fields', async () => {
  const { reader, fetch, git } = fixture(undefined, true)
  const snapshot = await reader.collect(request)
  expect(snapshot.remote).toMatchObject({ fetched: false, remoteRef: 'origin/main', commits: [{ sha: 'aabb123' }] })
  expect(snapshot.remote?.fetchError).toContain('未能刷新')
  expect(snapshot.pullRequests?.items[0]).toMatchObject({ number: 9, title: '检查 [已隐藏]', url: 'https://github.com/team/sample/pull/9' })
  expect(git.mock.calls.find(([, args]) => args[0] === 'credential')?.[2]?.input)
    .toBe('protocol=https\nhost=github.com\npath=team/sample.git\n\n')
  expect(fetch).toHaveBeenCalledExactlyOnceWith('https://api.github.com/repos/team/sample/pulls?state=open&per_page=15',
    expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal), headers: expect.objectContaining({ Authorization: 'Bearer ' + token }) }))
  expect(JSON.stringify(snapshot) + formatRepoContextPrompt(snapshot)).not.toMatch(/fake-github-token|Authorization|wrong\.invalid/)
})

it.each([401, 403, 404, 429])('degrades on GitHub HTTP %s without exposing the response body', async status => {
  const { reader, fetch } = fixture()
  fetch.mockResolvedValueOnce(new Response('Authorization: Bearer ' + token, { status }))
  const snapshot = await reader.collect(request)
  expect(snapshot.pullRequests?.error).toContain('HTTP ' + status)
  expect(JSON.stringify(snapshot)).not.toContain(token)
})

it('degrades on missing credentials or a network exception without exposing raw errors', async () => {
  const { reader, git, fetch } = fixture()
  git.mockImplementationOnce(async () => '').mockImplementation(async (_cwd, args) => {
    if (args[0] === 'remote') return 'git@github.com:team/sample.git'
    if (args[0] === 'credential') throw new Error('private diagnostic ' + token)
    return ''
  })
  expect((await reader.collect(request)).pullRequests?.error).toContain('未取得')
  expect(fetch).not.toHaveBeenCalled()
  const offline = fixture()
  offline.fetch.mockRejectedValueOnce(new Error('network ' + token))
  const result = await offline.reader.collect(request)
  expect(result.pullRequests?.error).toContain('查询失败')
  expect(JSON.stringify(result)).not.toContain(token)
})

it.each(['https://github.com.evil.test/owner/repo', 'https://secret@github.com/owner/repo', 'https://github.com/../repo',
  'https://github.com/owner/%2e%2e', 'ext::some command', 'https://git.example.test/owner/repo'])(
  'never accesses a credential or remote for unsafe or other origin %s', async origin => {
    const { reader, git, fetch } = fixture(origin)
    expect(githubRepository(origin)).toBeUndefined()
    expect((await reader.collect(request)).remote?.fetched).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
    expect(git.mock.calls.some(([, args]) => args[0] === 'credential' || args.includes('fetch'))).toBe(false)
  })

it('accepts canonical GitHub URLs and rejects worktrees outside the managed directory', () => {
  expect(githubRepository('git@github.com:team/project.git')).toBe('team/project')
  expect(githubRepository('ssh://git@github.com/team/project.git/')).toBe('team/project')
  expect(managedRepoContextWorktree('C:/data/worktrees', 'C:/data/worktrees/p/chat')).toBe(true)
  expect(managedRepoContextWorktree('C:/data/worktrees', 'C:/data/worktrees-other/chat')).toBe(false)
})

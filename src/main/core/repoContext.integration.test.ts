import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { gitEnv } from '../projects'
import { RepoContextReader } from './repoContext'

let temp: string, repo: string
const git = (cwd: string, ...args: string[]) => execFileSync('git', args,
  { cwd, encoding: 'utf8', env: gitEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'baton-repo-context-')))
  repo = join(temp, '主仓')
  mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Baton Test')
  git(repo, 'config', 'user.email', 'test@example.invalid')
  git(repo, 'config', 'core.autocrlf', 'false')
})
afterEach(() => rmSync(temp, { recursive: true, force: true }))

function write(name: string, text: string) { writeFileSync(join(repo, name), text) }
function commit(message: string) {
  git(repo, 'add', '--all')
  git(repo, 'commit', '-m', message)
  return git(repo, 'rev-parse', 'HEAD')
}

it('reads main and a linked checkout without changing the index, worktree or Git HEAD', async () => {
  write('源码.ts', 'const a = 1\n')
  const upstream = commit('第一版')
  git(repo, 'remote', 'add', 'origin', 'https://git.example.invalid/team/project.git')
  git(repo, 'update-ref', 'refs/remotes/origin/main', upstream)
  git(repo, 'branch', '--set-upstream-to=origin/main', 'main')
  write('源码.ts', 'const a = 2\n')
  const head = commit('本地下一版')
  const checkout = join(temp, '隔离副本')
  git(repo, 'worktree', 'add', '-b', 'baton/chat', checkout)
  writeFileSync(join(checkout, '草稿.txt'), 'not model context')
  write('源码.ts', 'const a = 3\n')
  git(repo, 'add', '源码.ts')
  write('源码.ts', 'const a = 4\n')
  for (let i = 0; i < 12; i++) write('临时' + i + '.txt', 'secret file contents')
  const index = readFileSync(join(repo, '.git', 'index'))
  const fetch = vi.fn<typeof globalThis.fetch>()
  const reader = new RepoContextReader({ fetch })
  const result = await reader.collect({ repoPath: repo, includeRemote: true }, () => checkout)
  expect(result).toMatchObject({
    repoRoot: repo, branch: 'main', headSha: git(repo, 'rev-parse', '--short', 'HEAD'), headSubject: '本地下一版',
    upstream: 'origin/main', ahead: 1, behind: 0, dirty: { staged: 1, unstaged: 1, untracked: 12, unmerged: 0 },
    worktree: { branch: 'baton/chat', headSha: git(checkout, 'rev-parse', '--short', 'HEAD'), dirtyCount: 1 },
    remote: { fetched: false, remoteRef: 'origin/main', commits: [{ subject: '第一版' }] }
  })
  expect(result.recentCommits.map(x => x.subject)).toEqual(['本地下一版', '第一版'])
  expect(result.dirty.samplePaths).toHaveLength(10)
  expect(JSON.stringify(result)).not.toContain('secret file contents')
  expect(result.pullRequests).toBeUndefined()
  expect(fetch).not.toHaveBeenCalled()
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(readFileSync(join(repo, '.git', 'index'))).toEqual(index)
  expect(readFileSync(join(repo, '源码.ts'), 'utf8')).toBe('const a = 4\n')
  git(repo, 'worktree', 'remove', '--force', checkout)
  expect((await reader.collect({ repoPath: repo }, () => checkout)).worktree).toBeUndefined()
}, 30_000)

it('reports unborn and detached branches and rejects a different repository as the checkout', async () => {
  const reader = new RepoContextReader()
  expect(await reader.collect({ repoPath: repo })).toMatchObject({ branch: 'main', headSha: '', recentCommits: [] })
  write('README.md', 'test\n')
  commit('初始')
  git(repo, 'checkout', '--detach')
  const unrelated = join(temp, 'other')
  mkdirSync(unrelated)
  git(unrelated, 'init', '-b', 'other')
  const snapshot = await reader.collect({ repoPath: repo }, () => unrelated)
  expect(snapshot.branch).toBe('分离 HEAD')
  expect(snapshot.headSubject).toBe('初始')
  expect(snapshot.worktree).toBeUndefined()
}, 30_000)

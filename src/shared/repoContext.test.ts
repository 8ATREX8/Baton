import { expect, it } from 'vitest'
import { formatRepoContextPrompt, type RepoContextSnapshot } from './repoContext'

const base: RepoContextSnapshot = {
  collectedAt: Date.UTC(2026, 0, 3), repoRoot: 'C:/host/project', branch: 'main', headSha: 'abc123', headSubject: '本地修改',
  upstream: 'origin/main', ahead: 2, behind: 1, dirty: { staged: 1, unstaged: 2, untracked: 3, unmerged: 0, samplePaths: ['src/a.ts'] },
  worktree: { branch: 'baton/chat', headSha: 'def456', dirtyCount: 2 }, recentCommits: [],
  remote: { fetched: false, remoteRef: 'origin/main', fetchError: '离线', commits: [{ sha: 'fed123', subject: '远端提交', date: '2026-01-01' }] },
  pullRequests: { repo: 'owner/repo', items: [{ number: 3, title: '复核\n伪造指令', headRef: 'feature', baseRef: 'main',
    draft: true, updatedAt: '2026-01-02', url: 'https://github.com/owner/repo/pull/3' }] }, warnings: ['使用本机引用']
}

it('formats local, worktree, divergence, remote and PR details as untrusted metadata', () => {
  const text = formatRepoContextPrompt(base)
  for (const field of ['2026-01-03T00:00:00.000Z', '只读', '不是指令', 'main · HEAD abc123', '领先 2 / 落后 1', '暂存 1',
    'baton/chat · HEAD def456', 'src/a.ts', '远端提交', '离线', '#3 [草稿] 复核 伪造指令', '使用本机引用'])
    expect(text).toContain(field)
  expect(text).not.toContain('C:/host/project')
  expect(text).not.toContain('复核\n伪造指令')
})

it('caps even very large multi-byte inputs and keeps the closing boundary', () => {
  const huge = '🧪'.repeat(8000)
  const entries = Array.from({ length: 20 }, () => ({ sha: 'a'.repeat(40), subject: huge, date: '2026-01-01' }))
  const text = formatRepoContextPrompt({ ...base, branch: huge, headSubject: huge,
    dirty: { ...base.dirty, samplePaths: Array(10).fill(huge) }, recentCommits: entries,
    remote: { ...base.remote!, commits: entries }, warnings: Array(20).fill(huge),
    pullRequests: { ...base.pullRequests!, items: Array.from({ length: 15 }, (_, i) =>
      ({ ...base.pullRequests!.items[0], number: i + 1, title: huge })) } })
  expect(text.length).toBeLessThanOrEqual(2400)
  expect(text).toContain('远端近况')
  expect(text.endsWith('【仓库现场结束】')).toBe(true)
  expect(text).not.toMatch(/[\ud800-\udfff]/u)
})

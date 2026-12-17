// Main-repository source control IPCs (repoGitStatus/Diff/Stage/Unstage/Stash/StashPop) on real Git repositories.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { astra, git, jobs, repo, script, settle } from './jobManager.integration.kit'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { JobInfo } from '../shared/types'

const chat = (prompt: string, permissionMode: JobInfo['permissionMode'] = 'auto') =>
  jobs.run({ repoPath: repo, mode: 'manual', manual: astra, manualChat: true, prompt, permissionMode })
const answer = (text: string) => { script.execEvent = () => ({ kind: 'text', text }) }

it('unblocks staged-changes and path-overlap merge blockers via unstage, stash, merge, and stashPop', async () => {
  writeFileSync(join(repo, 'shared.txt'), 'v1\n')
  writeFileSync(join(repo, 'side.txt'), 'side-v1\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-qm', 'seed shared and side')

  // AI modifies shared.txt inside its isolated review worktree.
  script.exec = cwd => {
    writeFileSync(join(cwd, 'shared.txt'), 'v1\nai-line\n')
    return true
  }
  answer('已更新 shared.txt')
  const turn = await settle((await chat('修改 shared')).id)
  expect(turn.status).toBe('review')

  // 1. Create a staged change on side.txt in the main repo -> blocks merge with staged-changes.
  writeFileSync(join(repo, 'side.txt'), 'side-local-staged\n')
  await git(repo, 'add', 'side.txt')
  const blockedStaged = await jobs.merge(turn.id)
  expect(blockedStaged.ok).toBe(false)
  if (!blockedStaged.ok) {
    expect(blockedStaged.blockers.map(b => b.reason)).toContain('staged-changes')
  }

  // Inspect status & staged diff, then unstage side.txt through repoGitUnstage.
  const status1 = await jobs.repoGitStatus(turn.id)
  expect(status1.branch).toBe('main')
  expect(status1.detached).toBe(false)
  expect(status1.operationInProgress).toBe(false)
  expect(status1.staged).toEqual([{ path: 'side.txt', status: 'M' }])
  const stagedDiff = await jobs.repoGitDiff(turn.id, 'side.txt', 'staged')
  expect(stagedDiff.text).toContain('+side-local-staged')

  const afterUnstage = await jobs.repoGitUnstage(turn.id, ['side.txt'])
  expect(afterUnstage.staged).toEqual([])
  expect(afterUnstage.unstaged).toEqual([{ path: 'side.txt', status: 'M' }])

  // 2. Also touch shared.txt in main repo -> blocks merge with path-overlap.
  writeFileSync(join(repo, 'shared.txt'), 'v1\nlocal-overlap\n')
  const blockedOverlap = await jobs.merge(turn.id)
  expect(blockedOverlap.ok).toBe(false)
  if (!blockedOverlap.ok) {
    expect(blockedOverlap.blockers.map(b => b.reason)).toContain('path-overlap')
  }

  // Stash ONLY shared.txt (keeping unrelated side.txt in place), then retry merge -> succeeds!
  const afterStash = await jobs.repoGitStash(turn.id, { paths: ['shared.txt'], message: '先收起冲突文件' })
  expect(afterStash.unstaged.map(e => e.path)).toEqual(['side.txt'])
  expect(afterStash.stashes).toHaveLength(1)
  expect(afterStash.stashes[0].ref).toBe('stash@{0}')
  expect(afterStash.stashes[0].message).toContain('先收起冲突文件')

  const merged = await jobs.merge(turn.id)
  expect(merged.ok).toBe(true)
  expect(readFileSync(join(repo, 'shared.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('v1\nai-line\n')
  // Unrelated local work in side.txt was preserved untouched.
  expect(readFileSync(join(repo, 'side.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('side-local-staged\n')

  // Pop a non-conflicting stash cleanly after resetting shared.txt or test stash + pop on an untracked file.
  writeFileSync(join(repo, 'notes.txt'), 'scratch note\n')
  const stashedUntracked = await jobs.repoGitStash(turn.id, { paths: ['notes.txt'], message: '暂存未跟踪笔记' })
  expect(existsSync(join(repo, 'notes.txt'))).toBe(false)
  expect(stashedUntracked.stashes).toHaveLength(2)

  const popped = await jobs.repoGitStashPop(turn.id, 'stash@{0}')
  expect(existsSync(join(repo, 'notes.txt'))).toBe(true)
  expect(readFileSync(join(repo, 'notes.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('scratch note\n')
  expect(popped.stashes).toHaveLength(1)
})

it('handles dual staged/unstaged state, untracked diffs, stage all, unstage all, and rejects unsafe inputs', async () => {
  writeFileSync(join(repo, 'app.txt'), 'line1\n')
  await git(repo, 'add', 'app.txt')
  await git(repo, 'commit', '-qm', 'seed app')
  answer('ok')
  const turn = await settle((await chat('检查', 'plan')).id)

  // Dual MM state + untracked file + binary untracked file.
  writeFileSync(join(repo, 'app.txt'), 'line1\nstaged-part\n')
  await jobs.repoGitStage(turn.id, ['app.txt'])
  writeFileSync(join(repo, 'app.txt'), 'line1\nstaged-part\nunstaged-part\n')
  writeFileSync(join(repo, 'fresh.txt'), 'hello\nworld\n')
  writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3]))

  const status = await jobs.repoGitStatus(turn.id)
  expect(status.staged).toEqual([{ path: 'app.txt', status: 'M' }])
  expect(status.unstaged).toEqual([{ path: 'app.txt', status: 'M' }])
  expect(status.untracked.map(e => e.path).sort()).toEqual(['bin.dat', 'fresh.txt'])

  const stagedDiff = await jobs.repoGitDiff(turn.id, 'app.txt', 'staged')
  const unstagedDiff = await jobs.repoGitDiff(turn.id, 'app.txt', 'unstaged')
  const untrackedDiff = await jobs.repoGitDiff(turn.id, 'fresh.txt', 'untracked')
  expect(stagedDiff.text).toContain('+staged-part')
  expect(stagedDiff.text).not.toContain('unstaged-part')
  expect(unstagedDiff.text).toContain('+unstaged-part')
  expect(untrackedDiff.text).toContain('@@ -0,0 +1,2 @@')
  expect(untrackedDiff.text).toContain('+hello')

  // Security & validation rejections.
  await expect(jobs.repoGitDiff(turn.id, 'bin.dat', 'untracked')).rejects.toThrow('二进制')
  await expect(jobs.repoGitDiff(turn.id, '../outside.txt', 'unstaged')).rejects.toThrow('路径超出允许范围')
  await expect(jobs.repoGitStage(turn.id, ['.git/config'])).rejects.toThrow('路径超出允许范围')
  await expect(jobs.repoGitStashPop(turn.id, 'HEAD~1')).rejects.toThrow('无效的储藏引用')
  await expect(jobs.repoGitStashPop(turn.id, 'stash@{9}')).rejects.toThrow('找不到指定的储藏记录')

  // Stage all, then unstage all.
  const allStaged = await jobs.repoGitStage(turn.id)
  expect(allStaged.unstaged).toEqual([])
  expect(allStaged.untracked).toEqual([])
  expect(allStaged.staged.map(e => e.path).sort()).toEqual(['app.txt', 'bin.dat', 'fresh.txt'])

  const allUnstaged = await jobs.repoGitUnstage(turn.id)
  expect(allUnstaged.staged).toEqual([])
  expect(allUnstaged.unstaged).toEqual([{ path: 'app.txt', status: 'M' }])
  expect(allUnstaged.untracked.map(e => e.path).sort()).toEqual(['bin.dat', 'fresh.txt'])

  // Deleted conversation cannot access repoGit APIs.
  await jobs.deleteConversation(turn.id)
  await expect(jobs.repoGitStatus(turn.id)).rejects.toThrow('找不到这轮对话')
})

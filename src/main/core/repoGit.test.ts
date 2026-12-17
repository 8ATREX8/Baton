import { describe, expect, it } from 'vitest'
import { REPO_GIT_ENTRY_LIMIT } from '../../shared/repoGit'
import { normalizeRepoPaths, normalizeRepoRelativePath, parseRepoPorcelain, parseStashList } from './repoGit'

describe('repoGit parsers and path guards', () => {
  it('separates staged, unstaged, dual-modified, renamed, untracked and unmerged entries cleanly', () => {
    const raw = [
      'MM src/dual.ts',
      'M  src/staged.ts',
      ' M src/unstaged.ts',
      'A  src/new.ts',
      'R  src/renamed.ts',
      'src/original.ts',
      '?? notes/todo.md',
      'UU src/conflict.ts',
      '!! ignored.log'
    ].join('\0') + '\0'

    const parsed = parseRepoPorcelain(raw)
    expect(parsed.truncated).toBe(false)
    expect(parsed.staged).toEqual([
      { path: 'src/dual.ts', status: 'M' },
      { path: 'src/staged.ts', status: 'M' },
      { path: 'src/new.ts', status: 'A' },
      { path: 'src/renamed.ts', originalPath: 'src/original.ts', status: 'R' }
    ])
    expect(parsed.unstaged).toEqual([
      { path: 'src/dual.ts', status: 'M' },
      { path: 'src/unstaged.ts', status: 'M' }
    ])
    expect(parsed.untracked).toEqual([{ path: 'notes/todo.md', status: '?' }])
    expect(parsed.unmerged).toEqual([{ path: 'src/conflict.ts', status: 'U' }])
  })

  it('truncates cleanly at REPO_GIT_ENTRY_LIMIT', () => {
    const rows = Array.from({ length: REPO_GIT_ENTRY_LIMIT + 10 }, (_, i) => `?? file-${i}.txt`).join('\0') + '\0'
    const parsed = parseRepoPorcelain(rows)
    expect(parsed.truncated).toBe(true)
    expect(parsed.untracked).toHaveLength(REPO_GIT_ENTRY_LIMIT)
  })

  it('parses NUL-delimited stash list entries', () => {
    const raw = [
      'stash@{0}', 'On main: Baton 暂存工作区改动', '2026-11-30T19:00:00+11:00',
      '\nstash@{1}', 'WIP on main: 临时排查', '2026-11-29T10:00:00+11:00', ''
    ].join('\0')
    expect(parseStashList(raw)).toEqual([
      { ref: 'stash@{0}', message: 'On main: Baton 暂存工作区改动', createdAt: '2026-11-30T19:00:00+11:00' },
      { ref: 'stash@{1}', message: 'WIP on main: 临时排查', createdAt: '2026-11-29T10:00:00+11:00' }
    ])
  })

  it('normalizes safe relative paths and rejects escapes, .git, absolute paths, and oversized batches', () => {
    expect(normalizeRepoRelativePath('src\\a\\b.ts')).toBe('src/a/b.ts')
    expect(normalizeRepoRelativePath('.gitignore')).toBe('.gitignore')
    expect(normalizeRepoPaths(['a.ts', 'a.ts', 'dir\\b.ts'])).toEqual(['a.ts', 'dir/b.ts'])

    for (const bad of ['', '/etc/passwd', 'C:/repo/a.ts', '../outside.ts', 'src/../secret.ts', '.git/config', 'a\nb.ts', 'con.txt']) {
      expect(() => normalizeRepoRelativePath(bad)).toThrow()
    }
    expect(() => normalizeRepoPaths([])).toThrow('至少选择')
    expect(() => normalizeRepoPaths(Array.from({ length: 201 }, (_, i) => `f${i}.ts`))).toThrow('最多操作')
  })
})

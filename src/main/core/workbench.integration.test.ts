import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WORKBENCH_ENTRY_LIMIT } from '../../shared/workbench'
import { listWorkbenchChanges, listWorkbenchFiles, readWorkbenchFile, readWorkbenchPatch } from './workbench'

// The setup and every case run real Git commands against a fresh repository; slow on Windows under a parallel run.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const exec = promisify(execFile)
const git = async (cwd: string, ...args: string[]) => (await exec('git',
  ['-c', 'user.name=Baton', '-c', 'user.email=baton@local', ...args], { cwd, windowsHide: true })).stdout.trim()
let scratch: string, repo: string, base: string

beforeEach(async () => {
  await mkdir(resolve('.tmp-test'), { recursive: true })
  scratch = await mkdtemp(resolve('.tmp-test', 'workbench-'))
  repo = join(scratch, 'repo')
  await mkdir(repo)
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'core.autocrlf', 'false')
  await mkdir(join(repo, 'docs'))
  await Promise.all([
    writeFile(join(repo, 'docs', 'read me.md'), '# base\nunchanged\n'),
    writeFile(join(repo, 'before.txt'), 'rename me\n'),
    writeFile(join(repo, 'obsolete.txt'), 'old\n'),
    writeFile(join(repo, '.gitignore'), '*.temporary\n')
  ])
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-m', 'base')
  base = await git(repo, 'rev-parse', 'HEAD')
})

afterEach(async () => { await rm(scratch, { recursive: true, force: true, maxRetries: 3 }) })

it('shows staged, unstaged, deleted, renamed and untracked files against a fixed base without changing the index', async () => {
  const source = { root: repo, base }
  await git(repo, 'mv', 'before.txt', '新的 name.txt')
  await writeFile(join(repo, 'docs', 'read me.md'), '# staged\nunchanged\n')
  await git(repo, 'add', 'docs/read me.md')
  await writeFile(join(repo, 'docs', 'read me.md'), '# live\nunchanged\nthird\n')
  await rm(join(repo, 'obsolete.txt'))
  await writeFile(join(repo, 'new [1].txt'), 'first\n最后一行')
  await writeFile(join(repo, 'ignore.temporary'), 'ignored')
  const index = join(repo, '.git', 'index')
  const beforeIndex = await readFile(index)
  const changes = await listWorkbenchChanges(source)
  expect(changes.truncated).toBe(false)
  expect(changes.files).toHaveLength(4)
  expect(changes.files).toEqual(expect.arrayContaining([
    { path: 'docs/read me.md', status: 'M', additions: 2, deletions: 1 },
    { path: 'obsolete.txt', status: 'D', additions: 0, deletions: 1 },
    { path: '新的 name.txt', status: 'R', additions: 0, deletions: 0 },
    { path: 'new [1].txt', status: 'A' }
  ]))
  const live = await readWorkbenchPatch(source, 'docs/read me.md')
  expect(live.text).toContain('@@ -1,2 +1,3 @@')
  expect(live.text).toContain('-# base\n+# live')
  expect(live.text).not.toContain('# staged')
  expect((await readWorkbenchPatch(source, 'obsolete.txt')).text).toContain('-old')
  expect((await readWorkbenchPatch(source, '新的 name.txt')).text).toContain('rename from before.txt\nrename to 新的 name.txt')
  expect((await readWorkbenchPatch(source, 'new [1].txt')).text).toContain('@@ -0,0 +1,2 @@\n+first\n+最后一行\n\\ No newline at end of file')
  expect(await readFile(index)).toEqual(beforeIndex)

  await git(repo, 'rm', 'obsolete.txt')
  await writeFile(join(repo, 'obsolete.txt'), 'back again\n')
  expect((await listWorkbenchChanges(source)).files).toContainEqual({ path: 'obsolete.txt', status: 'M', deletions: 1 })
  const replaced = await readWorkbenchPatch(source, 'obsolete.txt')
  expect(replaced.text).toContain('-old')
  expect(replaced.text).toContain('+back again')
})

it('keeps live worktrees and archived file/diff views independent for the same path', async () => {
  const peer = join(scratch, 'peer worktree')
  await git(repo, 'worktree', 'add', '-b', 'peer', peer, base)
  const file = 'docs/read me.md'
  await writeFile(join(peer, file), '# peer task\n')
  await writeFile(join(repo, file), '# first result\n')
  await git(repo, 'commit', '-am', 'first task')
  const snapshot = { root: repo, base, revision: await git(repo, 'rev-parse', 'HEAD') }
  await writeFile(join(repo, file), '# newer task\n')
  await git(repo, 'commit', '-am', 'later task')
  const viewA = await readWorkbenchFile({ root: peer, base }, file)
  expect(viewA.text).toBe('# peer task\n')
  expect((await readWorkbenchPatch({ root: peer, base }, file)).text).toContain('+# peer task')
  expect((await listWorkbenchFiles(snapshot)).entries[0]).toEqual({ name: 'docs', path: 'docs', kind: 'directory' })
  expect((await listWorkbenchFiles(snapshot, 'docs')).entries).toEqual([{ name: 'read me.md', path: file, kind: 'file' }])
  expect((await readWorkbenchFile(snapshot, file)).text).toBe('# first result\n')
  expect((await readWorkbenchPatch(snapshot, file)).text).toContain('-# base\n-unchanged\n+# first result')
  expect((await listWorkbenchChanges(snapshot)).files).toEqual([{ path: file, status: 'M', additions: 1, deletions: 2 }])
  expect((await readWorkbenchFile({ root: repo, base }, file)).text).toBe('# newer task\n')
  expect((await listWorkbenchChanges({ root: repo, base: 'HEAD' })).files).toEqual([])
})

it('rejects absolute, parent, reserved and linked paths and hides Git metadata from the file tree', async () => {
  const outside = join(scratch, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'private.txt'), 'outside')
  await symlink(outside, join(repo, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const live = { root: repo, base }
  const archived = { ...live, revision: base }
  for (const path of ['../outside/private.txt', join(outside, 'private.txt'), '.git/config', 'docs/../private.txt', 'NUL', 'C:drive']) {
    await expect(readWorkbenchFile(live, path)).rejects.toThrow()
    await expect(readWorkbenchPatch(archived, path)).rejects.toThrow()
  }
  await expect(listWorkbenchFiles(live, 'linked')).rejects.toThrow()
  await expect(listWorkbenchFiles({ root: join(repo, 'linked'), base })).rejects.toThrow()
  await expect(readWorkbenchFile(live, 'linked/private.txt')).rejects.toThrow()
  await expect(readWorkbenchPatch(live, 'linked/private.txt')).rejects.toThrow()
  expect((await listWorkbenchChanges(live)).files.filter(f => f.path.startsWith('linked'))).toEqual([])
  for (const source of [live, archived]) {
    const names = (await listWorkbenchFiles(source)).entries.map(entry => entry.name)
    expect(names).not.toContain('.git')
    expect(names).not.toContain('linked')
    expect(names).toContain('docs')
  }
})

it('resolves an older project selected inside its repo and never searches upwards for a missing task checkout', async () => {
  const nested = { root: join(repo, 'docs'), base, repositoryPath: true as const }
  await writeFile(join(repo, 'project.txt'), 'above selection\n')
  expect((await listWorkbenchFiles(nested)).entries).toContainEqual({ name: 'project.txt', path: 'project.txt', kind: 'file' })
  expect((await readWorkbenchFile(nested, 'project.txt')).text).toBe('above selection\n')
  expect((await readWorkbenchPatch(nested, 'project.txt')).text).toContain('+above selection')
  await expect(listWorkbenchFiles({ root: nested.root, base })).rejects.toThrow('工作区已不可用')
  await expect(listWorkbenchChanges({ root: nested.root, base })).rejects.toThrow('工作区已不可用')
})

it('bounds live and historical previews and patches and identifies binary files', async () => {
  const source = { root: repo, base }
  const large = '行\n'.repeat(80_000)
  await writeFile(join(repo, 'large.txt'), large)
  await writeFile(join(repo, 'image.bin'), Buffer.from([0, 1, 2]))
  const partial = await readWorkbenchPatch(source, 'large.txt')
  expect(partial.truncated).toBe(true)
  expect(partial.text).toContain('@@ -0,0 +1,65536 @@\n+行')
  expect((await readWorkbenchPatch(source, 'image.bin')).text).toContain('二进制')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-m', 'large and binary')
  const snapshot = { ...source, revision: await git(repo, 'rev-parse', 'HEAD') }
  for (const view of [source, snapshot]) {
    const preview = await readWorkbenchFile(view, 'large.txt')
    expect(preview.truncated).toBe(true)
    expect(preview.text).toMatch(/^(行\n)+$/)
    expect(Buffer.byteLength(preview.text)).toBeLessThan(large.length * 2)
    const patch = await readWorkbenchPatch(view, 'large.txt')
    expect(patch.truncated).toBe(true)
    expect(patch.text).toContain('@@ -0,0 +1,80000 @@')
    await expect(readWorkbenchFile(view, 'image.bin')).rejects.toThrow('二进制')
    expect((await listWorkbenchChanges(view)).files).toContainEqual({ path: 'image.bin', status: 'A' })
  }
})

it('caps both a large directory and its change list and reports that more files exist', async () => {
  const many = join(repo, 'many')
  await mkdir(many)
  for (let offset = 0; offset < WORKBENCH_ENTRY_LIMIT + 1; offset += 40) {
    const batch = Math.min(40, WORKBENCH_ENTRY_LIMIT + 1 - offset)
    await Promise.all(Array.from({ length: batch }, (_, i) => writeFile(join(many, String(i + offset)), 'new\n')))
  }
  const view = { root: repo, base }
  const listing = await listWorkbenchFiles(view, 'many')
  expect(listing.truncated).toBe(true)
  expect(listing.entries).toHaveLength(WORKBENCH_ENTRY_LIMIT)
  await git(repo, 'add', 'many')
  const changed = await listWorkbenchChanges(view)
  expect(changed.truncated).toBe(true)
  expect(changed.files).toHaveLength(WORKBENCH_ENTRY_LIMIT)
})

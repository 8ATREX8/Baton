// Workbench inline edit (workbenchWrite) and single-file diff revert (workbenchRevertFile) on real Git worktrees.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { astra, git, jobs, repo, script, settle } from './jobManager.integration.kit'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { JobInfo } from '../shared/types'

const chat = (prompt: string, permissionMode: JobInfo['permissionMode'] = 'auto') =>
  jobs.run({ repoPath: repo, mode: 'manual', manual: astra, manualChat: true, prompt, permissionMode })
const answer = (text: string) => { script.execEvent = () => ({ kind: 'text', text }) }

it('writes safely to project files and rejects escapes, .git, binary bytes, oversized payloads and missing files', async () => {
  writeFileSync(join(repo, 'app.txt'), 'original\n')
  await git(repo, 'add', 'app.txt')
  await git(repo, 'commit', '-qm', 'add app')
  answer('只读回答')
  const turn = await settle((await chat('看一眼', 'plan')).id)
  const project = { jobId: turn.id, target: 'project' as const }

  const saved = await jobs.workbenchWrite(project, 'app.txt', 'edited from workbench\n')
  expect(saved).toEqual({ path: 'app.txt', bytes: Buffer.byteLength('edited from workbench\n', 'utf8') })
  expect(readFileSync(join(repo, 'app.txt'), 'utf8')).toBe('edited from workbench\n')

  await expect(jobs.workbenchWrite(project, '../outside.txt', 'x')).rejects.toThrow('路径超出允许范围')
  await expect(jobs.workbenchWrite(project, '.git/config', 'x')).rejects.toThrow('路径超出允许范围')
  await expect(jobs.workbenchWrite(project, 'app.txt', 'a\0b')).rejects.toThrow('二进制')
  await expect(jobs.workbenchWrite(project, 'app.txt', 'x'.repeat(256 * 1024 + 1))).rejects.toThrow('256 KiB')
  await expect(jobs.workbenchWrite(project, 'missing.txt', 'x')).rejects.toThrow()
  // Plan turns cannot write or revert on target: 'job'.
  await expect(jobs.workbenchWrite({ jobId: turn.id, target: 'job' }, 'app.txt', 'x')).rejects.toThrow('计划回合')
  await expect(jobs.workbenchRevertFile(project, 'app.txt')).rejects.toThrow('整轮改动中还原')
})

it('commits inline edits in an isolated review worktree, invalidates stale finalCheck, and publishes the edited text on merge', async () => {
  writeFileSync(join(repo, 'note.txt'), 'base\n')
  await git(repo, 'add', 'note.txt')
  await git(repo, 'commit', '-qm', 'base note')

  script.exec = cwd => {
    writeFileSync(join(cwd, 'note.txt'), 'ai draft\n')
    return true
  }
  answer('已修改 note.txt')
  const turn = await settle((await chat('改 note')).id)
  expect(turn.status).toBe('review')
  const beforeHead = turn.workbench?.head
  const scope = { jobId: turn.id, target: 'job' as const }

  const written = await jobs.workbenchWrite(scope, 'note.txt', 'ai draft + human polish\n')
  expect(written.path).toBe('note.txt')
  expect(written.revision).toBeTruthy()
  expect(written.revision).not.toBe(beforeHead)
  // Main repository stays completely untouched until merge.
  expect(readFileSync(join(repo, 'note.txt'), 'utf8')).toBe('base\n')
  expect((await jobs.workbenchRead(scope, 'note.txt')).text).toBe('ai draft + human polish\n')

  const updated = jobs.list().find(j => j.id === turn.id)!
  expect(updated.workbench?.head).toBe(written.revision)
  expect(updated.finalCheck).toBeUndefined()

  // Merging publishes the inline-edited version cleanly.
  const merged = await jobs.merge(turn.id)
  expect(merged.ok).toBe(true)
  expect(readFileSync(join(repo, 'note.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('ai draft + human polish\n')
  // Once merged, inline edit on target: 'job' is rejected.
  await expect(jobs.workbenchWrite(scope, 'note.txt', 'after merge')).rejects.toThrow('待合并')
})

it('reverts modified, added, deleted and renamed files independently inside an isolated review candidate before merge', async () => {
  writeFileSync(join(repo, 'mod.txt'), 'mod-base\n')
  writeFileSync(join(repo, 'del.txt'), 'del-base\n')
  writeFileSync(join(repo, 'old-name.txt'), 'same-body-for-rename-detection\nline2\nline3\n')
  writeFileSync(join(repo, 'keep.txt'), 'keep-base\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-qm', 'seed four files')

  script.exec = cwd => {
    writeFileSync(join(cwd, 'mod.txt'), 'mod-changed\n')
    writeFileSync(join(cwd, 'added.txt'), 'brand-new\n')
    rmSync(join(cwd, 'del.txt'))
    renameSync(join(cwd, 'old-name.txt'), join(cwd, 'new-name.txt'))
    writeFileSync(join(cwd, 'keep.txt'), 'keep-changed\n')
    return true
  }
  answer('批量改动完成')
  const turn = await settle((await chat('改动五个文件')).id)
  expect(turn.status).toBe('review')
  const scope = { jobId: turn.id, target: 'job' as const }

  // 1. Revert modified file.
  const r1 = await jobs.workbenchRevertFile(scope, 'mod.txt')
  expect(r1).toMatchObject({ path: 'mod.txt', remainingFiles: 4 })
  expect((await jobs.workbenchRead(scope, 'mod.txt')).text).toBe('mod-base\n')
  // Reverting an already-clean file rejects cleanly.
  await expect(jobs.workbenchRevertFile(scope, 'mod.txt')).rejects.toThrow('没有改动')

  // 2. Revert newly added file.
  const r2 = await jobs.workbenchRevertFile(scope, 'added.txt')
  expect(r2).toMatchObject({ path: 'added.txt', remainingFiles: 3 })
  await expect(jobs.workbenchRead(scope, 'added.txt')).rejects.toThrow()

  // 3. Revert deleted file.
  const r3 = await jobs.workbenchRevertFile(scope, 'del.txt')
  expect(r3).toMatchObject({ path: 'del.txt', remainingFiles: 2 })
  expect((await jobs.workbenchRead(scope, 'del.txt')).text).toBe('del-base\n')

  // 4. Revert renamed file (restores old-name.txt and removes new-name.txt).
  const r4 = await jobs.workbenchRevertFile(scope, 'new-name.txt')
  expect(r4).toMatchObject({ path: 'new-name.txt', remainingFiles: 1 })
  expect((await jobs.workbenchRead(scope, 'old-name.txt')).text).toContain('same-body-for-rename-detection')
  await expect(jobs.workbenchRead(scope, 'new-name.txt')).rejects.toThrow()

  // Only keep.txt remains in the candidate diff; merging applies ONLY keep.txt.
  const changes = await jobs.workbenchChanges(scope)
  expect(changes.files.map(f => f.path)).toEqual(['keep.txt'])
  const merged = await jobs.merge(turn.id)
  expect(merged.ok).toBe(true)
  const read = (name: string) => readFileSync(join(repo, name), 'utf8').replace(/\r\n/g, '\n')
  expect(read('keep.txt')).toBe('keep-changed\n')
  expect(read('mod.txt')).toBe('mod-base\n')
  expect(read('del.txt')).toBe('del-base\n')
  expect(existsSync(join(repo, 'added.txt'))).toBe(false)
  expect(existsSync(join(repo, 'old-name.txt'))).toBe(true)
  expect(existsSync(join(repo, 'new-name.txt'))).toBe(false)
})

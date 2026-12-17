import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { LegacyJobStore as JobStore } from '../__fixtures__/legacyStorage'

// Windows readers may share read/write access without FILE_SHARE_DELETE, preventing atomic replacement.
async function withLockedSnapshot(file: string, brief: boolean, check: () => void) {
  const script = `$ErrorActionPreference = 'Stop'
    $handle = [IO.File]::Open($env:BATON_TEST_SNAPSHOT, 'Open', 'Read', 'ReadWrite')
    try {
      [Console]::WriteLine('locked')
      [Console]::Out.Flush()
      [void][Console]::ReadLine()
      if ($env:BATON_TEST_BRIEF -eq 'yes') { Start-Sleep -Milliseconds 180 }
    } finally { $handle.Dispose() }`
  const reader = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, env: { ...process.env, BATON_TEST_SNAPSHOT:file, BATON_TEST_BRIEF:brief ? 'yes' : 'no' }
  })
  const closed = once(reader, 'close')
  try {
    const ready = once(reader.stdout, 'data')
    const [message] = await Promise.race([ready, closed])
    expect(String(message).trim()).toBe('locked')
    if (brief) reader.stdin.write('release after delay\n')
    check()
  } finally {
    reader.stdin.end()
    await closed
  }
}

it.skipIf(process.platform !== 'win32').each([true, false])(
  'saves atomically or preserves the previous job snapshot under a Windows reader (brief=%s)', async brief => {
    const dir = mkdtempSync(join(tmpdir(), 'baton-save-lock-'))
    try {
      const open = () => new JobStore(dir, () => {}, () => {})
      const store = open()
      store.save()
      const file = join(dir, 'jobs.json')
      const previous = readFileSync(file, 'utf8')
      const job = { id:'example', title:'trial', prompt:'probe', repoPath:'repo', baseBranch:'main', branch:'candidate',
        worktreePath:'tree', mode:'auto' as const, status:'review' as const, subtasks:[], createdAt:1 }
      await withLockedSnapshot(file, brief, () => {
        if (brief) {
          store.add(job, [])
          expect(open().must(job.id).status).toBe('review')
        } else {
          expect(() => store.add(job, [])).toThrow(expect.objectContaining({
            name:'JobStateSaveError', message:expect.stringContaining('jobs.json'),
            cause:expect.objectContaining({syscall:'rename', code:expect.stringMatching(/^(EPERM|EACCES|EBUSY)$/)})
          }))
          expect(readFileSync(file, 'utf8')).toBe(previous)
          expect(store.jobs.has(job.id)).toBe(false)
        }
      })
      expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([])
      if (!brief) {
        store.add(job, [])
        expect(open().must(job.id).status).toBe('review')
      }
    } finally { rmSync(dir, {recursive:true, force:true}) }
  }, 15_000
)

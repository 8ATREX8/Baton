import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { linkDeps, runCheck, unlinkDeps } from './verify'

const exec = promisify(execFile)
let dir: string
beforeEach(async () => {
  const tmp = resolve('.tmp-test')
  await mkdir(tmp, { recursive: true })
  dir = await mkdtemp(join(tmp, 'verify-'))
})
afterEach(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })

it('runs quoted commands in cwd and keeps only the last 4000 characters', async () => {
  await writeFile(join(dir, 'some text.txt'), 'END')
  const command = '"' + process.execPath + '" -e "process.stdout.write(\'x\'.repeat(4500))" && type "some text.txt"'
  expect(await runCheck(dir, command, new AbortController().signal))
    .toEqual({ ok: true, timedOut: false, output: 'x'.repeat(3997) + 'END' })
})

it('includes both streams on a failing exit code', async () => {
  const result = await runCheck(dir, 'echo first & echo second 1>&2 & exit /b 7', new AbortController().signal)
  expect(result).toMatchObject({ ok: false, timedOut: false })
  expect(result.output).toContain('first')
  expect(result.output).toContain('second')
})

it('reports a missing check executable without turning a normal exit 1 into a launch failure',async()=>{
  const signal=new AbortController().signal
  expect(await runCheck(dir,'baton_missing_host_command_xyz --version',signal)).toMatchObject({ok:false,environment:true})
  const status=await runCheck(dir,"echo diagnostic: 'test' is not recognized as an internal or external command 1>&2 & exit /b 1",signal)
  expect(status.ok).toBe(false)
  expect(status.environment).toBeUndefined()
})

it('recognizes a launch error ahead of a long footer without classifying incidental diagnostic text as a launch error',async()=>{
  for (const [line, expected] of [['Error: spawn EPERM',true],['diagnostic: spawn EPERM',false]] as const) {
    const command = '"' + process.execPath + '" -e "console.error(\'' + line + '\');console.error(\'z\'.repeat(5000));process.exitCode=1"'
    const result = await runCheck(dir,command,new AbortController().signal)
    expect(result.ok).toBe(false)
    expect(!!result.environment).toBe(expected)
  }
})

it.each(['timeout', 'abort', 'abort after shell exit'])('kills the check subprocess on %s', async reason => {
  const abort = new AbortController()
  const sleep = '"' + process.execPath + '" -e "require(\'fs\').writeFileSync(\'child.pid\',String(process.pid));setTimeout(() => {},15000)"'
  const command = reason === 'abort after shell exit' ? 'start "" /b ' + sleep : sleep
  let pid = 0
  try {
    const [result] = await Promise.all([
      runCheck(dir, command, abort.signal, reason === 'timeout' ? 1500 : 10_000),
      vi.waitFor(async () => {
        pid = Number(await readFile(join(dir, 'child.pid'), 'utf8'))
        expect(pid).toBeGreaterThan(0)
      }, { timeout: 3000 }).then(() => { if (reason !== 'timeout') abort.abort() })
    ])
    expect(result).toMatchObject({ ok: false, timedOut: reason === 'timeout' })
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2000 })
  } catch (error) {
    abort.abort()
    if (pid) {
      try { process.kill(pid, 'SIGKILL') } catch { /* Already gone. */ }
    }
    throw error
  }
}, 10_000)

it('skips a pre-aborted check', async () => {
  const result = await runCheck(dir, 'echo ran > marker', AbortSignal.abort())
  expect(result).toEqual({ ok: false, timedOut: false, output: '' })
  await expect(lstat(join(dir, 'marker'))).rejects.toMatchObject({ code: 'ENOENT' })
})

async function setupDeps() {
  const repo = join(dir, 'source')
  const tree = join(dir, 'worktree')
  const target = join(repo, 'node_modules')
  const link = join(tree, 'node_modules')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'keep.txt'), 'keep')
  await exec('git', ['init', '-q', tree])
  await writeFile(join(tree, '.gitignore'), 'node_modules\n')
  return { repo, tree, target, link }
}

it('unlinks only the junction and preserves its target file', async () => {
  const { repo, tree, target, link } = await setupDeps()
  expect(await linkDeps(repo, tree)).toBe(true)
  expect((await lstat(link)).isSymbolicLink()).toBe(true)
  expect(await readFile(join(link, 'keep.txt'), 'utf8')).toBe('keep')
  expect(await linkDeps(repo, tree)).toBe(false)
  await unlinkDeps(tree)
  await unlinkDeps(tree)
  await expect(lstat(link)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(target, 'keep.txt'), 'utf8')).toBe('keep')
})

it('preserves a real worktree node_modules directory', async () => {
  const { repo, tree, link } = await setupDeps()
  await mkdir(link)
  await writeFile(join(link, 'local.txt'), 'local')
  expect(await linkDeps(repo, tree)).toBe(false)
  await unlinkDeps(tree)
  expect(await readFile(join(link, 'local.txt'), 'utf8')).toBe('local')
})

it('skips a missing source and a path that git does not ignore in the worktree', async () => {
  const { repo, tree, link } = await setupDeps()
  expect(await linkDeps(join(dir, 'absent'), tree)).toBe(false)
  await writeFile(join(repo, '.gitignore'), 'node_modules\n')
  await writeFile(join(tree, '.gitignore'), '!node_modules\n')
  expect(await linkDeps(repo, tree)).toBe(false)
  await expect(lstat(link)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('links under the common directory-only rule "node_modules/" and git never stages the junction', async () => {
  const { repo, tree, link } = await setupDeps()
  await writeFile(join(tree, '.gitignore'), 'node_modules/\n')
  expect(await linkDeps(repo, tree)).toBe(true)
  expect((await lstat(link)).isSymbolicLink()).toBe(true)
  await exec('git', ['add', '-A'], { cwd: tree })
  const { stdout } = await exec('git', ['diff', '--cached', '--name-only'], { cwd: tree })
  expect(stdout.split('\n')).not.toContain('node_modules')
  await unlinkDeps(tree)
})

import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { runAgent } from '../src/main/core/agents'
import { commitAll, createWorktree, getDiff, removeWorktree } from '../src/main/core/worktree'

async function main() {
  const [agent, model] = process.argv.slice(2)
  if (agent !== 'claude' && agent !== 'codex') {
    throw new Error('用法：npx tsx scripts/smoke.ts <claude|codex> [model]')
  }
  const tmp = resolve('.tmp-test')
  await mkdir(tmp, { recursive: true })
  const dir = await mkdtemp(join(tmp, 'smoke-'))
  const repo = join(dir, 'repo')
  const git = promisify(execFile)
  try {
    await git('git', ['init', '-b', 'main', repo])
    await git('git', ['-c', 'user.name=Baton', '-c', 'user.email=baton@local',
      'commit', '--allow-empty', '-m', 'Initial commit'], { cwd: repo })
    const info = await createWorktree(repo, 'smoke', join(dir, 'worktrees'))
    const controller = new AbortController()
    const cancel = () => controller.abort()
    process.once('SIGINT', cancel)
    try {
      const { ok } = await runAgent({ agent, model, prompt: '创建 hello.txt，内容为 hi',
        cwd: info.worktreePath, signal: controller.signal, onEvent: event => console.log(JSON.stringify(event)) })
      if (!ok) throw new Error('CLI 执行失败')
      await commitAll(info.worktreePath, 'Create hello.txt')
      console.log(JSON.stringify(await getDiff(repo, info), null, 2))
      const content = await readFile(join(info.worktreePath, 'hello.txt'), 'utf8')
      if (content.replace(/\r?\n$/, '') !== 'hi') throw new Error('hello.txt 内容与预期不符')
    } finally {
      process.removeListener('SIGINT', cancel)
      await removeWorktree(repo, info)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})

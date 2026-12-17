import { execFile, spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, realpath, rename, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import type { FolderCheck, RepoFileIndex } from '../shared/types'

const exec = promisify(execFile)
// Inherited GIT_INDEX_FILE / GIT_DIR etc. must never point Baton's Git calls at another repository.
export const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))

async function isFolder(path: unknown): Promise<boolean> {
  return typeof path === 'string' && !!path && !!(await stat(path).catch(() => undefined))?.isDirectory()
}

/** Read only index entries. Stop the child as soon as the first omitted path is known. */
export async function listRepoFiles(repoPath: string): Promise<RepoFileIndex> {
  const empty = { files: [], truncated: false }
  if (typeof repoPath !== 'string' || !isAbsolute(repoPath)) return empty
  const { root } = await checkFolder(repoPath)
  if (!root) return empty
  return new Promise(resolve => {
    const git = spawn('git', ['--no-optional-locks', 'ls-files', '-z', '--deduplicate'], {
      cwd: root, env: gitEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    })
    const files: string[] = []
    let pending = '', truncated = false
    git.stdout.setEncoding('utf8')
    git.stdout.on('data', (chunk: string) => {
      if (truncated) return
      const paths = (pending + chunk).split('\0')
      pending = paths.pop()!
      for (const path of paths) {
        if (/[\x00-\x1f\x7f]/.test(path)) continue
        if (files.length === 5000) { truncated = true; git.kill(); break }
        files.push(path)
      }
    })
    git.once('error', () => resolve(empty))
    git.once('close', code => resolve(code === 0 || truncated ? { files, truncated } : empty))
  })
}

/** Whether a picked folder can be used as a project as it is. */
export async function checkFolder(path: string): Promise<FolderCheck> {
  if (!(await isFolder(path))) return { exists: false, git: false }
  try {
    const { stdout } = await exec('git', ['rev-parse', '--show-toplevel'], { cwd: path, windowsHide: true, env: gitEnv() })
    return { exists: true, git: true, root: stdout.trim() }
  } catch {
    return { exists: true, git: false }
  }
}

export async function requireRepoRoot(repoPath: string): Promise<string> {
  if (typeof repoPath !== 'string' || !isAbsolute(repoPath)) throw new Error('请选择 Git 项目目录')
  const { root } = await checkFolder(repoPath)
  if (!root) throw new Error('找不到 Git 项目根目录')
  return realpath(root)
}

/** Turn a plain folder into a repository whose first commit holds the files already there. */
export async function initRepository(path: string): Promise<string> {
  if (!(await isFolder(path))) throw new Error('找不到这个文件夹')
  if (await lstat(join(path, '.git')).catch(() => undefined)) throw new Error('这个文件夹里已有 .git，但 Git 无法识别，请先检查它')
  const options = { cwd: path, windowsHide: true, env: gitEnv() }
  try {
    await exec('git', ['init', '-b', 'main'], options)
    await exec('git', ['add', '-A'], options)
    // Models work on copies made from this commit, so it must contain the files that are already here.
    await exec('git', ['-c', 'user.name=Baton', '-c', 'user.email=baton@local', 'commit', '--allow-empty', '--no-verify',
      '--no-gpg-sign', '-m', 'Initial commit'], options)
    return path
  } catch (err) {
    throw new Error('初始化 Git 仓库失败：' + (err instanceof Error ? err.message : String(err)))
  }
}
const deviceName = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/i

export async function createProject(appRoot: string, name: string): Promise<string> {
  if (typeof name !== 'string' || !name.trim() || name.length > 255 ||
      /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name) || deviceName.test(name) ||
      /^\.git$/i.test(name)) {
    throw new Error('请输入有效的项目名称，名称不能是路径、Windows 保留名称或以点、空格结尾')
  }

  const workspace = join(await realpath(appRoot), 'workspace')
  await mkdir(workspace, { recursive: true })
  if (!(await lstat(workspace)).isDirectory() || relative(workspace, await realpath(workspace)) !== '') {
    throw new Error('workspace 必须是 Baton 根目录中的普通文件夹')
  }
  const project = join(workspace, name)
  // A single exclusive mkdir reserves the requested name across concurrent creators.
  try { await mkdir(project) }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('已存在同名的项目、文件或文件夹，请更换名称')
    throw err
  }

  let staging: string | undefined
  try {
    staging = await mkdtemp(join(project, '.baton-init-'))
    // Pin both Git paths while the repository is being created inside another checkout.
    // Inherited GIT_INDEX_FILE / GIT_COMMON_DIR etc. must never refer to the parent.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
    const args = ['--git-dir=' + staging, '--work-tree=' + project]
    const options = { cwd: project, windowsHide: true, env }
    await exec('git', [...args, 'init', '--template=', '-b', 'main'], options)
    await exec('git', [...args, '-c', 'core.hooksPath=' + join(staging, 'hooks'), '-c', 'user.name=Baton',
      '-c', 'user.email=baton@local', 'commit', '--allow-empty', '--no-gpg-sign', '-m', 'Initialize project'], options)
    // Once published as .git, Git should locate each worktree normally (including linked ones).
    try { await exec('git', [...args, 'config', '--local', '--unset-all', 'core.worktree'], options) }
    catch (err) { if ((err as { code?: number }).code !== 5) throw err }
    await rename(staging, join(project, '.git'))
    return project
  } catch (err) {
    // Only remove our temporary metadata. A file added to the project meanwhile is retained.
    if (staging && dirname(staging) === project && relative(staging, await realpath(staging)) === '') {
      await rm(staging, { recursive: true, force: true, maxRetries: 3 })
    }
    await rmdir(project).catch((cleanup: NodeJS.ErrnoException) => {
      if (cleanup.code !== 'ENOTEMPTY' && cleanup.code !== 'EEXIST' && cleanup.code !== 'ENOENT') throw cleanup
    })
    throw new Error('初始化项目失败：' + (err instanceof Error ? err.message : String(err)))
  }
}

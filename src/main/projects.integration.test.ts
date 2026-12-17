import { execFile, execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { checkFolder, createProject, initRepository, listRepoFiles } from './projects'
import { commitAll, createWorktree, mergeWorktree, removeWorktree } from './core/worktree'

// Creating, committing and merging projects starts many real Git processes; slow on Windows under a parallel run.
vi.setConfig({ testTimeout: 30_000 })

const exec = promisify(execFile)
const git = async (dir: string, ...args: string[]) =>
  (await exec('git', ['-C', dir, ...args], { windowsHide: true })).stdout.trim()
let appRoot: string

beforeEach(async () => {
  const scratch = resolve('.tmp-test')
  await mkdir(scratch, { recursive: true })
  appRoot = await mkdtemp(join(scratch, 'project-'))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(appRoot, { recursive: true, force: true, maxRetries: 3 })
})

it('allows Chinese and spaces and creates an independent Git repository under the application', async () => {
  await git(appRoot, 'init', '-b', 'main')
  await writeFile(join(appRoot, '.gitignore'), '/workspace/\n')
  await git(appRoot, 'add', '.gitignore')
  await git(appRoot, '-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'Parent')
  const original = await git(appRoot, 'rev-parse', 'HEAD')
  let project: string
  try {
    vi.stubEnv('GIT_DIR', join(appRoot, '.git'))
    vi.stubEnv('GIT_WORK_TREE', appRoot)
    vi.stubEnv('GIT_INDEX_FILE', join(appRoot, '.git', 'index'))
    project = await createProject(appRoot, '我的 第一个项目')
  } finally { vi.unstubAllEnvs() }
  expect(project).toBe(join(await realpath(appRoot), 'workspace', '我的 第一个项目'))
  expect((await lstat(join(project, '.git'))).isDirectory()).toBe(true)
  expect(relative(project, await realpath(await git(project, 'rev-parse', '--show-toplevel')))).toBe('')
  expect(await git(project, 'branch', '--show-current')).toBe('main')
  expect(await git(project, 'log', '-1', '--format=%an <%ae>')).toBe('Baton <baton@local>')
  expect(await git(project, 'ls-tree', 'HEAD')).toBe('')
  expect(await git(project, 'status', '--porcelain')).toBe('')
  await expect(git(project, 'config', '--local', '--get', 'core.worktree')).rejects.toMatchObject({ code: 1 })
  const moved = join(appRoot, 'workspace', '移动后的项目')
  await rename(project, moved)
  expect(relative(moved, await realpath(await git(moved, 'rev-parse', '--show-toplevel')))).toBe('')
  expect(await git(appRoot, 'rev-parse', 'HEAD')).toBe(original)
  expect(await git(appRoot, 'status', '--porcelain')).toBe('')
})

it('can commit in a Baton worktree and merge independently into the new project', async () => {
  const project = await createProject(appRoot, '新仓库')
  const worktree = await createWorktree(project, 'job-1', join(appRoot, 'attempts'))
  await writeFile(join(worktree.worktreePath, '说明.md'), '已完成')
  expect(await commitAll(worktree.worktreePath, 'Update project')).toBe(true)
  await expect(lstat(join(project, '说明.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  await mergeWorktree(project, worktree)
  expect(await readFile(join(project, '说明.md'), 'utf8')).toBe('已完成')
  await removeWorktree(project, worktree)
  expect(await git(project, 'status', '--porcelain')).toBe('')
})

it('rejects invalid Windows names, directory traversal and absolute paths before writing', async () => {
  for (const name of ['', '   ', '.', '..', '../abc', 'sub\\file', 'C:\\file', 'x:y', 'data*',
    'CON', 'nul.txt', 'COM¹.txt', 'LPT1', 'CONOUT$', 'a.', 'a ', 'a\nb', '.GiT']) {
    await expect(createProject(appRoot, name)).rejects.toThrow('项目名称')
  }
  expect(await readdir(appRoot)).toEqual([])
})

it('reserves names atomically and preserves preexisting files or directories', async () => {
  const results = await Promise.allSettled([createProject(appRoot, '同时创建'), createProject(appRoot, '同时创建')])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  const workspace = join(appRoot, 'workspace')
  await writeFile(join(workspace, 'existing.txt'), 'unchanged')
  await mkdir(join(workspace, 'empty'))
  for (const name of ['existing.txt', 'empty', '同时创建']) await expect(createProject(appRoot, name)).rejects.toThrow('同名')
  expect(await readFile(join(workspace, 'existing.txt'), 'utf8')).toBe('unchanged')
  expect(await readdir(join(workspace, 'empty'))).toEqual([])
})

it('rejects a workspace redirected to another directory', async () => {
  const other = join(appRoot, 'elsewhere')
  await mkdir(other)
  await symlink(other, join(appRoot, 'workspace'), process.platform === 'win32' ? 'junction' : 'dir')
  await expect(createProject(appRoot, 'test')).rejects.toThrow('普通文件夹')
  expect(await readdir(other)).toEqual([])
})

it('turns a plain folder into a repository whose first commit holds its files, and reports parent repositories', async () => {
  const plain = await mkdtemp(join(tmpdir(), 'baton-folder-'))
  try {
    await writeFile(join(plain, '笔记.md'), '已有内容')
    expect(await checkFolder(join(plain, 'missing'))).toEqual({ exists: false, git: false })
    expect(await checkFolder(plain)).toEqual({ exists: true, git: false })
    expect(await initRepository(plain)).toBe(plain)
    const check = await checkFolder(plain)
    expect(check.git).toBe(true)
    expect(relative(await realpath(plain), await realpath(check.root!))).toBe('')
    expect(await git(plain, '-c', 'core.quotepath=false', 'ls-tree', '--name-only', 'HEAD')).toBe('笔记.md')
    expect(await git(plain, 'status', '--porcelain')).toBe('')
    // Models work on copies taken from HEAD, so they see the files that were already there.
    const copy = await createWorktree(plain, 'job-1', plain + '-attempts')
    expect(await readFile(join(copy.worktreePath, '笔记.md'), 'utf8')).toBe('已有内容')
    await removeWorktree(plain, copy)
    await expect(initRepository(plain)).rejects.toThrow('.git')
    // A folder inside another repository works on that whole repository; the check names it.
    const nested = join(plain, 'sub')
    await mkdir(nested)
    expect(relative(await realpath(plain), await realpath((await checkFolder(nested)).root!))).toBe('')
  } finally {
    await rm(plain, { recursive: true, force: true, maxRetries: 3 })
    await rm(plain + '-attempts', { recursive: true, force: true, maxRetries: 3 })
  }
})

it('releases the new project name on Git initialization failure', async () => {
  vi.stubEnv('PATH', appRoot)
  try { await expect(createProject(appRoot, 'retry')).rejects.toThrow('初始化项目失败') }
  finally { vi.unstubAllEnvs() }
  const workspace = join(appRoot, 'workspace')
  expect(await readdir(workspace)).toEqual([])
  expect((await lstat(await createProject(appRoot, 'retry'))).isDirectory()).toBe(true)
})

it('indexes tracked paths from the project root, including from a subfolder, and reports actual overflow', async () => {
  const plain = await mkdtemp(join(tmpdir(), 'baton-mention-index-'))
  try {
    expect(await listRepoFiles(plain)).toEqual({ files: [], truncated: false })
    await git(plain, 'init')
    const sub = join(plain, 'src')
    await mkdir(sub)
    await writeFile(join(plain, '.gitignore'), 'node_modules/\n')
    await mkdir(join(plain, 'node_modules'))
    await writeFile(join(plain, 'node_modules', 'ignored'), 'no')
    await writeFile(join(sub, '有 空格.md'), 'body')
    await git(plain, 'add', '.')
    await writeFile(join(plain, 'untracked'), 'no')
    expect(await listRepoFiles(sub)).toEqual({ files: ['.gitignore', 'src/有 空格.md'], truncated: false })
    const blob = await git(plain, 'rev-parse', ':src/有 空格.md')
    const addIndex = (names: string[]) => execFileSync('git', ['update-index', '--index-info'], {
      cwd: plain, windowsHide: true, input: names.map(name => '100644 ' + blob + '\t' + name + '\n').join('')
    })
    addIndex(Array.from({ length: 4998 }, (_, i) => 'tracked-' + i))
    expect((await listRepoFiles(plain)).truncated).toBe(false)
    addIndex(['one-more'])
    const limited = await listRepoFiles(plain)
    expect(limited.files).toHaveLength(5000)
    expect(limited.truncated).toBe(true)
  } finally { await rm(plain, { recursive: true, force: true, maxRetries: 3 }) }
})

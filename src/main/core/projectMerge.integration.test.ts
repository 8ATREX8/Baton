import { execFileSync, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { MergeBlockReason } from '../../shared/types'
import * as projects from '../projects'
import { mergeIntoProject, planProjectMerge } from './projectMerge'

vi.setConfig({testTimeout:30_000, hookTimeout:30_000})
const fixtureEnv = projects.gitEnv
const first = 'origin/incoming', second = 'origin/second'
let root: string, seed: string, dir: string, repo: string, trace: string

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks','-c','user.name=Fixture','-c','user.email=fixture@local',
    '-c','commit.gpgsign=false',...args], {cwd,env:fixtureEnv(),encoding:'utf8',windowsHide:true,stdio:['pipe','pipe','pipe']}).replace(/\r?\n$/, '')
}

function write(cwd: string, path: string, content: string) {
  mkdirSync(dirname(join(cwd,path)), {recursive:true})
  writeFileSync(join(cwd,path), content)
}

function commit(cwd: string, message: string) {
  git(cwd,'add','-A')
  git(cwd,'commit','-qm',message)
}

function hash(file: string) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function inventory(cwd: string, relative = ''): Record<string,string> {
  const tree: Record<string,string> = {}
  for (const entry of readdirSync(join(cwd,relative), {withFileTypes:true})) {
    if (entry.name === '.git') continue
    const path = relative ? relative + '/' + entry.name : entry.name
    const absolute = join(cwd,path)
    if (entry.isSymbolicLink()) tree[path] = 'link:' + readlinkSync(absolute)
    else if (entry.isDirectory()) { tree[path] = 'directory'; Object.assign(tree,inventory(cwd,path)) }
    else tree[path] = hash(absolute)
  }
  return tree
}

const markers = ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','BISECT_LOG','rebase-merge','rebase-apply']

function snapshot(cwd: string) {
  const gitDir = git(cwd,'rev-parse','--absolute-git-dir')
  return {
    head:git(cwd,'rev-parse','HEAD'), branch:git(cwd,'branch','--show-current'),
    status:git(cwd,'status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none'),
    entries:git(cwd,'ls-files','--stage','-z'), indexBytes:hash(join(gitDir,'index')), files:inventory(cwd),
    operations:Object.fromEntries(markers.map(marker => {
      const path = join(gitDir,marker)
      return [marker, existsSync(path) ? (lstatSync(path).isDirectory() ? inventory(path) : hash(path)) : null]
    }))
  }
}

function tracedCommands(): string[] {
  return readFileSync(trace,'utf8').trimEnd().split(/\r?\n/).map(line => JSON.parse(line) as {event:string; name?:string})
    .filter(event => event.event === 'cmd_name' && event.name).map(event => event.name!)
}

async function request(cwd = repo, base = 'main', revision = first) {
  const sha = git(cwd,'rev-parse',revision)
  const plan = await planProjectMerge(cwd,base,sha)
  return plan.ok ? mergeIntoProject(plan, async () => {}) : plan
}

async function expectBlocked(reason: MergeBlockReason, path?: string, cwd = repo, base = 'main', revision = first) {
  const before = snapshot(cwd)
  const result = await request(cwd,base,revision)
  expect(result).toMatchObject({ok:false,untouched:true,baseBranch:base})
  if (result.ok) throw Error('unexpected successful merge')
  const group = result.blockers.find(blocker => blocker.reason === reason)
  expect(group, JSON.stringify(result)).toBeDefined()
  if (path) expect(group!.items.flatMap(item => [item.path,item.local?.path,item.local?.originalPath,item.relatedPath])).toContain(path)
  expect(snapshot(cwd)).toEqual(before)
  const commands = tracedCommands()
  expect(commands).toContain('rev-parse')
  expect(commands).not.toContain('merge')
  return result
}

beforeAll(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'baton-project-merge-'))
  seed = join(root,'seed')
  mkdirSync(seed)
  git(seed,'init','-q','--template=','-b','main')
  for (const [path,content] of Object.entries({
    '.gitattributes':'* -text\n', '.gitignore':'*.cache\n', 'shared.txt':'base\n', 'local.txt':'original\n',
    'local-delete.txt':'delete me locally\n', 'local-old.txt':'rename me locally\n',
    'crlf.txt':'one\r\ntwo\r\n', '旧 name.ts':'unique candidate rename\n', 'tracked-dir/tracked.txt':'tracked child\n'
  })) write(seed,path,content)
  commit(seed,'common baseline')
  git(seed,'switch','-qc','incoming')
  for (const path of ['shared.txt','added.txt','dir/item.ts','plain-target','Case.txt','linked/item.ts']) write(seed,path,'candidate '+path+'\n')
  renameSync(join(seed,'旧 name.ts'),join(seed,'新 name.ts'))
  rmSync(join(seed,'tracked-dir','tracked.txt'))
  rmdirSync(join(seed,'tracked-dir'))
  write(seed,'tracked-dir','replace tracked directory\n')
  write(seed,'private.cache','candidate content\n')
  git(seed,'add','-f','--','private.cache')
  commit(seed,'first candidate')
  git(seed,'switch','-qc','second','main')
  write(seed,'second-only.txt','another accepted task\n')
  commit(seed,'second candidate')
  git(seed,'switch','-q','main')
})

beforeEach(() => {
  dir = mkdtempSync(join(root,'case-'))
  repo = join(dir,'project')
  git(dir,'clone','-q','--no-hardlinks','--branch','main','--',seed,repo)
  git(repo,'config','core.hooksPath',join(dir,'empty-hooks'))
  trace = join(dir,'git-trace.jsonl')
  // Exercise the actual Git binary and its guards. Only its TRACE2 destination is test-specific.
  vi.spyOn(projects,'gitEnv').mockImplementation(() => ({...fixtureEnv(),GIT_TRACE2_EVENT:trace.replaceAll('\\','/')}))
})

afterEach(() => { vi.restoreAllMocks() })
afterAll(() => {
  if (root && dirname(root) === realpathSync(tmpdir()) && basename(root).startsWith('baton-project-merge-')) {
    rmSync(root,{recursive:true,force:true,maxRetries:5})
  }
})

it('preserves unrelated changes and raw CRLF/ignored file bytes across two successive merges', async () => {
  write(repo,'local.txt','unstaged edit\n')
  rmSync(join(repo,'local-delete.txt'))
  renameSync(join(repo,'local-old.txt'),join(repo,'本地 rename.txt'))
  write(repo,'untracked.txt','not in Git\n')
  write(repo,'ordinary.cache','ignored on disk\n')
  write(repo,'crlf.txt','changed\r\nlines\r\n')

  const before = snapshot(repo)
  const localPaths = ['local.txt','crlf.txt','本地 rename.txt','untracked.txt','ordinary.cache']
  for (const revision of [first,second]) {
    const base = git(repo,'rev-parse','HEAD'), tip = git(repo,'rev-parse',revision)
    const result = await request(repo,'main',revision)
    expect(result,JSON.stringify(result)).toMatchObject({ok:true})
    expect(result.preservedFiles.map(file => file.path).sort()).toEqual(['local.txt','local-delete.txt','local-old.txt','本地 rename.txt','untracked.txt','crlf.txt'].sort())
    expect(git(repo,'rev-parse','HEAD^1')).toBe(base)
    expect(git(repo,'rev-parse','HEAD^2')).toBe(tip)
    const delivered = git(repo,'diff','--no-renames','--name-only','-z','HEAD^1','HEAD')
    expect(delivered).toBe(git(repo,'diff','--no-renames','--name-only','-z','origin/main',tip))
    const after = snapshot(repo)
    expect(after.status).toBe(before.status)
    for (const path of localPaths) expect(after.files[path]).toBe(before.files[path])
    for (const path of ['local-delete.txt','local-old.txt']) expect(after.files[path]).toBeUndefined()
  }
  expect(tracedCommands().filter(name => name === 'merge')).toHaveLength(2)
}, 60_000) // Two successive real merges with independent byte-for-byte snapshots on Windows.

it('does not treat an edit already integrated on the target as an incoming write', async () => {
  write(repo,'shared.txt',git(repo,'show',first + ':shared.txt') + '\n')
  commit(repo,'target independently accepted the same change')
  write(repo,'shared.txt','subsequent local changes must survive\n')
  const bytes = hash(join(repo,'shared.txt'))
  const result = await request()
  expect(result,JSON.stringify(result)).toMatchObject({ok:true,preservedFiles:expect.arrayContaining([expect.objectContaining({path:'shared.txt'})])})
  expect(hash(join(repo,'shared.txt'))).toBe(bytes)
  expect(git(repo,'diff','--name-only','HEAD^1','HEAD').split('\n')).not.toContain('shared.txt')
})

it.each(['modified','added','deleted','renamed','partially staged','intent-to-add'])('blocks unrelated %s index entries without writes', async kind => {
  let path = 'local.txt'
  if (kind === 'deleted') git(repo,'rm','--',path)
  else if (kind === 'renamed') { git(repo,'mv','--',path,'新 local.txt'); path = '新 local.txt' }
  else {
    if (kind === 'added' || kind === 'intent-to-add') path = 'new local.txt'
    write(repo,path,'index content\n')
    git(repo,'add',...(kind === 'intent-to-add' ? ['-N'] : []),'--',path)
    if (kind === 'partially staged') write(repo,path,'different working copy\n')
  }
  await expectBlocked('staged-changes',path)
})

it.each([
  ['unstaged modification','shared.txt'], ['unstaged deletion','shared.txt'], ['untracked addition','added.txt'],
  ['ignored addition','private.cache'], ['rename source','旧 name.ts'], ['rename destination','新 name.ts'],
  ['file parent of incoming entry','dir'], ['directory below incoming file','plain-target/local.txt'],
  ['ignored residual of directory-to-file change','tracked-dir/leftover.cache'], ['case-only alias','CASE.txt']
])('blocks %s without writing the index, checkout or branch', async (kind, path) => {
  if (kind === 'case-only alias') git(repo,'config','core.ignorecase','true')
  if (kind === 'unstaged deletion') rmSync(join(repo,path))
  else write(repo,path,'keep my bytes\r\n')
  await expectBlocked('path-overlap',path)
})

it('refuses a junction or symlink in a touched parent without following it', async () => {
  const external = join(dir,'outside-project')
  write(external,'item.ts','external contents\r\n')
  symlinkSync(external,join(repo,'linked'),process.platform === 'win32' ? 'junction' : 'dir')
  const before = inventory(external)
  await expectBlocked('path-overlap','linked')
  expect(inventory(external)).toEqual(before)
})

it.each(['other branch','detached HEAD'])('blocks a %s without switching the project', async kind => {
  git(repo,'switch',...(kind === 'other branch' ? ['-qc','other'] : ['--detach','-q']))
  const result = await expectBlocked('wrong-branch')
  if (kind === 'other branch') expect(result.currentBranch).toBe('other')
})

it.each(markers)('respects the linked worktree git-path for %s and preserves the operation', async marker => {
  const linked = join(dir,'linked-checkout')
  git(repo,'worktree','add','-q','-b','linked',linked,'main')
  const path = resolve(linked,git(linked,'rev-parse','--git-path',marker))
  if (marker.startsWith('rebase-')) {
    mkdirSync(path)
    write(path,'head-name','refs/heads/linked\n')
  } else writeFileSync(path,git(linked,'rev-parse','HEAD') + '\n')
  await expectBlocked('git-in-progress',undefined,linked,'linked')
  expect(existsSync(path)).toBe(true)
})

it('detects an unmerged index even without MERGE_HEAD', async () => {
  const base = git(repo,'rev-parse','HEAD:shared.txt'), theirs = git(repo,'rev-parse',first + ':shared.txt')
  const indexInfo = ['0 ' + '0'.repeat(base.length) + '\tshared.txt','100644 ' + base + ' 1\tshared.txt',
    '100644 ' + base + ' 2\tshared.txt','100644 ' + theirs + ' 3\tshared.txt',''].join('\n')
  execFileSync('git',['update-index','--index-info'],{cwd:repo,input:indexInfo,env:fixtureEnv(),windowsHide:true})
  await expectBlocked('git-in-progress','shared.txt')
})

it('reports a true three-way conflict without starting a merge or touching local edits', async () => {
  write(repo,'shared.txt','independent target version\n')
  commit(repo,'divergent change')
  write(repo,'local.txt','unrelated working copy\n')
  write(repo,'staged-local.txt','independent staged edit\n')
  git(repo,'add','--','staged-local.txt')
  const result = await expectBlocked('merge-conflict','shared.txt')
  expect(result.blockers.find(group => group.reason === 'staged-changes')?.items).toEqual(expect.arrayContaining([expect.objectContaining({path:'staged-local.txt'})]))
  expect(result.preservedFiles).toEqual(expect.arrayContaining([expect.objectContaining({path:'local.txt',status:'modified'})]))
})

it('revalidates an old plan after staging changes and before persisting merge intent', async () => {
  const plan = await planProjectMerge(repo,'main',git(repo,'rev-parse',first))
  if (!plan.ok) throw Error(JSON.stringify(plan))
  write(repo,'local.txt','staged while the dialog was open\n')
  git(repo,'add','--','local.txt')
  const before = snapshot(repo)
  const journal = vi.fn(async () => {})
  const result = await mergeIntoProject(plan,journal)
  expect(result).toMatchObject({ok:false,untouched:true,blockers:expect.arrayContaining([expect.objectContaining({reason:'staged-changes'})])})
  expect(journal).not.toHaveBeenCalled()
  expect(snapshot(repo)).toEqual(before)
  expect(tracedCommands()).not.toContain('merge')
})

it.each(['--assume-unchanged','--skip-worktree'])('protects a touched file hidden from status by %s', async flag => {
  git(repo,'update-index',flag,'--','shared.txt')
  write(repo,'shared.txt','local bytes that status does not report\r\n')
  expect(git(repo,'status','--porcelain=v1','-z')).toBe('')
  await expectBlocked('path-overlap','shared.txt')
})

it('detects local changes inside a touched submodule gitlink', async () => {
  const origin = join(dir,'submodule-source')
  mkdirSync(origin)
  git(origin,'init','-q','--template=','-b','main')
  write(origin,'child.txt','base\n')
  commit(origin,'submodule baseline')
  git(repo,'-c','protocol.file.allow=always','submodule','add','-q','--',origin,'vendor/sub')
  commit(repo,'superproject baseline with gitlink')
  const nested = join(repo,'vendor','sub')
  const childBase = git(nested,'rev-parse','HEAD')
  git(repo,'switch','-qc','update-gitlink')
  write(nested,'child.txt','candidate version\n')
  commit(nested,'new submodule commit')
  commit(repo,'update gitlink')
  const candidate = git(repo,'rev-parse','HEAD')
  git(repo,'switch','-q','main')
  git(nested,'switch','-q','--detach',childBase)
  write(nested,'child.txt','keep local submodule bytes\r\n')
  await expectBlocked('path-overlap','vendor/sub',repo,'main',candidate)
  expect(git(nested,'rev-parse','HEAD')).toBe(childBase)
})

it('plans from the canonical repository root for old jobs that stored a nested project path', async () => {
  mkdirSync(join(repo,'nested','project'), {recursive:true})
  write(repo,'local.txt','changes outside the nested directory\n')
  const result = await planProjectMerge(join(repo,'nested','project'),'main',git(repo,'rev-parse',first))
  expect(result,JSON.stringify(result)).toMatchObject({ok:true,topLevel:realpathSync(repo),preservedFiles:[{path:'local.txt'}]})
})

it('merges seven changes and an independent task over two unstaged documents', async () => {
  const replay = join(dir,'sample-project')
  mkdirSync(replay)
  git(replay,'init','-q','--template=','-b','replay-main')
  write(replay,'AGENTS.md','Rules\n')
  write(replay,'README.md','Overview\n')
  write(replay,'src/old.ts','export const old = true\n')
  commit(replay,'base')
  const base = git(replay,'rev-parse','HEAD')
  git(replay,'switch','-qc','first-task')
  git(replay,'rm','-q','src/old.ts')
  for (let i = 1; i <= 6; i++) write(replay,'src/module' + i + '.ts','export const value = ' + i + '\n')
  commit(replay,'replace legacy module')
  const reviewed = git(replay,'rev-parse','HEAD')
  git(replay,'switch','-q','replay-main')
  git(replay,'switch','-qc','second-task')
  write(replay,'second-task-only.txt','independent work\n')
  commit(replay,'second independent task')
  const secondRevision = git(replay,'rev-parse','HEAD')
  git(replay,'switch','-q','replay-main')

  const docs = ['AGENTS.md','README.md']
  for (const path of docs) appendFileSync(join(replay,path),'\r\nLocal uncommitted ' + path + ' edits\r\n')
  const hashes = () => docs.map(path => hash(join(replay,path)))
  const original = hashes()
  const status = () => git(replay,'status','--porcelain=v1','-z','--untracked-files=all')
  const before = status()
  expect(before.split('\0').filter(Boolean)).toEqual(docs.map(path => ' M ' + path))
  for (const [revision, count] of [[reviewed,7], [secondRevision,1]] as const) {
    const parent = git(replay,'rev-parse','HEAD')
    const result = await request(replay,'replay-main',revision)
    expect(result,JSON.stringify(result)).toMatchObject({ok:true})
    expect(result.preservedFiles.map(file => file.path)).toEqual(docs)
    expect(git(replay,'rev-parse','HEAD^1')).toBe(parent)
    expect(git(replay,'rev-parse','HEAD^2')).toBe(revision)
    const delivered = git(replay,'diff','--no-renames','--name-only','-z','HEAD^1','HEAD')
    expect(delivered).toBe(git(replay,'diff','--no-renames','--name-only','-z',base,revision))
    expect(delivered.split('\0').filter(Boolean)).toHaveLength(count)
    for (const path of docs) expect(delivered.split('\0')).not.toContain(path)
    expect(hashes()).toEqual(original)
    expect(status()).toBe(before)
  }
  expect(tracedCommands().filter(command => command === 'merge')).toHaveLength(2)
})

it('fails closed on dirty files when Git lacks --write-tree and permits the clean fallback', async () => {
  // Only model the missing capability and version. All status, index, checkout and merge operations use real Git.
  const commands: string[][] = []
  vi.resetModules()
  vi.doMock('node:child_process', async importOriginal => {
    const child = await importOriginal<typeof import('node:child_process')>()
    const realExec = promisify(child.execFile)
    const legacyGit = async (binary: string, args: string[], opts: ExecFileOptionsWithStringEncoding) => {
      commands.push(args)
      if (args.includes('merge-tree') && args.includes('--write-tree')) throw Object.assign(new Error('unknown option write-tree'),{code:129})
      if (args.includes('--version')) return {stdout:'git version 2.37.6\n',stderr:''}
      return realExec(binary,args,opts)
    }
    const execFile = Object.defineProperty(child.execFile.bind(child), promisify.custom, {value:legacyGit})
    return {...child, execFile}
  })
  try {
    const oldGit = await import('./projectMerge')
    const sha = git(repo,'rev-parse',first)
    write(repo,'local.txt','unstaged even on older Git\n')
    const before = snapshot(repo)
    const blocked = await oldGit.planProjectMerge(repo,'main',sha)
    expect(blocked).toMatchObject({ok:false,untouched:true,blockers:expect.arrayContaining([expect.objectContaining({reason:'git-unsupported'})])})
    expect(snapshot(repo)).toEqual(before)
    expect(commands.filter(args => args.includes('merge'))).toHaveLength(0)
    commit(repo,'user saved the local changes')
    const clean = await oldGit.planProjectMerge(repo,'main',sha)
    if (!clean.ok) throw Error(JSON.stringify(clean))
    expect(await oldGit.mergeIntoProject(clean)).toMatchObject({ok:true,preservedFiles:[]})
    expect(git(repo,'rev-parse','HEAD^2')).toBe(sha)
    expect(commands.filter(args => args.includes('merge'))).toHaveLength(1)
  } finally {
    vi.doUnmock('node:child_process')
    vi.resetModules()
  }
})

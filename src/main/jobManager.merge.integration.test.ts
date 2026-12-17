// Project merges: publishing checked commits, blocked and serialized merges.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { JobManager, auto, dir, git, jobs, readyToMerge, repo, script, settings, settle, sub, testState, traceCheckpoints } from './jobManager.integration.kit'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { JobInfo } from '../shared/types'
import * as project from './core/projectMerge'
import { canMerge } from '../shared/jobs'

// These real Git scenarios include multiple processes, recovery and merges on Windows.
vi.setConfig({ testTimeout: 120_000 })

it('publishes only a checked independent commit and resumes the pinned rejected draft after restarting', async () => {
  const trace = traceCheckpoints()
  settings.save({...settings.get(),repos:{[repo]:{checkCommand:'node --version',finalCheckCommand:'node --version',linkNodeModules:false}}})
  script.plan = { summary: 'partial', subtasks: [sub('bad'), sub('child', ['bad']), sub('good'), sub('docs',['good'])] }
  script.review = (_cwd, prompt) => ({ pass: !prompt.includes('bad.txt'), feedback: '保留已写的边界处理' })
  const failed = await settle((await auto()).id)
  const [bad, child, good] = failed.subtasks
  expect([bad.status, child.status, good.status]).toEqual(['failed','blocked','passed'])
  const a = bad.attempts.at(-1)!
  const ref = 'refs/baton/drafts/' + bad.id + '/' + a.n
  expect((await git(repo, 'rev-parse', ref)).trim()).toBe(a.candidateRevision)
  writeFileSync(join(repo, 'good.txt'), 'local')
  await git(repo, 'add', 'good.txt')
  await git(repo, 'commit', '-qm', 'independent edit')
  const before = await git(repo, 'rev-parse', 'HEAD')
  expect(await jobs.merge(failed.id)).toMatchObject({ ok: false, untouched: true, blockers: [{ reason: 'merge-conflict' }] })
  expect(await git(repo, 'rev-parse', 'HEAD')).toBe(before)
  expect(await git(repo, 'status', '--porcelain')).toBe('')
  expect(await git(repo, 'show', ref + ':bad.txt')).toBe('bad')
  await git(repo, 'revert', '--no-edit', 'HEAD')
  const revision = good.attempts.at(-1)!.candidateRevision!
  const receipt = {revision,subtaskKey:good.key,files:[{path:'good.txt',status:'A',additions:1,deletions:0}]}
  expect(await jobs.merge(failed.id)).toMatchObject({ ok:true,job:{status:'failed',partialMerges:[receipt],finalCheck:{status:'passed',revision}} })
  // The remaining merges exercise restart and draft recovery with the original quick-only configuration.
  settings.save({...settings.get(),repos:{[repo]:{checkCommand:'node --version',linkNodeModules:false}}})
  expect(readFileSync(join(repo, 'good.txt'), 'utf8')).toBe('good')
  expect(existsSync(join(repo, 'bad.txt'))).toBe(false)
  const mergedHead = await git(repo,'rev-parse','HEAD')
  expect((await git(repo,'diff','--name-only','HEAD^1','HEAD')).trim()).toBe('good.txt')
  expect(await git(repo,'show',ref + ':bad.txt')).toBe('bad')
  // Crash boundary: Git accepted the specified partial commit just before its receipt was saved.
  failed.mergeIntent = {revision,partialTaskKey:good.key,files:receipt.files as NonNullable<JobInfo['changedFiles']>}
  writeFileSync(join(dir,'data','jobs.json'),JSON.stringify([failed]))
  testState.jobs = new JobManager(join(dir,'data'),settings,()=>{},()=>{})
  // The saved receipt can already match while Git recovery still owns the merge intent.
  await jobs.recovered
  expect(jobs.list()[0]).toMatchObject({status:'failed',partialMerges:[receipt]})
  expect(jobs.list()[0].mergeIntent).toBeUndefined()
  expect(await git(repo,'rev-parse','HEAD')).toBe(mergedHead)
  expect(canMerge(jobs.list()[0])).toBe(true)
  const docs = failed.subtasks[3]
  expect(await jobs.merge(failed.id)).toMatchObject({ok:true,mergedFiles:[{path:'docs.txt'}],job:{status:'failed'}})
  expect(await git(repo,'show',ref + ':bad.txt')).toBe('bad')
  expect((await git(repo,'rev-parse','HEAD^2')).trim()).toBe(docs.attempts.at(-1)!.candidateRevision)
  expect(canMerge(jobs.list()[0])).toBe(false)
  const recovered = jobs.list()[0].subtasks[0].attempts.at(-1)!
  expect(recovered).toMatchObject({candidateRevision:a.candidateRevision,pinned:true,feedback:a.feedback})
  expect(JSON.stringify(recovered.reviews)).toEqual(JSON.stringify(a.reviews))
  const execute = script.exec
  const rerun: string[] = []
  script.exec = async (cwd,model,prompt) => {
    const key = /write (\w+)\.txt/.exec(prompt)![1]
    rerun.push(key)
    if (key === 'bad') {
      expect(await git(cwd,'show',':bad.txt')).toBe('bad')
      expect(prompt).toContain('保留已写的边界处理')
    }
    return execute(cwd,model,prompt)
  }
  script.review = () => ({pass:true,feedback:''})
  await jobs.run({retrySubtask:{jobId:failed.id,subtaskId:bad.id}})
  expect((await settle(failed.id)).status).toBe('review')
  expect(rerun).toEqual(['bad','child'])
  expect(existsSync(join(repo,'bad.txt'))).toBe(false)
  expect(await jobs.merge(failed.id)).toMatchObject({ok:true,job:{status:'merged',partialMerges:[receipt,{subtaskKey:'docs'}]}})
  expect(trace()).toMatchSnapshot()
  expect(readFileSync(join(repo,'bad.txt'),'utf8')).toBe('bad')
  expect(await git(repo, 'for-each-ref', 'refs/baton/drafts')).toBe('')
}, 180_000) // Includes a final-suite checkout, three attempted deliveries and a restart under parallel Git load.

it('keeps a shared parser and the rejected draft off the target even when its settings task passed', async () => {
  settings.save({...settings.get(),repos:{[repo]:{checkCommand:'node --version',linkNodeModules:false}}})
  const original = await git(repo,'rev-parse','HEAD')
  script.plan = {summary:'共享解析',subtasks:[sub('settings'),sub('followup')]}
  const execute = script.exec
  script.exec = (cwd,model,prompt) => {
    writeFileSync(join(cwd,'parser.ts'),prompt.includes('write settings.txt') ? 'settings' : 'followup')
    return execute(cwd,model,prompt)
  }
  script.review = (_cwd,prompt) => ({pass:!prompt.includes('followup.txt'),feedback:'取消勾选后仍误投新品'})
  const failed = await settle((await auto()).id)
  expect(failed.subtasks.map(s=>s.status)).toEqual(['passed','failed'])
  expect(await jobs.merge(failed.id)).toMatchObject({ok:false,untouched:true,summary:expect.stringContaining('拆分交付')})
  expect(await git(repo,'rev-parse','HEAD')).toBe(original)
  const task = failed.subtasks[1], rejected = task.attempts.findLast(a => a.pinned)!
  const ref = 'refs/baton/drafts/'+task.id+'/'+rejected.n
  expect((await git(repo,'rev-parse',ref)).trim()).toBe(rejected.candidateRevision)
  expect(await git(repo,'show',ref+':parser.ts')).toBe('followup')
  await git(repo,'update-ref','-d',ref)
  expect(await jobs.merge(failed.id)).toMatchObject({ok:false,untouched:true,rawDetail:expect.stringContaining('余项草稿')})
  expect(await git(repo,'rev-parse','HEAD')).toBe(original)
})

it('keeps a blocked project merge retryable, with its worktree, branch and draft reference intact', async () => {
  const job = await readyToMerge('x')
  const revision = (await git(repo, 'rev-parse', job.branch)).trim()
  const ref = 'refs/baton/drafts/' + job.subtasks[0].id + '/1'
  job.subtasks[0].attempts[0].pinned = true
  await git(repo, 'update-ref', ref, revision)
  writeFileSync(join(dir, 'data', 'jobs.json'), JSON.stringify([job]))
  testState.jobs = new JobManager(join(dir, 'data'), settings, () => {}, () => {})
  writeFileSync(join(repo, 'README.md'), 'local docs\r\n')
  await git(repo, 'add', 'README.md')
  const before = await git(repo, 'rev-parse', 'HEAD')
  const blocked = await jobs.merge(job.id)
  expect(blocked).toMatchObject({ ok: false, untouched: true, blockers: [
    { reason: 'staged-changes', items: [{ path: 'README.md', local: { staged: true } }] }
  ] })
  expect(jobs.list()[0]).toMatchObject({ status: 'review', worktreePath: job.worktreePath })
  expect(jobs.list()[0].mergeIntent).toBeUndefined()
  expect(existsSync(job.worktreePath)).toBe(true)
  expect(await git(repo, 'rev-parse', ref, job.branch)).toBe(revision + '\n' + revision + '\n')
  expect(await git(repo, 'rev-parse', 'HEAD')).toBe(before)
  await git(repo, 'restore', '--staged', 'README.md')
  const result = await jobs.merge(job.id)
  expect(result).toMatchObject({ ok: true, mergedFiles: [{ path: 'x.txt' }], preservedFiles: [{ path: 'README.md' }] })
  expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('local docs\r\n')
  const mergedHead = await git(repo, 'rev-parse', 'HEAD')
  expect((await git(repo, 'rev-list', '--first-parent', '--merges', '--count', before.trim() + '..HEAD')).trim()).toBe('1')
  expect(await jobs.merge(job.id)).toMatchObject({ ok: true, alreadyMerged: true })
  expect(await git(repo, 'rev-parse', 'HEAD')).toBe(mergedHead)
  expect(await git(repo, 'for-each-ref', ref)).toBe('')
})

it('serializes two project merges even when one legacy record points at a subdirectory', async () => {
  const first = await readyToMerge('first')
  const second = await readyToMerge('second')
  second.repoPath = join(repo, 'nested')
  mkdirSync(second.repoPath)
  delete second.repoRoot
  writeFileSync(join(dir, 'data', 'jobs.json'), JSON.stringify([first, second]))
  testState.jobs = new JobManager(join(dir, 'data'), settings, () => {}, () => {})
  const before = (await git(repo, 'rev-parse', 'HEAD')).trim()
  const results = await Promise.all([jobs.merge(first.id), jobs.merge(second.id)])
  expect(results).toMatchObject([{ ok: true, mergedFiles: [{ path: 'first.txt' }] }, { ok: true, mergedFiles: [{ path: 'second.txt' }] }])
  expect((await git(repo, 'rev-list', '--first-parent', '--merges', '--count', before + '..HEAD')).trim()).toBe('2')
  expect(await git(repo, 'status', '--porcelain')).toBe('')
})

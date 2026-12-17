// Project merge recovery: preflight, crash windows, cleanup and final review.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { JobManager, auto, callsFor, dir, git, jobs, readyToMerge, rendezvous, repo, script, settings, settle, sub, testState, traceCheckpoints } from './jobManager.integration.kit'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { FINAL_REVIEW_SCHEMA } from './core/router'
import * as project from './core/projectMerge'
import * as wt from './core/worktree'
import { JobStore } from './jobs/store'

it('replans before journalling when a new target commit conflicts with the reviewed candidate', async () => {
  const job = await readyToMerge('x')
  const plan = project.planProjectMerge
  const intercept = vi.spyOn(project, 'planProjectMerge').mockImplementationOnce(async (...args) => {
    const result = await plan(...args)
    expect(result.ok).toBe(true)
    writeFileSync(join(repo, 'x.txt'), 'concurrent content')
    await git(repo, 'add', 'x.txt')
    await git(repo, 'commit', '-qm', 'advanced after preview')
    return result
  })
  try {
    const result = await jobs.merge(job.id)
    expect(result).toMatchObject({ ok: false, untouched: true, blockers: [{ reason: 'merge-conflict' }] })
    expect(intercept).toHaveBeenCalled()
    expect(jobs.list()[0].mergeIntent).toBeUndefined()
    expect(readFileSync(join(repo, 'x.txt'), 'utf8')).toBe('concurrent content')
    expect((await git(repo, 'log', '-1', '--format=%s')).trim()).toBe('advanced after preview')
  } finally { intercept.mockRestore() }
})

it('recognizes an external merge during preflight and recovers the true first-parent file list', async () => {
  const job = await readyToMerge('x')
  // The candidate contains x.txt but a prior independent target commit already contains the same content.
  writeFileSync(join(repo, 'x.txt'), 'x')
  await git(repo, 'add', 'x.txt')
  await git(repo, 'commit', '-qm', 'independently delivered x')
  const realPlan = project.planProjectMerge
  let externalHead = ''
  const intercept = vi.spyOn(project, 'planProjectMerge').mockImplementationOnce(async (...args) => {
    const plan = await realPlan(...args)
    await git(repo, 'merge', '--no-ff', '--no-edit', job.branch)
    externalHead = await git(repo, 'rev-parse', 'HEAD')
    return plan
  })
  try {
    expect(await jobs.merge(job.id)).toMatchObject({ ok: true, alreadyMerged: true, mergedFiles: [] })
    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(externalHead)
    expect(existsSync(job.worktreePath)).toBe(false)
  } finally { intercept.mockRestore() }
})

it('removes an unwritten merge intent if a foreign operation starts after the last preflight', async () => {
  const job = await readyToMerge('x')
  const before = await git(repo, 'rev-parse', 'HEAD')
  const merge = project.mergeIntoProject
  const intercept = vi.spyOn(project, 'mergeIntoProject').mockImplementationOnce((plan, journal) =>
    merge(plan, async validated => {
      await journal!(validated)
      writeFileSync(join(repo, '.git', 'CHERRY_PICK_HEAD'), before)
    }))
  try {
    expect(await jobs.merge(job.id)).toMatchObject({ ok: false, untouched: true, blockers: [{ reason: 'git-in-progress' }] })
    expect(readFileSync(join(repo, '.git', 'CHERRY_PICK_HEAD'), 'utf8')).toBe(before)
    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(before)
    expect(jobs.list()[0].mergeIntent).toBeUndefined()
    expect(existsSync(job.worktreePath)).toBe(true)
  } finally { intercept.mockRestore() }
})

it('recovers a successful Git merge after the job store could not save its merged state', async () => {
  const job = await readyToMerge('x')
  writeFileSync(join(repo, 'README.md'), 'mine')
  const file = join(dir, 'data', 'jobs.json')
  const save = JobStore.prototype.save
  const disk = vi.spyOn(JobStore.prototype, 'save').mockImplementation(function(this: JobStore) {
    if (this.jobs.get(job.id)?.status === 'merged') throw new Error('simulated save failure after Git commit')
    save.call(this)
  })
  try {
    expect(await jobs.merge(job.id)).toMatchObject({ ok: true, cleanupWarning: expect.stringContaining('save failure') })
    expect(JSON.parse(readFileSync(file, 'utf8'))[0]).toMatchObject({ status: 'review',
      mergeIntent: { files: [{ path: 'x.txt' }], preservedFiles: [{ path: 'README.md' }] } })
    expect(existsSync(job.worktreePath)).toBe(true)
  } finally { disk.mockRestore() }
  const head = await git(repo, 'rev-parse', 'HEAD')
  testState.jobs = new JobManager(join(dir, 'data'), settings, () => {}, () => {})
  expect(jobs.list()[0]).toMatchObject({ status: 'merged', mergeOutcome: { preservedFiles: [{ path: 'README.md' }] } })
  await vi.waitFor(() => expect(jobs.list()[0].mergeIntent).toBeUndefined(), { timeout: 15000 })
  expect(await jobs.merge(job.id)).toMatchObject({ ok: true, alreadyMerged: true })
  expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(existsSync(job.worktreePath)).toBe(false)
})

it('reports a cleanup warning after the merge and retries cleanup without repeating Git merge', async () => {
  const job = await readyToMerge('x')
  const cleanup = vi.spyOn(wt, 'removeWorktree').mockRejectedValueOnce(new Error('temporary worktree lock'))
  try {
    const result = await jobs.merge(job.id)
    expect(result).toMatchObject({ ok: true, job: { status: 'merged', mergeIntent: { files: [{ path: 'x.txt' }] } },
      cleanupWarning: expect.stringContaining('temporary worktree lock') })
  } finally { cleanup.mockRestore() }
  const head = await git(repo, 'rev-parse', 'HEAD')
  const retry = await jobs.merge(job.id)
  expect(retry).toMatchObject({ ok: true, alreadyMerged: true })
  expect(retry).not.toHaveProperty('cleanupWarning')
  expect(jobs.list()[0].mergeIntent).toBeUndefined()
  expect(await git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(existsSync(job.worktreePath)).toBe(false)
})

it.each(['committed', 'unchanged', 'uncertain'] as const)('reconciles a project merge command error when the result is %s', async outcome => {
  const job = await readyToMerge('x')
  const before = await git(repo, 'rev-parse', 'HEAD')
  const merge = project.mergeIntoProject
  const intercept = vi.spyOn(project, 'mergeIntoProject').mockImplementationOnce(async (plan, journal) => {
    if (outcome === 'committed') {
      const result = await merge(plan, journal)
      expect(result.ok).toBe(true)
    } else {
      await journal!(plan)
      if (outcome === 'uncertain') writeFileSync(join(repo, '.git', 'CHERRY_PICK_HEAD'), plan.revision + '\n')
    }
    throw new Error('lost return from merge')
  })
  try {
    const result = await jobs.merge(job.id)
    if (outcome === 'committed') {
      expect(result).toMatchObject({ ok: true, job: { status: 'merged' } })
      expect(await git(repo, 'rev-parse', 'HEAD')).not.toBe(before)
    } else {
      expect(result).toMatchObject({ ok: false, untouched: false, blockers: [{ reason: 'merge-error' }] })
      expect(await git(repo, 'rev-parse', 'HEAD')).toBe(before)
      expect(jobs.list()[0].status).toBe('review')
      expect(existsSync(job.worktreePath)).toBe(true)
      if (outcome === 'uncertain') {
        expect(result).toMatchObject({ summary: expect.stringContaining('结果待核对') })
        const restarted = new JobManager(join(dir, 'data'), settings, () => {}, () => {})
        expect(await restarted.merge(job.id)).toMatchObject({ ok: false, blockers: [{ reason: 'git-in-progress' }] })
        expect(restarted.list()[0].mergeIntent?.revision).toBeTruthy()
      } else {
        expect(jobs.list()[0].mergeIntent).toBeUndefined()
      }
    }
  } finally { intercept.mockRestore() }
})

it('reconciles the crash window after an integration merge without issuing another model call', async () => {
  settings.save({ ...settings.get(), finalReview: false })
  script.plan = { summary: 'one', subtasks: [sub('x')] }
  const saved = await settle((await auto()).id)
  const task = saved.subtasks[0], a = task.attempts[0]
  Object.assign(saved, { status: 'running', finishedAt: undefined })
  Object.assign(task, { status: 'verifying' })
  Object.assign(a, { phase: 'integrating', result: undefined, finishedAt: undefined })
  writeFileSync(join(dir, 'data', 'jobs.json'), JSON.stringify([saved]))
  const calls = script.calls.length
  testState.jobs = new JobManager(join(dir, 'data'), settings, () => {}, () => {})
  expect(jobs.list()[0]).toMatchObject({ status: 'review', subtasks: [{ status: 'passed', attempts: [{ phase: 'integrated' }] }] })
  await jobs.merge(saved.id)
  expect(script.calls).toHaveLength(calls)
  expect(readFileSync(join(repo, 'x.txt'), 'utf8')).toBe('x')
})

it('cleans up every reviewed draft when the last executor is cancelled and leaves no candidate on the integration branch', async () => {
  const trace = traceCheckpoints()
  script.plan = {summary:'one change', subtasks:[sub('x')]}
  const second = rendezvous()
  const dirs: string[] = []
  script.exec = async cwd => {
    dirs.push(cwd)
    if (dirs.length === 1) writeFileSync(join(cwd, 'x.txt'), 'candidate')
    else await second.ready
    return true
  }
  script.review = () => ({pass:false,feedback:'还缺一个边界条件'})
  const started = await auto()
  try {
    await vi.waitFor(() => expect(dirs).toHaveLength(2), {timeout:20_000})
    expect(readFileSync(join(dirs[1], 'x.txt'), 'utf8')).toBe('candidate')
    jobs.cancel(started.id)
  } finally { second.release() }
  const job = await settle(started.id)
  expect(job.status).toBe('cancelled')
  expect(job.subtasks[0].attempts.map(a => a.result)).toEqual(['failed','cancelled'])
  expect(trace()).toMatchSnapshot()
  expect(await jobs.getDiff(job.id)).toEqual([])
  expect(dirs.some(path => existsSync(path))).toBe(false)
  expect((await git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/baton/')).trim()).toBe(job.branch)
})

it.each(['concerns', 'error', 'cancel'] as const)('keeps the integrated changes mergeable after final review %s', async outcome => {
  script.plan = { summary: 's', subtasks: [sub('x')] }
  script.answer = async o => {
    if (o.schema !== FINAL_REVIEW_SCHEMA) return
    if (outcome === 'cancel') await new Promise<void>(resolve => o.signal.addEventListener('abort', () => resolve(), { once: true }))
    return outcome === 'concerns' ? { ok: true, value: { verdict: 'concerns', summary: '请核对', issues: ['边界条件'] } } :
      { ok: false, error: '模型限额' }
  }
  const started = await auto()
  if (outcome === 'cancel') {
    await vi.waitFor(() => expect(callsFor(FINAL_REVIEW_SCHEMA)).toHaveLength(1), { timeout: 30000 })
    jobs.cancel(started.id)
  }
  const job = await settle(started.id)
  expect(job.status).toBe('review')
  expect(job.finalReview).toMatchObject(outcome === 'concerns' ? { verdict: 'concerns', issues: ['边界条件'] } :
    { verdict: 'error', summary: outcome === 'cancel' ? '已取消终审' : '模型限额' })
  expect(callsFor(FINAL_REVIEW_SCHEMA)).toHaveLength(1)
  expect(await jobs.merge(job.id)).toMatchObject({ ok: true, job: { status: 'merged' } })
})

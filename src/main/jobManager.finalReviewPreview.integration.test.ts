import { auto, git, jobs, rendezvous, repo, script, settings, settle, sub } from './jobManager.integration.kit'
import { FINAL_REVIEW_SCHEMA } from './core/router'
import { expect, it } from 'vitest'

it('exposes the integrated Git candidate during a slow final review without allowing edits or merge', async () => {
  settings.save({ ...settings.get(), finalReview: true, reviewMode: 'off' })
  script.plan = { summary: 'one change', subtasks: [sub('preview')] }
  const entered = rendezvous(), finish = rendezvous()
  script.answer = async opts => {
    if (opts.schema !== FINAL_REVIEW_SCHEMA) return
    entered.release()
    await finish.ready
    return { ok: true, value: { verdict: 'pass', summary: 'completed', issues: [] } }
  }
  const before = await git(repo, 'rev-parse', 'HEAD')
  const { id } = await auto()
  try {
    await entered.ready
    expect(jobs.list().find(job => job.id === id)).toMatchObject({ status: 'running', finalReviewRunning: true })
    const diff = await jobs.getDiff(id)
    expect(diff.map(f => f.path)).toContain('preview.txt')
    await expect(jobs.merge(id)).rejects.toThrow('还在进行中')
    await expect(jobs.workbenchWrite({ jobId: id, target: 'job' }, 'preview.txt', 'do not apply')).rejects.toThrow('只能在待合并')
    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(before)
  } finally { finish.release() }
  const done = await settle(id)
  expect(done.status).toBe('review')
  expect(done.finalReviewRunning).toBeUndefined()
  expect(done.finalReview?.verdict).toBe('pass')
})

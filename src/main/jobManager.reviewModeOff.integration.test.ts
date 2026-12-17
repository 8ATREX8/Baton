// End-to-end integration tests for explicitly saved reviewMode: 'off' (host checks + optional finalReview + merge, 0 subtask AI review calls).
import { auto, callsFor, dir, git, jobs, repo, script, settings, settle, sub, testState, SettingsStore, JobManager } from './jobManager.integration.kit'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { FINAL_REVIEW_SCHEMA, OUTCOME_REVIEW_SCHEMA, REVIEW_SCHEMA } from './core/router'
import { deliveryAcceptance, pendingManualChecks } from '../shared/acceptance'
import { canMerge, isPartialDelivery, partialDeliveryCandidates } from '../shared/jobs'

it('respects reviewMode off, runs host checks without subtask AI review, keeps finalReview, and merges cleanly', async () => {
  const data = join(dir, 'fresh-data')
  mkdirSync(data, { recursive: true })
  testState.settings = new SettingsStore(data)
  expect(settings.get().reviewMode).toBe('cross')
  settings.save({...settings.get(),reviewMode:'off'})
  expect(new SettingsStore(data).get().reviewMode).toBe('off')
  expect(settings.get().finalReview).toBe(true)

  writeFileSync(join(repo, 'host-check.cjs'), [
    "const fs = require('node:fs')",
    "require('node:assert/strict').equal(fs.readFileSync('feature.txt', 'utf8').trim(), 'ready')"
  ].join('\n'))
  await git(repo, 'add', 'host-check.cjs')
  await git(repo, 'commit', '-qm', 'add host check')
  settings.save({
    ...settings.get(),
    repos: { [repo]: { checkCommand: 'node host-check.cjs', linkNodeModules: false } }
  })
  testState.jobs = new JobManager(data, settings, () => {}, () => {})

  script.plan = {
    summary: '明确关闭子任务 AI 验收',
    subtasks: [{
      ...sub('feature', [], 4),
      outcomes: [
        { key: 'auto_check', title: '宿主检查通过', steps: '运行 host-check.cjs', rejectWhen: '检查失败', protocols: [], requiresHostCheck: true },
        { key: 'manual_eye', title: '合入后真机目检', steps: '启动应用目检', rejectWhen: '界面缺失', protocols: [], verifyBy: 'manual' }
      ]
    }]
  }
  script.exec = cwd => {
    writeFileSync(join(cwd, 'feature.txt'), 'ready\n')
    return true
  }

  const job = await settle((await auto()).id)
  expect(job.status).toBe('review')
  expect(job.reviewMode).toBe('off')
  const task = job.subtasks[0]
  expect(task.status).toBe('passed')
  expect(task.attempts).toHaveLength(1)
  expect(task.attempts[0]).toMatchObject({
    phase: 'integrated',
    result: 'passed',
    checkCommand: 'node host-check.cjs'
  })
  expect(task.attempts[0].checkedRevision).toBe(task.attempts[0].candidateRevision)
  expect(task.attempts[0].reviewers).toBeUndefined()
  expect(task.attempts[0].reviews).toBeUndefined()

  // Zero subtask AI review calls, while Stage 3 finalReview still runs.
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
  expect(callsFor(FINAL_REVIEW_SCHEMA)).toHaveLength(1)
  expect(job.finalReview).toMatchObject({ verdict: 'pass', summary: '可合并' })

  // Delivery gates allow merging and still surface verifyBy: 'manual' reminders.
  expect(deliveryAcceptance(job, task)).toBe('passed')
  expect(canMerge(job)).toBe(true)
  expect(pendingManualChecks(job, { passedOnly: true })).toMatchObject([
    { taskKey: 'feature', title: '合入后真机目检', source: 'manual-outcome' }
  ])

  const merged = await jobs.merge(job.id)
  expect(merged.ok).toBe(true)
  expect(readFileSync(join(repo, 'feature.txt'), 'utf8').trim()).toBe('ready')
})

it('still rejects and escalates when host check fails under reviewMode off, and supports partial delivery', async () => {
  writeFileSync(join(repo, 'host-check.cjs'), [
    "const fs = require('node:fs')",
    "if (fs.existsSync('good.txt')) require('node:assert/strict').equal(fs.readFileSync('good.txt', 'utf8').trim(), 'ok')",
    "if (fs.existsSync('bad.txt')) throw new Error('bad assertion')"
  ].join('\n'))
  await git(repo, 'add', 'host-check.cjs')
  await git(repo, 'commit', '-qm', 'add check for escalation and partial delivery')
  settings.save({
    ...settings.get(),
    reviewMode: 'off',
    finalReview: false,
    repos: { [repo]: { checkCommand: 'node host-check.cjs', linkNodeModules: false } }
  })

  script.plan = {
    summary: '失败升级与部分交付',
    subtasks: [
      {
        ...sub('good', [], 2),
        outcomes: [{ key: 'good_ok', title: 'good 通过宿主检查', steps: '运行检查', rejectWhen: '失败', protocols: [], requiresHostCheck: true }]
      },
      {
        ...sub('bad', [], 2),
        outcomes: [{ key: 'bad_ok', title: 'bad 通过宿主检查', steps: '运行检查', rejectWhen: '失败', protocols: [], requiresHostCheck: true }]
      }
    ]
  }
  let goodRuns = 0
  script.exec = (cwd, _model, prompt) => {
    if (prompt.includes('good.txt')) {
      writeFileSync(join(cwd, 'good.txt'), ++goodRuns === 1 ? 'broken\n' : 'ok\n')
      return true
    }
    writeFileSync(join(cwd, 'bad.txt'), 'always-broken\n')
    return true
  }

  const job = await settle((await auto()).id)
  expect(job.status).toBe('failed')
  expect(job.reviewMode).toBe('off')
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)

  const goodTask = job.subtasks.find(s => s.key === 'good')!
  const badTask = job.subtasks.find(s => s.key === 'bad')!
  expect(goodTask.status).toBe('passed')
  expect(goodTask.attempts).toHaveLength(2)
  expect(goodTask.attempts[0]).toMatchObject({ phase: 'rejected', result: 'failed', failureCode: 'check-failed' })
  expect(goodTask.attempts[1]).toMatchObject({ phase: 'integrated', result: 'passed' })
  expect(goodTask.attempts[1].checkedRevision).toBe(goodTask.attempts[1].candidateRevision)
  expect(badTask.status).toBe('failed')

  // Partial delivery publishes only the host-checked passed subtask without requiring AI reviews.
  expect(isPartialDelivery(job)).toBe(true)
  expect(partialDeliveryCandidates(job).map(s => s.key)).toEqual(['good'])
  expect(canMerge(job)).toBe(true)
  const merged = await jobs.merge(job.id)
  expect(merged.ok).toBe(true)
  expect(readFileSync(join(repo, 'good.txt'), 'utf8').trim()).toBe('ok')
})

it('preserves parallel same-file overlap protection when reviewMode is off', async () => {
  const original = 'left original\nkeep\nanother\nline\nright original\n'
  writeFileSync(join(repo, 'parser.txt'), original)
  await git(repo, 'add', 'parser.txt')
  await git(repo, 'commit', '-qm', 'shared parser for reviewMode off')
  settings.save({
    ...settings.get(),
    reviewMode: 'off',
    finalReview: false,
    maxParallel: 2,
    repos: { [repo]: { checkCommand: 'node -e "process.exit(0)"', linkNodeModules: false } }
  })

  const outcome = { key: 'visible', title: '共享文件改动生效', steps: '运行检查', rejectWhen: '改动丢失', protocols: [] }
  script.plan = {
    summary: '并行修改同一文件不同区域',
    subtasks: ['left', 'right'].map(key => ({ ...sub(key), outcomes: [outcome] }))
  }
  let started = 0
  let release!: () => void
  const bothStarted = new Promise<void>(resolve => { release = resolve })
  script.exec = async (cwd, _model, prompt) => {
    const side = prompt.includes('write left.txt') ? 'left' : 'right'
    if (++started === 2) release()
    await bothStarted
    writeFileSync(join(cwd, 'parser.txt'), original.replace(side + ' original', side + ' checked'))
    return true
  }

  const run = await jobs.run({ repoPath: repo, mode: 'auto', strategyId: 'codex-first', prompt: '并行修改同一文件' })
  const done = await settle(run.id)
  expect(done.reviewMode).toBe('off')
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  expect(callsFor(OUTCOME_REVIEW_SCHEMA)).toHaveLength(0)
  expect(done.subtasks.filter(s => s.status === 'passed')).toHaveLength(1)
  const integrated = done.subtasks.find(s => s.status === 'passed')!
  expect(integrated.attempts.at(-1)?.acceptancePaths).toEqual(['parser.txt'])
  const blocked = done.subtasks.find(s => s.status === 'failed')!
  expect(blocked.attempts.at(-1)).toMatchObject({
    failureCode: 'integration-failed',
    pinned: true,
    acceptancePaths: ['parser.txt'],
    feedback: expect.stringContaining('并行交付修改了同一文件')
  })
  // Even though both candidates passed host checks independently, their overlapping file blocks partial/full merge.
  const blockedMerge = await jobs.merge(run.id)
  expect(blockedMerge).toMatchObject({ ok: false, summary: expect.stringContaining('拆分交付') })
  expect(readFileSync(join(repo, 'parser.txt'), 'utf8')).toBe(original)
})

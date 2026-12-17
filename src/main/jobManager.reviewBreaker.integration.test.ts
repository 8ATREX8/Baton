// Re-review scope freeze and consecutive review-rejection circuit breaker.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { auto, callsFor, git, jobs, repo, script, settings, settle, sub } from './jobManager.integration.kit'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { REVIEW_SCHEMA } from './core/router'

it('passes prior review-rejected defect summary and scope-freeze directives on re-review only', async () => {
  script.plan = { summary: '复审范围冻结', subtasks: [sub('freeze')] }
  let executions = 0
  script.exec = cwd => {
    appendFileSync(join(cwd, 'freeze.txt'), `round-${++executions}\n`)
    return true
  }
  let reviewRound = 0
  script.review = () => {
    if (++reviewRound === 1) return { pass: false, feedback: '缺少空输入保护与错误码处理' }
    return { pass: true, feedback: '' }
  }

  const job = await settle((await auto()).id)
  expect(job.status).toBe('review')
  const reviewCalls = callsFor(REVIEW_SCHEMA)
  expect(reviewCalls).toHaveLength(2)

  // First review has tiered blocking vs non-blocking rubric, without re-review scope freeze.
  expect(reviewCalls[0].prompt).toContain('评审分级红线（阻塞缺陷 vs 非阻塞改进）')
  expect(reviewCalls[0].prompt).toContain('不得退回（写入 followUps 供后续跟进')
  expect(reviewCalls[0].prompt).not.toContain('本轮为复审')
  expect(reviewCalls[0].prompt).not.toContain('复审范围冻结要求')

  // Second review explicitly marks re-review, attaches round-1 defect summary, and freezes scope.
  expect(reviewCalls[1].prompt).toContain('本轮为复审（第 2 次尝试，此前已因评审退回 1 次）')
  expect(reviewCalls[1].prompt).toContain('上一轮（第 1 次尝试）退回的阻塞缺陷摘要')
  expect(reviewCalls[1].prompt).toContain('缺少空输入保护与错误码处理')
  expect(reviewCalls[1].prompt).toContain('复审范围冻结要求')
  expect(reviewCalls[1].prompt).toContain('禁止在复审轮不断追加全新的边缘兼容或重构要求')
})

it('trips the circuit breaker after 3 consecutive review rejections, preserves the host-checked pinned draft, and allows manual retry', async () => {
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: 'node --version', linkNodeModules: false } } })
  // balanced easy ladder has 4 rungs + 1 auto self-retry = 5 rounds without circuit breaker.
  script.plan = { summary: '三轮熔断', subtasks: [sub('breaker')] }
  let executions = 0
  script.exec = cwd => {
    appendFileSync(join(cwd, 'breaker.txt'), `draft-${++executions}\n`)
    return true
  }
  const reasons = ['缺少参数校验', '边界条件未处理', '错误码格式不对']
  let reviewRound = 0
  script.review = () => ({ pass: false, feedback: reasons[reviewRound++] ?? '仍未通过' })

  const failed = await settle((await auto()).id)
  expect(failed.status).toBe('failed')
  const task = failed.subtasks[0]
  expect(task.status).toBe('failed')
  expect(task.ladder.length).toBeGreaterThanOrEqual(4)
  // Stopped at 3 consecutive review rejections instead of burning rungs 4 and 5.
  expect(task.attempts).toHaveLength(3)
  expect(executions).toBe(3)
  expect(task.attempts.every(a => a.failureCode === 'review-rejected')).toBe(true)

  const latest = task.attempts[2]
  expect(latest.pinned).toBe(true)
  expect(latest.checkedRevision).toBe(latest.candidateRevision)
  const pin = `refs/baton/drafts/${task.id}/${latest.n}`
  expect((await git(repo, 'rev-parse', '--verify', pin)).trim()).toBe(latest.candidateRevision)
  expect(await git(repo, 'show', pin + ':breaker.txt')).toBe('draft-1\ndraft-2\ndraft-3\n')

  expect(task.stopReason).toContain('连续 3 轮复审未收敛，已保留最新草稿供你审阅决定')
  expect(task.stopReason).toContain('已通过宿主检查')
  for (const r of reasons) expect(task.stopReason).toContain(r)

  // Manual retry after circuit breaker resumes from the pinned draft and succeeds cleanly.
  script.review = () => ({ pass: true, feedback: '' })
  await jobs.run({ retrySubtask: { jobId: failed.id, subtaskId: task.id } })
  const recovered = await settle(failed.id)
  expect(recovered.status).toBe('review')
  expect(recovered.subtasks[0].attempts).toHaveLength(4)
  expect(recovered.subtasks[0].attempts[3].result).toBe('passed')
  expect(await git(repo, 'show', recovered.branch + ':breaker.txt')).toBe('draft-1\ndraft-2\ndraft-3\ndraft-4\n')
})

it('trips the circuit breaker after 2 same-tier identical review rejections without escalating to higher tiers', async () => {
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: 'node --version', linkNodeModules: false } } })
  // codex-first easy ladder starts with two rank-1 rungs (codex cheap + claude cheap), followed by rank-3 and rank-5.
  script.plan = { summary: '同档位重复理由熔断', subtasks: [sub('same')] }
  let executions = 0
  script.exec = cwd => {
    appendFileSync(join(cwd, 'same.txt'), `try-${++executions}\n`)
    return true
  }
  let reviewRound = 0
  script.review = () => ({
    pass: false,
    feedback: ++reviewRound === 1 ? '缺少输入校验！' : '  缺少输入校验。 '
  })

  const started = await jobs.run({ repoPath: repo, prompt: 'same reason breaker', mode: 'auto', strategyId: 'codex-first' })
  const failed = await settle(started.id)
  expect(failed.status).toBe('failed')
  const task = failed.subtasks[0]
  expect(task.ladder.length).toBeGreaterThanOrEqual(4)
  expect(task.attempts).toHaveLength(2)
  expect(executions).toBe(2)

  const latest = task.attempts[1]
  expect(latest.pinned).toBe(true)
  expect(latest.checkedRevision).toBe(latest.candidateRevision)
  const pin = `refs/baton/drafts/${task.id}/${latest.n}`
  expect((await git(repo, 'rev-parse', '--verify', pin)).trim()).toBe(latest.candidateRevision)
  expect(task.stopReason).toContain('连续 2 轮复审未收敛，已保留最新草稿供你审阅决定')
  expect(task.stopReason).toContain('同档位连续返回相同退回理由')
})

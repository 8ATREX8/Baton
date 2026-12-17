import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { auto, git, jobs, reopenManager, repo, script, settings, settle, sub } from './jobManager.integration.kit'

const modes = ['one', 'parallel', 'dependent', 'contention'] as const
const fixtures = {
  one: [sub('left')],
  parallel: [sub('left'), sub('right')],
  dependent: [sub('left'), sub('right', ['left'])],
  contention: [sub('left'), sub('right')]
}
const reference = process.env.BATON_DISPATCH_AUDIT_REPLAY === 'reference'

it.each(modes)('keeps Git delivery, checks and final review intact with the same fixed evidence (%s)', async mode => {
  writeFileSync(join(repo, 'audit-check.cjs'), [
    "const fs = require('node:fs')",
    "const files = ['left', 'right'].filter(key => fs.existsSync(key + '.txt'))",
    "if (!files.length || files.some(key => fs.readFileSync(key + '.txt', 'utf8') !== key)) process.exit(1)"
  ].join('\n'))
  await git(repo, 'add', 'audit-check.cjs')
  await git(repo, 'commit', '-qm', 'add dispatch check fixture')
  settings.save({ ...settings.get(), finalReview: true, reviewMode: 'cross',
    maxParallel: 2, repos: { [repo]: { checkCommand: 'node audit-check.cjs', linkNodeModules: false } } })
  reopenManager('SQLite')
  script.plan = { summary: 'fixture', subtasks: fixtures[mode].map(task =>
    ({ ...task, writePaths: mode === 'contention' ? ['.'] : [task.key + '.txt'] })) }
  const before = await git(repo, 'rev-parse', 'HEAD')
  const started = performance.now()
  const { id } = await auto()
  const done = await settle(id)
  const elapsed = Math.round(performance.now() - started)
  expect(done.status).toBe('review')
  expect(done.finalReview?.verdict).toBe('pass')
  for (const task of done.subtasks) {
    expect(task.status).toBe('passed')
    expect(task.attempts).toHaveLength(1)
    expect(task.attempts[0].checkedRevision).toBeTruthy()
    expect(task.attempts[0].checkedRevision).toBe(task.attempts[0].candidateRevision)
    expect(task.attempts[0].reviews?.length).toBeGreaterThan(0)
    expect(task.attempts[0].reviews?.every(review => review.pass)).toBe(true)
    expect(readFileSync(join(done.worktreePath, task.key + '.txt'), 'utf8')).toBe(task.key)
  }
  expect(script.calls.filter(c => c === 'plan')).toHaveLength(1)
  expect(script.calls.filter(c => c.startsWith('exec:'))).toHaveLength(fixtures[mode].length)
  expect(await git(repo, 'rev-parse', 'HEAD')).toBe(before)
  expect(await git(repo, 'status', '--porcelain')).toBe('')
  const report = readFileSync(jobs.writeRunReport(id), 'utf8')
  if (!reference) {
    expect(report).toContain('派单体检 · 当前保存的计划')
    expect(report).toContain('最长声明依赖链 ' + (mode === 'dependent' ? 2 : 1) + ' 项')
    expect(report).toContain('无前后依赖但声明写入范围重叠：' + (mode === 'contention' ? '#1 / #2' : '无'))
    if (mode === 'dependent') expect(report).toMatch(/#2 · 前置依赖 \d+ ms/)
    if (mode === 'contention') expect(report).toMatch(/#(?:1|2) · 派单槽位 \d+ ms/)
  }
  if (process.env.BATON_DISPATCH_AUDIT_REPLAY) {
    console.info('DISPATCH_AUDIT_REPLAY', JSON.stringify({ mode, elapsed, calls: script.calls,
      firstPass: done.subtasks.length, verdict: done.finalReview?.verdict }))
  }
})

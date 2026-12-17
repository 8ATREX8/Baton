import { auto, callsFor, dir, git, jobs, readyToMerge, reopenManager, repo, script, settings, settle, sub } from './jobManager.integration.kit'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import * as verify from './core/verify'
import { REVIEW_SCHEMA } from './core/router'

function configure(quick: string, final: string) {
  settings.save({...settings.get(), repos:{[repo]:{checkCommand:quick, finalCheckCommand:final, linkNodeModules:false}}})
}

it('rechecks a timed-out pinned commit after reopening without calling the executor again', async () => {
  reopenManager('SQLite')
  script.plan = {summary:'quick', subtasks:[sub('quick')]}
  const release = join(dir,'release')
  writeFileSync(join(repo,'check.cjs'), "if (!require('fs').existsSync(" + JSON.stringify(release) + ")) setTimeout(()=>{},40000)")
  await git(repo,'add','check.cjs')
  await git(repo,'commit','-qm','quick check')
  configure('node check.cjs','')
  const run = verify.runCheck
  const spy = vi.spyOn(verify,'runCheck').mockImplementationOnce((cwd,command,signal) => run(cwd,command,signal,400))
  try {
    const job = await settle((await auto()).id)
    const task = job.subtasks[0], attempt = task.attempts[0]
    expect(task.attempts).toHaveLength(1)
    expect(attempt).toMatchObject({phase:'checking', failureCode:'check-timeout', cause:'environment', pinned:true})
    expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
    const sha = attempt.candidateRevision!
    expect((await git(repo,'rev-parse','refs/baton/drafts/' + task.id + '/1')).trim()).toBe(sha)
    const retry = {jobId:job.id,subtaskId:task.id,recheckRevision:sha}
    reopenManager('SQLite')
    await expect(jobs.run({retrySubtask:{...retry,recheckRevision:'stale'}})).rejects.toThrow('候选')
    writeFileSync(release,'ok')
    const checked = await settle((await jobs.run({retrySubtask:retry})).id)
    expect(checked.status).toBe('review')
    expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1)
    expect(checked.subtasks[0].attempts).toHaveLength(1)
    expect(checked.subtasks[0].attempts[0]).toMatchObject({phase:'integrated',candidateRevision:sha,checkedRevision:sha})
    expect(callsFor(REVIEW_SCHEMA).length).toBeGreaterThan(0)
  } finally { spy.mockRestore() }
})

it('tests the merged tree, preserves the project after timeout and verifies that version before writing', async () => {
  const release = join(dir,'release')
  const receipts = join(dir,'trees')
  writeFileSync(join(repo,'all.cjs'), [
    "const fs=require('fs'), assert=require('assert/strict')",
    "const tree=require('child_process').execFileSync('git',['rev-parse','HEAD^{tree}'],{encoding:'utf8'})",
    "assert.equal(fs.readFileSync('target.txt','utf8'),'target')",
    "assert.equal(fs.readFileSync('candidate.txt','utf8'),'candidate')",
    "fs.appendFileSync("+JSON.stringify(receipts)+",tree)",
    "if (!fs.existsSync("+JSON.stringify(release)+")) setTimeout(()=>{},40000)"
  ].join('\n'))
  await git(repo,'add','all.cjs')
  await git(repo,'commit','-qm','final check')
  configure('node --version','node all.cjs')
  const job = await readyToMerge('candidate')
  const calls = [...script.calls]
  expect(existsSync(receipts)).toBe(false)
  writeFileSync(join(repo,'target.txt'),'target')
  await git(repo,'add','target.txt')
  await git(repo,'commit','-qm','advance target')
  const target = await git(repo,'rev-parse','HEAD')
  const run = verify.runCheck
  const spy = vi.spyOn(verify,'runCheck').mockImplementationOnce((cwd,command,signal)=>run(cwd,command,signal,1500))
  try {
    expect(await jobs.merge(job.id)).toMatchObject({ok:false,untouched:true})
    expect(await git(repo,'rev-parse','HEAD')).toBe(target)
    expect(existsSync(join(repo,'candidate.txt'))).toBe(false)
    const check = jobs.list()[0].finalCheck!
    expect(check.status).toBe('timed-out')
    expect(jobs.list()[0].mergeIntent).toBeUndefined()
    reopenManager('JSON')
    writeFileSync(release,'ok')
    expect(await jobs.merge(job.id,check)).toMatchObject({ok:true})
    const finalTree = (await git(repo,'rev-parse','HEAD^{tree}')).trim()
    expect(readFileSync(receipts,'utf8').trim().split(/\s+/)).toEqual([finalTree,finalTree])
    expect(await jobs.merge(job.id)).toMatchObject({ok:true,alreadyMerged:true})
    expect(spy).toHaveBeenCalledTimes(2)
    expect(script.calls).toEqual(calls)
  } finally { spy.mockRestore() }
})

it('blocks a failing final suite and invalidates a passing check when the target advances during it', async () => {
  configure('', 'node -e "process.exit(7)"')
  const job = await readyToMerge('change')
  const target = await git(repo,'rev-parse','HEAD')
  expect(await jobs.merge(job.id)).toMatchObject({ok:false,untouched:true})
  expect(await git(repo,'rev-parse','HEAD')).toBe(target)
  expect(jobs.list()[0].finalCheck?.status).toBe('failed')
  configure('', 'node --version')
  const run = verify.runCheck
  const spy = vi.spyOn(verify,'runCheck').mockImplementationOnce(async (...args) => {
    const checked = await run(...args)
    writeFileSync(join(repo,'advanced.txt'),'new')
    await git(repo,'add','advanced.txt')
    await git(repo,'commit','-qm','external edit during validation')
    return checked
  })
  try {
    expect(await jobs.merge(job.id)).toMatchObject({ok:false,untouched:true})
    expect(existsSync(join(repo,'change.txt'))).toBe(false)
    const stale = jobs.list()[0].finalCheck!
    expect(await jobs.merge(job.id,stale)).toMatchObject({ok:false})
    expect(await jobs.merge(job.id)).toMatchObject({ok:true})
    expect(spy).toHaveBeenCalledTimes(2)
  } finally { spy.mockRestore() }
})

it('strips ANSI from passing quick check notes and extracts structured diagnostics from noisy finalCheck failures', async () => {
  writeFileSync(join(repo, 'ansi-quick.cjs'), "console.log('\\x1b[32mPASS\\x1b[39m \\x1b[33m4000\\x1b[2mms\\x1b[22m\\x1b[39m')")
  writeFileSync(join(repo, 'noisy-final.cjs'), [
    "console.error('\\x1b[31mFAIL\\x1b[39m src/main/sample.integration.test.tsx > renders panel')",
    "console.error('\\x1b[31mTypeError: window.baton.getArcAgi2 is not a function\\x1b[39m')",
    "for (let i = 0; i < 80; i++) console.error(' ❯ stackFrame' + i + ' ' + 'x'.repeat(60))",
    "console.log(' Test Files  \\x1b[31m1 failed\\x1b[39m | \\x1b[32m10 passed\\x1b[39m (11)')",
    "console.log('      Tests  \\x1b[31m2 failed\\x1b[39m | \\x1b[32m40 passed\\x1b[39m (42)')",
    "process.exit(1)"
  ].join('\n'))
  await git(repo, 'add', 'ansi-quick.cjs', 'noisy-final.cjs')
  await git(repo, 'commit', '-qm', 'ansi and diagnostic check scripts')
  configure('node ansi-quick.cjs', 'node noisy-final.cjs')
  const job = await readyToMerge('diag')
  const note = job.subtasks[0].attempts.at(-1)?.checkNote ?? ''
  expect(note).toContain('PASS 4000ms')
  expect(note).not.toContain('\x1b[')

  const result = await jobs.merge(job.id)
  expect(result).toMatchObject({
    ok: false,
    untouched: true,
    blockers: [{
      reason: 'check-failed',
      items: [{ path: 'src/main/sample.integration.test.tsx' }],
      detail: '首个报错：TypeError: window.baton.getArcAgi2 is not a function'
    }]
  })
  const check = jobs.list().find(j => j.id === job.id)?.finalCheck
  expect(check?.status).toBe('failed')
  expect(check?.failedFiles).toEqual(['src/main/sample.integration.test.tsx'])
  expect(check?.firstError).toBe('TypeError: window.baton.getArcAgi2 is not a function')
  expect(check?.testCounts).toBe('Test Files 1 failed | 10 passed (11) · Tests 2 failed | 40 passed (42)')
  expect(check?.durationMs).toBeGreaterThanOrEqual(0)
  expect(check?.detail).not.toContain('\x1b[')
  expect(check?.detail).toContain('src/main/sample.integration.test.tsx')
})

it('catches untouched integration regressions via vitest related in subtasks, reuses matching trees on related merge, escalates config edits, and supports off + on-demand full check', async () => {
  writeFileSync(join(repo, 'vitest.config.cjs'), 'module.exports = { test: {} }\n')
  writeFileSync(join(repo, 'panel.ts'), 'export function getTitle() { return "ok" }\n')
  writeFileSync(join(repo, 'panel.integration.test.ts'), [
    "import { expect, it } from 'vitest'",
    "import { getTitle } from './panel'",
    "it('reads panel title', () => { expect(getTitle()).toBe('ok') })"
  ].join('\n'))
  writeFileSync(join(repo, 'full-marker.cjs'), "require('fs').appendFileSync(" + JSON.stringify(join(dir, 'full-runs.txt')) + ", 'F\\n')")
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-qm', 'vitest related baseline')

  settings.save({
    ...settings.get(),
    reviewMode: 'off',
    repos: { [repo]: { checkCommand: 'node -e "console.log(\'QUICK_OK\')"', finalCheckCommand: 'node full-marker.cjs', finalCheckMode: 'related', linkNodeModules: false } }
  })

  // 1) Subtask breaks panel.ts without touching panel.integration.test.ts -> vitest related catches it inside subtask check and executor fixes it.
  script.plan = { summary: '改 panel', subtasks: [sub('panel')] }
  let tries = 0
  script.exec = cwd => {
    tries++
    writeFileSync(join(cwd, 'panel.ts'), tries === 1 ? 'export function getTitle() { return "broken" }\n' : 'export function getTitle() { return "ok" }\n// refined\n')
    return true
  }
  const done = await settle((await auto()).id)
  expect(done.status).toBe('review')
  expect(done.subtasks[0].attempts).toHaveLength(2)
  expect(done.subtasks[0].attempts[0]).toMatchObject({ phase: 'rejected', failureCode: 'check-failed' })
  expect(done.subtasks[0].attempts[0].feedback).toContain('panel.integration.test.ts')
  expect(done.subtasks[0].attempts[1]).toMatchObject({ phase: 'integrated', checkedRelated: true })
  expect(done.subtasks[0].attempts[1].checkedTree).toBeTruthy()

  // 2) Related merge with unchanged target branch reuses the identical subtask-checked tree without calling runCheck again!
  const spy = vi.spyOn(verify, 'runCheck')
  try {
    const merged = await jobs.merge(done.id)
    expect(merged).toMatchObject({ ok: true, job: { status: 'merged', finalCheck: { status: 'passed', mode: 'related', reused: true } } })
    expect(spy).not.toHaveBeenCalled()
    expect(existsSync(join(dir, 'full-runs.txt'))).toBe(false)
  } finally { spy.mockRestore() }

  // 2b) Advancing target branch invalidates reuse and runs vitest related on the merged preview tree for runtime edits.
  script.plan = { summary: '再改 panel', subtasks: [sub('panel2')] }
  script.exec = cwd => {
    writeFileSync(join(cwd, 'panel.ts'), 'export function getTitle() { return "ok" }\nexport const version = 2\n')
    return true
  }
  const job2 = await settle((await auto()).id)
  expect(job2.status).toBe('review')
  writeFileSync(join(repo, 'unrelated-main.txt'), 'main moved\n')
  await git(repo, 'add', 'unrelated-main.txt')
  await git(repo, 'commit', '-qm', 'advance main before related merge')
  const spy2 = vi.spyOn(verify, 'runCheck')
  try {
    const merged2 = await jobs.merge(job2.id)
    expect(merged2).toMatchObject({ ok: true, job: { status: 'merged', finalCheck: { status: 'passed', mode: 'related' } } })
    expect(merged2.ok && merged2.job.finalCheck?.reused).toBeUndefined()
    expect(spy2).toHaveBeenCalledTimes(1)
    expect(spy2.mock.calls[0][1]).toContain('vitest related')
    expect(spy2.mock.calls[0][1]).toContain('panel.ts')
  } finally { spy2.mockRestore() }

  // 2c) A pure TypeScript type-only edit skips vitest related cleanly even when target branch advances.
  script.plan = { summary: '纯类型改动', subtasks: [sub('typeonly')] }
  script.exec = cwd => {
    writeFileSync(join(cwd, 'panel.ts'), 'export interface PanelMeta { label?: string }\nexport function getTitle() { return "ok" }\nexport const version = 2\n')
    return true
  }
  const typeJob = await settle((await auto()).id)
  expect(typeJob.status).toBe('review')
  writeFileSync(join(repo, 'unrelated-main-2.txt'), 'main moved again\n')
  await git(repo, 'add', 'unrelated-main-2.txt')
  await git(repo, 'commit', '-qm', 'advance main before type-only merge')
  const spyType = vi.spyOn(verify, 'runCheck')
  try {
    const mergedType = await jobs.merge(typeJob.id)
    expect(mergedType).toMatchObject({ ok: true, job: { status: 'merged', finalCheck: { status: 'passed', mode: 'related', command: 'related-no-tests' } } })
    expect(spyType).not.toHaveBeenCalled()
  } finally { spyType.mockRestore() }

  // 3) Global config change (package.json) automatically escalates related merge to full finalCheckCommand.
  script.plan = { summary: '改配置', subtasks: [sub('cfg')] }
  script.exec = cwd => {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'demo', devDependencies: { vitest: '^5.0.0' } }))
    return true
  }
  const cfgJob = await settle((await auto()).id)
  expect(cfgJob.status).toBe('review')
  const cfgMerged = await jobs.merge(cfgJob.id)
  expect(cfgMerged).toMatchObject({ ok: true, job: { status: 'merged', finalCheck: { status: 'passed', mode: 'full' } } })
  expect(readFileSync(join(dir, 'full-runs.txt'), 'utf8').trim().split(/\s+/)).toHaveLength(1)

  // 4) finalCheckMode: 'off' skips pre-merge check on default merge, while forceFullCheck runs finalCheckCommand on demand.
  settings.save({
    ...settings.get(),
    reviewMode: 'off',
    repos: { [repo]: { checkCommand: 'node -e "console.log(\'QUICK_OK\')"', finalCheckCommand: 'node full-marker.cjs', finalCheckMode: 'off', linkNodeModules: false } }
  })
  script.plan = { summary: '文档改动', subtasks: [sub('doc1')] }
  script.exec = cwd => { writeFileSync(join(cwd, 'notes.md'), 'v1\n'); return true }
  const offJob = await settle((await auto()).id)
  expect(await jobs.merge(offJob.id)).toMatchObject({ ok: true, job: { status: 'merged' } })
  expect(readFileSync(join(dir, 'full-runs.txt'), 'utf8').trim().split(/\s+/)).toHaveLength(1)

  script.plan = { summary: '手动全量合并', subtasks: [sub('doc2')] }
  script.exec = cwd => { writeFileSync(join(cwd, 'notes2.md'), 'v2\n'); return true }
  const fullJob = await settle((await auto()).id)
  expect(await jobs.merge(fullJob.id, { forceFullCheck: true })).toMatchObject({
    ok: true,
    job: { status: 'merged', finalCheck: { status: 'passed', mode: 'full' } }
  })
  expect(readFileSync(join(dir, 'full-runs.txt'), 'utf8').trim().split(/\s+/)).toHaveLength(2)
}, process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' ? 240_000 : 120_000)

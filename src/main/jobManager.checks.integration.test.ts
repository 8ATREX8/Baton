// Host checks: failed-check reports, line endings and handing a failing draft on.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { JobManager, astra, auto, callsFor, dir, exec, git, jobs, pendingPermission, repo, script, settings, settle, sonnet, sub, testState } from './jobManager.integration.kit'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { JobInfo } from '../shared/types'
import { FINAL_REVIEW_SCHEMA, REVIEW_SCHEMA } from './core/router'
import * as verify from './core/verify'

it('saves the failed command output and line reference, regenerates an old report and removes it with the conversation', async () => {
  script.exec = () => false
  script.execEvent = () => ({ kind:'tool_result', ok:false, detail:'[FATAL:platform_channel.cc:187] 拒绝访问 (0x5)' })
  const job = await settle((await jobs.run({repoPath:repo, mode:'manual', prompt:'验证界面', manual:astra})).id)
  const report = join(dir, 'data', 'reports', job.id + '.txt')
  expect(job.status).toBe('failed')
  const content = readFileSync(report, 'utf8')
  const stream = job.subtasks[0].id
  const failed = jobs.getEvents(stream).findIndex(row => row.event.kind === 'tool_result')
  expect(failed).toBeGreaterThanOrEqual(0)
  expect(content).toContain(stream + '.jsonl')
  expect(content).toContain('日志第 ' + (failed + 1) + ' 行\n[FATAL:platform_channel.cc:187] 拒绝访问 (0x5)')
  expect(jobs.getEvents(job.id)).toContainEqual(expect.objectContaining({event:{kind:'phase', text:'诊断报告位置 ' + report}}))
  await rm(report)
  const reopened = new JobManager(join(dir, 'data'), settings, () => {}, () => {})
  expect(reopened.writeRunReport(job.id)).toBe(report)
  expect(readFileSync(report, 'utf8')).toBe(content)
  appendFileSync(join(dir,'data','events',stream + '.jsonl'), '{"taskId":')
  expect(readFileSync(reopened.writeRunReport(job.id), 'utf8')).toContain('的记录不完整')
  expect(() => reopened.writeRunReport('../outside')).toThrow('找不到作业')
  await reopened.deleteConversation(job.id)
  expect(existsSync(report)).toBe(false)
  expect(() => reopened.writeRunReport(job.id)).toThrow('已删除')
})

it('sends the committed change to both reviewers when Windows normalizes the checkout', async () => {
  await git(repo, 'config', 'core.autocrlf', 'true')
  writeFileSync(join(repo, '.gitattributes'), 'noise.txt -text\n')
  writeFileSync(join(repo, 'noise.txt'), 'unchanged\n')
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-qm', 'keep raw line endings in noise.txt')
  const base = (await git(repo, 'rev-parse', 'HEAD')).trim()
  script.plan = { summary: '改标题', subtasks: [sub('title')] }
  script.exec = (cwd) => {
    writeFileSync(join(cwd, 'README.md'), '# revised\r\n')
    writeFileSync(join(cwd, 'noise.txt'), 'unchanged\r\n')
    return true
  }
  const done = await settle((await jobs.run({ repoPath: repo, mode: 'auto', prompt: '改标题' })).id)
  expect(callsFor(REVIEW_SCHEMA)[0]?.prompt).toContain('基线 ' + base + ' 与 HEAD')
  for (const schema of [REVIEW_SCHEMA, FINAL_REVIEW_SCHEMA]) {
    const review = callsFor(schema)[0]
    expect(review?.prompt).toContain('-# demo\n+# revised\n')
    expect(review?.prompt).not.toContain('noise.txt')
  }
  expect(done.status).toBe('review')
  expect(await git(repo, 'show', done.branch + ':README.md')).toBe('# revised\n')
  expect(await git(repo, 'show', done.branch + ':noise.txt')).toBe('unchanged\r\n')
})

it('rejects a line-ending-only delivery before model review or integration', async () => {
  await git(repo, 'config', 'core.autocrlf', 'false')
  script.plan = { summary: '改标题', subtasks: [sub('title')] }
  script.exec = cwd => {
    writeFileSync(join(cwd, 'README.md'), '# demo\r\n')
    return true
  }
  const done = await settle((await auto()).id)
  expect(done.status).toBe('failed')
  expect(done.subtasks[0].attempts.at(-1)?.feedback).toContain('仅有 CRLF/LF 行尾变化')
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  expect(callsFor(FINAL_REVIEW_SCHEMA)).toHaveLength(0)
  expect(await jobs.getDiff(done.id)).toEqual([])
})

it('hands the checked Git draft and failing assertion to the next executor before any review', async () => {
  const checkCommand = 'node host-check.cjs'
  const marker = 'BATON_ASSERT_HANDOFF_73A'
  writeFileSync(join(repo, 'host-check.cjs'), [
    "const fs = require('node:fs'), assert = require('node:assert/strict'), { execFileSync } = require('node:child_process')",
    "const git = (...args) => execFileSync('git', ['-c','user.name=host','-c','user.email=host@local',...args], {encoding:'utf8'}).trim()",
    "assert.ok(git('for-each-ref','--points-at','HEAD','refs/baton/drafts'), 'candidate must be pinned before check')",
    "const ok = fs.readFileSync('x.txt','utf8') === 'fixed'",
    "const stamp = ok ? 'verified.txt' : 'from-check.txt'",
    "if (!fs.existsSync(stamp)) { fs.writeFileSync(stamp,'host'); git('add',stamp); git('commit','-qm','host changed HEAD') }",
    "if (!ok) console.error('diagnostic: spawn EPERM')",
    `assert.ok(ok, '${marker}')`,
    "console.log('CHECK_OK ' + git('rev-parse','HEAD'))"
  ].join('\n'))
  await git(repo,'add','host-check.cjs')
  await git(repo,'commit','-qm','host verification')
  settings.save({...settings.get(), repos:{[repo]:{checkCommand,linkNodeModules:false}}})
  script.plan = {summary:'s',subtasks:[sub('x')]}
  const entered: {staged:string; prompt:string; reviews:number}[] = []
  script.exec = async (cwd, _model, prompt) => {
    entered.push({staged:await git(cwd,'diff','--cached','--name-only'), prompt, reviews:callsFor(REVIEW_SCHEMA).length})
    writeFileSync(join(cwd,'x.txt'), entered.length === 1 ? 'broken' : 'fixed')
    return true
  }
  const reviewed: {sha:string; prompt:string}[] = []
  script.answer = async o => {
    if (o.schema !== REVIEW_SCHEMA) return
    reviewed.push({sha:(await git(o.cwd,'rev-parse','HEAD')).trim(), prompt:o.prompt})
    return {ok:true, value:{pass:true,feedback:'',blockedByEnvironment:false}}
  }
  const job = await settle((await auto()).id)
  const task = job.subtasks[0], [first, second] = task.attempts
  expect(entered).toHaveLength(2)
  expect(entered[1].reviews).toBe(0)
  expect(entered[1].staged.trim().split(/\r?\n/)).toEqual(['from-check.txt','x.txt'])
  expect(entered[1].prompt).toContain(marker)
  expect(entered.every(e => e.prompt.includes(checkCommand))).toBe(true)
  expect(first).toMatchObject({failureCode:'check-failed',feedback:expect.stringContaining(marker)})
  expect(await git(repo,'show',first.candidateRevision + ':from-check.txt')).toBe('host')
  expect(second).toMatchObject({result:'passed',checkedRevision:second.candidateRevision})
  expect(reviewed.length).toBeGreaterThan(0)
  for (const review of reviewed) {
    expect(review.sha).toBe(second.candidateRevision)
    expect(review.prompt).toContain('CHECK_OK ' + review.sha)
    expect(review.prompt).toContain(checkCommand)
  }
  expect(job.status).toBe('review')
  expect(await jobs.merge(job.id)).toMatchObject({ ok: true, job: { status: 'merged' } })
  expect(readFileSync(join(repo,'x.txt'),'utf8')).toBe('fixed')
  expect(await git(repo,'for-each-ref','refs/baton/drafts')).toBe('')
})

it('hands off the original staged bytes and a failed assertion even after a long reporter footer', async () => {
  const marker = 'BATON_ASSERT_LONG_FOOTER_4C7'
  const command = 'node noisy-check.cjs'
  const footer = 'z'.repeat(6000) + ' diagnostic: spawn EPERM; END_OF_REPORT\n'
  writeFileSync(join(repo, 'noisy-check.cjs'), [
    "const assert = require('node:assert/strict'), fs = require('node:fs'), { execFileSync } = require('node:child_process')",
    "const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding:'utf8' }).trim()",
    "const pin = execFileSync('git', ['for-each-ref', '--points-at', sha, 'refs/baton/drafts'], { encoding:'utf8' }).trim()",
    "assert.ok(pin, 'missing pin at check entry')",
    "try { assert.equal(fs.readFileSync('x.txt', 'utf8'), 'fixed', " + JSON.stringify(marker) + "); console.log('VERIFIED ' + sha) }",
    "catch (error) { process.stdout.write(String(error) + '\\n'); process.stdout.write(" + JSON.stringify(footer) + "); process.exitCode = 1 }"
  ].join('\n'))
  await git(repo, 'add', 'noisy-check.cjs')
  await git(repo, 'commit', '-qm', 'host with a long reporter footer')
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: command, linkNodeModules: false } } })
  script.plan = { summary: 'repair', subtasks: [sub('x')] }
  const entries: { prompt: string; staged: string; reviews: number }[] = []
  script.exec = async (cwd, _model, prompt) => {
    const staged = await git(cwd, 'diff', '--cached', '--', 'x.txt')
    entries.push({ prompt, staged, reviews: callsFor(REVIEW_SCHEMA).length })
    writeFileSync(join(cwd, 'x.txt'), entries.length === 1 ? 'original-broken' : 'fixed')
    return true
  }
  const job = await settle((await auto()).id)
  expect(job.subtasks[0].attempts).toHaveLength(2)
  const [first, second] = job.subtasks[0].attempts
  expect(first.failureCode).toBe('check-failed')
  expect(entries[1]).toMatchObject({ staged: expect.stringContaining('+original-broken'), reviews: 0 })
  expect(entries[1].prompt).toContain(marker)
  expect(first.feedback?.endsWith(footer.slice(-1500))).toBe(true)
  expect(entries[1].prompt).toContain(footer.slice(-1500))
  expect(footer.slice(-1500)).not.toContain(marker)
  expect(second.checkedRevision).toBe(second.candidateRevision)
  expect(second.checkNote).toContain('VERIFIED ' + second.candidateRevision)
  expect(callsFor(REVIEW_SCHEMA).length).toBeGreaterThan(0)
  for (const call of callsFor(REVIEW_SCHEMA)) expect(call.prompt).toContain(second.checkNote!)
  expect(job.status).toBe('review')
  expect(await git(repo, 'show', job.branch + ':x.txt')).toBe('fixed')
  await jobs.discard(job.id)
  expect(await git(repo, 'for-each-ref', 'refs/baton/drafts')).toBe('')
})

it('retains the exact candidate when the host cannot start a check and retries without a second executor',async()=>{
  const config = (checkCommand:string)=>settings.save({...settings.get(),repos:{[repo]:{checkCommand,linkNodeModules:false}}})
  config('cmd /d /c exit 9009')
  script.plan = {summary:'修复',subtasks:[sub('x')]}
  const first = await settle((await auto()).id)
  const task = first.subtasks[0], sha = task.attempts[0].candidateRevision
  expect(task.attempts).toMatchObject([{phase:'checking',failureCode:'check-unavailable',pinned:true,cause:'environment'}])
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  config('git diff --exit-code')
  await jobs.run({retrySubtask:{jobId:first.id,subtaskId:task.id}})
  const done = await settle(first.id)
  expect(done.subtasks[0].attempts).toMatchObject([{result:'passed',candidateRevision:sha,checkedRevision:sha}])
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toHaveLength(1)
})

it('requires the checked commit itself to pass when a command fixes only the tracked working file', async () => {
  const command = 'node mutating-check.cjs'
  writeFileSync(join(repo, 'mutating-check.cjs'), [
    "const fs = require('node:fs'), { execFileSync } = require('node:child_process')",
    "if (fs.readFileSync('x.txt', 'utf8') !== 'fixed') fs.writeFileSync('x.txt', 'fixed')",
    "require('node:assert/strict').equal(fs.readFileSync('x.txt', 'utf8'), 'fixed')",
    "console.log('MUTATING_CHECK_OK ' + execFileSync('git', ['rev-parse','HEAD'], {encoding:'utf8'}).trim())"
  ].join('\n'))
  await git(repo, 'add', 'mutating-check.cjs')
  await git(repo, 'commit', '-qm', 'check can modify tracked files without committing')
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: command, linkNodeModules: false } } })
  script.plan = { summary: 'repair', subtasks: [sub('x')] }
  const entries: { staged: string; reviews: number; prompt: string }[] = []
  script.exec = async (cwd, _model, prompt) => {
    entries.push({ staged: await git(cwd, 'diff', '--cached', '--', 'x.txt'), reviews: callsFor(REVIEW_SCHEMA).length, prompt })
    writeFileSync(join(cwd, 'x.txt'), entries.length === 1 ? 'broken-in-commit' : 'fixed')
    return true
  }
  const job = await settle((await auto()).id)
  expect(entries).toHaveLength(2)
  expect(entries[1]).toMatchObject({ staged: expect.stringContaining('+broken-in-commit'), reviews: 0, prompt: expect.stringContaining('未提交') })
  const [first, second] = job.subtasks[0].attempts
  expect(first.failureCode).toBe('check-failed')
  expect(first.checkedRevision).toBeUndefined()
  expect(second.checkedRevision).toBe(second.candidateRevision)
  expect(callsFor(REVIEW_SCHEMA).length).toBeGreaterThan(0)
  for (const call of callsFor(REVIEW_SCHEMA)) expect(call.prompt).toContain('MUTATING_CHECK_OK ' + second.candidateRevision)
  expect(job.status).toBe('review')
  expect(await git(repo, 'show', job.branch + ':x.txt')).toBe('fixed')
})

it.each(['checking','pinning'] as const)('recovers a candidate interrupted during %s and checks its actual SHA before review', async point => {
  const id = 'restore-check', taskId = id + '-x', branch = 'baton/' + id, worker = 'baton/' + taskId + '-a1'
  const integration = join(dir,'integration'), checkout = join(dir,'checkout')
  const base = (await git(repo,'rev-parse','HEAD')).trim()
  await git(repo,'worktree','add','-b',branch,integration,base)
  await git(repo,'worktree','add','-b',worker,checkout,base)
  writeFileSync(join(checkout,'x.txt'),'first')
  await git(checkout,'add','x.txt')
  await git(checkout,'commit','-qm','executor')
  const first = (await git(checkout,'rev-parse','HEAD')).trim(), ref = 'refs/baton/drafts/' + taskId + '/1'
  if (point === 'checking') await git(repo,'update-ref',ref,first)
  writeFileSync(join(checkout,'x.txt'),'from host')
  await git(checkout,'commit','-qam','host changed candidate')
  const tip = (await git(checkout,'rev-parse','HEAD')).trim()
  const attempt = {n:1,rung:0,phase:'checking' as const,ref:astra,startedAt:1,baseRevision:base,
    candidateRevision:point === 'checking' ? first : tip,pinned:point === 'checking',worktreePath:checkout,branch:worker,
    checkCommand:'node -e "console.log(\'RESTORED_CHECK_OK\')"',checkNote:'STALE_CHECK_RESULT',checkedRevision:first}
  const job:JobInfo = {id,title:'resume',prompt:'p',repoPath:repo,branch,baseBranch:'main',worktreePath:integration,
    mode:'auto',status:'running',createdAt:1,leader:astra,subtasks:[{...sub('x'),id:taskId,status:'verifying',ladder:[astra],attempts:[attempt]}]}
  writeFileSync(join(dir,'data','jobs.json'), JSON.stringify([job]))
  testState.jobs = new JobManager(join(dir,'data'),settings,()=>{},()=>{})
  await vi.waitFor(() => expect(existsSync(checkout)).toBe(false), {timeout:15_000})
  expect((await git(repo,'rev-parse',ref)).trim()).toBe(tip)
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  await jobs.run({retrySubtask:{jobId:id,subtaskId:taskId}})
  const finished = await settle(id)
  expect(finished.status).toBe('review')
  expect(finished.subtasks[0].attempts).toMatchObject([{result:'passed',checkedRevision:tip,candidateRevision:tip}])
  expect(script.calls.filter(call => call.startsWith('exec:'))).toEqual([])
  const review = callsFor(REVIEW_SCHEMA)[0].prompt
  expect(review).toContain(tip)
  expect(review).toContain('RESTORED_CHECK_OK')
  expect(review).not.toContain('STALE_CHECK_RESULT')
  await jobs.discard(id)
  expect(await git(repo,'for-each-ref','refs/baton/drafts')).toBe('')
})

it('rechecks the committed diff if the configured check changes HEAD', async () => {
  const checkCommand = 'git -c user.name=Baton -c user.email=baton@local revert --no-edit HEAD'
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand, linkNodeModules: false } } })
  script.exec = cwd => {
    writeFileSync(join(cwd, 'README.md'), '# candidate\n')
    return true
  }
  const done = await settle((await jobs.run({ repoPath: repo, mode: 'manual', manual: sonnet, prompt: '改标题' })).id)
  expect(done.status).toBe('failed')
  expect(done.subtasks[0].attempts[0].feedback).toContain('无实际文件差异')
  expect(await jobs.getDiff(done.id)).toEqual([])
})

it('automatically runs changed *.integration.test.ts files on host after quick check and appends output to checkNote', async () => {
  writeFileSync(join(repo, 'vitest.config.cjs'), 'module.exports = { test: {} }\n')
  await git(repo, 'add', 'vitest.config.cjs')
  await git(repo, 'commit', '-qm', 'add vitest config')
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: 'node -e "console.log(\'QUICK_BASE_OK\')"', linkNodeModules: false } } })
  script.plan = { summary: '新增集成测试', subtasks: [sub('target')] }
  let attemptCount = 0
  script.exec = cwd => {
    attemptCount++
    const pass = attemptCount >= 2
    writeFileSync(join(cwd, 'sample.integration.test.ts'), [
      "import { expect, it } from 'vitest'",
      `it('verifies candidate integration', () => { console.log('${pass ? 'TARGETED_VITEST_PASS_77' : 'TARGETED_VITEST_FAIL_77'}'); expect(${pass ? 2 : 1}).toBe(2) })`
    ].join('\n'))
    return true
  }
  const done = await settle((await auto()).id)
  expect(done.status).toBe('review')
  const [first, second] = done.subtasks[0].attempts
  expect(first).toMatchObject({ phase: 'rejected', failureCode: 'check-failed', cause: 'quality' })
  expect(first.feedback).toContain('候选改动测试未通过')
  expect(second).toMatchObject({ phase: 'integrated', result: 'passed', checkedRevision: second.candidateRevision })
  expect(second.checkNote).toContain('QUICK_BASE_OK')
  expect(second.checkNote).toContain('sample.integration.test.ts')
  expect(second.checkNote).toContain('TARGETED_VITEST_PASS_77')
  const reviewPrompt = callsFor(REVIEW_SCHEMA)[0]?.prompt ?? ''
  expect(reviewPrompt).toContain('sample.integration.test.ts')
  expect(reviewPrompt).toContain('TARGETED_VITEST_PASS_77')
})

it('preserves candidate on targeted test timeout and respects ask-mode approval for targeted checks', async () => {
  writeFileSync(join(repo, 'vitest.config.cjs'), 'module.exports = { test: {} }\n')
  await git(repo, 'add', 'vitest.config.cjs')
  await git(repo, 'commit', '-qm', 'add vitest config')
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: 'node -e "console.log(\'BASE_OK\')"', linkNodeModules: false } } })
  script.plan = { summary: '改动集成测试超时与授权', subtasks: [sub('guard')] }
  script.exec = cwd => {
    writeFileSync(join(cwd, 'guard.integration.test.ts'), "import { expect, it } from 'vitest'\nit('ok', () => expect(true).toBe(true))\n")
    return true
  }
  const realRunCheck = verify.runCheck
  const spy = vi.spyOn(verify, 'runCheck').mockImplementation(async (cwd, command, signal, timeoutMs) => {
    if (command.includes('vitest run')) return { ok: false, output: 'targeted timed out', timedOut: true }
    return realRunCheck(cwd, command, signal, timeoutMs)
  })
  try {
    const stopped = await settle((await auto()).id)
    const attempt = stopped.subtasks[0].attempts[0]
    expect(attempt).toMatchObject({ phase: 'checking', failureCode: 'check-timeout', cause: 'environment', pinned: true })
    expect(attempt.checkedRevision).toBeUndefined()
    expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  } finally { spy.mockRestore() }

  // Ask mode must request approval for the targeted test command as well as the base check.
  script.answer = async o => o.prompt.includes('现在只读拟定改动清单') ?
    { ok: true, value: { summary: '写测试', files: [{ path: 'guard.integration.test.ts', change: '新增测试' }], checks: ['node -e "console.log(\'BASE_OK\')"'] } } : undefined
  const run = await jobs.run({ repoPath: repo, mode: 'auto', prompt: '在 ask 模式写集成测试', permissionMode: 'ask' })
  const batch = await pendingPermission('plan_apply')
  jobs.approvals.resolve(batch.id, 'allow_once')
  const baseApproval = await pendingPermission('host_check')
  expect(baseApproval.command).toContain('BASE_OK')
  jobs.approvals.resolve(baseApproval.id, 'allow_once')
  const targetedApproval = await pendingPermission('host_check')
  expect(targetedApproval.command).toContain('vitest run')
  expect(targetedApproval.command).toContain('guard.integration.test.ts')
  jobs.approvals.resolve(targetedApproval.id, 'deny')
  const denied = await settle(run.id)
  expect(denied.subtasks[0].attempts[0]).toMatchObject({ phase: 'checking', failureCode: 'permission-denied', pinned: true })
  expect(denied.subtasks[0].attempts[0].checkedRevision).toBeUndefined()
})

it('restores CRLF-to-LF-only snapshot rewrites after a passing host check without rejecting the candidate', async () => {
  await git(repo, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(repo, 'sample.snap'), 'row-1\r\nrow-2\r\n')
  writeFileSync(join(repo, 'eol-check.cjs'), [
    "const fs = require('node:fs')",
    "fs.writeFileSync('sample.snap', 'row-1\\nrow-2\\n')",
    "console.log('EOL_ONLY_CHECK_OK')"
  ].join('\n'))
  await git(repo, 'add', 'sample.snap', 'eol-check.cjs')
  await git(repo, 'commit', '-qm', 'crlf snapshot baseline')
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: 'node eol-check.cjs', linkNodeModules: false } } })
  script.plan = { summary: '快照行尾测试', subtasks: [sub('eol')] }

  const done = await settle((await auto()).id)
  expect(done.status).toBe('review')
  expect(done.subtasks[0].attempts).toHaveLength(1)
  expect(done.subtasks[0].attempts[0]).toMatchObject({
    phase: 'integrated', result: 'passed', checkedRevision: done.subtasks[0].attempts[0].candidateRevision
  })
  expect(done.subtasks[0].attempts[0].checkNote).toContain('EOL_ONLY_CHECK_OK')
  expect(jobs.getEvents(done.subtasks[0].id)).toContainEqual(
    expect.objectContaining({ event: { kind: 'phase', text: '验收 · 已还原 1 个仅行尾变化的已跟踪文件' } })
  )
})

it('still rejects as check-failed when a passing host check substantively edits a tracked file line', async () => {
  await git(repo, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(repo, 'sample.snap'), 'row-1\r\nrow-2\r\n')
  writeFileSync(join(repo, 'content-edit-check.cjs'), [
    "const fs = require('node:fs')",
    "if (fs.readFileSync('edit.txt', 'utf8') !== 'clean') fs.writeFileSync('sample.snap', 'row-1\\nrow-2-changed\\n')",
    "console.log('CONTENT_EDIT_CHECK_OK')"
  ].join('\n'))
  await git(repo, 'add', 'sample.snap', 'content-edit-check.cjs')
  await git(repo, 'commit', '-qm', 'tracked snapshot baseline')
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: 'node content-edit-check.cjs', linkNodeModules: false } } })
  script.plan = { summary: '实质改写检查', subtasks: [sub('edit')] }
  let tries = 0
  script.exec = cwd => {
    writeFileSync(join(cwd, 'edit.txt'), ++tries === 1 ? 'dirty' : 'clean')
    return true
  }

  const done = await settle((await auto()).id)
  expect(done.status).toBe('review')
  expect(done.subtasks[0].attempts).toHaveLength(2)
  const [first, second] = done.subtasks[0].attempts
  expect(first).toMatchObject({ phase: 'rejected', failureCode: 'check-failed', cause: 'environment' })
  expect(first.feedback).toContain('未提交的已跟踪文件改动')
  expect(first.checkedRevision).toBeUndefined()
  expect(second).toMatchObject({ phase: 'integrated', result: 'passed', checkedRevision: second.candidateRevision })
})

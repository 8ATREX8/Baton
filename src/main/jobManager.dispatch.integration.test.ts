// Dispatch and workbench: dependent subtasks, live attempts, checkpoints, renames and snapshot reads.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { JobManager, SettingsStore, ask, astra, auto, availability, callsFor, dir, exec, git, inspect, jobs, opinion, pendingPermission, rendezvous, repo, script, settings, settle, sonnet, sub, systemRetryFixture, testState, traceCheckpoints } from './jobManager.integration.kit'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { JobInfo } from '../shared/types'
import { COMPACT_BLOCKED_MARKER, COMPACT_DONE_MARKER } from '../shared/dispatchTransport'
import { LegacyAvailabilityStore as AvailabilityStore } from './__fixtures__/legacyStorage'
import { ConnectionRegistry } from './connections'
import { FINDINGS_SCHEMA, PLAN_SCHEMA, REVIEW_SCHEMA, SYNTHESIS_SCHEMA } from './core/router'
import { buildStats } from './core/stats'
import * as project from './core/projectMerge'
import * as wt from './core/worktree'
import { JobStateSaveError, JobStore } from './jobs/store'

// Self-contained T2 replay. Never load the live model benchmark or a user's connections.
function buildTaskSuite() {
  const plan: import('../shared/types').Plan = {summary:'接入标签',subtasks:[
    {key:'inspect',title:'调查命名规格',type:'inspect',difficulty:1,dependsOn:[],contextPaths:['src/spec.ts'],
      prompt:'读取 src/spec.ts，报告标签的转换规则、空值行为和来源路径。',acceptance:'给出规格与来源。'},
    {key:'helper',title:'实现标签转换',type:'feature',difficulty:2,dependsOn:['inspect'],writePaths:['src/helper.ts'],
      prompt:'实现 displayName(name: string)',acceptance:'符合规格'},
    {key:'wire',title:'接通入口',type:'simple_edit',difficulty:1,dependsOn:['helper','inspect'],writePaths:['src/index.ts'],
      prompt:'让 run 调用并返回 helper 的 displayName 结果',acceptance:'宿主检查通过'}
  ]}
  return [{id:'T2',plan,files:[
    {path:'src/spec.ts',content:'// Trim, uppercase, or GUEST if empty.'},
    {path:'src/index.ts',content:'export function run(name: string) { return name }'},
    {path:'check.cjs',content:`
const assert = require('node:assert/strict')
const {displayName} = require('./src/helper.ts')
const {run} = require('./src/index.ts')
assert.match(require('node:fs').readFileSync('src/index.ts','utf8'), /helper/)
for (const [x,y] of [['  Ada  ','ADA'],['  ','GUEST'],['Grace Hopper','GRACE HOPPER']]) {
  assert.equal(displayName(x),y)
  assert.equal(run(x),y)
}`},
  ]}]
}
import { foldAltarChain } from './jobs/planner'

function useAltar(mode = 'pseudo-4b') {
  vi.stubEnv('BATON_DISPATCH_TRANSPORT',mode)
  onTestFinished(() => { vi.unstubAllEnvs() })
}

async function installAltarCheck(content: string, final?: string) {
  writeFileSync(join(repo,'check.cjs'),content)
  await git(repo,'add','-A')
  await git(repo,'commit','-qm','fixture')
  settings.save({...settings.get(),reviewMode:'off',finalReview:false,
    repos:{[repo]:{checkCommand:'node check.cjs',finalCheckCommand:final,linkNodeModules:false}}})
}

it.each(['prose from executor', ''])('renders a successful Altar card after host verification for %j', async text => {
  useAltar()
  writeFileSync(join(repo,'AGENTS.md'),'Preserve the fixture convention.')
  await installAltarCheck("require('node:assert/strict').ok(require('node:fs').existsSync('helper.ts'))")
  script.plan = {summary:'unrelated plan narrative',subtasks:[sub('helper'),sub('wire',['helper'])]}
  script.exec = (cwd,_model,prompt) => {
    if (prompt.includes('write helper.txt')) writeFileSync(join(cwd,'helper.ts'),'export function displayName(name: string) { return name }\n')
    else {
      expect(readFileSync(join(cwd,'helper.ts'),'utf8')).toContain('displayName')
      writeFileSync(join(cwd,'wire.ts'),'export const wire = 1\n')
    }
    return true
  }
  script.execEvent = () => text ? {kind:'text',text} : undefined
  const job = await settle((await auto()).id)
  expect(job.status).toBe('review')
  expect(script.executions).toHaveLength(2)
  for (const execution of script.executions) {
    expect(execution).toMatchObject({compactWriteDone:true,fastCliExit:true})
    expect(execution.prompt).toContain('Preserve the fixture convention.')
  }
  const [first,second] = job.subtasks.map(task => task.attempts[0])
  for (const attempt of [first,second]) expect(attempt).toMatchObject({result:'passed',checkedRevision:attempt.candidateRevision})
  expect(first.altarTag).toMatch(/^T1 s:OK f:ptr:change-set#r1@[a-f0-9]+ v:host-pass e:- a:-$/)
  expect(first.handoffPointer).toContain('helper.ts: export function displayName(name: string)')
  expect(script.executions[1].prompt).toContain('改动指针：\n' + first.handoffPointer)
  expect(script.executions[1].prompt).not.toMatch(/unrelated plan narrative|prose from executor/)
})

it.each([
  ['{"s":"BLOCKED","r":"缺少依赖"}','BLOCKED','缺少依赖'],
  ['BATON_BLOCKED\n互相矛盾','BLOCKED','互相矛盾'],
  ['{"s":"FAIL","r":"验收失败"}','FAIL','验收失败'],
  ['{"s":"PARTIAL","r":"待补充"}','PARTIAL','待补充'],
])('stops on explicit Altar receipt %s and pins dirty evidence without a candidate commit', async (wire,status,reason) => {
  useAltar()
  await installAltarCheck('throw new Error("must not run")')
  const source = (await git(repo,'rev-parse','HEAD')).trim()
  script.plan = {summary:'do work',subtasks:[sub('stop',[],3),sub('later',['stop'])]}
  script.execEvent = () => ({kind:'text',text:wire})
  const job = await settle((await auto()).id)
  expect(job.status).toBe('failed')
  expect(script.executions).toHaveLength(1)
  expect(job.subtasks[1].status).toBe('blocked')
  const a = job.subtasks[0].attempts[0]
  expect(a).toMatchObject({result:'failed',failureCode:'execution-failed',feedback:reason,baseRevision:source})
  expect(a.candidateRevision).toBeUndefined()
  expect(a.altarTag).toMatch(new RegExp('^T1 s:' + status + ' f:- v:- e:ptr:dirty-state#r1@[a-f0-9]+ a:-$'))
  const evidence = 'refs/baton/altar-evidence/' + job.subtasks[0].id + '/1'
  expect((await git(repo,'rev-parse',evidence)).trim()).toBe(a.altarEvidenceRevision)
  expect((await git(repo,'show',evidence + ':stop.txt')).trim()).toBe('stop')
  expect((await git(job.worktreePath,'rev-parse','HEAD')).trim()).toBe(source)
})

it('retains a candidate when the Altar host check is missing', async () => {
  useAltar()
  settings.save({...settings.get(),reviewMode:'off',finalReview:false,
    repos:{[repo]:{checkCommand:'',linkNodeModules:false}}})
  script.plan = {summary:'must verify',subtasks:[sub('unverified')]}
  script.execEvent = () => ({kind:'text',text:'{"s":"OK"}'})
  const job = await settle((await auto()).id)
  expect(job.status).toBe('failed')
  expect(script.executions).toHaveLength(1)
  const [a] = job.subtasks[0].attempts
  expect(a).toMatchObject({result:'failed',failureCode:'check-unavailable',pinned:true})
  expect(a.altarTag).toMatch(/^T1 s:BLOCKED f:ptr:change-set#r1@[a-f0-9]+ v:-/)
  expect(existsSync(join(job.worktreePath,'unverified.txt'))).toBe(false)
})

it('requires actual change content before accepting a model OK', async () => {
  useAltar()
  await installAltarCheck('')
  script.plan = {summary:'needs a change',subtasks:[sub('empty')]}
  script.exec = () => true
  script.execEvent = () => ({kind:'text',text:'{"s":"OK"}'})
  const job = await settle((await auto()).id)
  expect(job.status).toBe('failed')
  expect(job.subtasks[0].attempts.every(a => a.failureCode === 'no-changes' && a.altarTag?.startsWith('T1 s:FAIL'))).toBe(true)
})

it('caps Altar defect rework at one original-tier repair and one escalation with all failed revisions pinned', async () => {
  useAltar()
  const {refs} = systemRetryFixture()
  const ladder = [refs[2],refs[0],refs[1]]
  settings.saveStrategy({id:'custom-altar-ladder',name:'Altar',description:'',planner:refs[1],reviewer:refs[1],
    ladders:{easy:ladder,medium:ladder,hard:ladder,design:ladder}})
  settings.save({...settings.get(),activeStrategyId:'custom-altar-ladder'})
  await installAltarCheck('throw new Error("fixture assertion failed")')
  script.plan = {summary:'fixture',subtasks:[sub('defect')]}
  script.exec = (cwd,_model) => {
    appendFileSync(join(cwd,'defect.txt'),'increment\n')
    return true
  }
  script.execEvent = () => ({kind:'text',text:'{"s":"OK"}'})
  const job = await settle((await auto()).id)
  expect(job.status).toBe('failed')
  expect(script.executions).toHaveLength(3)
  const task = job.subtasks[0]
  expect(task.attempts.map(a => a.ref)).toEqual([ladder[0],ladder[0],ladder[1]])
  for (const a of task.attempts) {
    expect(a).toMatchObject({result:'failed',failureCode:'check-failed',pinned:true})
    expect(a.altarTag).toMatch(/^T1 s:FAIL f:ptr:change-set#r[1-3]@/)
    expect((await git(repo,'rev-parse','refs/baton/drafts/' + task.id + '/' + a.n)).trim()).toBe(a.candidateRevision)
  }
})

it('folds the benchmark T2 chain into one isolated Altar execution and merges the final checked version', async () => {
  useAltar('pseudo-4b-self')
  const {refs} = systemRetryFixture()
  const first = refs[0]
  settings.saveStrategy({id:'custom-altar-self',name:'Altar SELF',description:'',planner:first,reviewer:first,
    ladders:{easy:[first],medium:[first],hard:[first],design:[first]}})
  settings.save({...settings.get(),activeStrategyId:'custom-altar-self'})
  const task = buildTaskSuite().find(task => task.id === 'T2')!
  const check = task.files.find(file => file.path === 'check.cjs')!
  for (const file of task.files.filter(file => file !== check)) {
    mkdirSync(dirname(join(repo,file.path)),{recursive:true})
    writeFileSync(join(repo,file.path),file.content)
  }
  await installAltarCheck(check.content,'node check.cjs --final')
  script.plan = task.plan
  const worktrees = new Set<string>()
  script.exec = (cwd,_model,prompt) => {
    worktrees.add(cwd)
    expect(prompt).toContain('读取 src/spec.ts')
    expect(prompt).toContain('displayName(name: string)')
    expect(prompt).toContain('让 run 调用并返回')
    expect(prompt).toContain('node check.cjs --final')
    expect(readFileSync(join(cwd,'src/spec.ts'),'utf8')).toContain('GUEST')
    writeFileSync(join(cwd,'src/helper.ts'),"export function displayName(name: string) { return name.trim().toUpperCase() || 'GUEST' }\n")
    writeFileSync(join(cwd,'src/index.ts'),"import { displayName } from './helper.ts'\nexport function run(name: string) { return displayName(name) }\n")
    return true
  }
  script.execEvent = () => ({kind:'text',text:'{"s":"OK"}'})
  const job = await settle((await auto()).id)
  expect(job.status).toBe('review')
  expect(job.subtasks).toHaveLength(1)
  expect(job.subtasks[0]).toMatchObject({foldedStepCount:3,writePaths:['src/helper.ts','src/index.ts'],dependsOn:[]})
  expect(worktrees.size).toBe(1)
  expect(worktrees.has(repo)).toBe(false)
  expect(script.executions).toHaveLength(1)
  expect(callsFor(FINDINGS_SCHEMA)).toHaveLength(0)
  expect(script.executions[0].fastCliExit).toBe(true)
  const [attempt] = job.subtasks[0].attempts
  expect(attempt).toMatchObject({checkedRevision:attempt.candidateRevision,checkCommand:'node check.cjs --final',result:'passed'})
  expect((await jobs.merge(job.id)).ok).toBe(true)
  expect(readFileSync(join(repo,'src/index.ts'),'utf8')).toContain('return displayName(name)')
})

it.each(['hard','long','parallel','external-read','SOUL inspection','ask','different executor','manual','missing paths','empty paths','all paths'] as const)('keeps steps separate for %s plans', reason => {
  const plan = buildTaskSuite().find(task => task.id === 'T2')!.plan
  const steps = plan.subtasks.map(s => ({...s,id:s.key,status:'waiting' as const,ladder:[astra],attempts:[]}))
  const job: Pick<JobInfo,'mode'|'permissionMode'|'subtasks'|'dispatchSoul'> = {mode:'auto',subtasks:steps}
  if (reason === 'SOUL inspection') job.dispatchSoul = 'handbook'
  if (reason === 'hard') steps[1].difficulty = 3
  if (reason === 'long') steps.push({...steps[2],id:'extra',key:'extra',dependsOn:['wire']})
  if (reason === 'parallel') steps[1].dependsOn = []
  if (reason === 'external-read') steps[0].requiredTools = ['external-read']
  if (reason === 'ask') job.permissionMode = 'ask'
  if (reason === 'missing paths') delete steps[1].writePaths
  if (reason === 'empty paths') steps[1].writePaths=[]
  if (reason === 'all paths') steps[1].writePaths=['.']
  if (reason === 'different executor') steps[1].ladder = [sonnet]
  if (reason === 'manual') job.mode = 'manual'
  foldAltarChain(job,'node check.cjs')
  expect(job.subtasks).toBe(steps)
})

it.each([
  ['baseline', false, false],
  ['compact', true, false],
  ['prefix-cache', false, true],
  ['compact+prefix-cache', true, true]
] as const)('runs %s dispatch through host checks, review and Git integration', async (mode, compact, cached) => {
  vi.stubEnv('BATON_DISPATCH_TRANSPORT', mode)
  onTestFinished(() => { vi.unstubAllEnvs() })
  mkdirSync(join(repo, '.baton'))
  writeFileSync(join(repo, '.baton', 'rules.md'), 'experiment repository rule')
  writeFileSync(join(repo, 'check.cjs'), "require('node:assert/strict').ok(require('node:fs').existsSync('first.txt'))\n")
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-qm', 'add experiment fixtures')
  settings.save({...settings.get(), finalReview:false, repos:{[repo]:{checkCommand:'node check.cjs',linkNodeModules:false,injectProjectRules:true}}})
  script.plan = {summary:'dynamic execution plan',subtasks:[sub('first'),sub('second',['first'])]}
  script.exec = (cwd, _model, prompt) => {
    const key = /write (\w+)\.txt/.exec(prompt)![1]
    if (key === 'second') expect(readFileSync(join(cwd,'first.txt'),'utf8')).toBe('first')
    writeFileSync(join(cwd,key + '.txt'),key)
    return true
  }
  // A model may ignore the compact instruction. Its integrated source is still available to the second step.
  const prose = 'first executor summary'
  script.execEvent = (_model, prompt) => ({kind:'text',text:prompt.includes('write first.txt') ? prose :
    compact ? COMPACT_DONE_MARKER : 'second executor summary'})
  script.review = () => ({pass:true,feedback:'',followUps:['review follow-up']})

  const job = await settle((await jobs.run({repoPath:repo,prompt:'dispatch experiment',mode:'auto'})).id)
  expect(job.status).toBe('review')
  expect(script.executions).toHaveLength(2)
  const [first,second] = script.executions
  expect(first.systemPrompt).toBe(second.systemPrompt)
  expect(!!first.systemPrompt).toBe(cached)
  expect(first.compactWriteDone).toBe(compact)
  expect(second.compactWriteDone).toBe(compact)
  expect(first.fastCliExit).toBeUndefined()
  expect(second.fastCliExit).toBeUndefined()
  const stableInstructions = first.systemPrompt ?? first.prompt
  expect(stableInstructions).toContain('experiment repository rule')
  expect(stableInstructions.includes(COMPACT_DONE_MARKER)).toBe(compact)
  if (cached) {
    expect(first.systemPrompt).not.toMatch(/write first|dynamic execution plan/)
    expect(first.prompt).not.toContain('experiment repository rule')
  }
  expect(second.prompt.includes(prose)).toBe(!compact)
  expect(second.prompt).toContain('review follow-up')
  const [firstAttempt,secondAttempt] = job.subtasks.map(task => task.attempts[0])
  for (const attempt of [firstAttempt,secondAttempt]) {
    expect(attempt).toMatchObject({result:'passed',phase:'integrated',checkCommand:'node check.cjs',checkedRevision:attempt.candidateRevision})
    expect(attempt.candidateRevision).toBeTruthy()
  }
  expect(firstAttempt.handoffChars).toBe(0)
  expect(secondAttempt.handoffChars).toBe(second.prompt.slice(second.prompt.indexOf('\n\n作业内交接账本')).length)
  expect(secondAttempt.lastResponse).toBe(compact ? COMPACT_DONE_MARKER : 'second executor summary')
  expect((await jobs.getDiff(job.id)).map(file => file.path).sort()).toEqual(['first.txt','second.txt'])
})

it.each([
  ['compact', false, ''],
  ['compact+prefix-cache', true, '验收条件冲突。' + '有'.repeat(240)]
] as const)('stops %s immediately on BATON_BLOCKED with or without partial writes', async (mode, partial, explanation) => {
  vi.stubEnv('BATON_DISPATCH_TRANSPORT', mode)
  onTestFinished(() => { vi.unstubAllEnvs() })
  script.plan = {summary:'blocked write',subtasks:[sub('blocked',[],3),sub('downstream',['blocked'])]}
  script.exec = cwd => {
    if (partial) writeFileSync(join(cwd,'blocked.txt'),'partial write')
    return !partial
  }
  script.execEvent = () => ({kind:'text',text:COMPACT_BLOCKED_MARKER + (explanation ? '\r\n' + explanation : '')})
  const job = await settle((await jobs.run({repoPath:repo,prompt:'blocked dispatch',mode:'auto',strategyId:'codex-first'})).id)
  const [blocked,downstream] = job.subtasks
  expect(job.status).toBe('failed')
  expect(blocked.ladder.length).toBeGreaterThan(1)
  const reason = explanation.slice(0, 200) || '模型报告子任务受阻。'
  expect(blocked).toMatchObject({status:'failed',stopReason:reason,attempts:[{result:'failed',failureCode:'execution-failed',phase:'executing',feedback:reason}]})
  expect(blocked.attempts).toHaveLength(1)
  expect(blocked.attempts[0].candidateRevision).toBeUndefined()
  expect(downstream).toMatchObject({status:'blocked',attempts:[]})
  expect(script.calls.filter(call => call.startsWith('exec:'))).toHaveLength(1)
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
  expect(existsSync(join(job.worktreePath,'blocked.txt'))).toBe(false)
})

it('requires a Git change even if a compact executor emits BATON_DONE', async () => {
  vi.stubEnv('BATON_DISPATCH_TRANSPORT', 'compact')
  onTestFinished(() => { vi.unstubAllEnvs() })
  script.plan = {summary:'missing write',subtasks:[sub('missing')]}
  script.exec = () => true
  script.execEvent = () => ({kind:'text',text:COMPACT_DONE_MARKER})
  const job = await settle((await jobs.run({repoPath:repo,prompt:'must write',mode:'auto'})).id)
  expect(job.status).toBe('failed')
  expect(job.subtasks[0].attempts.at(-1)).toMatchObject({result:'failed',failureCode:'no-changes'})
  expect(callsFor(REVIEW_SCHEMA)).toHaveLength(0)
})

it('keeps the inspect schema and findings when compact and prefix cache are combined', async () => {
  vi.stubEnv('BATON_DISPATCH_TRANSPORT', 'compact+prefix-cache')
  onTestFinished(() => { vi.unstubAllEnvs() })
  script.plan = {summary:'inspect then edit',subtasks:[inspect('facts'),sub('edit',['facts'])]}
  script.answer = async call => call.schema === FINDINGS_SCHEMA ? {ok:true,value:{
    findings:'structured dependency finding',evidence:[{source:'README.md',observation:'fixture shows demo'}],limitations:''
  }} : undefined
  script.execEvent = () => ({kind:'text',text:COMPACT_DONE_MARKER})
  const job = await settle((await jobs.run({repoPath:repo,prompt:'inspect and edit',mode:'auto'})).id)
  expect(job.status).toBe('review')
  const [read] = callsFor(FINDINGS_SCHEMA)
  expect(read.permissionMode).toBe('plan')
  expect(read.systemPrompt).toContain('findings 简述')
  expect(read.systemPrompt).not.toMatch(/BATON_DONE|BATON_BLOCKED/)
  expect(read.prompt).toContain('调查 facts')
  expect(job.subtasks[0].findings).toContain('structured dependency finding')
  expect(script.executions[0].prompt).toContain('structured dependency finding')
})

it('runs dependent subtasks in order, escalates a rejected attempt, then merges everything', async () => {
  script.plan = { summary: 's', subtasks: [sub('a'), sub('b', ['a'])] }
  const attemptDirs: string[] = []
  const prompts: string[] = []
  script.execEvent = () => ({kind:'text',text:'交接标记：文件采用 LF'})
  let firstAuthor = ''
  script.exec = (cwd, model, prompt) => {
    attemptDirs.push(cwd)
    prompts.push(prompt)
    const key = /write (\w+)\.txt/.exec(prompt)![1]
    // b must see a's merged output in its fresh worktree
    if (key === 'b' && !existsSync(join(cwd, 'a.txt'))) throw new Error('b started before a was merged')
    if (key === 'a' && firstAuthor) {
      expect(readFileSync(join(cwd, 'a.txt'), 'utf8').trimEnd()).toBe('a by ' + firstAuthor)
      expect(prompt).toContain('不够好')
      expect(prompt).toContain('已接手第 1 次尝试的草稿')
      expect(existsSync(join(cwd, 'review-temp.txt'))).toBe(false)
      expect(existsSync(join(jobs.list()[0].worktreePath, 'a.txt'))).toBe(false)
      appendFileSync(join(cwd, 'a.txt'), 'fix by ' + model + '\n')
      return true
    }
    if (key === 'a') firstAuthor = model
    writeFileSync(join(cwd, `${key}.txt`), `${key} by ${model}\n`)
    return true
  }
  let rejectedOnce = false
  script.review = (cwd) => {
    if (existsSync(join(cwd, 'a.txt')) && !existsSync(join(cwd, 'b.txt')) && !rejectedOnce) {
      rejectedOnce = true
      writeFileSync(join(cwd, 'review-temp.txt'), 'uncommitted reviewer artifact')
      return { pass: false, feedback: '不够好', followUps:['跟进标记：复查空行'] }
    }
    return { pass: true, feedback: '' }
  }

  const started = await jobs.run({ repoPath: repo, prompt: 'do a then b', mode: 'auto', strategyId: 'codex-first' })
  const job = await settle(started.id)

  expect(job.status).toBe('review')
  expect(prompts[0]).not.toContain('交接标记')
  for (const prompt of [prompts[1],prompts[2]]) {
    expect(prompt).toContain('交接标记：文件采用 LF')
    expect(prompt).toContain('跟进标记：复查空行')
  }
  const a = job.subtasks.find((s) => s.key === 'a')!
  const b = job.subtasks.find((s) => s.key === 'b')!
  expect(a.attempts.map((x) => x.result)).toEqual(['failed', 'passed'])
  expect(new Set(attemptDirs).size).toBe(3)
  expect(new Set(attemptDirs.map(dirname))).toEqual(new Set([dirname(job.worktreePath)]))
  expect(a.attempts[0].feedback).toMatch(/【Codex .*】不够好/)
  expect(a.attempts[1].ref).toEqual(a.ladder[1]) // escalated to the next rung
  expect(b.attempts.map((x) => x.result)).toEqual(['passed'])
  // the retry prompt carries the previous feedback
  expect(script.calls.filter((c) => c.startsWith('exec')).length).toBe(3)
  expect(callsFor(REVIEW_SCHEMA)[1].prompt).toContain('+a by ' + firstAuthor)
  expect(callsFor(REVIEW_SCHEMA)[1].prompt).toContain('+fix by ' + a.attempts[1].ref.model)

  const diff = await jobs.getDiff(job.id)
  expect(diff.map((f) => f.path).sort()).toEqual(['a.txt', 'b.txt'])

  const result = await jobs.merge(job.id)
  if (!result.ok) throw new Error(result.summary)
  const merged = result.job
  // The conversation still lists the changed files after the branch is gone.
  expect(merged.changedFiles?.map(f => [f.path, f.status, f.additions]).sort()).toEqual([['a.txt', 'A', 2], ['b.txt', 'A', 1]])
  expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toMatch(/^a by /)
  expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toMatch(/^b by /)
  // no task branches or worktrees left behind
  expect((await git(repo, 'branch', '--list', 'baton/*')).trim()).toBe('')
  expect((await git(repo, 'worktree', 'list')).trim().split('\n')).toHaveLength(1)

  // A later executor inherits a.txt, but only its own b.txt belongs in its diff.
  const bScope = { jobId: job.id, target: 'subtask', subtaskId: b.id } as const
  writeFileSync(join(repo, 'b.txt'), 'another conversation changed this\n')
  testState.jobs = new JobManager(join(dir, 'data'), settings, () => {}, () => {})
  expect((await jobs.workbenchChanges(bScope)).files.map(f => f.path)).toEqual(['b.txt'])
  expect((await jobs.workbenchPatch(bScope, 'b.txt')).text).toContain('+b by ' + b.attempts[0].ref.model)
  expect((await jobs.workbenchRead(bScope, 'a.txt')).text).toContain('fix by ' + a.attempts[1].ref.model)
  const round = { jobId: job.id, target: 'job' } as const
  expect((await jobs.workbenchChanges(round)).files.map(f => f.path)).toEqual(['a.txt', 'b.txt'])
  expect((await jobs.workbenchRead(round, 'b.txt')).text).toContain('b by ')
  expect((await jobs.workbenchRead({ ...round, target: 'project' }, 'b.txt')).text).toContain('another conversation')
  const ref = 'refs/baton/workbench/' + job.id
  expect((await git(repo, 'rev-parse', '--verify', ref)).trim()).toBe(merged.workbench?.head)
  await jobs.deleteConversation(job.id)
  expect(await git(repo, 'for-each-ref', ref)).toBe('')
  await expect(jobs.workbenchChanges(bScope)).rejects.toThrow('找不到这轮对话')
})

it('reserves slots only for ready stages of a dispatch /goal; an unrelated conversation can use the spare slot', async () => {
  settings.save({ ...settings.get(), maxParallel: 2, finalReview: false, reviewMode: 'off',
    repos: { [repo]: { checkCommand: '', finalCheckCommand: 'node --version', linkNodeModules: false } } })
  const stage = (key: string, dependsOn: string[] = []) => ({...sub(key, dependsOn), writePaths: [key + '.txt']})
  script.plan = {summary:'four dependent stages', subtasks: [
    stage('first'), stage('second',['first']), stage('third',['second']), stage('fourth',['third'])
  ]}
  script.answer = async call => call.schema === PLAN_SCHEMA && call.prompt.includes('UNRELATED_REGRESSION') ?
    {ok:true,value:{summary:'independent',subtasks:[stage('unrelated')]}} : undefined
  const release = rendezvous(), started: string[] = [], concurrent = new Set<string>()
  let peak = 0, peakGoal = 0
  script.exec = async (cwd, _model, prompt) => {
    const key = /write (\w+)\.txt/.exec(prompt)![1]
    started.push(key)
    concurrent.add(key)
    peak = Math.max(peak, concurrent.size)
    peakGoal = Math.max(peakGoal, [...concurrent].filter(k => k !== 'unrelated').length)
    try {
      if (key === 'first' || key === 'unrelated') await release.ready
      writeFileSync(join(cwd, key + '.txt'), key)
      return true
    } finally { concurrent.delete(key) }
  }
  const goal = await jobs.run({repoPath:repo,mode:'auto',prompt:'Run the four dependent stages in order',goal:true})
  let other: JobInfo | undefined
  try {
    await vi.waitFor(() => expect(started).toEqual(['first']), {timeout:20_000})
    other = await jobs.run({repoPath:repo,mode:'auto',prompt:'UNRELATED_REGRESSION'})
    await vi.waitFor(() => expect(started).toEqual(['first','unrelated']), {timeout:20_000})
    const children = jobs.list().find(j => j.id === goal.id)!.subtasks
    expect(children.slice(1).map(t => [t.status, t.attempts.length])).toEqual([['waiting',0],['waiting',0],['waiting',0]])
  } finally {
    release.release()
    await Promise.all([settle(goal.id), ...(other ? [settle(other.id)] : [])])
  }
  expect(jobs.list().find(j => j.id === goal.id)).toMatchObject({status:'review',goal:{status:'verified'}})
  expect(started).toEqual(['first','unrelated','second','third','fourth'])
  expect([peak,peakGoal]).toEqual([2,1])
})

it('keeps simultaneous live workbench attempts, their integration trees and their project separate', async () => {
  settings.save({ ...settings.get(), maxParallel: 2 })
  const selectedFolder = join(repo, 'nested')
  mkdirSync(selectedFolder)
  writeFileSync(join(selectedFolder, 'notes.txt'), 'selected project folder\n')
  await git(repo, 'add', 'nested')
  await git(repo, 'commit', '-q', '-m', 'add project folder')
  const started: string[] = []
  const finish = rendezvous()
  script.exec = async (cwd, _model, prompt) => {
    const owner = prompt.includes('first worker') ? 'first' : 'second'
    writeFileSync(join(cwd, 'same.txt'), owner + '\n')
    started.push(owner)
    await finish.ready
    return true
  }
  const first = await jobs.run({ repoPath: selectedFolder, mode: 'manual', manual: astra, prompt: 'first worker' })
  const second = await jobs.run({ repoPath: repo, mode: 'manual', manual: sonnet, prompt: 'second worker' })
  try {
    await vi.waitFor(() => expect(started).toHaveLength(2), { timeout: 20_000 })
    const taskScope = (id: string) => ({
      jobId: id, target: 'subtask' as const, subtaskId: jobs.list().find(j => j.id === id)!.subtasks[0].id
    })
    const a = taskScope(first.id), b = taskScope(second.id)
    writeFileSync(join(repo, 'project-only.txt'), 'dirty main working tree\n')
    expect((await jobs.workbenchFiles(a)).entries.map(f => f.name)).toEqual(['nested', 'README.md', 'same.txt'])
    expect((await jobs.workbenchRead(a, 'same.txt')).text).toBe('first\n')
    expect((await jobs.workbenchRead(b, 'same.txt')).text).toBe('second\n')
    expect((await jobs.workbenchPatch(a, 'same.txt')).text).toContain('@@ -0,0 +1 @@\n+first')
    expect((await jobs.workbenchChanges(a)).files.map(f => f.path)).toEqual(['same.txt'])
    expect((await jobs.workbenchChanges({ jobId: first.id, target: 'job' })).files).toEqual([])
    expect((await jobs.workbenchChanges({ jobId: first.id, target: 'project' })).files.map(f => f.path)).toEqual(['project-only.txt'])
    await expect(jobs.workbenchRead({ ...a, subtaskId: b.subtaskId }, 'same.txt')).rejects.toThrow('这轮对话没有这个子任务')
    await expect(jobs.workbenchPatch({ ...a, jobId: 'missing' }, 'same.txt')).rejects.toThrow('找不到这轮对话')
  } finally {
    finish.release()
    await Promise.all([settle(first.id), settle(second.id)])
  }
  await rename(selectedFolder, join(repo, 'renamed'))
  await jobs.discard(first.id)
  expect((await jobs.workbenchRead({ jobId: first.id, target: 'job' }, 'same.txt')).text).toBe('first\n')
  expect((await jobs.workbenchRead({ jobId: first.id, target: 'project' }, 'README.md')).text).toBe('# demo\n')
})

it('shows only recorded paths for legacy workbench history and never borrows another file for its patch', async () => {
  const old: JobInfo = { id: 'old', title: '旧对话', prompt: 'p', repoPath: repo, mode: 'auto', status: 'merged',
    createdAt: 1, branch: 'baton/old', baseBranch: 'main', worktreePath: repo,
    changedFiles: [{ path: 'README.md', status: 'M', additions: 3, deletions: 1 }],
    subtasks: [{ ...sub('a'), id: 'old-a', status: 'passed', ladder: [astra], attempts: [
      { n: 1, ref: astra, startedAt: 1, finishedAt: 2, result: 'passed' }
    ] }, { ...sub('b'), id: 'old-b', status: 'blocked', ladder: [sonnet], attempts: [
      { n: 1, ref: sonnet, startedAt: 1, finishedAt: 1, result: 'skipped' }
    ] }] }
  writeFileSync(join(dir, 'data', 'jobs.json'), JSON.stringify([old]))
  testState.jobs = new JobManager(join(dir, 'data'), settings, () => {}, () => {})
  const round = { jobId: old.id, target: 'job' } as const
  expect(await jobs.workbenchChanges(round)).toEqual({ files: old.changedFiles, truncated: false })
  await expect(jobs.workbenchRead(round, 'README.md')).rejects.toThrow('只保存了改动文件清单')
  await expect(jobs.workbenchPatch(round, 'README.md')).rejects.toThrow('只保存了改动文件清单')
  await expect(jobs.workbenchFiles({ ...round, target: 'subtask', subtaskId: 'old-a' })).rejects.toThrow('没有保留')
  await expect(jobs.workbenchChanges({ ...round, target: 'subtask', subtaskId: 'old-b' })).rejects.toThrow('尚无实际执行')
  await expect(jobs.workbenchFiles({ ...round, target: 'bad' as 'job' })).rejects.toThrow('未知的工作区范围')
})

it('merges accepted code even when the workbench history ref cannot be written', async () => {
  const job = await jobs.run({ repoPath: repo, mode: 'manual', manual: astra, prompt: 'write saved.txt' })
  expect((await settle(job.id)).status).toBe('review')
  const refs = join(repo, '.git', 'refs', 'baton', 'workbench')
  mkdirSync(refs, { recursive: true })
  writeFileSync(join(refs, job.id + '.lock'), '')
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    expect(await jobs.merge(job.id)).toMatchObject({ ok: true, job: { status: 'merged' } })
    expect(warn).toHaveBeenCalledWith('保存工作台 Git 引用失败', expect.anything())
    expect((await jobs.workbenchRead({ jobId: job.id, target: 'job' }, 'saved.txt')).text).toBe('saved')
  } finally { warn.mockRestore() }
})

it('retains a reviewed commit if the integration workspace is dirty and retries only the merge', async () => {
  script.plan = {summary:'s', subtasks:[sub('a')]}
  script.review = () => {
    const run = jobs.list().find(j => j.status === 'running')!
    writeFileSync(join(run.worktreePath, 'local-edit'), 'keep')
    return {pass:true, feedback:''}
  }
  const job = await settle((await jobs.run({repoPath:repo, prompt:'p', mode:'auto'})).id)
  const task = job.subtasks[0]
  expect(task.attempts).toMatchObject([{failureCode:'integration-failed', cause:'environment', phase:'integrating', pinned:true}])
  expect(readFileSync(join(job.worktreePath, 'local-edit'),'utf8')).toBe('keep')
  const calls = script.calls.length
  await rm(join(job.worktreePath, 'local-edit'))
  await jobs.run({retrySubtask:{jobId:job.id,subtaskId:task.id}})
  expect((await settle(job.id)).subtasks[0].attempts).toMatchObject([{result:'passed',phase:'integrated'}])
  expect(script.calls).toHaveLength(calls)
})

it.each(['integrating','integrated'] as const)('keeps the approved SHA when saving the %s checkpoint fails', async phase => {
  script.plan = {summary:'s', subtasks:[sub('a', [], 3)]}
  const save = JobStore.prototype.save
  let approvedSha: string | undefined
  const disk = vi.spyOn(JobStore.prototype,'save').mockImplementation(function(this: JobStore) {
    const attempt = [...this.jobs.values()][0]?.subtasks[0]?.attempts.at(-1)
    if (!approvedSha && attempt?.phase === phase && attempt.reviews?.some(r => r.pass)) {
      approvedSha = attempt.candidateRevision
      throw new JobStateSaveError(Object.assign(new Error('EPERM: rename jobs.json.tmp to jobs.json'), {code:'EPERM'}))
    }
    save.call(this)
  })
  let job: JobInfo
  try {
    job = await settle((await jobs.run({repoPath:repo, mode:'auto', prompt:'write a.txt'})).id)
  } finally { disk.mockRestore() }

  expect(approvedSha).toMatch(/^[0-9a-f]{40}$/)
  expect(job.status).toBe('failed')
  const task = job.subtasks[0]
  expect(task.attempts).toMatchObject([{result:'failed',phase:'integrating',failureCode:'state-save-failed',
    cause:'environment',pinned:true,candidateRevision:approvedSha,reviews:[{pass:true}]}])
  for (const message of [task.stopReason,job.error]) {
    expect(message).toContain('jobs.json')
    expect(message).not.toContain('模型暂不可用')
  }
  expect(wt.matchesDraftRef(repo,task.id,1,approvedSha!)).toBe(true)
  expect(wt.alreadyIntegrated(repo,job.branch,approvedSha!)).toBe(phase === 'integrated')
  expect(script.calls).toEqual(['plan',expect.stringMatching(/^exec:/),'review'])

  await jobs.run({retrySubtask:{jobId:job.id,subtaskId:task.id}})
  const resumed = await settle(job.id)
  expect(resumed.status).toBe('review')
  expect(resumed.subtasks[0].attempts).toMatchObject([{result:'passed',phase:'integrated',candidateRevision:approvedSha}])
  expect(wt.alreadyIntegrated(repo,job.branch,approvedSha!)).toBe(true)
  expect(script.calls).toEqual(['plan',expect.stringMatching(/^exec:/),'review'])
})

it('notifies the window when the approved job cannot be saved through completion and resumes that SHA', async () => {
  script.plan = {summary:'s', subtasks:[sub('a', [], 3)]}
  const notifications: JobInfo[] = []
  testState.jobs = new JobManager(join(dir,'data'),settings,() => {},job => notifications.push(job))
  const save = JobStore.prototype.save
  let approvedSha: string | undefined
  let terminalWriteFailed = false
  const disk = vi.spyOn(JobStore.prototype,'save').mockImplementation(function(this: JobStore) {
    const job = [...this.jobs.values()][0]
    const attempt = job?.subtasks[0]?.attempts.at(-1)
    if (attempt?.phase === 'integrating' && attempt.reviews?.some(r => r.pass)) approvedSha ??= attempt.candidateRevision
    if (!approvedSha) return save.call(this)
    if (job.status === 'failed') terminalWriteFailed = true
    throw new JobStateSaveError(new Error('EPERM: jobs.json locked until release'))
  })
  let failed: JobInfo
  try {
    failed = await settle((await jobs.run({repoPath:repo,mode:'auto',prompt:'write a.txt'})).id)
    expect(terminalWriteFailed).toBe(true)
    const notification = notifications.findLast(j => j.status === 'failed')
    expect(notification?.error).toContain('jobs.json')
    expect(notification?.error).not.toContain('模型暂不可用')
    expect(notification?.subtasks[0].attempts).toMatchObject([{phase:'integrating',failureCode:'state-save-failed',
      cause:'environment',pinned:true,reviews:[{pass:true}],candidateRevision:approvedSha}])
    expect(JSON.parse(readFileSync(join(dir,'data','jobs.json'),'utf8'))[0].status).toBe('running')
  } finally { disk.mockRestore() }

  const task = failed.subtasks[0]
  expect(approvedSha).toMatch(/^[0-9a-f]{40}$/)
  expect(wt.matchesDraftRef(repo,task.id,1,approvedSha!)).toBe(true)
  await jobs.run({retrySubtask:{jobId:failed.id,subtaskId:task.id}})
  const resumed = await settle(failed.id)
  expect(resumed.status).toBe('review')
  expect(resumed.subtasks[0].attempts).toMatchObject([{result:'passed',phase:'integrated',candidateRevision:approvedSha}])
  expect(wt.alreadyIntegrated(repo,failed.branch,approvedSha!)).toBe(true)
  expect(script.calls).toEqual(['plan',expect.stringMatching(/^exec:/),'review'])
})

it('does not report unavailable models when a local Git command fails', async () => {
  script.plan = {summary:'s', subtasks:[sub('a', [], 3)]}
  const commit = vi.spyOn(wt,'commitAll').mockRejectedValue(new Error('test-local-git-write-error'))
  try {
    const job = await settle((await jobs.run({repoPath:repo,mode:'auto',prompt:'write a.txt'})).id)
    const task = job.subtasks[0]
    expect(job.status).toBe('failed')
    expect(task.attempts.at(-1)).toMatchObject({cause:'environment',feedback:'test-local-git-write-error'})
    expect([job.error,task.stopReason].join('\n')).not.toContain('模型暂不可用')
  } finally { commit.mockRestore() }
})

it('blocks dependents when a subtask fails on every rung', async () => {
  script.plan = { summary: 's', subtasks: [sub('a', [], 4), sub('b', ['a'])] }
  script.exec = (cwd, _m, prompt) => {
    const key = /write (\w+)\.txt/.exec(prompt)![1]
    writeFileSync(join(cwd, `${key}.txt`), 'x\n')
    return true
  }
  let reviewRound = 0
  script.review = () => ({ pass: false, feedback: '永远不通过-' + ++reviewRound })

  const started = await jobs.run({ repoPath: repo, prompt: 'p', mode: 'auto', strategyId: 'codex-first' })
  const job = await settle(started.id)

  expect(job.status).toBe('failed')
  const a = job.subtasks.find((s) => s.key === 'a')!
  expect(a.status).toBe('failed')
  expect(a.attempts.map(attempt => attempt.ref)).toEqual([...a.ladder, a.ladder.at(-1)!])
  expect(a.attempts.every(attempt => attempt.failureCode === 'review-rejected')).toBe(true)
  expect(a.attempts.at(-1)).toMatchObject({pinned:true, selection:{transition:'self-retry', trigger:'quality', auto:true}})
  expect(job.subtasks.find((s) => s.key === 'b')!.status).toBe('blocked')
  await expect(jobs.merge(job.id)).rejects.toThrow()
  await jobs.discard(job.id)
  expect((await git(repo, 'branch', '--list', 'baton/*')).trim()).toBe('')
})

it('renames a conversation, then deletes its pending work and logs while keeping the record for statistics', async () => {
  script.plan = { summary: 's', subtasks: [sub('a')] }
  const first = await settle((await jobs.run({ repoPath: repo, prompt: 'p', mode: 'auto', strategyId: 'codex-first' })).id)
  expect(first.status).toBe('review')
  const second = await settle(jobs.followUp(first.id, '还有吗').id)
  expect(jobs.renameConversation(second.id, '  新名字\n ').title).toBe('新名字')
  expect(() => jobs.renameConversation(first.id, ' \n')).toThrow('不能为空')
  const logs = [first.id, first.subtasks[0].id, second.id].map(id => join(dir, 'data', 'events', id + '.jsonl'))
  expect(logs.filter(existsSync).length).toBeGreaterThan(1)

  await jobs.deleteConversation(second.id)
  const kept = jobs.list().filter(j => j.id === first.id || j.id === second.id)
  expect(kept).toHaveLength(2)
  expect(kept.every(j => j.deletedAt! > 0)).toBe(true)
  expect(kept.find(j => j.id === first.id)).toMatchObject({ status: 'discarded', title: '新名字' })
  expect(logs.filter(existsSync)).toEqual([])
  expect(jobs.getEvents(first.subtasks[0].id)).toEqual([])
  expect((await git(repo, 'branch', '--list', 'baton/*')).trim()).toBe('')
  expect(buildStats(jobs.list(), {}, Date.now()).totals.jobs).toBe(2)
})

it('manual mode runs the check command and fails without escalating', async () => {
  settings.save({ ...settings.get(), repos: { [repo]: { checkCommand: 'exit 3', linkNodeModules: false } } })
  script.exec = (cwd) => {
    writeFileSync(join(cwd, 'x.txt'), 'x\n')
    return true
  }
  const started = await jobs.run({
    repoPath: repo,
    prompt: 'make x',
    mode: 'manual',
    manual: { agent: 'claude', model: 'haiku' }
  })
  const job = await settle(started.id)
  expect(job.status).toBe('failed')
  expect(job.subtasks[0].attempts).toHaveLength(1)
  expect(job.subtasks[0].attempts[0].feedback).toMatch(/检查命令未通过/)
  expect(script.calls).not.toContain('review')
  expect(await git(repo,'for-each-ref','refs/baton/drafts')).toContain(job.subtasks[0].id)
  await jobs.discard(job.id)
  expect(await git(repo,'for-each-ref','refs/baton/drafts')).toBe('')
})

it.each(['allow_once','deny','cancel'] as const)('discussion snapshot read: %s affects only the requesting participant', async decision => {
  const data = join(dir,'data')
  const registry = new ConnectionRegistry(data,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
  const reader = {agent:'agy-reader',model:'reader'}
  registry.save({id:reader.agent,name:'Read participant',provider:'google',protocol:'antigravity-cli',tierCount:1,
    models:[{id:'reader',label:'Reader',enabled:true,level:'single'}]})
  testState.settings = new SettingsStore(data,registry)
  testState.jobs = new JobManager(data,settings,()=>{},()=>{},undefined,registry)
  mkdirSync(join(repo,'docs'))
  writeFileSync(join(repo,'docs','one.txt'),'committed evidence')
  writeFileSync(join(repo,'docs','other.txt'),'private contents of sibling')
  await git(repo,'add','docs')
  await git(repo,'commit','-qm','snapshot test')
  script.answer = async o => {
    if (o.agent !== reader.agent) return
    expect(o.discussionReads).toBe(true)
    if (script.reads.filter(r=>r.agent===reader.agent).length === 1) {
      const failure = {kind:'permission' as const,message:'read requested',readPaths:[o.cwd,join(o.cwd,'docs'),join(o.cwd,'docs','one.txt')]}
      o.onEvent({kind:'error',message:failure.message},failure)
      o.onEvent({kind:'done',ok:false})
      return {ok:false,error:failure.message,failure,usage:{inputTokens:3}}
    }
    return {ok:true,value:opinion,usage:{inputTokens:5}}
  }
  const {id} = await ask([reader,sonnet])
  const pending = await pendingPermission('file_read')
  expect(pending).toMatchObject({jobId:id,agent:reader.agent,model:reader.model,path:'.\ndocs\ndocs/one.txt',similarKey:''})
  await vi.waitFor(()=>expect(jobs.list().find(j=>j.id===id)?.consensus?.opinions[1].status).toBe('done'))
  expect(script.reads.filter(r=>r.agent===reader.agent)).toHaveLength(1)
  expect(()=>jobs.approvals.resolve(pending.id,'allow_similar')).toThrow()
  writeFileSync(join(pending.cwd!,'docs','one.txt'),'changed outside snapshot')
  writeFileSync(join(pending.cwd!,'docs','untracked.txt'),'not in snapshot')
  if (decision === 'cancel') jobs.cancel(id)
  else jobs.approvals.resolve(pending.id,decision)
  const result = await settle(id)
  const calls = script.reads.filter(r=>r.agent===reader.agent)
  const response = result.consensus!.opinions[0]
  expect(calls).toHaveLength(decision==='allow_once' ? 2 : 1)
  if (decision==='allow_once') {
    expect(calls[1].prompt).toContain('committed evidence')
    expect(calls[1].prompt).toContain('other.txt')
    for (const hidden of ['changed outside snapshot','untracked.txt','private contents of sibling']) expect(calls[1].prompt).not.toContain(hidden)
    expect(response).toMatchObject({status:'done',usage:{inputTokens:8}})
  } else {
    expect(response.status).toBe('error')
    expect(response.error).toContain(decision==='deny' ? '拒绝' : '取消')
  }
  expect(script.reads.filter(r=>r.agent===sonnet.agent)).toHaveLength(1)
  expect(script.reads.filter(r=>r.schema===SYNTHESIS_SCHEMA)).toHaveLength(decision==='cancel' ? 0 : 1)
  expect(jobs.approvals.list()).toEqual([])
})
it('retains a discussion reader’s priced call and rechecks budget after its snapshot approval', async () => {
  const data=join(dir,'data'), reader={agent:'priced-reader',model:'reader'}
  const registry=new ConnectionRegistry(data,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
  registry.save({id:reader.agent,name:'Synthetic reader',provider:'anthropic',protocol:'antigravity-cli',tierCount:1,
    models:[{id:'reader',label:'Reader',enabled:true,level:'single'}]})
  testState.settings=new SettingsStore(data,registry)
  settings.save({...settings.get(),claudeDailyBudgetUsd:1})
  testState.availability=new AvailabilityStore(data,()=>settings.get(),now=>jobs.todayAnthropicCost(now),undefined,Date.now,()=>registry.quotaConnections())
  testState.jobs=new JobManager(data,settings,()=>{},()=>{},availability,registry)
  script.answer=async o=>o.agent!==reader.agent ? undefined : {ok:false,error:'read requested',
    failure:{kind:'permission',message:'read requested',readPaths:['README.md']},usage:{costUsd:.5,inputTokens:12}}
  const {id}=await ask([reader,astra])
  const pending=await pendingPermission('file_read')
  expect(availability!.list().find(row=>row.agent===reader.agent)?.todayCostUsd).toBe(.5)
  availability!.recordAnalystCost('anthropic',.5)
  jobs.approvals.resolve(pending.id,'allow_once')
  const done=await settle(id)
  expect(script.reads.filter(o=>o.agent===reader.agent)).toHaveLength(1)
  expect(done.consensus?.opinions[0]).toMatchObject({status:'error',quota:true,error:expect.stringContaining('预算已用完'),usage:{costUsd:.5,inputTokens:12}})
  expect(availability!.unavailable(reader.agent)?.todayCostUsd).toBe(1)
})

it('repairs the rejected Astra draft on Astra after Sol and never runs the lower-ranked Luna', async () => {
  const trace = traceCheckpoints()
  const {refs:[sol,strong,luna]} = systemRetryFixture()
  const executions: {model:string; staged:string; prompt:string}[] = []
  script.exec = async (cwd,model,prompt) => {
    executions.push({model,prompt,staged:await git(cwd,'diff','--cached','--','system.txt')})
    appendFileSync(join(cwd,'system.txt'),'delivery-'+executions.length+'\n')
    return true
  }
  let reviews = 0
  script.review = () => ({pass:++reviews === 3,feedback:'REPAIR-ASSERTION-'+reviews})
  const job = await settle((await auto()).id)
  const task = job.subtasks[0]
  expect(job.status).toBe('review')
  expect(task.capabilityPick?.metric.score).toBe(78.6)
  expect(task.ladder).toEqual([sol,strong])
  expect(task.attempts.map(a=>a.ref)).toEqual([sol,strong,strong])
  expect(task.attempts.map(a=>a.failureCode)).toEqual(['review-rejected','review-rejected',undefined])
  expect(task.attempts.map(a=>a.selection)).toMatchObject([
    {transition:'initial',rank:3,score:78.6,localSamples:0},
    {transition:'escalate',from:sol,rank:5,fromRank:3,score:75.8,fromScore:78.6,draftFromAttempt:1},
    {transition:'self-retry',from:strong,trigger:'quality',auto:true,score:75.8,draftFromAttempt:2}
  ])
  expect(task.attempts[2].result).toBe('passed')
  expect(executions.map(e=>e.model)).toEqual([sol.model,strong.model,strong.model])
  expect(script.calls).not.toContain('exec:'+luna.model)
  expect(executions[1]).toMatchObject({staged:expect.stringContaining('+delivery-1'),prompt:expect.stringContaining('REPAIR-ASSERTION-1')})
  expect(executions[2]).toMatchObject({staged:expect.stringContaining('+delivery-2'),prompt:expect.stringContaining('REPAIR-ASSERTION-2')})
  expect(executions[2].staged).toContain('+delivery-1')
  expect(await git(repo,'show',job.branch+':system.txt')).toBe('delivery-1\ndelivery-2\ndelivery-3\n')
  expect(trace()).toMatchSnapshot()
  expect(await git(repo,'for-each-ref','refs/baton/drafts')).toBe('')
})

it('retains Astra’s rejected commit when its quota expires while an unauthorized lower tier remains available', async () => {
  const {refs:[sol,strong,luna]} = systemRetryFixture(true)
  let reviews = 0
  script.review = () => {
    if (++reviews === 2) availability!.observeError(strong.agent,'429 insufficient_quota')
    return {pass:false,feedback:'QUOTA-DRAFT-'+reviews}
  }
  const job = await settle((await auto()).id)
  const task = job.subtasks[0], draft = task.attempts.findLast(a=>a.pinned)!
  expect(job.status).toBe('failed')
  expect(availability!.unavailable(strong.agent)?.state).toBe('blocked')
  expect(availability!.unavailable(luna.agent)).toBeUndefined()
  expect(task.stopReason).toMatch(/暂不可用.*未自动降.*已保留/)
  const alternatives = await jobs.getSubtaskFallbacks(job.id,task.id)
  expect(alternatives.choices).toContainEqual(luna)
  expect(alternatives.expectedDraftSha).toBe(draft.candidateRevision)
  const report = readFileSync(jobs.writeRunReport(job.id),'utf8')
  expect(report).toContain(luna.model.split('@')[0])
  expect(report).toMatch(/26(?:\.0)?\s*分/)
  expect(script.calls.filter(c=>c.startsWith('exec:'))).toEqual(['exec:'+sol.model,'exec:'+strong.model])
  expect(draft).toMatchObject({ref:strong,failureCode:'review-rejected',feedback:expect.stringContaining('QUOTA-DRAFT-2')})
  expect((await git(repo,'rev-parse','refs/baton/drafts/'+task.id+'/'+draft.n)).trim()).toBe(draft.candidateRevision)
})

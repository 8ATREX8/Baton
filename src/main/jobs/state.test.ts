import { expect, it } from 'vitest'
import type { Attempt, JobInfo, SubtaskInfo } from '../../shared/types'
import { canMerge } from '../../shared/jobs'
import { assertJobInvariants, downstreamCount, migrateFailures, moveAttempt, moveJob, moveTask, resumeAttempt, reviewOutcome, schedule, settleAttempt, startAttempt } from './state'

const ref = { agent: 'codex', model: 'a' }
function task(key: string, status: SubtaskInfo['status'], dependsOn: string[] = []): SubtaskInfo {
  return { id: key, key, status, dependsOn, title: key, prompt: key, acceptance: key,
    type: 'feature', difficulty: 2, ladder: [ref], attempts: [] }
}
function job(subtasks: SubtaskInfo[]): JobInfo {
  return { id:'j', mode:'auto', status:'failed', title:'job', prompt:'test', repoPath:'repo',
    branch:'j', baseBranch:'main', worktreePath:'tree', createdAt:0, subtasks }
}

it('blocks transitive dependents in any order and returns independent work within capacity', () => {
  const tasks = [task('leaf','waiting',['child']), task('child','waiting',['bad']), task('bad','failed'),
    task('done','passed'), task('free','waiting',['done']), task('next','waiting')]
  expect(schedule(tasks, 1)).toEqual({ blocked: [tasks[1], tasks[0]], ready: [tasks[4]] })
  expect(schedule(tasks, 0).ready).toEqual([])
  expect(tasks[0].status).toBe('waiting')
})

it('prioritizes ready tasks by distinct transitive dependents, preserving plan order on a tie', () => {
  const tasks = [task('leaf','waiting'), task('other','waiting'), task('base','waiting'),
    task('left','waiting',['base']), task('right','waiting',['base']), task('end','waiting',['left','right'])]
  expect(downstreamCount(tasks,'base')).toBe(3)
  expect(schedule(tasks).ready.map(s=>s.key)).toEqual(['base','leaf','other'])
  expect(schedule(tasks,1).ready).toEqual([tasks[2]])
})

it('permits only dependency-closed accepted code in a partial merge', () => {
  const j = job([task('good','passed'), task('bad','failed'), task('leaf','blocked',['bad'])])
  expect(canMerge(j)).toBe(false) // Old summaries alone do not identify a publishable commit.
  j.subtasks[0].attempts = [{n:1,ref,startedAt:0,phase:'integrated',result:'passed',baseRevision:'base',
    candidateRevision:'approved',checkedRevision:'approved',reviewers:[ref],reviews:[{ref,pass:true,feedback:''}]}]
  expect(canMerge(j)).toBe(true)
  expect(canMerge({ ...j, status: 'running' })).toBe(false)
  expect(canMerge({ ...j, mode: 'consensus' })).toBe(false)
  j.subtasks[0].dependsOn = ['bad']
  expect(canMerge(j)).toBe(false)
  j.subtasks = [task('read','passed')]
  j.subtasks[0].type = 'inspect'
  expect(canMerge(j)).toBe(false)
})

it('rejects invalid state transitions and permits an explicit retry before integration', () => {
  const j = job([task('x','failed')]), s = j.subtasks[0]
  expect(() => moveTask(s, 'passed')).toThrow('无效状态')
  moveJob(j, 'running')
  moveTask(s, 'waiting')
  moveTask(s, 'running')
  moveTask(s, 'verifying')
  moveTask(s, 'passed')
  moveJob(j, 'review')
  moveJob(j, 'merged')
  expect(() => moveJob(j, 'running')).toThrow('无效状态')
})

it('distinguishes a missing decision from an explicit rejection, including an empty rejection reason', () => {
  const peer = { agent:'claude', model:'b' }
  const a: Attempt = { n:1, ref, startedAt:0, reviewers:[ref, peer], reviews:[{ref, pass:true, feedback:''}] }
  expect(reviewOutcome(a)).toBe('incomplete')
  a.reviews!.push({ ref:peer, pass:false, feedback:'', error:'网络中断' })
  expect(reviewOutcome(a)).toBe('incomplete')
  a.reviews!.push({ ref:peer, pass:false, feedback:'' })
  expect(reviewOutcome(a)).toBe('rejected')
})

it('resumes the same attempt at its saved phase, including host verification after review or integration', () => {
  const a = startAttempt(1, ref, 0)
  moveAttempt(a, 'checking')
  moveAttempt(a, 'reviewing')
  settleAttempt(a, 'error', 'quota', 5)
  expect(a).toMatchObject({ phase:'reviewing', result:'error', cause:'quota', finishedAt:5 })
  resumeAttempt(a)
  expect([a.phase,a.result,a.cause,a.finishedAt]).toEqual(['reviewing',undefined,undefined,undefined])
  moveAttempt(a, 'checking')
  moveAttempt(a, 'integrating')
  moveAttempt(a, 'checking')
  moveAttempt(a, 'integrating')
  moveAttempt(a, 'integrated')
  settleAttempt(a, 'passed')
  expect(() => moveAttempt(a, 'reviewing')).toThrow('无效状态流转 integrated → reviewing')
  expect(() => resumeAttempt(a)).toThrow()
})

it('keeps skipped attempts and direct-to-integration runs distinct from quality rejections', () => {
  const a = startAttempt(1,ref)
  settleAttempt(a,'skipped','quota')
  expect(a).toMatchObject({phase:'executing',result:'skipped',cause:'quota'})
  const b = startAttempt(2,ref)
  moveAttempt(b,'integrating')
  moveAttempt(b,'integrated')
  settleAttempt(b,'passed')
  const c = startAttempt(3,ref)
  moveAttempt(c,'checking')
  moveAttempt(c,'rejected')
  settleAttempt(c,'failed','quality')
  expect(() => moveAttempt(c,'executing')).toThrow('无效状态流转 rejected → executing')
})

it('only assigns a phase to old records when an explicit transition begins', () => {
  const legacy: Attempt = {n:1,ref,startedAt:0,result:'failed'}
  const s = task('old','failed')
  s.attempts = [legacy]
  assertJobInvariants(job([s]))
  expect(legacy).not.toHaveProperty('phase')
  for (const phase of ['executing','checking','reviewing','integrating'] as const) {
    const resumed = {...legacy}
    moveAttempt(resumed,phase)
    expect(resumed.phase).toBe(phase)
  }
  expect(() => moveAttempt(legacy,'integrated')).toThrow('无效状态流转 undefined → integrated')
})

it('checks job, subtask and attempt agreement without rewriting inspection or manual text-only history', () => {
  const s = task('change','running'), j = job([s])
  j.status = 'review'
  expect(() => assertJobInvariants(j)).toThrow('未通过的子任务')
  s.status = 'passed'
  const a = startAttempt(1,ref)
  s.attempts.push(a)
  settleAttempt(a,'passed')
  expect(() => assertJobInvariants(j)).toThrow('末次尝试未完成')
  s.type = 'inspect'
  assertJobInvariants(j)
  s.type = 'feature'
  assertJobInvariants({...j,mode:'manual',status:'answered',answer:'只读回复'})
  moveAttempt(a,'integrating')
  moveAttempt(a,'integrated')
  assertJobInvariants(j)
  expect(() => assertJobInvariants({...j,subtasks:[{...s,attempts:[{...a,finishedAt:undefined}]}]})).toThrow('结束时间与结果')
  expect(() => assertJobInvariants({...j,subtasks:[{...s,attempts:[{...a,result:'failed'}]}]})).toThrow('已集成')
})

it('reads old failure records without overwriting a current structured failure code', () => {
  const j = job([task('x','failed')])
  j.subtasks[0].attempts = [
    { n:1, ref, startedAt:0, feedback:'模型无法连接', reviews:[{ ref, pass:false, feedback:'', error:'network' }] },
    { n:2, ref, startedAt:1, feedback:'没有产生任何代码改动。后续说明' },
    { n:3, ref, startedAt:2, feedback:'新文案', failureCode:'merge-conflict' }
  ]
  migrateFailures(j)
  expect(j.subtasks[0].attempts.map(a => a.failureCode)).toEqual(['review-call-failed','no-changes','merge-conflict'])
})

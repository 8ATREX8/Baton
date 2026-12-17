import { expect, it } from 'vitest'
import type { ApprovalRequest, JobInfo } from '../../shared/types'
import { jobSummary } from '../../shared/jobSync'
import type { HistoryRow, JobSummary } from '../../shared/jobSync'
import { DISMISSED_NEEDS_KEY, groupConversations, groupOf, isNeedDismissed, loadDismissedNeeds, needReason, needTokens,
  pruneResumedDismissals, saveDismissedNeeds } from './historyGroups'

const now = new Date(2026, 10, 26, 15, 0)
const at = (days: number, hour = 9) => +new Date(2026, 10, 26 - days, hour, 0)
const summary = (id: string, over: Partial<JobSummary> = {}): JobSummary => ({ id, title: id, prompt: id, repoPath: 'C:/p', mode: 'auto', status: 'answered',
  createdAt: at(0), pendingChanges: false, activeConnections: [], ...over })
const job = (id: string, over: Partial<JobInfo> = {}): JobInfo => ({ id, title: id, prompt: id, repoPath: 'C:/p', mode: 'auto', status: 'answered',
  createdAt: at(0), branch: '', baseBranch: 'main', worktreePath: '', subtasks: [], ...over })
const ask = (jobId: string): ApprovalRequest => ({ id: 'a-' + jobId, jobId, taskId: 't', agent: 'c', model: 'm', kind: 'file_write', toolName: 'Write',
  title: '编辑', detail: '', similarKey: 'w', createdAt: 1 })

it('puts approvals first among the reasons, then unmerged changes, then a failed latest turn', () => {
  expect(needReason([summary('a', { status: 'review' })], [ask('a'), ask('a')])).toEqual({ kind: 'approval', count: 2 })
  expect(needReason([summary('a', { status: 'review' })], [ask('other')])).toEqual({ kind: 'merge' })
  // A failed or cancelled round whose accepted part still waits to be merged.
  expect(needReason([summary('a', { status: 'cancelled', pendingChanges: true })], [])).toEqual({ kind: 'merge' })
  expect(needReason([job('a', { status: 'failed', subtasks: [{ id: 't', key: 't', title: 't', prompt: '', type: 'feature', difficulty: 1,
    acceptance: '', dependsOn: [], status: 'passed', ladder: [], attempts: [] }] })], [])).toEqual({ kind: 'merge' })
  expect(needReason([summary('a', { status: 'answered' }), summary('b', { status: 'failed' })], [])).toEqual({ kind: 'failed' })
  // An earlier failure that a later turn moved past no longer waits on the user, nor does a cancelled turn.
  expect(needReason([summary('a', { status: 'failed' }), summary('b')], [])).toBeUndefined()
  expect(needReason([summary('a', { status: 'cancelled' })], [])).toBeUndefined()
})

it('groups the rest as running, today, yesterday or earlier by the latest turn', () => {
  expect(groupOf([summary('a', { status: 'queued' })], [], now)).toBe('running')
  expect(groupOf([summary('a', { status: 'running', createdAt: at(5) })], [], now)).toBe('running')
  expect(groupOf([summary('a', { createdAt: at(0, 0) })], [], now)).toBe('today')
  expect(groupOf([summary('a', { createdAt: at(1, 23) })], [], now)).toBe('yesterday')
  expect(groupOf([summary('a', { createdAt: at(1, 0) })], [], now)).toBe('yesterday')
  expect(groupOf([summary('a', { createdAt: at(2, 23) })], [], now)).toBe('earlier')
  expect(groupOf([summary('old', { createdAt: at(9) }), summary('new', { createdAt: at(0) })], [], now)).toBe('today')
  // Waiting on the user outranks running.
  expect(groupOf([summary('a', { status: 'running' })], [ask('a')], now)).toBe('needs')
})

it('lists groups in a fixed order, keeps the incoming order inside each, and leaves out empty groups', () => {
  const rows: HistoryRow[][] = [[summary('t1')], [summary('old', { createdAt: at(4) })], [summary('r', { status: 'running' })],
    [summary('t2')], [summary('m', { status: 'review' })]]
  const groups = groupConversations(rows, [], now)
  expect(groups.map(g => [g.id, g.conversations.map(c => c[0].id)])).toEqual([
    ['needs', ['m']], ['running', ['r']], ['today', ['t1', 't2']], ['earlier', ['old']]])
})

it('keeps a pinned conversation in the group it was shown in, and places the others afresh', () => {
  const rows: HistoryRow[][] = [[summary('t1')], [summary('t2')]]
  const pinned = new Map([['t1', 'today' as const]])
  // t1 now waits for approval, but the pointer is over the list: it stays put until released.
  expect(groupConversations(rows, [ask('t1'), ask('t2')], now, pinned).map(g => [g.id, g.conversations.map(c => c[0].id)]))
    .toEqual([['needs', ['t2']], ['today', ['t1']]])
  expect(groupConversations(rows, [ask('t1')], now).map(g => g.id)).toEqual(['needs', 'today'])
})

it('dismisses passive merge/failure reminders without hiding live approvals or newer pending turns', () => {
  const mixed: HistoryRow[] = [
    summary('m1', { status: 'review', createdAt: at(1), finishedAt: 1000 }),
    summary('f1', { status: 'failed', createdAt: at(0), finishedAt: 1100 })
  ]
  const tokens = needTokens(mixed)
  expect(tokens).toEqual(['merge:m1:review:1000', 'failed:f1:1100'])
  const dismissed = { m1: tokens }

  // Both passive reasons are dismissed together, so the conversation falls back to its day group.
  expect(isNeedDismissed(mixed, dismissed)).toBe(true)
  expect(needReason(mixed, [], dismissed)).toBeUndefined()
  expect(groupOf(mixed, [], now, dismissed)).toBe('today')
  expect(groupConversations([mixed], [], now, undefined, dismissed).map(g => g.id)).toEqual(['today'])

  // A later normal reply keeps the old dismissed merge quiet.
  const withAnswered: HistoryRow[] = [...mixed, summary('ok', { status: 'answered', createdAt: at(0), finishedAt: 1200 })]
  expect(isNeedDismissed(withAnswered, dismissed)).toBe(true)
  expect(needReason(withAnswered, [], dismissed)).toBeUndefined()

  // A new unmerged change or new failure automatically surfaces again.
  const withNewMerge: HistoryRow[] = [...mixed, summary('m2', { status: 'review', createdAt: at(0), finishedAt: 1300 })]
  expect(isNeedDismissed(withNewMerge, dismissed)).toBe(false)
  expect(needReason(withNewMerge, [], dismissed)).toEqual({ kind: 'merge' })
  const withNewFail: HistoryRow[] = [...mixed, summary('f2', { status: 'failed', createdAt: at(0), finishedAt: 1400 })]
  expect(isNeedDismissed(withNewFail, dismissed)).toBe(false)
  expect(needReason(withNewFail, [], dismissed)).toEqual({ kind: 'merge' })

  // A live approval request always takes priority over any dismissed passive reminder.
  expect(needReason(mixed, [ask('f1')], dismissed)).toEqual({ kind: 'approval', count: 1 })
  expect(groupOf(mixed, [ask('f1')], now, dismissed)).toBe('needs')
})

it('surfaces retried outcomes on the same job id and prunes dismissals when that job resumes', () => {
  const failedOnce: HistoryRow[] = [summary('j1', { status: 'failed', pendingChanges: true, finishedAt: 1000 })]
  const dismissed = { j1: needTokens(failedOnce) }
  expect(isNeedDismissed(failedOnce, dismissed)).toBe(true)

  // Resuming the same job and failing again (or reaching review with more accepted changes) produces a new outcome version.
  const failedAgain: HistoryRow[] = [summary('j1', { status: 'failed', pendingChanges: true, finishedAt: 2000 })]
  expect(isNeedDismissed(failedAgain, dismissed)).toBe(false)
  expect(needReason(failedAgain, [], dismissed)).toEqual({ kind: 'merge' })

  const reachedReview: HistoryRow[] = [summary('j1', { status: 'review', pendingChanges: true, finishedAt: 1000 })]
  expect(isNeedDismissed(reachedReview, dismissed)).toBe(false)
  expect(needReason(reachedReview, [], dismissed)).toEqual({ kind: 'merge' })

  // Pruning drops tokens for the resumed job while keeping dismissals on untouched turns in the same conversation.
  const withFollowUp: HistoryRow[] = [summary('j1', { status: 'review', finishedAt: 1000 }), summary('j2', { status: 'running' })]
  const kept = { j1: needTokens([withFollowUp[0]]) }
  expect(pruneResumedDismissals(kept, [withFollowUp])).toBe(kept)

  const resumedSameJob: HistoryRow[] = [summary('j1', { status: 'running' })]
  expect(pruneResumedDismissals(dismissed, [resumedSameJob])).toEqual({})
})

it('loads and saves dismissed reminders safely even when storage holds malformed data', () => {
  const store = new Map<string, string>()
  const prev = globalThis.localStorage
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v)
    }
  })
  try {
    expect(loadDismissedNeeds()).toEqual({})
    store.set(DISMISSED_NEEDS_KEY, '{bad json')
    expect(loadDismissedNeeds()).toEqual({})
    store.set(DISMISSED_NEEDS_KEY, JSON.stringify({ ok: ['merge:a', 123, ''], bad: 'nope', empty: [] }))
    expect(loadDismissedNeeds()).toEqual({ ok: ['merge:a'] })
    saveDismissedNeeds({ c1: ['merge:c1'] })
    expect(loadDismissedNeeds()).toEqual({ c1: ['merge:c1'] })
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prev })
  }
})

it('shows verification for an edited SOUL version on both summary and detail, with a new reminder after another edit',()=>{
  const edited=job('edit',{status:'review',dispatchSoul:'manual',workbench:{base:'base',head:'new'}})
  expect(needReason([edited],[])).toEqual({kind:'verify'})
  expect(needReason([jobSummary(edited)],[])).toEqual({kind:'verify'})
  const next=job('edit',{...edited,workbench:{base:'base',head:'next'}})
  expect(needTokens([jobSummary(edited)])).not.toEqual(needTokens([next]))
})

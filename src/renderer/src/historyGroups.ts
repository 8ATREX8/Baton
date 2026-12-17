import { msg } from '../../shared/locale'
import type { ApprovalRequest } from '../../shared/types'
import type { HistoryRow } from '../../shared/jobSync'
import { hasPassedChanges, needsWorkbenchReview } from '../../shared/jobs'

export type GroupId = 'needs' | 'running' | 'today' | 'yesterday' | 'earlier'
export const GROUP_LABEL: Record<GroupId, string> = { get needs() { return msg('需要你处理') }, get running() { return msg('进行中') }, get today() { return msg('今天') }, get yesterday() { return msg('昨天') }, get earlier() { return msg('更早') } }
const ORDER: GroupId[] = ['needs', 'running', 'today', 'yesterday', 'earlier']
const ACTIVE = ['queued', 'planning', 'running']

export const DISMISSED_NEEDS_KEY = 'baton.dismissedNeeds'
export type DismissedNeeds = Readonly<Record<string, readonly string[]>>

/** Why a conversation waits on the user, most pressing first; undefined when it does not. */
export type NeedReason = { kind: 'approval'; count: number } | { kind: 'verify' } | { kind: 'merge' } | { kind: 'failed' }

export function pendingEdit(row: HistoryRow) {
  if (row.status !== 'review') return
  return 'pendingChanges' in row ? row.pendingEdit : needsWorkbenchReview(row) ? row.workbench?.head : undefined
}

/** A turn whose accepted changes are still waiting to be merged into the project. */
export function waitsForMerge(row: HistoryRow) {
  return row.status === 'review' || (['failed', 'cancelled'].includes(row.status) &&
    ('pendingChanges' in row ? row.pendingChanges : hasPassedChanges(row)))
}

/** Passive attention reasons (unmerged changes or a failed latest turn) that the user may choose to dismiss from the sidebar. */
export function needTokens(turns: HistoryRow[]): string[] {
  const tokens = turns.filter(waitsForMerge).map(turn => pendingEdit(turn) ? `verify:${turn.id}:${pendingEdit(turn)}` : `merge:${turn.id}:${turn.status}:${turn.finishedAt ?? ''}`)
  const last = turns[turns.length - 1]
  if (last.status === 'failed') tokens.push(`failed:${last.id}:${last.finishedAt ?? ''}`)
  return tokens
}

function tokenTurnId(token: string): string {
  const first = token.indexOf(':')
  if (first < 0) return ''
  const second = token.indexOf(':', first + 1)
  return second < 0 ? token.slice(first + 1) : token.slice(first + 1, second)
}

/** Drops stale dismissals for turns that resumed running (e.g. via retrySubtask), keeping other dismissed turns intact. */
export function pruneResumedDismissals(dismissed: DismissedNeeds, conversations: readonly HistoryRow[][]): DismissedNeeds {
  let next: Record<string, readonly string[]> | undefined
  for (const turns of conversations) {
    const id = turns[0]?.id
    const saved = id ? dismissed[id] : undefined
    if (!saved?.length) continue
    const resumed = new Set(turns.filter(turn => ACTIVE.includes(turn.status)).map(turn => turn.id))
    if (!resumed.size) continue
    const kept = saved.filter(token => !resumed.has(tokenTurnId(token)))
    if (kept.length === saved.length) continue
    next ??= { ...dismissed }
    if (kept.length) next[id] = kept
    else delete next[id]
  }
  return next ?? dismissed
}

/** True when the conversation has passive attention reasons and every current one has been dismissed by the user. */
export function isNeedDismissed(turns: HistoryRow[], dismissed?: DismissedNeeds): boolean {
  const tokens = needTokens(turns)
  if (!tokens.length) return false
  const saved = dismissed?.[turns[0].id]
  return !!saved && tokens.every(token => saved.includes(token))
}

export function loadDismissedNeeds(): DismissedNeeds {
  try {
    const raw = JSON.parse(localStorage.getItem(DISMISSED_NEEDS_KEY) ?? 'null')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string[]> = {}
    for (const [id, value] of Object.entries(raw)) {
      if (Array.isArray(value)) {
        const list = value.filter((item): item is string => typeof item === 'string' && !!item)
        if (list.length) out[id] = list
      }
    }
    return out
  } catch { return {} }
}

export function saveDismissedNeeds(dismissed: DismissedNeeds) {
  try { localStorage.setItem(DISMISSED_NEEDS_KEY, JSON.stringify(dismissed)) } catch { /* lasts for this window only */ }
}

export function needReason(turns: HistoryRow[], approvals: ApprovalRequest[], dismissed?: DismissedNeeds): NeedReason | undefined {
  const count = approvals.filter(request => turns.some(turn => turn.id === request.jobId)).length
  if (count) return { kind: 'approval', count }
  if (isNeedDismissed(turns, dismissed)) return undefined
  if (turns.some(pendingEdit)) return { kind: 'verify' }
  if (turns.some(waitsForMerge)) return { kind: 'merge' }
  if (turns[turns.length - 1].status === 'failed') return { kind: 'failed' }
}

function dayGroup(at: number, now: Date): GroupId {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  if (at >= +start) return 'today'
  start.setDate(start.getDate() - 1)
  return at >= +start ? 'yesterday' : 'earlier'
}

/** Which group a conversation belongs in right now. */
export function groupOf(turns: HistoryRow[], approvals: ApprovalRequest[], now: Date, dismissed?: DismissedNeeds): GroupId {
  if (needReason(turns, approvals, dismissed)) return 'needs'
  if (turns.some(turn => ACTIVE.includes(turn.status))) return 'running'
  return dayGroup(turns[turns.length - 1].createdAt, now)
}

/**
 * The sidebar's groups in display order, each keeping the order the conversations came in (newest first).
 * `pinned` keeps a conversation in a group it was shown in before, so rows do not move while the pointer is
 * over the list; conversations it does not mention are placed afresh.
 */
export function groupConversations(conversations: HistoryRow[][], approvals: ApprovalRequest[], now: Date,
  pinned?: ReadonlyMap<string, GroupId>, dismissed?: DismissedNeeds): { id: GroupId; conversations: HistoryRow[][] }[] {
  const groups = new Map<GroupId, HistoryRow[][]>(ORDER.map(id => [id, []]))
  for (const turns of conversations) groups.get(pinned?.get(turns[0].id) ?? groupOf(turns, approvals, now, dismissed))!.push(turns)
  return ORDER.filter(id => groups.get(id)!.length).map(id => ({ id, conversations: groups.get(id)! }))
}

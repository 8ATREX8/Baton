import type { Attempt, ModelOption, ModelRef, Strategy, SubtaskInfo } from '../../shared/types'
import { modelRank } from '../../shared/dispatchPresets'
import { actuallyExecuted } from '../../shared/attemptSelection'
import { bandFor } from '../core/router'
import { excerpt } from './handoffLedger'

export const REVIEW_REJECTION_BREAKER_LIMIT = 3

export interface ReviewRejectionBreaker {
  reason: 'limit' | 'same-reason'
  rounds: number
  summaries: string[]
}

function normalizeReviewReason(a: Attempt): string {
  const raw = a.reviews?.length
    ? a.reviews.filter(r => !r.pass && !r.error).map(r => {
        const rejected = r.outcomes?.filter(o => o.status === 'rejected').map(o => `${o.key}:${o.evidence}`).join('\n') ?? ''
        return [r.feedback, rejected].filter(Boolean).join('\n')
      }).join('\n')
    : (a.feedback ?? '')
  return raw
    .replace(/【[^】\n]+】/g, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase()
}

function summarizeRejectedAttempt(a: Attempt): string {
  const text = (a.feedback ?? '').replace(/【[^】\n]+】/g, '').replace(/\s+/g, ' ').trim()
  return `第 ${a.n} 次：${text ? excerpt(text, 100) : '验收未通过'}`
}

/**
 * Trip the automatic review-rejection circuit breaker when consecutive quality review rejections
 * fail to converge: either reaching REVIEW_REJECTION_BREAKER_LIMIT consecutive rounds, or
 * repeating substantially identical rejection feedback twice without escalating to a higher tier.
 */
export function reviewRejectionBreaker(attempts: Attempt[], catalog: RetryCatalog): ReviewRejectionBreaker | undefined {
  const actual = attempts.filter(a => a.result !== 'skipped')
  const streak: Attempt[] = []
  for (let i = actual.length - 1; i >= 0; i--) {
    const a = actual[i]
    if (a.fallbackDraftSha || a.failureCode !== 'review-rejected' || a.cause !== 'quality') break
    streak.unshift(a)
  }
  if (streak.length >= REVIEW_REJECTION_BREAKER_LIMIT) {
    return { reason: 'limit', rounds: streak.length, summaries: streak.map(summarizeRejectedAttempt) }
  }
  if (streak.length >= 2) {
    const prev = streak[streak.length - 2]
    const curr = streak[streak.length - 1]
    const prevRank = prev.selection?.rank ?? rankFor(prev.ref, catalog)
    const currRank = curr.selection?.rank ?? rankFor(curr.ref, catalog)
    const sameOrLowerTier = prevRank !== undefined && currRank !== undefined
      ? currRank <= prevRank
      : sameExecutor(prev.ref, curr.ref)
    if (sameOrLowerTier) {
      const prevReason = normalizeReviewReason(prev)
      const currReason = normalizeReviewReason(curr)
      if (prevReason.length >= 2 && prevReason === currReason) {
        return { reason: 'same-reason', rounds: streak.length, summaries: streak.map(summarizeRejectedAttempt) }
      }
    }
  }
}

export function formatReviewBreakerStopReason(breaker: ReviewRejectionBreaker, draft?: Attempt): string {
  const base = `连续 ${breaker.rounds} 轮复审未收敛，已保留最新草稿供你审阅决定`
  const cause = breaker.reason === 'same-reason' ? '（同档位连续返回相同退回理由）' : ''
  const draftNote = draft ? `（第 ${draft.n} 次尝试草稿${draft.checkedRevision ? '，已通过宿主检查' : ''}）` : ''
  const summaries = breaker.summaries.length ? '。各轮评审摘要：' + breaker.summaries.join('；') : ''
  return base + cause + draftNote + summaries
}

export const sameExecutor = (a: ModelRef, b: ModelRef) => a.agent === b.agent && a.model === b.model
export type RetryCatalog = Record<string, ModelOption[]>

export function rankFor(ref: ModelRef, catalog: RetryCatalog) {
  const option = catalog[ref.agent]?.find(m => m.id === ref.model)
  return option && modelRank(option)
}

export function retryFloor(task: SubtaskInfo, strategy: Strategy, catalog: RetryCatalog) {
  const saved = task.attempts.find(a => a.selection?.floorRank !== undefined)?.selection?.floorRank
  const baseRank = strategy.ladders[bandFor(task.type,task.difficulty)].map(ref => rankFor(ref,catalog)).find(rank => rank !== undefined)
  return saved ?? baseRank ?? (task.attempts.some(actuallyExecuted) ? 5 : undefined)
}

function hasRepairEvidence(a: Attempt) {
  if (a.phase !== 'rejected' || a.cause !== 'quality' || !a.pinned || !a.candidateRevision || !a.feedback?.trim()) return false
  if (a.failureCode === 'review-rejected') {
    if (a.reviews?.length) return a.reviews.some(r => !r.pass && !r.error && !!r.feedback.trim())
    return !a.feedback.includes('验收员未说明原因')
  }
  return a.failureCode === 'check-failed' && !!a.feedback.replace(/^检查命令未通过[^：\n]*[：:]?\s*/, '').trim()
}

// A user-authorized lower tier is a single side attempt. It cannot move the ordinary ladder's cursor or floor.
const executedOnLadder = (a: Attempt) => !a.fallbackDraftSha && actuallyExecuted(a)

export function retryStart(task: SubtaskInfo) {
  const last = task.attempts.findLast(executedOnLadder)
  if (!last) return 0
  const i = last.rung ?? task.ladder.findIndex(r => sameExecutor(r,last.ref))
  return Math.max(0,i) + (last.phase === 'rejected' ? 1 : 0)
}

export interface RungChoice { rung: number; ref: ModelRef; repair?: 'auto' | 'manual' }

export function nextRung(task: SubtaskInfo, start: number, floor: number | undefined, catalog: RetryCatalog,
  allowed: (ref: ModelRef) => boolean, available: (ref: ModelRef) => boolean, manual: boolean): RungChoice | undefined {
  if (!manual && reviewRejectionBreaker(task.attempts, catalog)) return undefined
  const last = task.attempts.findLast(executedOnLadder)
  const rejected = task.attempts.findLast(a => executedOnLadder(a) && a.phase === 'rejected' && a.cause === 'quality')
  // Legacy attempts can outlive a removed model. Only the highest tier is a safe replacement then.
  const rankOf = (a?: Attempt) => a ? a.selection?.rank ?? rankFor(a.ref,catalog) ?? 5 : 0
  const min = Math.max(floor ?? 0,rankOf(rejected),rankOf(last))
  const permitted = (ref: ModelRef) => allowed(ref) && (rankFor(ref,catalog) ?? 0) >= min
  const rung = task.ladder.findIndex((ref,i) => i >= start && permitted(ref))
  const remaining = rung >= 0 && task.ladder.some((ref,i) => i >= rung && permitted(ref) && available(ref))
  if (!remaining && last && hasRepairEvidence(last) && permitted(last.ref) && available(last.ref)) {
    const spent = task.attempts.some(a => a.selection?.transition === 'self-retry' && a.selection.auto === true && actuallyExecuted(a))
    if (manual || !spent) return {rung:last.rung ?? Math.max(0,task.ladder.findIndex(r => sameExecutor(r,last.ref))),ref:last.ref,repair:manual ? 'manual' : 'auto'}
  }
  if (rung >= 0) return {rung,ref:task.ladder[rung]}
  // Ordinary user continuation may retry an exhausted executor after a cancellation or a non-quality failure.
  if (manual && last && permitted(last.ref)) return {rung:last.rung ?? 0,ref:last.ref,repair:'manual'}
}

export const rankLabel = (rank: number | undefined) => rank ? ['低档','中低档','中档','中高档','高档'][rank-1] : '策略起步档'

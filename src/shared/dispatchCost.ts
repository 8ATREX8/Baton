import type { Attempt, BillingKind, ModelRef, Usage } from './types'

export interface Charge { kind: BillingKind | 'mixed'; usd?: number }
export function callCharge(ref: ModelRef | undefined, usage?: Usage): Charge {
  const kind = usage?.billing ?? (ref?.agent === 'codex' || ref?.agent === 'claude' ? 'subscription' : 'unknown')
  const usd = usage?.costUsd
  return kind === 'api' && !usage?.incompleteCost && usd !== undefined && Number.isFinite(usd) && usd >= 0 ? {kind,usd} : {kind}
}

export function totalCharge(calls: Charge[]): Charge {
  const kind = calls.every(c => c.kind === calls[0]?.kind) ? calls[0]?.kind ?? 'unknown' : 'mixed'
  return kind === 'api' && calls.every(c => c.usd !== undefined) ?
    {kind,usd:calls.reduce((n,c) => n+c.usd!,0)} : {kind}
}

export function attemptCharge(a: Attempt, legacyReviewer?: ModelRef, asOf = Infinity): Charge {
  const calls = [callCharge(a.ref,a.usage)]
  const diagnosis = a.expertDiagnosis
  if (diagnosis?.ref && (diagnosis.finishedAt ?? Infinity) <= asOf) calls.push(callCharge(diagnosis.ref,diagnosis.usage))
  if (a.reviews?.length) calls.push(...a.reviews.map(r => callCharge(r.ref,r.usage)))
  else if (a.reviewUsage) calls.push(callCharge(legacyReviewer,a.reviewUsage))
  return totalCharge(calls)
}

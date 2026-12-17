import type { DailyUsage, Usage } from '../../shared/types'

export function nextMidnight(now: number) {
  return new Date(now).setHours(24, 0, 0, 0)
}

/** Normalized input already contains the cached input. Never charge those tokens twice. */
export function addUsage(previous: DailyUsage | undefined, usage: Usage, estimated = false): DailyUsage {
  const next = { usd: 0, tokens: 0, ...previous }
  if (usage.costUsd !== undefined && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) next.usd += usage.costUsd
  else next.unknownUsd = true
  if (usage.incompleteCost) next.unknownUsd = true
  if (usage.incompleteTokens) next.unknownTokens = true
  if (estimated) next.estimated = true
  for (const count of [usage.inputTokens, usage.outputTokens]) {
    if (count === undefined || !Number.isSafeInteger(count) || count < 0) next.unknownTokens = true
    else next.tokens += count
  }
  return next
}

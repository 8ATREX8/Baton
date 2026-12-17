import type { Usage } from './types'

export function sumUsage(all: (Usage | undefined)[]): Usage | undefined {
  let sum: Usage | undefined
  for (const usage of all) {
    if (usage?.incompleteCost) (sum ??= {}).incompleteCost = true
    if (usage?.incompleteTokens) (sum ??= {}).incompleteTokens = true
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cacheWrite1hTokens', 'costUsd'] as const) {
      const amount = usage?.[key]
      if (typeof amount !== 'number') continue
      sum ??= {}
      sum[key] = (sum[key] ?? 0) + amount
    }
  }
  return sum
}

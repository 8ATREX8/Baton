import type { BillingKind, DiscoveredModel, ModelConnection, TokenPrices, Usage } from './types'
import { modelReasoning } from './modelReasoning'

export const priceFields = ['input','output','cacheRead','cacheWrite','cacheWrite1h'] as const

export function billingKind(c?: Pick<ModelConnection,'billing'|'protocol'>): BillingKind {
  if (c?.billing) return c.billing
  if (c?.protocol.endsWith('-api')) return 'api'
  return c && c.protocol !== 'jsonl-cli' ? 'subscription' : 'unknown'
}

/** The editor prices a reasoning family even when the CLI takes an effort-specific ID. */
export function modelPrices(connection: ModelConnection | undefined, option: DiscoveredModel | string) {
  if (!connection?.prices) return
  if (typeof option === 'string') return connection.prices[option]
  const family = modelReasoning(option, connection.protocol)?.model
  return connection.prices[family ?? option.id] ?? connection.prices[option.id]
}

export function tokenCost(u: Usage, prices?: TokenPrices): number | undefined {
  if (!prices || u.incompleteTokens || u.inputTokens === undefined || u.outputTokens === undefined) return
  const read = u.cacheReadTokens ?? 0, write = u.cacheWriteTokens ?? 0, long = u.cacheWrite1hTokens ?? 0
  if (read + write > u.inputTokens || long > write) return
  if (write && u.cacheWrite1hTokens === undefined && prices.cacheWrite1h !== undefined && prices.cacheWrite !== prices.cacheWrite1h) return
  const counts = {input:u.inputTokens-read-write, output:u.outputTokens, cacheRead:read, cacheWrite:write-long, cacheWrite1h:long}
  let usd = 0
  for (const k of priceFields) {
    if (!counts[k]) continue
    const rate = prices[k]
    if (rate === undefined || !Number.isFinite(rate) || rate < 0) return
    usd += counts[k] * rate / 1_000_000
  }
  return usd
}

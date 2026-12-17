import { msg } from './locale'
import type { AgentAvailability, ConnectionBudget, DailyUsage, Settings } from './types'

export function validateBudgets(value: unknown): asserts value is Settings['connectionBudgets'] {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(msg('连接预算格式无效'))
  for (const [id, entry] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || id in Object.prototype || !entry || typeof entry !== 'object' ||
        Array.isArray(entry) || Object.keys(entry).some(k => !['dailyUsd', 'dailyTokens', 'avoidOverage'].includes(k)))
      throw new Error(msg('连接预算格式无效'))
    const { dailyUsd, dailyTokens, avoidOverage } = entry
    if (dailyUsd !== undefined && (!Number.isFinite(dailyUsd) || dailyUsd < 0))
      throw new Error(msg('每日美元上限必须是非负金额'))
    if (dailyTokens !== undefined && (!Number.isSafeInteger(dailyTokens) || dailyTokens < 0))
      throw new Error(msg('每日 Token 上限必须是非负整数'))
    if (avoidOverage !== undefined && typeof avoidOverage !== 'boolean') throw new Error(msg('付费额度开关无效'))
  }
}

export function avoidsOverage(settings: Settings, id: string, protocol?: string) {
  return settings.connectionBudgets?.[id]?.avoidOverage ??
    (protocol !== 'claude-cli' || settings.avoidClaudeOverage !== false)
}

/** Used both when ranking and just before a call. A per-connection choice overrides the legacy switch. */
export function canUseConnection(row?: AgentAvailability, legacyAllow = false) {
  return !row || row.state === 'ok' || (row.state === 'overage' && (row.allowOverage ?? legacyAllow))
}

export function budgetReason(limit: ConnectionBudget, usage?: DailyUsage): string | undefined {
  if (limit.dailyTokens === 0) return msg('每日 Token 上限为 0，已暂停调用')
  if (limit.dailyUsd === 0) return msg('每日美元上限为 0，已暂停调用')
  if (limit.dailyTokens !== undefined && (usage?.tokens ?? 0) >= limit.dailyTokens) return msg('已达每日 Token 上限')
  if (limit.dailyUsd !== undefined && (usage?.usd ?? 0) >= limit.dailyUsd * (1 - Number.EPSILON * 4)) return msg('已达每日美元上限')
  if (limit.dailyUsd !== undefined && usage?.unknownUsd) return msg('今日费用不完整，已暂停。请核对模型单价或改用 Token 上限')
  if (limit.dailyTokens !== undefined && usage?.unknownTokens) return msg('今日 Token 用量不完整，已暂停。请检查连接或调整上限')
}

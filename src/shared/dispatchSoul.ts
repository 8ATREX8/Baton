import { PROVIDER_FIRST } from './dispatchPresets'
import type { JobInfo, ModelRef, Settings, Strategy } from './types'

export const DEFAULT_DISPATCH_SOUL = `按特长、工具和可用性分工。界面交给熟悉交互的成员，并发、底层与集成测试交给稳健主力，只读摸底优先快速或本地模型。
目标明确且只涉及 1–3 个关联文件时一步完成。不清楚实现或大范围重构时才先做一次只读调查。
每个写入步骤指定 1–2 名合适候补，默认请另一厂商挑刺。只有一家时选同厂其他模型，仅有一个模型时依靠宿主检查和逐项清单。
不得绕过工作树隔离或削弱测试。缺少必要源码、权限或需求矛盾时说明阻塞并停手。`

export function effectiveDispatchSoul(settings: Pick<Settings, 'dispatchSoul'>) {
  return settings.dispatchSoul?.trim() || DEFAULT_DISPATCH_SOUL
}

export function modelNote(value: unknown) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0,120) : ''
}

export function modelRef(value: unknown): ModelRef | undefined {
  if (!value || typeof value !== 'object') return
  const {agent,model} = value as ModelRef
  if (typeof agent === 'string' && agent.trim() && typeof model === 'string' && model.trim())
    return {agent,model}
}

export const sameRef = (a?: ModelRef, b?: ModelRef) => !!a && !!b && a.agent === b.agent && a.model === b.model

function connectionPreset(id?: string) {
  return id?.startsWith('connection-') ? id.slice('connection-'.length) : undefined
}

export function captainConnection(settings?: Settings | null) {
  return connectionPreset(settings?.activeStrategyId) ?? settings?.lockedDispatchConnection
}

export type DispatchBounds = Pick<Strategy,'id'|'allowedConnection'|'allowedProvider'>

// Older conversations may only have a connection-* preset ID. Resolving a missing preset
// against today's default would silently broaden the next order's employee roster.
export function savedDispatchBounds(job: Pick<JobInfo,'strategy'|'strategyId'>): DispatchBounds | undefined {
  return job.strategy ?? (job.strategyId ? {id:job.strategyId} : undefined)
}

export function strategyConnection(strategy?: DispatchBounds) {
  return strategy?.allowedConnection ?? connectionPreset(strategy?.id)
}

// A stand-alone chat also stores a display preset. Only a restriction explicitly carried
// from dispatch is binding there. Older dispatch jobs can still carry just connection-*.
export function conversationConnection(job: Pick<JobInfo,'mode'|'strategy'|'strategyId'>) {
  return job.mode === 'auto' ? strategyConnection(savedDispatchBounds(job)) : job.strategy?.allowedConnection
}

// A historical provider restriction is an authorization boundary, independent of route scoring.
export function captainProvider(settings: Settings) {
  if (settings.activeStrategyId===PROVIDER_FIRST) return settings.providerOnly ? settings.preferredProvider : undefined
  return settings.customStrategies?.find(s=>s.id===settings.activeStrategyId)?.allowedProvider
}

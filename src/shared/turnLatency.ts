import { msg } from './locale'
/** Fixed labels only: no request, command, path, model metadata or output. */
export const turnLatencyPhases = {
  get 'host-admission'() { return msg('宿主接收与初始工作区') },
  get 'turn-queue'() { return msg('回合排队') },
  get 'turn-workspace'() { return msg('建立或恢复工作区') },
  get 'plan'() { return msg('规划') },
  get 'context'() { return msg('准备上下文') },
  get 'planner-call'() { return msg('规划模型调用') },
  get 'routing'() { return msg('路由解析') },
  get 'dependency-wait'() { return msg('等待前置依赖') },
  get 'slot-wait'() { return msg('等待派单槽位') },
  get attempt() { return msg('子任务处理') },
  get 'attempt-workspace'() { return msg('准备尝试工作区（含锁等待）') },
  get 'git-lock-wait'() { return msg('等待作业 Git 锁') },
  get 'final-review-call'() { return msg('终审模型调用') },
  get 'permission'() { return msg('准备执行权限') },
  get 'approval-wait'() { return msg('等待授权') },
  get 'execute'() { return msg('执行模型调用') },
  get 'reassess'() { return msg('调查后重估') },
  get 'quick-check'() { return msg('候选快检') },
  get 'related-check'() { return msg('候选补充测试') },
  get 'review'() { return msg('子任务验收') },
  get 'review-seat'() { return msg('评审席调用') },
  get 'integrate'() { return msg('集成候选') },
  get 'final-review'() { return msg('整单终审') },
  get 'final-check'() { return msg('合并前检查') }
} as const
export type TurnLatencyPhase = keyof typeof turnLatencyPhases
export type TurnLatencyReason = 'connection' | 'paths' | 'global'
export type TurnLatencyOutcome = 'settled' | 'failed' | 'cancelled'
export interface TurnLatency {
  id: string
  parent?: string
  phase: TurnLatencyPhase
  startedAt: number
  elapsedMs: number
  outcome: TurnLatencyOutcome
  reason?: TurnLatencyReason
}

const outcomes = { get settled() { return msg('已结束') }, get failed() { return msg('失败') }, get cancelled() { return msg('中止') } } as const
const reasons = { get connection() { return msg('连接并发') }, get paths() { return msg('同项目写入范围重叠') }, get global() { return msg('全局并发') } } as const

/** 'Settled' is not a statement that a model result, check, or approval succeeded. */
export function formatTurnLatency(timing: TurnLatency): string | undefined {
  if (!timing || !Object.hasOwn(turnLatencyPhases, timing.phase) ||
      !Object.hasOwn(outcomes, timing.outcome) || !Number.isSafeInteger(timing.startedAt) || timing.startedAt < 0 ||
      !Number.isSafeInteger(timing.elapsedMs) || timing.elapsedMs < 0 || !/^[a-f0-9]{8}-[0-9]+$/.test(timing.id)) return
  const parent = timing.parent && /^[a-f0-9]{8}-[0-9]+$/.test(timing.parent) ? ' ← ' + timing.parent : ''
  return [turnLatencyPhases[timing.phase], timing.elapsedMs + ' ms', outcomes[timing.outcome],
    timing.reason && Object.hasOwn(reasons, timing.reason) ? reasons[timing.reason] : undefined,
    timing.id + parent].filter(Boolean).join(' · ')
}

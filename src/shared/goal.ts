import type { PermissionMode } from './permissionMode'
import type { JobMode } from './types'

export interface ChatGoalProgress {
  state: 'continue' | 'done' | 'blocked' | 'unknown'
  /** Bounded checkpoint used only as evidence, never as fresh user authorization. */
  text: string
}

/** Runtime state belongs to the originating turn, not to a provider session or a draft. */
export interface DispatchGoal {
  status: 'active' | 'paused' | 'blocked' | 'verified' | 'answered' | 'cancelled'
  kind?: 'chat' // Older goals are dispatch goals.
  rounds?: number
  segmentStart?: number
  checkpoint?: ChatGoalProgress
  command: string
  linkDeps: boolean
  resumedAt: number
  repairs: number
  phase: 'dispatch' | 'checking'
  reason?: string
}

export type GoalAction = 'status' | 'pause' | 'resume' | 'cancel'
export type GoalCommand = { action: GoalAction } | { action: 'start'; objective: string }

export const GOAL_COMMAND = 'goal'
export const GOAL_HELP = '用法：/goal <目标和完成条件>。支持单模型聊天和有执行权限的派单；不会更改本轮权限。'

export function goalModeSupported(mode: JobMode, permission: PermissionMode): boolean {
  return mode === 'manual' || (mode === 'auto' && permission !== 'plan')
}

/** Only an explicit leading token is a command. A quote, mention, pasted code or /goals is not. */
export function parseGoalCommand(value: string): GoalCommand | undefined {
  const match = /^\/goal(?:[ \t]+|\r?\n|$)([\s\S]*)$/u.exec(value)
  if (!match) return
  const text = match[1].trim()
  if (!text || text === 'status') return { action: 'status' }
  if (text === 'pause' || text === 'resume' || text === 'cancel') return { action: text }
  if (text === 'clear') return { action: 'cancel' }
  return { action: 'start', objective: text }
}

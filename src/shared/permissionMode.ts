import { msg } from './locale'
import type { ConnectionProtocol, JobInfo } from './types'

import { protocolCapabilities, type DriverCapabilities } from './protocolCapabilities'

export type PermissionMode = 'auto' | 'ask' | 'acceptEdits' | 'plan'
export type ApprovalKind = 'file_read' | 'file_write' | 'command' | 'host_check' | 'plan_apply' | 'tool'
export type ApprovalDecision = 'allow_once' | 'allow_similar' | 'deny'

export const PERMISSION_MODES = [
  { value:'auto', get label() { return msg('自动') }, get description() { return msg('安全操作直接继续') } },
  { value:'ask', get label() { return msg('手动确认') }, get description() { return msg('修改文件或运行命令前先询问') } },
  { value:'acceptEdits', get label() { return msg('接受编辑') }, get description() { return msg('自动接受工作树内的文件修改') } },
  { value:'plan', get label() { return msg('计划') }, get description() { return msg('只读分析，先出方案不改代码') } }
] as const

export function isPermissionMode(value: unknown): value is PermissionMode {
  return PERMISSION_MODES.some(mode => mode.value === value)
}

export interface ApprovalOperation {
  kind: ApprovalKind
  toolName: string
  title: string
  detail: string
  path?: string
  command?: string
  cwd?: string
  degradedNote?: string
}

export interface ApprovalRequest extends ApprovalOperation {
  id: string
  jobId: string
  taskId: string
  subtaskId?: string
  attemptN?: number
  agent: string
  model: string
  protocol?: ConnectionProtocol
  similarKey: string
  createdAt: number
}

export interface ApplyPlanResult { job?: JobInfo; changedHead?: string }

export class PermissionDeniedError extends Error {
  constructor(message: string) { super(message); this.name = 'PermissionDeniedError' }
}

interface PermissionSupport { execution: 'auto' | 'readonly' | 'realtime' | 'batch' | 'unsupported'; note: string }
export function permissionSupport(protocol: ConnectionProtocol | undefined, mode: PermissionMode, claudeRealtime?: boolean): PermissionSupport {
  return permissionForCapabilities(protocol && protocolCapabilities[protocol], mode, claudeRealtime)
}

export function permissionForCapabilities(caps: DriverCapabilities | undefined, mode: PermissionMode, claudeRealtime?: boolean): PermissionSupport {
  if (mode === 'auto') return {execution:'auto',note:msg('按现有工具和工作树规则执行，自动运行宿主检查。')}
  if ((!caps || caps.readOnly === 'unsupported') && (mode === 'ask' || mode === 'plan'))
    return {execution:'unsupported',note:msg('此连接无法验证只读执行能力，不能在此模式下执行。')}
  if (mode === 'plan') return {execution:'readonly',note:msg('只读生成实施计划。')}
  if (mode === 'acceptEdits' && caps?.approval === 'none') return {execution:'auto',
    note:msg('自定义进程以工作树为工作目录，Baton 无法逐项拦截其写入或命令；宿主检查需确认。')}
  const api = caps?.approval === 'file-tools'
  if (mode === 'acceptEdits') return {execution:'auto',note:api || caps?.approval === 'stdio'
    ? msg('工作树内编辑自动放行，无模型命令工具；宿主检查需确认。')
    : msg('此连接的工作树内编辑及模型命令可自动运行；宿主检查需确认。')}
  if (api) return {execution:'realtime',note:msg('逐项确认工作树文件写入与宿主检查。')}
  if (caps?.approval === 'stdio' && claudeRealtime !== false) return {execution:'realtime',note:claudeRealtime
    ? msg('逐项确认模型编辑与宿主检查。') : msg('支持实时审批的版本逐项确认，其他版本先确认整批方案。')}
  return {execution:'batch',note:msg('此连接仅支持整批确认：先只读列出改动，经你允许后在独立工作树执行；宿主检查单独确认。')}
}

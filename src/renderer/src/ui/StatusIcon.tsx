import { msg } from '../../../shared/locale'
import type { ReactNode } from 'react'
import type { JobStatus, SubtaskStatus } from '../../../shared/types'
import './kit.css'

/**
 * The few states a person needs to tell apart at a glance. The sidebar, the task checklist and the
 * panels all draw a job or a subtask with one of these, so the same shape always means the same thing.
 */
export type StatusKind = 'passed' | 'running' | 'waiting' | 'failed' | 'attention' | 'idle'

export const STATUS_KIND_LABEL: Record<StatusKind, string> = {
  get passed() { return msg('已完成') }, get running() { return msg('进行中') }, get waiting() { return msg('等待中') }, get failed() { return msg('未通过') }, get attention() { return msg('需要你处理') }, get idle() { return msg('已停止') }
}

const JOB_KIND: Record<JobStatus, StatusKind> = {
  queued: 'waiting', planning: 'running', running: 'running', review: 'attention',
  merged: 'passed', answered: 'passed', failed: 'failed', cancelled: 'idle', discarded: 'idle'
}
const SUBTASK_KIND: Record<SubtaskStatus, StatusKind> = {
  waiting: 'waiting', running: 'running', verifying: 'running', passed: 'passed', failed: 'failed', blocked: 'failed', cancelled: 'idle'
}

/** A finished turn waiting for review is the user's move, so it reads as attention rather than done. */
export const jobStatusKind = (status: JobStatus): StatusKind => JOB_KIND[status]
export const subtaskStatusKind = (status: SubtaskStatus): StatusKind => SUBTASK_KIND[status]

const MARK: Record<StatusKind, ReactNode> = {
  passed: <><circle cx="8" cy="8" r="6.5"/><path d="M5.2 8.2l1.9 1.9 3.7-4"/></>,
  running: <path className="ui-status-arc" d="M8 1.5a6.5 6.5 0 1 1-6.5 6.5"/>,
  waiting: <circle cx="8" cy="8" r="6.5" strokeDasharray="2.6 2.4"/>,
  failed: <><circle cx="8" cy="8" r="6.5"/><path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"/></>,
  attention: <><circle cx="8" cy="8" r="6.5"/><path d="M8 4.6v4"/><path d="M8 11.2v.2"/></>,
  idle: <><circle cx="8" cy="8" r="6.5"/><path d="M5.4 8h5.2"/></>
}

export default function StatusIcon({ kind, label, size = 14 }: { kind: StatusKind; label?: string; size?: number }) {
  return <span className={'ui-status ' + kind} role="img" aria-label={label ?? STATUS_KIND_LABEL[kind]}>
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{MARK[kind]}</svg>
  </span>
}

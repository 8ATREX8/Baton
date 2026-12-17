import type { JobInfo, Strategy } from './types'
import { hasPassedChanges, needsWorkbenchReview } from './jobs'

export interface JobSummary extends Pick<JobInfo, 'id' | 'conversationId' | 'title' | 'prompt' | 'repoPath' |
  'mode' | 'status' | 'createdAt' | 'startedAt' | 'finishedAt' | 'archivedAt' | 'deletedAt'> {
  pendingChanges: boolean
  pendingEdit?: string
  activeConnections: string[]
}

export type HistoryRow = JobSummary | JobInfo
export interface JobCursor { epoch: string; version: number }
export interface JobDelta { cursor: JobCursor; reset: boolean; summaries: JobSummary[]; details: JobInfo[] }

export function strategyConnections(s: Strategy): string[] {
  return [...new Set([s.planner, s.reviewer, ...(s.reviewers ?? []), ...Object.values(s.altReviewers ?? {}),
    ...Object.values(s.ladders).flat()].map(r => r.agent).concat(Object.keys(s.altReviewers ?? {})))]
}

export function activeConnections(job: HistoryRow): string[] {
  if ('activeConnections' in job) return job.activeConnections
  if (!['queued', 'running', 'planning'].includes(job.status)) return []
  return [...new Set([job.manual?.agent, job.leader?.agent, ...(job.consensus?.opinions.map(o => o.ref.agent) ?? []),
    ...(job.mode === 'auto' && job.strategy ? strategyConnections(job.strategy) : [])].filter((id): id is string => !!id))]
}

export function jobSummary(job: JobInfo): JobSummary {
  const { id, conversationId, title, repoPath, mode, status, createdAt, startedAt, finishedAt, archivedAt, deletedAt } = job
  return { id, conversationId, title, prompt:job.prompt.slice(0,160), repoPath, mode, status, createdAt,
    ...(status==='review' && needsWorkbenchReview(job) && {pendingEdit:job.workbench?.head}),
    startedAt, finishedAt, ...(archivedAt === undefined ? {} : {archivedAt}), deletedAt, pendingChanges:hasPassedChanges(job), activeConnections:activeConnections(job) }
}

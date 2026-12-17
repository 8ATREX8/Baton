import type { WebSearchClient } from '../core/webSearch'
import type { RepoContextRequest, RepoContextSnapshot } from '../../shared/repoContext'
import type { JobInfo } from '../../shared/types'
import type { SettingsStore } from '../settings'
import type { JobModels } from './models'
import type { JobStore } from './store'
import type { JobWorkspaces } from './workspaces'

export interface JobContext {
  approvals: import('../core/approvalBroker').ApprovalBroker
  store: JobStore
  trees: JobWorkspaces
  models: JobModels
  settings: SettingsStore
  webSearch: WebSearchClient
  getRepoContext(req: RepoContextRequest, managedWorktree?: string): Promise<RepoContextSnapshot>
  withConversation(job: JobInfo, command: string): Promise<string>
  finish(job: JobInfo, status: JobInfo['status']): void
}

export const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err))
export const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
export const missingProjectSource = (path: string, detail: string) =>
  '当前项目「' + path + '」缺少本次改动所需的源码。请切换到包含源码的项目，或提交所需文件后重试。\n' + detail

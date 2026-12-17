export const REPO_GIT_ENTRY_LIMIT = 500
export const REPO_GIT_STASH_LIMIT = 20

export type RepoGitFileStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | '?' | 'U'

export type RepoGitDiffSection = 'staged' | 'unstaged' | 'untracked'

export interface RepoGitEntry {
  path: string
  /** Original path for renamed or copied entries in the index. */
  originalPath?: string
  status: RepoGitFileStatus
}

export interface RepoGitStashEntry {
  /** Exact Git stash reference, e.g. "stash@{0}". */
  ref: string
  message: string
  createdAt?: string
}

export interface RepoGitStatus {
  branch: string
  detached: boolean
  /** True when the repository has an unfinished Git operation (merge/rebase/cherry-pick/unmerged files). */
  operationInProgress: boolean
  operationMarkers?: string[]
  staged: RepoGitEntry[]
  unstaged: RepoGitEntry[]
  untracked: RepoGitEntry[]
  unmerged: RepoGitEntry[]
  stashes: RepoGitStashEntry[]
  truncated: boolean
}

export interface RepoGitStashOptions {
  /** Optional relative paths to stash; omit to stash the whole working tree. */
  paths?: string[]
  /** Optional short stash message (control chars stripped, max 120 chars). */
  message?: string
  /** Defaults to true so untracked files causing path-overlap blockers are stashed cleanly. */
  includeUntracked?: boolean
}

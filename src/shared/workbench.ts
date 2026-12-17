import type { ChangedFile } from './types'

export const WORKBENCH_ENTRY_LIMIT = 1000

export type WorkbenchScope =
  | { jobId: string; target: 'project' | 'job' }
  | { jobId: string; target: 'subtask'; subtaskId: string }

export interface WorkbenchEntry { name: string; path: string; kind: 'file' | 'directory' }
export interface WorkbenchListing { entries: WorkbenchEntry[]; truncated: boolean }
export interface WorkbenchText { text: string; truncated: boolean }
export interface WorkbenchWriteResult { path: string; bytes: number; revision?: string }
export interface WorkbenchRevertResult { path: string; revision?: string; remainingFiles: number }
export type WorkbenchChange = Pick<ChangedFile, 'path' | 'status'> & Partial<Pick<ChangedFile, 'additions' | 'deletions'>>
export interface WorkbenchChanges { files: WorkbenchChange[]; truncated: boolean }

/** base is the checkout before execution. head is the recorded result after the worktree is closed. */
export interface WorkbenchSnapshot { base: string; head?: string }

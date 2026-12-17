import type { JobInfo } from '../../shared/types'
import { attemptOutcomes, outcomeSatisfied } from '../../shared/acceptance'
import { needsDeliveryVerification, partialDeliveryCandidates } from '../../shared/jobs'
import { pathsCollide } from '../core/projectMergePaths'
import * as wt from '../core/worktree'

/** An accepted commit, never the mixed integration tip, is the unit the user can publish early. */
export async function selectPartialDelivery(repo: string, job: JobInfo) {
  const blockedPaths = new Set<string>()
  const blockedRevisions = new Set<string>()
  for (const task of job.subtasks) {
    if (task.type === 'inspect' || !needsDeliveryVerification(job,task)) continue
    const latest = task.attempts.findLast(a => a.candidateRevision)
    const rows = latest && attemptOutcomes(task,latest)
    for (const scope of task.outcomes ?? []) {
      if (!rows?.some(row => row.key === scope.key && outcomeSatisfied(row)))
        for (const path of scope.sharedPaths ?? []) blockedPaths.add(path)
    }
    if (!latest) {
      if (task.attempts.some(a => a.worktreePath)) throw new Error('余项仍有未固定的执行工作树，请先保留草稿并拆分交付。')
      continue
    }
    const drafts = task.attempts.filter(a => a.pinned || a === latest)
    for (const draft of drafts) {
      const revision = draft.candidateRevision
      if (!draft.baseRevision || !revision || (!wt.matchesDraftRef(repo, task.id, draft.n, revision) &&
          !(draft.phase === 'integrated' && wt.alreadyIntegrated(repo, job.branch, revision)))) {
        throw new Error('无法确认余项草稿可恢复，请拆分交付。当前草稿与验收意见已保留。')
      }
      blockedRevisions.add(revision)
      for (const path of await wt.editedPaths(repo, draft.baseRevision, revision)) blockedPaths.add(path)
    }
  }
  for (const task of partialDeliveryCandidates(job)) {
    const candidate = task.attempts.at(-1)!
    const revision = candidate.candidateRevision!
    const base = candidate.baseRevision!
    if (!wt.alreadyIntegrated(repo, job.branch, revision) || !await wt.publishedBase(repo, job.baseBranch, base) ||
        !await wt.commitContains(repo, base, revision)) continue
    if ((await Promise.all([...blockedRevisions].map(sha => wt.commitContains(repo, sha, revision)))).some(Boolean)) continue
    if (!task.dependsOn.every(key => {
      const dep = job.subtasks.find(other => other.key === key)!
      return dep.type === 'inspect' || wt.alreadyIntegrated(repo, job.baseBranch, dep.attempts.at(-1)!.candidateRevision!)
    })) continue
    const paths = await wt.editedPaths(repo, base, revision)
    if (paths.length && !paths.some(path => [...blockedPaths].some(blocked => pathsCollide(path, blocked, true)))) {
      return { revision, partialTaskKey: task.key }
    }
  }
  throw new Error('无法将已通过的提交与受阻改动安全隔离，请拆分交付。当前草稿与验收意见已保留。')
}

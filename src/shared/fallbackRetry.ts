import { bandFor, modelRank } from './dispatchPresets'
import { modelReasoning } from './modelReasoning'
import { refKey, retryConstraints } from './retryLadder'
import type { Attempt, JobInfo, ModelOption, ModelRef, SubtaskInfo } from './types'

type Catalog = Record<string,ModelOption[]>
const option = (catalog:Catalog | undefined, ref:ModelRef) => catalog?.[ref.agent]?.find(m => m.id === ref.model)

export function inheritsFallbackDraft(source:Attempt, next:Attempt) {
  if (!source.candidateRevision || next.n <= source.n) return false
  if (next.fallbackDraftSha) return next.fallbackDraftSha === source.candidateRevision &&
    (next.selection?.draftFromAttempt === undefined || next.selection.draftFromAttempt === source.n)
  return next.selection?.transition === 'downgrade' && next.selection.trigger === 'manual' &&
    next.selection.draftFromAttempt === source.n
}

function draftRank(task:SubtaskInfo, a:Attempt, catalog?:Catalog) {
  if (a.selection?.rank !== undefined) return a.selection.rank
  const recorded = task.attempts.findLast(other => inheritsFallbackDraft(a,other) && other.selection?.fromRank !== undefined &&
    (!other.selection.from || refKey(other.selection.from) === refKey(a.ref)))?.selection?.fromRank
  const m = option(catalog,a.ref)
  return recorded ?? (m && modelRank(m))
}

export const rejectedPin = (a:Attempt) => !!a.pinned && !!a.candidateRevision && a.phase === 'rejected'

export function retainedDraft(task:SubtaskInfo, catalog?:Catalog):Attempt | undefined {
  const drafts = task.attempts.filter(rejectedPin)
  let best:Attempt | undefined, highest=-1
  for (const a of drafts) {
    // A confirmed downgrade establishes the source was higher, even in legacy records without rank.
    if (drafts.some(source => inheritsFallbackDraft(source,a))) continue
    const rank = draftRank(task,a,catalog) ?? 5
    if (!best || rank > highest || rank === highest && a.n > best.n) { best=a; highest=rank }
  }
  return best
}

function sourceEffort(job:JobInfo, ref:ModelRef, catalog:Catalog) {
  const m = option(catalog,ref)
  if (m) return modelReasoning(m,m.protocol)?.effort ?? ''
  // An absent selector cannot be assumed to have used the connection default.
  const label = job.connectionSnapshot?.[ref.agent]?.models[ref.model] ?? ref.model
  return modelReasoning({id:ref.model,label},catalog[ref.agent]?.[0]?.protocol)?.effort
}

export function fallbackChoices(job:JobInfo, task:SubtaskInfo, catalog:Catalog):ModelRef[] {
  const strategy=job.strategy, last=task.attempts.at(-1)
  if (job.mode !== 'auto' || !strategy || strategy.custom || task.type === 'inspect' || job.mergeIntent ||
      job.deletedAt !== undefined || !job.worktreePath || !['failed','cancelled'].includes(job.status) ||
      !['failed','cancelled'].includes(task.status) || !job.subtasks.some(s => s.id === task.id) ||
      task.dependsOn.some(key => !job.subtasks.some(s => s.key === key && s.status === 'passed')) ||
      last?.phase === 'checking' || last?.phase === 'reviewing' || last?.phase === 'integrating') return []
  const draft=retainedDraft(task,catalog)
  return draft ? fallbackModelsForDraft(job,task,draft,catalog) : []
}

/** Revalidate the confirmed source and live model choices immediately before execution. */
export function fallbackModelsForDraft(job:JobInfo,task:SubtaskInfo,draft:Attempt,catalog:Catalog):ModelRef[] {
  const strategy=job.strategy, source=retainedDraft(task,catalog)
  if (job.mode !== 'auto' || !strategy || strategy.custom || task.type === 'inspect' || !source ||
      source.n !== draft.n || source.candidateRevision !== draft.candidateRevision || refKey(source.ref) !== refKey(draft.ref)) return []
  const rank=draftRank(task,source,catalog), effort=sourceEffort(job,source.ref,catalog)
  if (rank === undefined || effort === undefined) return []
  const base=strategy.ladders[bandFor(task.type,task.difficulty)]
  const saved=task.attempts.find(a => a.selection?.floorRank !== undefined)?.selection?.floorRank
  const policy=retryConstraints(strategy,base,catalog,saved)
  if (policy.floorRank === undefined) return []
  const ceiling=Math.min(rank,policy.floorRank)
  const used=new Set(task.attempts.filter(a => {
    if (a.fallbackDraftSha) return a.fallbackDraftSha === source.candidateRevision
    const original=task.attempts.find(old => old.n === a.selection?.draftFromAttempt)
    return original && original.candidateRevision === source.candidateRevision && inheritsFallbackDraft(original,a)
  }).map(a => refKey(a.ref)))
  return Object.entries(catalog).flatMap(([agent,models]) => models.flatMap(m => {
    const ref={agent,model:m.id}
    if (!policy.withinScope(ref) || modelRank(m) >= ceiling || (modelReasoning(m,m.protocol)?.effort ?? '') !== effort ||
        used.has(refKey(ref))) return []
    return [ref]
  }))
}

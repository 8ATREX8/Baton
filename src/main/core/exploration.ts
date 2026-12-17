import type { JobInfo, ModelRef, PlannedSubtask, Strategy, SubtaskInfo } from '../../shared/types'
import { bandFor } from './router'
import { outcome } from './routingHistory'

export const lowRisk = (t: PlannedSubtask) => t.difficulty <= 2 && ['inspect','docs','simple_edit'].includes(t.type)
const key = (t: PlannedSubtask, ref: ModelRef, version: string) =>
  JSON.stringify([t.capability ?? t.type,bandFor(t.type,t.difficulty),ref.agent,ref.model,version])

/** Rebuild from saved decisions, including pending reservations. One exploration slot per 12 eligible assignments. */
export function explorationSchedule(jobs: Iterable<JobInfo>) {
  let count = 0
  const observations = new Map<string,number>()
  const add = (id:string) => observations.set(id,(observations.get(id) ?? 0)+1)
  for (const job of jobs) {
    if (job.mode !== 'auto') continue
    for (const task of job.subtasks) {
      const decision = task.routing, version = decision?.version ?? 'unranked'
      if (decision && !job.strategy?.custom && lowRisk(task)) count++
      const probe = decision?.source === 'explore' && task.ladder[0] ? key(task,task.ladder[0],version) : undefined
      if (probe) add(probe)
      for (const a of task.attempts) {
        const result = outcome(a), id = key(task,a.ref,version)
        if (id !== probe && (result === 'quality' || result === 'passed')) add(id)
      }
    }
  }
  return {
    slot(task: PlannedSubtask, strategy: Strategy) { return !strategy.custom && lowRisk(task) && ++count % 12 === 0 },
    seen(task: PlannedSubtask, ref: ModelRef, version: string) { return observations.get(key(task,ref,version)) ?? 0 },
    reserve(task: PlannedSubtask, decision: Pick<SubtaskInfo,'routing'|'ladder'>) {
      if (decision.routing?.source === 'explore') add(key(task,decision.ladder[0],decision.routing.version!))
    }
  }
}

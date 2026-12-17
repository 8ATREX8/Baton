import type { CSSProperties } from 'react'
import type { JobInfo, ModelRef, SubtaskInfo } from '../../shared/types'
import { actuallyExecuted } from '../../shared/attemptSelection'

/**
 * Quiet identity colours for the models working on one round. `styles.css` defines six pairs, `--member-N` and
 * `--member-N-soft`, checked for contrast in every palette. They are used sparingly: a 3px bar on a row or card,
 * a faint chip behind an executor's name, and the border of a focused card. Never as a fill, and never on avatars.
 */
export type MemberSlot = 1 | 2 | 3 | 4 | 5 | 6
export type MemberSlots = ReadonlyMap<string, MemberSlot>

/** The same agent and model share a colour, whatever their place in the round. */
export const memberKey = (ref: ModelRef) => ref.agent + '\0' + ref.model

/** Slots in order of first appearance; a seventh model wraps round to slot 1. */
export function memberSlotMap(refs: readonly (ModelRef | undefined)[]): Map<string, MemberSlot> {
  const slots = new Map<string, MemberSlot>()
  for (const ref of refs) {
    if (!ref) continue
    const key = memberKey(ref)
    if (!slots.has(key)) slots.set(key, (slots.size % 6 + 1) as MemberSlot)
  }
  return slots
}

/** The executor a subtask is shown with: its newest attempt that actually ran, or its first rung while it waits. */
export function taskExecutor(task: SubtaskInfo): ModelRef | undefined {
  return task.attempts.filter(actuallyExecuted).at(-1)?.ref ?? task.ladder[0]
}

/**
 * A dispatch round's colours: the planner first, then each subtask's executor in plan order. Models seen only in
 * earlier attempts (an escalation's first try, say) come last, so every attempt in the history has a colour too.
 */
export function dispatchMemberSlots(job: JobInfo): Map<string, MemberSlot> {
  return memberSlotMap([job.planRef ?? job.leader, ...job.subtasks.map(taskExecutor),
    ...job.subtasks.flatMap(task => task.attempts.filter(actuallyExecuted).map(a => a.ref))])
}

/** A discussion's colours: one per participant model, in the order the participants were asked. */
export function discussionMemberSlots(job: JobInfo): Map<string, MemberSlot> {
  return memberSlotMap(job.consensus?.opinions.map(o => o.ref) ?? [])
}

export function memberSlot(slots: MemberSlots | undefined, ref: ModelRef | undefined): MemberSlot | undefined {
  return slots && ref ? slots.get(memberKey(ref)) : undefined
}

/** Custom properties a row, card or chip reads as `var(--member-color)` and `var(--member-bg)`. */
export function memberStyle(slot: MemberSlot | undefined): CSSProperties | undefined {
  if (!slot) return
  return { '--member-color': `var(--member-${slot})`, '--member-bg': `var(--member-${slot}-soft)` } as CSSProperties
}

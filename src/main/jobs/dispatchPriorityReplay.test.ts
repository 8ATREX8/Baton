import { expect, it } from 'vitest'
import type { SubtaskInfo } from '../../shared/types'
import { DispatchSlots } from './dispatchSlots'
import { downstreamCount, schedule } from './state'

const shape = [
  { key: 'fan', dependsOn: [] },
  { key: 'deep', dependsOn: [] },
  { key: 'left', dependsOn: ['fan'] },
  { key: 'middle', dependsOn: ['deep'] },
  { key: 'right', dependsOn: ['fan'] },
  { key: 'another', dependsOn: ['fan'] },
  { key: 'tail', dependsOn: ['middle'] }
] as const

type Priorities = (tasks: SubtaskInfo[]) => ReadonlyMap<string, number>

async function replay(priority: Priorities | undefined, holderEnds: number, deep = 2, leaf = 1, root = 1) {
  const tasks: SubtaskInfo[] = shape.map(task => ({
    id: task.key, key: task.key, dependsOn: [...task.dependsOn], status: 'waiting',
    title: task.key, prompt: '', acceptance: '', type: 'feature', difficulty: 2, ladder: [], attempts: []
  }))
  const duration = new Map<string, number>([['fan', root], ['deep', deep], ['middle', deep], ['tail', deep],
    ['left', leaf], ['right', leaf], ['another', leaf]])
  const slots = new DispatchSlots(() => 2, () => undefined)
  const controller = new AbortController()
  const signal = controller.signal
  const registered = new Set<string>()
  const running = new Map<string, number>()
  const starts = new Map<string, number>()
  const finishes = new Map<string, number>()
  const queued: Promise<void>[] = []
  let tick = 0, peak = 0
  function pump() {
    const priorities = priority?.(tasks) ?? new Map(tasks.map(task => [task.key, downstreamCount(tasks, task.key)]))
    const ready = schedule(tasks).ready
    if (priority) ready.sort((a, b) => (priorities.get(b.key) ?? 0) - (priorities.get(a.key) ?? 0))
    for (const task of ready) {
      if (registered.has(task.key)) continue
      registered.add(task.key)
      queued.push(slots.acquire(task.id, 'connection', 'test-repo', [task.key + '.txt'],
        priorities.get(task.key) ?? 0, signal, () => {}).then(ok => {
        if (!ok) return
        for (const dep of task.dependsOn) expect(finishes.get(dep)).toBeLessThanOrEqual(tick)
        task.status = 'running'
        starts.set(task.key, tick)
        running.set(task.key, tick + duration.get(task.key)!)
        peak = Math.max(peak, running.size + Number(tick < holderEnds))
      }))
    }
  }
  try {
    // Another job is already occupying one global slot when this plan arrives.
    if (holderEnds) await slots.acquire('other-job', 'connection', 'other-repo', [], 0, signal, () => {})
    pump()
    for (tick = 0; tick <= 40; tick++) {
      const finished = tasks.filter(task => running.get(task.key) === tick)
      for (const task of finished) {
        task.status = 'passed'
        running.delete(task.key)
        finishes.set(task.key, tick)
      }
      if (finishes.size === tasks.length) break
      // Like JobManager, make newly unblocked tasks eligible before releasing the completed slots.
      pump()
      for (const task of finished) slots.release(task.id)
      if (tick === holderEnds) slots.release('other-job')
      await Promise.resolve()
    }
    expect(finishes.size).toBe(tasks.length)
    expect(peak).toBeLessThanOrEqual(2)
    return { tick, starts, finished: [...finishes.keys()].sort() }
  } finally {
    controller.abort()
    await Promise.all(queued)
  }
}

// Experimental comparator only. The production branch keeps its current fan-out priority.
const chainFirst: Priorities = tasks => {
  const active = tasks.filter(task => task.status === 'waiting' || task.status === 'running')
  const depth = (key: string): number => Math.max(0, ...active.filter(t => t.dependsOn.includes(key)).map(t => 1 + depth(t.key)))
  return new Map(active.map(task => {
    const fanOut = downstreamCount(tasks, task.key)
    return [task.key, depth(task.key) + fanOut / (fanOut + 1)]
  }))
}

it('uses the same work and capacity to finish a deep dependency chain earlier when briefly competing for a slot', async () => {
  const old = await replay(undefined, 1)
  const revised = await replay(chainFirst, 1)
  expect(old.starts.get('fan')).toBe(0)
  expect(revised.starts.get('deep')).toBe(0)
  expect(old.tick).toBe(7)
  expect(revised.tick).toBe(6)
  expect(revised.finished).toEqual(old.finished)
})

it('can reorder work without shortening the whole job when contention lasts longer', async () => {
  const old = await replay(undefined, 2)
  const revised = await replay(chainFirst, 2)
  expect(revised.starts.get('deep')).toBe(0)
  expect(revised.tick).toBe(old.tick)
  expect(revised.finished).toEqual(old.finished)
})

it('keeps both roots parallel when no other job occupies capacity', async () => {
  const old = await replay(undefined, 0)
  const revised = await replay(chainFirst, 0)
  expect(revised.starts.get('deep')).toBe(0)
  expect(revised.starts.get('fan')).toBe(0)
  expect(revised.tick).toBe(old.tick)
  expect(revised.finished).toEqual(old.finished)
})

it('replays a fixed timing grid and keeps advances and regressions visible', async () => {
  const totals = { faster: 0, tied: 0, slower: 0 }
  for (let holder = 0; holder <= 4; holder++) {
    for (let deep = 1; deep <= 4; deep++) {
      for (let leaf = 1; leaf <= 4; leaf++) {
        for (let root = 1; root <= 3; root++) {
          const base = await replay(undefined, holder, deep, leaf, root)
          const candidate = await replay(chainFirst, holder, deep, leaf, root)
          expect(candidate.finished).toEqual(base.finished)
          totals[candidate.tick < base.tick ? 'faster' : candidate.tick > base.tick ? 'slower' : 'tied']++
        }
      }
    }
  }
  expect(totals.faster + totals.tied + totals.slower).toBe(240)
  expect(totals.faster).toBeGreaterThan(0)
  expect(totals.slower).toBeGreaterThan(0)
  if (process.env.BATON_DISPATCH_PRIORITY_REPLAY) console.info('BATON_DISPATCH_PRIORITY_REPLAY', totals)
})

import type { TaskEvent } from '../shared/types'

type Listen = (rows: TaskEvent[]) => void

/** A single renderer window may show the same stream in the conversation and the workbench. */
export class StreamListeners {
  private groups = new Map<string | null, Set<Listen>>()

  constructor(private configure: (ids: string[] | null) => void) {}

  private update() {
    this.configure(this.groups.has(null) ? null : [...this.groups.keys()].filter(id => id !== null))
  }

  subscribe(id: string | null, listener: Listen) {
    let group = this.groups.get(id)
    if (!group) {
      group = new Set()
      this.groups.set(id, group)
    }
    // Each registration has an independent lifetime even when the callback is reused.
    const notify: Listen = rows => listener(rows)
    group.add(notify)
    if (group.size === 1 && (id === null || !this.groups.has(null))) this.update()
    return () => {
      if (!group.delete(notify) || group.size) return
      this.groups.delete(id)
      if (id === null || !this.groups.has(null)) this.update()
    }
  }

  deliver(rows: TaskEvent[]) {
    this.groups.get(null)?.forEach(listen => listen(rows))
    const streams = new Map<string, TaskEvent[]>()
    for (const row of rows) {
      if (!this.groups.has(row.taskId)) continue
      const group = streams.get(row.taskId)
      if (group) group.push(row)
      else streams.set(row.taskId, [row])
    }
    for (const [id, batch] of streams) this.groups.get(id)?.forEach(listen => listen(batch))
  }
}

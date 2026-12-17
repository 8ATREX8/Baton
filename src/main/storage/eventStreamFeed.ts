import type { TaskEvent } from '../../shared/types'

/** Forward observed streams, including ephemeral chat previews. Null is the legacy all-stream subscription. */
export class EventStreamFeed {
  private ids: Set<string> | null = new Set()
  private pending: TaskEvent[] = []
  private timer?: ReturnType<typeof setTimeout>

  constructor(private send: (rows: TaskEvent[]) => void) {}

  setStreams(ids: string[] | null) {
    if (ids !== null && (!Array.isArray(ids) || !ids.every(id => typeof id === 'string'))) throw new Error('无效的运行记录订阅')
    this.ids = ids === null ? null : new Set(ids)
    this.pending = this.pending.filter(row => this.accepts(row))
    if (!this.pending.length) this.flush()
  }

  private accepts(row: TaskEvent) { return this.ids === null || this.ids.has(row.taskId) }

  push(row: TaskEvent) {
    if (!this.accepts(row)) return
    this.pending.push(row)
    if (this.pending.length >= 128) this.flush()
    else this.timer ??= setTimeout(() => this.flush(), 16)
  }

  flush() {
    clearTimeout(this.timer)
    this.timer = undefined
    const rows = this.pending
    this.pending = []
    if (rows.length) this.send(rows)
  }
}

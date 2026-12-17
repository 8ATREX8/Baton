import type { AgentEvent, TaskEvent } from '../../shared/types'
import type { BatonDatabase } from './database'

/** Stream fragments share a short transaction. Never publish an uncommitted row. */
export class EventWriter {
  private pending: TaskEvent[] = []
  private next = new Map<string, number>()
  private timer?: ReturnType<typeof setTimeout>

  constructor(private db: BatonDatabase, private publish: (row: TaskEvent) => void) {}

  push(taskId: string, event: AgentEvent) {
    const previous = this.next.get(taskId)
    const sequence = previous ?? this.db.eventCount(taskId)
    this.pending.push({ taskId, sequence, ts:Date.now(), event })
    this.next.set(taskId, sequence + 1)
    if ((event.kind !== 'text' && event.kind !== 'raw' && event.kind !== 'timing') || this.pending.length >= 64) {
      try { this.flush() }
      catch (error) {
        // A synchronous caller may retry this event. Keep only the earlier fragments.
        this.pending.pop()
        if (previous === undefined) this.next.delete(taskId)
        else this.next.set(taskId, previous)
        throw error
      }
    } else if (!this.timer) {
      this.timer = setTimeout(() => {
        try { this.flush() }
        catch (error) { console.error('保存流式日志失败，将在下一次检查点重试', error) }
      }, 20)
    }
  }

  flush() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.pending.length) return
    const batch = this.pending
    this.db.appendEvents(batch)
    this.pending = []
    this.next.clear()
    for (const row of batch) {
      try { this.publish(row) }
      catch (error) { console.warn('运行日志已保存，窗口推送失败', error) }
    }
  }
}

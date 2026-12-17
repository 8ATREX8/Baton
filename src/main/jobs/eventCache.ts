import { existsSync, readFileSync } from 'node:fs'
import type { JobInfo, TaskEvent } from '../../shared/types'
import { StreamSummaryBuilder } from '../../shared/streamSummary'
import { activeJob } from './state'

type Entry = { rows: TaskEvent[]; summary?: StreamSummaryBuilder }
export const COLD_STREAM_LIMIT = 32

/** Running streams stay resident. A completed stream competes with historical reads for cold slots. */
export class EventCache {
  private readonly active = new Map<string, Entry | undefined>()
  private readonly cold = new Map<string, Entry>()
  private readonly jobStreams = new Map<string, string[]>()

  constructor(private file: (id: string) => string) {}

  updateActive(job: JobInfo) {
    const streams = activeJob(job.status) ? [
      job.id,
      ...job.subtasks.filter(s => s.status === 'running' || s.status === 'verifying').map(s => s.id),
      ...(job.consensus?.opinions ?? []).filter(o => o.status === 'running').map(o => o.streamId)
    ] : []
    for (const id of this.jobStreams.get(job.id) ?? []) {
      if (streams.includes(id)) continue
      const entry = this.active.get(id)
      this.active.delete(id)
      if (entry) this.rememberCold(id, entry)
    }
    for (const id of streams) {
      if (this.active.has(id)) continue
      this.active.set(id, this.cold.get(id))
      this.cold.delete(id)
    }
    if (streams.length) this.jobStreams.set(job.id, streams)
    else this.jobStreams.delete(job.id)
  }

  private rememberCold(id: string, entry: Entry) {
    this.cold.delete(id)
    this.cold.set(id, entry)
    if (this.cold.size > COLD_STREAM_LIMIT) this.cold.delete(this.cold.keys().next().value!)
  }

  get(id: string): Entry {
    const active = this.active.has(id)
    let entry = active ? this.active.get(id) : this.cold.get(id)
    if (!entry) {
      const file = this.file(id)
      const rows: TaskEvent[] = existsSync(file)
        ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as TaskEvent)
        : []
      entry = { rows }
    }
    if (active) this.active.set(id, entry)
    else this.rememberCold(id, entry)
    return entry
  }

  summary(id: string) {
    const entry = this.get(id)
    if (!entry.summary) {
      const builder = new StreamSummaryBuilder()
      entry.rows.forEach((row, i) => builder.append(row, i))
      entry.summary = builder
    }
    return { ...entry.summary.result }
  }

  delete(id: string) {
    this.active.delete(id)
    this.cold.delete(id)
  }
}

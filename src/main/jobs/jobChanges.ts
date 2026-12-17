import { randomUUID } from 'node:crypto'
import { jobSummary, type JobCursor, type JobDelta } from '../../shared/jobSync'
import type { JobInfo } from '../../shared/types'

// The renderer never persists a cursor. A different worker or an overdue client receives a fresh snapshot.
const JOURNAL_SIZE = 512
export class JobChanges {
  private readonly epoch = randomUUID()
  private readonly ids = new Array<string>(JOURNAL_SIZE)
  private version = 0

  record(id: string) { this.ids[this.version++ % JOURNAL_SIZE] = id }

  read(jobs: ReadonlyMap<string, JobInfo>, detail: (j: JobInfo) => JobInfo, cursor?: JobCursor,
    selected?: string, hydrate = false): JobDelta {
    const reset = !cursor || cursor.epoch !== this.epoch || !Number.isSafeInteger(cursor.version) ||
      cursor.version < Math.max(0,this.version - JOURNAL_SIZE) || cursor.version > this.version
    const changed: JobInfo[] = []
    if (reset) for (const job of jobs.values()) changed.push(job)
    else {
      const ids = new Set<string>()
      for (let n = cursor.version; n < this.version; n++) ids.add(this.ids[n % JOURNAL_SIZE])
      for (const id of ids) { const job = jobs.get(id); if (job) changed.push(job) }
    }
    const details: JobInfo[] = []
    if (selected) {
      const key = jobs.get(selected)?.conversationId ?? selected
      for (const job of hydrate && !reset ? jobs.values() : changed) {
        if (!job.deletedAt && (job.conversationId ?? job.id) === key) details.push(detail(job))
      }
    }
    return { cursor:{epoch:this.epoch, version:this.version}, reset, summaries:changed.map(jobSummary), details }
  }
}

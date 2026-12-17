import type { JobInfo } from '../../shared/types'
import { dailyAnthropicCharges } from '../core/stats'

/** Incrementally index the raw calls; retain only priced Anthropic calls for the local day. */
export class UsageLedger {
  private from?: number
  private to = 0
  private amounts = new Map<string, {createdAt:number; order:number; charges:number[]}>()
  private order = new Map<string,number>()
  private total?: number

  constructor(private jobs: ReadonlyMap<string, JobInfo>) {}

  today(now: number) {
    if (this.from === undefined || now < this.from || now >= this.to) {
      const day = new Date(now)
      this.from = day.setHours(0,0,0,0)
      this.to = day.setDate(day.getDate()+1)
      this.amounts.clear()
      this.order.clear()
      this.total = 0
      for (const job of this.jobs.values()) this.update(job)
    }
    if (this.total === undefined) {
      // Reproduce jobs.list() order and per-call addition exactly, including at a budget boundary.
      const paid = [...this.amounts.values()].sort((a,b)=>b.createdAt-a.createdAt || a.order-b.order)
      this.total = 0
      for (const row of paid) for (const charge of row.charges) this.total += charge
    }
    return this.total
  }

  invalidate() { this.from = undefined }

  update(job: JobInfo) {
    if (this.from === undefined) return
    if (!this.order.has(job.id)) this.order.set(job.id,this.order.size)
    const charges = [...dailyAnthropicCharges(job,this.from,this.to)]
    const old = this.amounts.get(job.id)
    if (!charges.length) {
      if (this.amounts.delete(job.id)) this.total = undefined
      return
    }
    if (old?.createdAt === job.createdAt && old.charges.length === charges.length && charges.every((v,i)=>v===old.charges[i])) return
    this.amounts.set(job.id,{createdAt:job.createdAt,order:this.order.get(job.id)!,charges})
    this.total = undefined
  }
}

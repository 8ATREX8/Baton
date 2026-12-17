import { refKey } from '../../shared/retryLadder'
import type { ModelRef } from '../../shared/types'
import type { ModelFailure } from '../core/agents/failure'

/** A transient failure affects only this connection and model. Never persists or changes quality scores. */
export class NodeHealth {
  private readonly until = new Map<string,number>()
  constructor(private readonly now = Date.now, private readonly ttl = 180_000) {}

  observe(ref: ModelRef, failure: ModelFailure) {
    if (!['transport','deadline','launch'].includes(failure.kind) && !(failure.status && failure.status >= 500)) return
    const now = this.now()
    for (const [key,expiry] of this.until) if (expiry <= now) this.until.delete(key)
    this.until.set(refKey(ref),now + this.ttl)
  }

  cooling(ref: ModelRef) {
    return (this.until.get(refKey(ref)) ?? 0) > this.now()
  }
}

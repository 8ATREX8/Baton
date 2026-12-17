import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import type { AgentEvent } from '../../shared/types'
import type { TurnLatencyOutcome, TurnLatencyPhase, TurnLatencyReason } from '../../shared/turnLatency'

type Sink = { push(stream: string, event: AgentEvent): void }
const ids = new AsyncLocalStorage<string>()
const runId = randomBytes(4).toString('hex')
let nextId = 0

export function beginLatency(store: Sink, stream: string, phase: TurnLatencyPhase, reason?: TurnLatencyReason,
  clock: () => number = () => performance.now(), wallClock: () => number = Date.now) {
  const start = clock(), startedAt = wallClock(), parent = ids.getStore(), id = runId + '-' + (++nextId)
  let closed = false
  return {
    run<T>(fn: () => T): T { return ids.run(id, fn) },
    end(outcome: TurnLatencyOutcome = 'settled') {
      if (closed) return
      closed = true
      try {
        store.push(stream, { kind: 'timing', timing: { id, parent, phase, startedAt,
          elapsedMs: Math.max(0, Math.round(clock() - start)), outcome, ...(reason && { reason }) } })
      } catch { /* Diagnostics are best effort and must not change the task or the authorization result. */ }
    }
  }
}

export async function measureLatency<T>(store: Sink, stream: string, phase: TurnLatencyPhase,
  fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const span = beginLatency(store, stream, phase)
  try {
    const value = await span.run(fn)
    span.end(signal?.aborted ? 'cancelled' : 'settled')
    return value
  } catch (error) {
    span.end(signal?.aborted ? 'cancelled' : 'failed')
    throw error
  }
}

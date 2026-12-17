import { expect, it, vi } from 'vitest'
import type { AgentEvent } from '../../shared/types'
import { formatTurnLatency } from '../../shared/turnLatency'
import { beginLatency, measureLatency } from './turnLatency'

it('uses elapsed monotonic time and only serializes fixed timing data', () => {
  const push = vi.fn()
  let clock = 4
  const span = beginLatency({push}, 'scope', 'slot-wait', 'paths', () => clock, () => 12)
  clock = 19
  span.end()
  span.end('failed')
  expect(push).toHaveBeenCalledOnce()
  const [, row] = push.mock.calls[0]
  expect(row).toEqual({ kind: 'timing', timing: {id: expect.stringMatching(/^[0-9a-f]{8}-\d+$/),
    parent: undefined, phase: 'slot-wait', startedAt: 12, elapsedMs: 15, outcome: 'settled', reason: 'paths'} })
  expect(formatTurnLatency(row.timing)).toContain('同项目写入范围重叠')
  expect(formatTurnLatency({ ...row.timing, parent: 'SENSITIVE_COMMAND' })).not.toContain('SENSITIVE_COMMAND')
})

it('gives racing siblings the same parent and distinguishes cancellation from failure', async () => {
  const rows: Extract<AgentEvent, {kind:'timing'}>[] = []
  const store = {push: (_:string, event:AgentEvent) => { if (event.kind === 'timing') rows.push(event) }}
  const stop = new AbortController()
  const error = new Error('private command output')
  await measureLatency(store,'job','review',async () => {
    const result = await Promise.allSettled([
      measureLatency(store,'task','review-seat',async () => { throw error }),
      measureLatency(store,'task','review-seat',async () => { stop.abort(); return 42 },stop.signal)
    ])
    expect(result).toEqual([{ status:'rejected', reason:error }, { status:'fulfilled', value:42 }])
  })
  const [a,b,parent] = rows.map(r => r.timing)
  expect(a.parent).toBe(parent.id)
  expect(b.parent).toBe(parent.id)
  expect(a.id).not.toBe(b.id)
  expect([a.outcome,b.outcome]).toEqual(['failed','cancelled'])
  expect(JSON.stringify(rows)).not.toContain(error.message)
})

it('does not turn a logging failure into a task failure', async () => {
  const store = {push: () => { throw new Error('disk') }}
  await expect(measureLatency(store, 'job', 'plan', async () => 'ok')).resolves.toBe('ok')
})

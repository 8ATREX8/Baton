import { afterEach, expect, it, vi } from 'vitest'
import type { TaskEvent } from '../../shared/types'
import { StreamListeners } from '../../preload/streamListeners'
import { EventStreamFeed } from './eventStreamFeed'

const row = (taskId: string, sequence: number): TaskEvent => ({taskId,sequence,ts:sequence,event:{kind:'text',text:String(sequence)}})
afterEach(() => vi.useRealTimers())

it('sends only visible committed rows, in bounded batches, and drops pending rows after a switch', () => {
  vi.useFakeTimers()
  const send = vi.fn<(batch: TaskEvent[]) => void>()
  const feed = new EventStreamFeed(send)
  feed.push(row('a',0))
  feed.setStreams(['a'])
  for (let i = 1; i <= 1000; i++) {
    feed.push(row('hidden', i))
    feed.push(row('a', i))
  }
  vi.advanceTimersByTime(16)
  expect(send).toHaveBeenCalledTimes(8)
  expect(send.mock.calls.flatMap(([batch]) => batch)).toEqual(Array.from({length:1000}, (_,i) => row('a',i+1)))
  feed.push(row('a',1001))
  feed.setStreams(['b'])
  feed.push(row('b',4))
  vi.advanceTimersByTime(16)
  expect(send.mock.lastCall).toEqual([[row('b',4)]])
  feed.setStreams([])
  feed.push(row('b',5))
  expect(vi.getTimerCount()).toBe(0)
  expect(send).toHaveBeenCalledTimes(9)
})

it('shares a stream until its last reader leaves, restores scoped delivery after legacy listeners detach', () => {
  const configure = vi.fn<(ids: string[] | null) => void>()
  const subs = new StreamListeners(configure)
  const a = vi.fn(), b = vi.fn(), all = vi.fn()
  const closeA1 = subs.subscribe('a', a), closeA2 = subs.subscribe('a', a)
  const closeAll = subs.subscribe(null, all)
  const closeB = subs.subscribe('b', b)
  expect(configure.mock.calls).toEqual([[['a']], [null]])
  const batch = [row('b',0),row('hidden',0),row('a',0),row('b',1)]
  subs.deliver(batch)
  expect(all).toHaveBeenCalledExactlyOnceWith(batch)
  expect(a.mock.calls).toEqual([[[row('a',0)]], [[row('a',0)]]])
  expect(b).toHaveBeenCalledExactlyOnceWith([row('b',0),row('b',1)])
  closeAll()
  closeA1()
  closeA1()
  closeA2()
  closeB()
  expect(configure.mock.calls).toEqual([[['a']], [null], [['a','b']], [['b']], [[]]])
  subs.deliver(batch)
  expect(all).toHaveBeenCalledTimes(1)
  expect(b).toHaveBeenCalledTimes(1)
})

it('preserves every stream for an explicit legacy subscriber and stops the worker feed on teardown', () => {
  vi.useFakeTimers()
  const subscriptions: StreamListeners = new StreamListeners(ids => feed.setStreams(ids))
  const feed = new EventStreamFeed(rows => subscriptions.deliver(rows))
  const all = vi.fn()
  const close = subscriptions.subscribe(null, all)
  feed.push(row('a',2))
  feed.push(row('b',8))
  vi.advanceTimersByTime(16)
  expect(all).toHaveBeenCalledExactlyOnceWith([row('a',2),row('b',8)])
  close()
  feed.push(row('a',3))
  vi.advanceTimersByTime(16)
  expect(all).toHaveBeenCalledTimes(1)
})

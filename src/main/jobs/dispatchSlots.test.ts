import { expect, it, vi } from 'vitest'
import { DispatchSlots } from './dispatchSlots'

it('skips a saturated connection and an overlapping directory without reserving global slots', async () => {
  const slots = new DispatchSlots(() => 2, id => id === 'A' ? 1 : undefined)
  const controller = new AbortController()
  const granted: string[] = [], wait = vi.fn()
  const enter = (id: string, connection: string, paths?: string[]) =>
    slots.acquire(id, connection, 'repo', paths, 0, controller.signal, wait)
      .then(ok => { if (ok) granted.push(id) })
  await enter('A1','A',['src/components'])
  const a2 = enter('A2','A')
  const overlapping = enter('nested','B',['src/components/item.ts'])
  await enter('B1','B',['src/components-old'])
  expect(granted).toEqual(['A1','B1'])
  expect(wait.mock.calls).toEqual([['连接并发已满'],['写入路径与进行中的子任务重叠']])
  slots.release('A1')
  await a2
  slots.release('B1')
  await overlapping
  expect(granted).toEqual(['A1','B1','A2','nested'])
})

it('compares paths within their own repository, handles the root directory, and forgets cancelled waiters', async () => {
  const slots = new DispatchSlots(() => 3, () => undefined)
  const signal = new AbortController().signal, cancel = new AbortController()
  const wait = vi.fn()
  await slots.acquire('root','A','first',['.'],0,signal,wait)
  const blocked = slots.acquire('file','B','first',['file.ts'],0,cancel.signal,wait)
  expect(await slots.acquire('other','B','second',['file.ts'],0,signal,wait)).toBe(true)
  expect(await slots.acquire('legacy','B','first',undefined,0,signal,wait)).toBe(true)
  cancel.abort()
  expect(await blocked).toBe(false)
  slots.release('root')
  expect(await slots.acquire('replacement','A','first',['file.ts'],0,signal,wait)).toBe(true)
  expect(wait).toHaveBeenCalledTimes(1)
})

it('rechecks path conflicts when the same connection moves from read-only diagnosis to writing', async () => {
  const slots = new DispatchSlots(() => 2, () => undefined)
  const signal = new AbortController().signal, wait = vi.fn()
  await slots.acquire('writer','A','repo',['src'],0,signal,wait)
  await slots.acquire('retry','A','repo',[],0,signal,wait)
  const writing = slots.acquire('retry','A','repo',['src/item'],0,signal,wait)
  expect(wait).toHaveBeenCalledExactlyOnceWith('写入路径与进行中的子任务重叠')
  slots.release('writer')
  expect(await writing).toBe(true)
})

it('applies changed limits to queued work, choosing the highest downstream count first', async () => {
  let limit = 1
  const slots = new DispatchSlots(() => limit, () => undefined)
  const signal = new AbortController().signal, order: string[] = []
  const enter = (id: string, priority: number) =>
    slots.acquire(id, 'A','repo',[],priority,signal,vi.fn()).then(() => order.push(id))
  await enter('running',0)
  const low = enter('leaf',0), high = enter('base',2)
  limit = 2
  slots.refresh()
  await high
  expect(order).toEqual(['running','base'])
  limit = 1
  slots.release('running')
  await Promise.resolve()
  expect(order).toEqual(['running','base'])
  slots.release('base')
  await low
  expect(order).toEqual(['running','base','leaf'])
})

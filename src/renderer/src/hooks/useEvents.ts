import { msg } from '../../../shared/locale'
import { useEffect, useState } from 'react'
import type { BatonApi, TaskEvent } from '../../../shared/types'
import { subscribeStream } from './streamEvents'

type EventApi = Pick<BatonApi, 'getEvents' | 'onTaskEvent' | 'onStreamEvents'>

export function useEvents(taskId: string, api?: EventApi): TaskEvent[] {
  const [stream, setStream] = useState<{ id: string; rows: TaskEvent[] }>({ id:taskId, rows:[] })
  useEffect(() => {
    const bridge = api ?? window.baton
    let live = true
    let pending: TaskEvent[] | undefined = []
    let batch: TaskEvent[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    let nextSequence = 0
    const flush = () => {
      timer = undefined
      if (!live || !batch.length) return
      const rows = batch
      batch = []
      setStream(s => ({ id:taskId, rows:[...s.rows, ...rows] }))
      timer = setTimeout(flush, 16)
    }
    const off = subscribeStream(bridge, taskId, rows => {
      if (!live) return
      for (const e of rows) {
        if (e.event.kind === 'chat_preview') continue
        if (pending) { pending.push(e); continue }
        if (e.sequence !== undefined) {
          if (e.sequence < nextSequence) continue
          nextSequence = e.sequence + 1
        }
        batch.push(e)
      }
      if (timer === undefined && batch.length) flush()
    })
    void bridge.getEvents(taskId).then(history => {
      if (!live) return
      // A live notification may already be in the history. Old history still occupies its original positions.
      const buffered = pending ?? []
      const legacy = buffered.filter(e => e.sequence === undefined)
      const oldRows = legacy.length ? history.filter(e => e.sequence === undefined) : []
      let legacyOverlap = Math.min(oldRows.length, legacy.length)
      const matchesSuffix = (count: number) => {
        for (let i = 0; i < count; i++) {
          const row = oldRows[oldRows.length - count + i]
          if (legacy[i].ts !== row.ts || JSON.stringify(legacy[i].event) !== JSON.stringify(row.event)) return false
        }
        return true
      }
      while (legacyOverlap && !matchesSuffix(legacyOverlap)) legacyOverlap--
      nextSequence = history.length
      const tail = buffered.filter(e => {
        if (e.sequence === undefined) {
          if (!legacyOverlap) return true
          legacyOverlap--
          return false
        }
        if (e.sequence < nextSequence) return false
        nextSequence = e.sequence + 1
        return true
      })
      setStream({ id:taskId, rows:[...history, ...tail] })
      pending = undefined
    }, err => {
      if (!live) return
      const error: TaskEvent = { taskId, ts:Date.now(), event:{ kind:'error', message:msg('读取运行记录失败：') + String(err) } }
      const rows = pending ?? []
      for (const row of rows) if (row.sequence !== undefined) nextSequence = Math.max(nextSequence, row.sequence + 1)
      setStream({ id:taskId, rows:[error, ...rows] })
      pending = undefined
    })
    return () => { live = false; clearTimeout(timer); off() }
  }, [taskId, api])
  return stream.id === taskId ? stream.rows : []
}

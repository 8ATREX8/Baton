import { useEffect, useState } from 'react'
import { activityStep, previewStep, summarizeStream, type Step } from '../../../shared/streamSummary'
import { subscribeStream } from './streamEvents'

export async function readStreamSummary(id: string) {
  return typeof window.baton.getStreamSummary === 'function' ? window.baton.getStreamSummary(id) : summarizeStream(await window.baton.getEvents(id))
}

export function useLatestStep(id: string) {
  const [state, setState] = useState<{ id: string; step?: Step }>({ id })
  useEffect(() => {
    let live = true
    let newest: Step | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const publish = () => {
      clearTimeout(timer)
      timer = undefined
      if (live) setState({ id, step:newest })
    }
    const off = subscribeStream(window.baton, id, rows => {
      if (!live) return
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i]
        const step = activityStep(row.event, row.sequence ?? -1)
        if (!step || (row.sequence !== undefined && newest && row.sequence < newest.key)) continue
        newest = previewStep(step)
        if (timer === undefined) timer = setTimeout(publish, 16)
        break
      }
    })
    void window.baton.getStreamSummary(id).then(({ latestStep }) => {
      if (!live || !latestStep) return
      if (!newest || (newest.key !== -1 && latestStep.key >= newest.key)) {
        newest = latestStep
        publish()
      }
    }, () => {})
    return () => { live = false; clearTimeout(timer); off() }
  }, [id])
  return state.id === id ? state.step : undefined
}

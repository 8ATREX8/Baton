import type { BatonApi, TaskEvent } from '../../../shared/types'

export function subscribeStream(api: Pick<BatonApi, 'onStreamEvents' | 'onTaskEvent'>, id: string,
  receive: (rows: TaskEvent[]) => void) {
  if (api.onStreamEvents) return api.onStreamEvents(id, receive)
  return api.onTaskEvent(row => { if (row.taskId === id) receive([row]) })
}

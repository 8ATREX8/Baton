import type { ChatDelta, ChatPreview, JobInfo, TaskEvent } from '../../shared/types'
import { MANUAL_ANSWER_MARKER } from '../prompts'

/** Publish at most one current view per frame interval. Only the finished thinking block is kept on the turn. */
export class ChatPreviews {
  private active = new Map<string, ChatPreview>()
  constructor(private emit: (row: TaskEvent) => void) {}
  get(id: string) { return this.active.get(id) }

  async run<T>(job: JobInfo, id: string, call: (preview?: (delta: ChatDelta) => void) => Promise<T>) {
    if (!job.manualChat) return call()
    const view: ChatPreview = { body: '' }
    this.active.set(id, view)
    let body = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    const stopThinking = () => {
      if (view.thinking && view.thinkingSince !== undefined) {
        view.thinking.elapsedMs += Date.now() - view.thinkingSince
        delete view.thinkingSince
      }
    }
    try {
      return await call(delta => {
        if (delta.type === 'thinking') {
          if (!delta.text) return
          view.thinking ??= { text:'', elapsedMs:0 }
          view.thinkingSince ??= Date.now()
          if (view.thinking.text.length <= 65536) {
            const next = view.thinking.text + delta.text
            view.thinking.text = next.length <= 65536 ? next : next.slice(0,65536) + '\n…（思考内容已截断）'
          }
        } else {
          stopThinking()
          body = ((delta.type === 'append' ? body : '') + delta.text).slice(0, 262144)
          view.body = body
          if (id !== job.id) {
            const first = body.trimStart().split('\n',1)[0].trimEnd()
            if (!body.includes('\n') && MANUAL_ANSWER_MARKER.startsWith(first)) view.body = ''
            else if (first === MANUAL_ANSWER_MARKER) view.body = body.trimStart().slice(first.length).trimStart()
          }
        }
        timer ??= setTimeout(() => {
          timer = undefined
          this.emit({taskId:id, ts:Date.now(), event:{kind:'chat_preview',preview:structuredClone(view)}})
        }, 40)
      })
    } finally {
      clearTimeout(timer)
      stopThinking()
      if (view.thinking) job.chatThinking = view.thinking
      this.active.delete(id)
    }
  }
}

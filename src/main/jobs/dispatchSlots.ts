import { resolve } from 'node:path'
import { projectLockKey } from '../core/projectMerge'
import { projectPathsOverlap, readWritePaths } from '../core/writePaths'

interface Request {
  taskId: string
  connection: string
  repo: string
  paths: string[]
  priority: number
}

interface Waiter {
  request: Request
  grant(): void
}

/** Acquire global, connection and declared path capacity together, before creating an attempt. */
export class DispatchSlots {
  private active = new Map<string, Request>()
  private waiting: Waiter[] = []

  constructor(private globalLimit: () => number, private connectionLimit: (id: string) => number | undefined) {}

  acquire(taskId: string, connection: string, repo: string, paths: string[] | undefined, priority: number,
    signal: AbortSignal, onWait: (reason: string) => void): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false)
    const request = {taskId, connection, repo: projectLockKey(resolve(repo)),
      paths: (readWritePaths(paths) ?? []).map(projectLockKey), priority}
    // A queued or recovered task may already hold exactly this reservation.
    const held = this.active.get(taskId)
    if (held?.connection === connection && held.repo === request.repo && held.paths.length === request.paths.length &&
        held.paths.every((path,i) => path === request.paths[i])) return Promise.resolve(true)
    if (held) this.release(taskId)
    const reason = this.blocked(request)
    if (!reason) {
      this.active.set(taskId, request)
      return Promise.resolve(true)
    }
    onWait(reason)
    return new Promise(done => {
      const abort = () => {
        this.waiting = this.waiting.filter(w => w !== waiter)
        done(false)
      }
      const waiter = {request, grant: () => {
        signal.removeEventListener('abort', abort)
        this.active.set(taskId, request)
        done(true)
      }}
      this.waiting.push(waiter)
      signal.addEventListener('abort', abort, {once:true})
      if (signal.aborted) abort()
    })
  }

  private blocked(request: Request): string | undefined {
    const limit = this.connectionLimit(request.connection)
    let count = 0
    for (const active of this.active.values()) {
      if (active.connection === request.connection && limit !== undefined && ++count >= limit)
        return '连接并发已满'
      if (active.repo === request.repo && active.paths.some(a => request.paths.some(b => projectPathsOverlap(a, b))))
        return '写入路径与进行中的子任务重叠'
    }
    if (this.active.size >= Math.max(1, this.globalLimit())) return '全局并发已满'
  }

  refresh() {
    const queued = this.waiting.sort((a,b) => b.request.priority - a.request.priority)
    this.waiting = []
    for (const waiter of queued) {
      if (this.blocked(waiter.request)) this.waiting.push(waiter)
      else waiter.grant()
    }
  }

  release(taskId: string) {
    if (this.active.delete(taskId)) this.refresh()
  }
}

import { randomUUID } from 'node:crypto'
import type { ApprovalDecision, ApprovalRequest } from '../../shared/permissionMode'

type Operation = Omit<ApprovalRequest, 'id' | 'similarKey' | 'createdAt'>
type Audit = (request: ApprovalRequest, event: 'pending' | 'allowed' | 'denied') => void

// The caller supplies the validated worktree cwd. The renderer only supplies an ID and a decision.
function similarKey(op: Operation): string {
  if (!op.cwd || op.kind === 'plan_apply' || op.kind === 'file_read') return ''
  if ((op.kind === 'command' || op.kind === 'host_check') && !op.command) return ''
  return JSON.stringify([op.jobId, op.agent, op.protocol, op.kind, op.toolName, op.cwd,
    op.kind === 'tool' ? op.detail : op.command ?? ''])
}

export class ApprovalBroker {
  private pending = new Map<string, { request: ApprovalRequest; settle: (allow: boolean, remember?: boolean) => void }>()
  private granted = new Map<string, Set<string>>()
  private disposed = false
  audit?: Audit

  constructor(private publish: (requests: ApprovalRequest[]) => void = () => {}) {}

  list(): ApprovalRequest[] { return Array.from(this.pending.values(), x => ({...x.request})) }

  private changed() {
    try { this.publish(this.list()) } catch (err) { console.warn('待授权列表推送失败', err) }
  }

  async request(operation: Operation, signal: AbortSignal): Promise<boolean> {
    if (this.disposed || signal.aborted) return false
    const key = similarKey(operation)
    const request = {...operation, similarKey:key, id:randomUUID(), createdAt:Date.now()}
    if (key && this.granted.get(request.jobId)?.has(key)) {
      this.audit?.(request, 'allowed')
      return true
    }
    this.audit?.(request, 'pending')
    return new Promise<boolean>((resolve, reject) => {
      const abort = () => settle(false)
      const settle = (allow: boolean, remember = false) => {
        if (!this.pending.delete(request.id)) return
        signal.removeEventListener('abort', abort)
        try {
          this.audit?.(request, allow ? 'allowed' : 'denied')
          if (remember) {
            const grants = this.granted.get(request.jobId) ?? new Set<string>()
            grants.add(key)
            this.granted.set(request.jobId, grants)
          }
          resolve(allow)
        }
        catch (error) { reject(error) }
        this.changed()
      }
      this.pending.set(request.id,{request,settle})
      signal.addEventListener('abort', abort, {once:true})
      if (signal.aborted || this.disposed) abort()
      else this.changed()
    })
  }

  resolve(id: string, decision: ApprovalDecision) {
    const item = this.pending.get(id)
    if (!item || !['allow_once','allow_similar','deny'].includes(decision)) throw new Error('授权请求已失效或决定无效')
    if (decision === 'allow_similar' && !item.request.similarKey) throw new Error('此操作只接受单次授权')
    item.settle(decision !== 'deny', decision === 'allow_similar')
  }

  clearJob(jobId: string) {
    this.granted.delete(jobId)
    for (const item of this.pending.values()) if (item.request.jobId === jobId) item.settle(false)
  }

  dispose() {
    this.disposed = true
    this.granted.clear()
    for (const item of this.pending.values()) item.settle(false)
  }
}

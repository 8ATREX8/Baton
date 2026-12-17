import type { MessagePort, Worker } from 'node:worker_threads'

type Message =
  | { type: 'call'; id: number; method: string; args: unknown[] }
  | { type: 'result'; id: number; value?: unknown; error?: string }
  | { type: 'notify'; topic: string; value: unknown }

type Args<F> = F extends (...args: infer A) => unknown ? A : never
type Result<F> = F extends (...args: never[]) => infer V ? Awaited<V> : never

/** Both directions use request IDs. OS credential access is available only on this private worker port. */
export class WorkerRpc<Remote extends object> {
  private next = 0
  private failed?: Error
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()

  constructor(private readonly port: Worker | MessagePort, handlers: object,
    notify?: (topic: string, value: unknown) => void, replied?: (method: string) => void) {
    port.on('message', (msg: Message) => {
      if (msg.type === 'notify') { notify?.(msg.topic, msg.value); return }
      if (msg.type === 'result') {
        const handler = this.pending.get(msg.id)
        if (!handler) return
        this.pending.delete(msg.id)
        if (msg.error !== undefined) handler.reject(new Error(msg.error))
        else handler.resolve(msg.value)
        return
      }
      const handle = async () => {
        try {
          if (!Object.hasOwn(handlers, msg.method)) throw new Error('未知的后台操作')
          const value = await Reflect.apply(Reflect.get(handlers, msg.method), undefined, msg.args)
          port.postMessage({ type:'result', id:msg.id, value } satisfies Message, [])
          replied?.(msg.method)
        } catch (error) {
          port.postMessage({ type:'result', id:msg.id, error:error instanceof Error ? error.message : String(error) } satisfies Message, [])
        }
      }
      void handle()
    })
  }

  call<K extends keyof Remote & string>(method: K, ...args: Args<Remote[K]>): Promise<Result<Remote[K]>> {
    return this.send(method, args) as Promise<Result<Remote[K]>>
  }

  /** Forward an already registered renderer operation, preserving its original IPC arguments. */
  send(method: string, args: unknown[]): Promise<unknown> {
    if (this.failed) return Promise.reject(this.failed)
    const id = this.next++
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject})
      try { this.port.postMessage({ type:'call', id, method, args } satisfies Message, []) }
      catch (error) { this.pending.delete(id); reject(error) }
    })
  }

  fail(error: Error) {
    this.failed = error
    for (const request of this.pending.values()) request.reject(error)
    this.pending.clear()
  }
}

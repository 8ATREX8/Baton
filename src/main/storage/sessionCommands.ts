/** Only the short admission/mutation RPC is serialized. A launched model run lives outside this queue. */
export class SessionCommands {
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly inFlight = new Set<Promise<unknown>>()
  private closing = false

  run<T>(session: string | undefined, command: () => Promise<T> | T): Promise<T> {
    const execute = () => {
      if (this.closing) throw new Error('Baton 正在退出')
      return command()
    }
    const previous = session ? this.tails.get(session) : undefined
    const current = previous ? previous.then(execute,execute) : Promise.resolve().then(execute)
    this.inFlight.add(current)
    if (session) this.tails.set(session,current)
    return current.finally(() => {
      this.inFlight.delete(current)
      if (session && this.tails.get(session) === current) this.tails.delete(session)
    })
  }

  async stop() {
    this.closing = true
    await Promise.allSettled(this.inFlight)
  }
}

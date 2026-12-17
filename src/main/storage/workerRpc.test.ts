import { MessageChannel } from 'node:worker_threads'
import { expect, it, vi } from 'vitest'
import { SessionCommands } from './sessionCommands'
import { WorkerRpc } from './workerRpc'

it('matches out-of-order responses in both directions and rejects outstanding calls on worker exit', async () => {
  const {port1,port2} = new MessageChannel()
  let finish!: () => void
  try {
    const secret = 'test-only'
    const handlers = { unlock: (value: string) => value === 'sealed' ? secret : undefined }
    const peer = new WorkerRpc<typeof handlers>(port2, {
      first: () => new Promise<void>(resolve => { finish = resolve }),
      second: () => peer.call('unlock','sealed'),
      error: () => { throw new Error('检查点保存失败') }
    })
    const caller = new WorkerRpc<{ first(): void; second(): string; error(): void }>(port1,handlers)
    const first = caller.call('first')
    await expect(caller.call('second')).resolves.toBe(secret)
    await expect(caller.call('error')).rejects.toThrow('检查点保存失败')
    const lost = new Error('线程已退出')
    caller.fail(lost)
    await expect(first).rejects.toBe(lost)
    await expect(caller.call('first')).rejects.toBe(lost)
    finish()
  } finally { port1.close(); port2.close() }
})

it('orders each conversation across awaits, continues after failure and allows immediate cancellation and other conversations', async () => {
  const commands = new SessionCommands(), calls: string[] = []
  let release!: () => void
  const first = commands.run('A', async () => {
    calls.push('A 开始')
    await new Promise<void>(r => { release = r })
    throw new Error('旧回合已失效')
  })
  const second = commands.run('A', () => { calls.push('A 下轮') })
  await commands.run('B', () => { calls.push('B') })
  await commands.run(undefined, () => { calls.push('取消') })
  expect(calls).toEqual(['A 开始','B','取消'])
  release()
  await expect(first).rejects.toThrow('旧回合已失效')
  await second
  expect(calls).toEqual(['A 开始','B','取消','A 下轮'])
})

it('drains active admissions and rejects a queued or new mutation when shutting down', async () => {
  const commands = new SessionCommands(), late = vi.fn()
  let finish!: () => void
  const writing = commands.run('thread', () => new Promise<void>(resolve => { finish = resolve }))
  const queued = commands.run('thread',late)
  await Promise.resolve()
  let stopped = false
  const stopping = commands.stop().then(() => { stopped = true })
  await expect(commands.run('other',late)).rejects.toThrow('正在退出')
  expect(stopped).toBe(false)
  finish()
  await writing
  await expect(queued).rejects.toThrow('正在退出')
  await stopping
  expect(late).not.toHaveBeenCalled()
})

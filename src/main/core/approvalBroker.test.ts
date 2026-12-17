import { describe, expect, it } from 'vitest'
import { ApprovalBroker } from './approvalBroker'

const op = {jobId:'one',taskId:'one-s',subtaskId:'s',attemptN:1,agent:'codex',model:'sol',
  toolName:'checkCommand',kind:'host_check' as const,command:'npm test',cwd:'C:/project/task-a',
  title:'运行宿主检查',detail:'npm test'}

describe('ApprovalBroker', () => {
  it('keeps parallel approvals separate and rejects duplicate and invalid answers', async () => {
    const broker = new ApprovalBroker()
    const signal = new AbortController().signal
    const a = broker.request(op,signal)
    const b = broker.request({...op,taskId:'one-b',subtaskId:'b'},signal)
    const [first,second] = broker.list()
    expect(first.id).not.toBe(second.id)
    expect(() => broker.resolve(first.id,'sometimes' as never)).toThrow()
    broker.resolve(second.id,'deny')
    await expect(b).resolves.toBe(false)
    expect(broker.list().map(req => req.id)).toEqual([first.id])
    broker.resolve(first.id,'allow_once')
    await expect(a).resolves.toBe(true)
    expect(() => broker.resolve(first.id,'allow_once')).toThrow()
    const next = broker.request(op,signal)
    expect(broker.list()).toHaveLength(1)
    broker.dispose()
    await expect(next).resolves.toBe(false)
  })

  it('scopes similar operations to an exact job, command, tool and directory', async () => {
    const broker = new ApprovalBroker()
    const signal = new AbortController().signal
    const first = broker.request(op,signal)
    broker.resolve(broker.list()[0].id,'allow_similar')
    expect(await first).toBe(true)
    expect(await broker.request(op,signal)).toBe(true)
    const pending = [{jobId:'two'},{command:'npm run build'},{cwd:'C:/project/task-b'},{toolName:'another'}]
      .map(change => broker.request({...op,...change},signal))
    expect(broker.list()).toHaveLength(4)
    broker.clearJob('one')
    expect(broker.list().map(item=>item.jobId)).toEqual(['two'])
    const afterCleanup = broker.request(op,signal)
    expect(broker.list()).toHaveLength(2)
    broker.dispose()
    expect(await Promise.all([...pending,afterCleanup])).toEqual([false,false,false,false,false])
  })

  it('aborts pending requests, cannot reuse a batch grant, and starts empty after restart', async () => {
    const broker = new ApprovalBroker()
    const controller = new AbortController()
    const batch = broker.request({...op,kind:'plan_apply'},controller.signal)
    const [{id}] = broker.list()
    expect(() => broker.resolve(id,'allow_similar')).toThrow()
    controller.abort()
    expect(await batch).toBe(false)
    expect(broker.list()).toEqual([])
    expect(() => new ApprovalBroker().resolve(id,'allow_once')).toThrow()
  })
})
